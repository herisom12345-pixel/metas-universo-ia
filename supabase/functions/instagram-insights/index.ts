import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const APP_ID = "1985108555797843";
const API_VERSION = "v27.0";
const GRAPH = `https://graph.facebook.com/${API_VERSION}`;
const REDIRECT_URI = "https://piewhfwladrfpbwnnpyv.supabase.co/functions/v1/instagram-insights";
const FRONTEND = "https://metas-universo-ia.vercel.app";
const TARGET_USERNAME = "universo___ai";
const SCOPES = ["instagram_basic", "instagram_manage_insights", "pages_show_list", "pages_read_engagement"];
const cors = {
  "Access-Control-Allow-Origin": FRONTEND,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const db = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function graph(path: string, token: string, params: Record<string, string> = {}) {
  const u = new URL(`${GRAPH}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries({ ...params, access_token: token })) u.searchParams.set(k, v);
  const r = await fetch(u);
  const body = await r.json();
  if (!r.ok || body.error) throw new Error(body.error?.message || `Falha na Graph API (${r.status})`);
  return body;
}

function redirectError(reason: string) {
  return Response.redirect(FRONTEND + "?instagram_error=" + encodeURIComponent(reason), 302);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ||
    (url.searchParams.has("code") || url.searchParams.has("error") ? "callback" : "status");
  const supabase = db();

  try {
    if (action === "connect") {
      const state = crypto.randomUUID() + crypto.randomUUID();
      const { error } = await supabase.from("instagram_oauth_states").insert({
        state, expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
      if (error) throw error;
      const auth = new URL(`https://www.facebook.com/${API_VERSION}/dialog/oauth`);
      auth.searchParams.set("client_id", APP_ID);
      auth.searchParams.set("redirect_uri", REDIRECT_URI);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("scope", SCOPES.join(","));
      auth.searchParams.set("state", state);
      auth.searchParams.set("auth_type", "rerequest");
      return Response.redirect(auth.toString(), 302);
    }

    if (action === "callback") {
      const err = url.searchParams.get("error_description") || url.searchParams.get("error");
      if (err) return redirectError(err);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) return redirectError("missing_code_or_state");

      const { data: pending } = await supabase.from("instagram_oauth_states")
        .select("state,expires_at").eq("state", state).maybeSingle();
      if (!pending || new Date(pending.expires_at).getTime() < Date.now()) {
        return redirectError("invalid_or_expired_state");
      }
      await supabase.from("instagram_oauth_states").delete().eq("state", state);

      const secret = Deno.env.get("META_APP_SECRET");
      if (!secret) return redirectError("server_missing_META_APP_SECRET");

      const shortUrl = new URL(`${GRAPH}/oauth/access_token`);
      shortUrl.searchParams.set("client_id", APP_ID);
      shortUrl.searchParams.set("client_secret", secret);
      shortUrl.searchParams.set("redirect_uri", REDIRECT_URI);
      shortUrl.searchParams.set("code", code);
      const shortResponse = await fetch(shortUrl);
      const shortBody = await shortResponse.json();
      if (!shortResponse.ok || shortBody.error || !shortBody.access_token) {
        throw new Error(shortBody.error?.message || "Não foi possível trocar o código do Facebook por token.");
      }

      const longUrl = new URL(`${GRAPH}/oauth/access_token`);
      longUrl.searchParams.set("grant_type", "fb_exchange_token");
      longUrl.searchParams.set("client_id", APP_ID);
      longUrl.searchParams.set("client_secret", secret);
      longUrl.searchParams.set("fb_exchange_token", shortBody.access_token);
      const longResponse = await fetch(longUrl);
      const longBody = await longResponse.json();
      if (!longResponse.ok || longBody.error || !longBody.access_token) {
        throw new Error(longBody.error?.message || "Não foi possível prolongar o token do Facebook.");
      }
      const userToken = String(longBody.access_token);

      const pages = await graph("me/accounts", userToken, {
        fields: "id,name,access_token,tasks,instagram_business_account{id,username}",
        limit: "100",
      });
      const candidates = (pages.data || []).filter((p: any) => p.instagram_business_account?.id);
      const selected = candidates.find((p: any) =>
        String(p.instagram_business_account.username || "").replace(/^@/, "").toLowerCase() === TARGET_USERNAME
      );
      if (!selected) {
        const names = candidates.map((p: any) => p.instagram_business_account?.username).filter(Boolean);
        throw new Error(names.length
          ? `A autorização encontrou outras contas do Instagram (${names.join(", ")}), mas não encontrou @${TARGET_USERNAME}. Confira se a Página autorizada é a que está ligada ao perfil correto.`
          : "Nenhuma Página com conta profissional do Instagram vinculada foi encontrada. Confira se você autorizou o Facebook que administra a Página ligada ao @universo__ai.");
      }
      if (!selected.access_token) throw new Error("O Facebook não forneceu o token de acesso da Página.");

      const igId = String(selected.instagram_business_account.id);
      const igUsername = String(selected.instagram_business_account.username || TARGET_USERNAME);
      const pageToken = String(selected.access_token);
      const profile = await graph(igId, pageToken, { fields: "id,username,followers_count" });

      const { error: saveError } = await supabase.from("instagram_connections").upsert({
        instagram_user_id: igId,
        username: String(profile.username || igUsername),
        access_token: pageToken,
        token_expires_at: null,
        scopes: SCOPES,
        updated_at: new Date().toISOString(),
      }, { onConflict: "instagram_user_id" });
      if (saveError) throw saveError;
      return Response.redirect(FRONTEND + "?instagram=connected", 302);
    }

    if (action === "monthly-goals") {
      const month = url.searchParams.get("month") || "";
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return json({ error: "Informe o mês no formato AAAA-MM." }, 400);
      }
      const target_month = month + "-01";
      if (req.method === "GET") {
        const { data, error } = await supabase.from("monthly_goals")
          .select("target_month,followers_goal,views_goal,posts_goal,updated_at")
          .eq("target_month", target_month).maybeSingle();
        if (error) throw error;
        return json({ goals: data || null, month });
      }
      if (req.method === "POST") {
        const body = await req.json();
        const values = {
          target_month,
          followers_goal: Number(body.followers_goal),
          views_goal: Number(body.views_goal),
          posts_goal: Number(body.posts_goal),
          updated_at: new Date().toISOString(),
        };
        if ([values.followers_goal, values.views_goal, values.posts_goal].some(v => !Number.isSafeInteger(v) || v < 0)) {
          return json({ error: "As três metas devem ser números inteiros iguais ou maiores que zero." }, 400);
        }
        const { data, error } = await supabase.from("monthly_goals")
          .upsert(values, { onConflict: "target_month" })
          .select("target_month,followers_goal,views_goal,posts_goal,updated_at")
          .single();
        if (error) throw error;
        return json({ goals: data, month });
      }
      return json({ error: "Método não permitido." }, 405);
    }

    const { data: connection, error: connectionError } = await supabase.from("instagram_connections")
      .select("instagram_user_id,username,access_token,token_expires_at")
      .order("updated_at", { ascending: false }).limit(1).maybeSingle();
    if (connectionError) throw connectionError;

    if (action === "championship-data" || action === "championship-classify" || action === "championship-finalize") {
      if (!connection) return json({ connected: false, media: [], own_ids: [], classifications: {}, trophies: [] });
      const { data: ownRows, error: ownError } = await supabase.from("publication_orders")
        .select("feed_media_id,feed_published_at,caption,order_number")
        .eq("feed_status", "published").not("feed_media_id", "is", null)
        .order("feed_published_at", { ascending: true });
      if (ownError) throw ownError;
      const { data: settings, error: settingsError } = await supabase.from("app_settings")
        .select("key,value").in("key", ["championship_classifications", "championship_trophies"]);
      if (settingsError) throw settingsError;
      const setting = (key: string) => (settings || []).find((x: any) => x.key === key)?.value;
      let classifications: Record<string, string> = setting("championship_classifications") || {};
      let trophies: any[] = setting("championship_trophies") || [];
      if (action === "championship-classify") {
        if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
        const body = await req.json();
        const mediaId = String(body.media_id || "");
        const classification = String(body.classification || "");
        if (!mediaId || !["rival", "ignore", "pending"].includes(classification)) {
          return json({ error: "Classificação inválida." }, 400);
        }
        classifications = { ...classifications };
        if (classification === "pending") delete classifications[mediaId];
        else classifications[mediaId] = classification;
        const { error } = await supabase.from("app_settings").upsert({
          key: "championship_classifications", value: classifications,
          description: "Classificação manual das publicações do Campeonato Universo IA",
          updated_at: new Date().toISOString(),
        }, { onConflict: "key" });
        if (error) throw error;
        return json({ saved: true, classifications });
      }
      if (action === "championship-finalize") {
        if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
        const body = await req.json();
        const month = String(body.month || "");
        const winner = String(body.winner || "");
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !["universo", "rival", "draw"].includes(winner)) {
          return json({ error: "Mês ou vencedor inválido." }, 400);
        }
        const record = { month, winner, points: body.points || {}, matches: Number(body.matches || 0), finalized_at: new Date().toISOString() };
        trophies = [...trophies.filter((x: any) => x.month !== month), record].sort((a: any,b: any) => b.month.localeCompare(a.month));
        const { error } = await supabase.from("app_settings").upsert({
          key: "championship_trophies", value: trophies,
          description: "Galeria de troféus mensais do Campeonato Universo IA",
          updated_at: new Date().toISOString(),
        }, { onConflict: "key" });
        if (error) throw error;
        return json({ saved: true, trophies });
      }
      const { data: snapshots, error: snapshotsError } = await supabase.from("instagram_insights_daily")
        .select("metric_date,raw").eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: false }).limit(100);
      if (snapshotsError) throw snapshotsError;
      const byId = new Map<string, any>();
      for (const snapshot of snapshots || []) {
        const list = Array.isArray(snapshot.raw?.media_rankings) ? snapshot.raw.media_rankings : [];
        for (const item of list) {
          const id = String(item.id || "");
          if (id && !byId.has(id)) byId.set(id, item);
        }
      }
      return json({
        connected: true, username: connection.username,
        media: [...byId.values()],
        own: (ownRows || []).map((x: any) => ({ id: String(x.feed_media_id), timestamp: x.feed_published_at, caption: x.caption, order_number: x.order_number })),
        classifications, trophies,
      });
    }

    if (action === "ranking") {
      if (!connection) return json({ items: [], metric_date: null });
      const { data, error } = await supabase.from("instagram_insights_daily")
        .select("metric_date,raw")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: false }).limit(100);
      if (error) throw error;
      const latest = (data || []).find((row: any) =>
        Array.isArray(row.raw?.media_rankings) && row.raw.media_rankings.length > 0
      );
      return json({
        items: latest?.raw?.media_rankings || [],
        metric_date: latest?.metric_date || null
      });
    }

    if (action === "status") {
      if (!connection) return json({ connected: false, username: "@universo__ai", metrics: [] });
      const { data } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      return json({ connected: true, username: connection.username, metrics: data || [], syncedAt: data?.at(-1)?.synced_at || null });
    }

    if (action === "sync") {
      if (!connection) return json({ connected: false, error: "Conecte o Instagram primeiro." }, 400);
      const { data: cached } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      const lastSync = cached?.length ? new Date(cached[cached.length - 1].synced_at).getTime() : 0;
      if (url.searchParams.get("force") !== "1" && Date.now() - lastSync < 15 * 60 * 1000) {
        return json({ connected: true, username: connection.username, metrics: cached || [], syncedAt: cached?.at(-1)?.synced_at || null, cached: true });
      }

      const profile = await graph(connection.instagram_user_id, connection.access_token, {
        fields: "id,username,followers_count",
      });
      const now = new Date();
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
      const until = String(Math.floor(now.getTime() / 1000));
      const localParts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
      const part = (type: string) => localParts.find((p: any) => p.type === type)?.value || "";
      const localYear = Number(part("year")), localMonth = Number(part("month")), localDay = Number(part("day"));
      const localDate = new Date(Date.UTC(localYear, localMonth - 1, localDay));
      const weekStart = new Date(localDate);
      weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
      const monthStart = new Date(Date.UTC(localYear, localMonth - 1, 1));
      // Converte meia-noite de Brasília para UTC (UTC-3).
      const weekSince = String(Math.floor((weekStart.getTime() + 3 * 60 * 60 * 1000) / 1000));
      const monthSince = String(Math.floor((monthStart.getTime() + 3 * 60 * 60 * 1000) / 1000));

      // Meta exige metric_type=total_value para views. Consultamos o total
      // da semana e do mês separadamente para alimentar as duas metas.
      const [weekInsights, monthInsights] = await Promise.all([
        graph(connection.instagram_user_id + "/insights", connection.access_token, {
          metric: "views",
          period: "day",
          metric_type: "total_value",
          since: weekSince,
          until,
        }),
        graph(connection.instagram_user_id + "/insights", connection.access_token, {
          metric: "views",
          period: "day",
          metric_type: "total_value",
          since: monthSince,
          until,
        }),
      ]);
      const readTotal = (result: any, name: string) => {
        const metric = (result.data || []).find((item: any) => item.name === name);
        const value = metric?.total_value?.value ?? metric?.total_value ??
          metric?.values?.[0]?.value ?? metric?.value ?? null;
        return value === null || value === undefined ? null : Number(value);
      };
      const viewsWeek = readTotal(weekInsights, "views");
      const viewsMonth = readTotal(monthInsights, "views");
      const todayCached = (cached || []).find((row: any) => row.metric_date === today);
      const preservedRaw = todayCached?.raw && typeof todayCached.raw === "object" ? todayCached.raw : {};

      // Atualiza o ranking com publicações reais e Insights individuais da Meta.
      // Se a Meta não disponibilizar uma métrica para um post, ela permanece null
      // (não inventamos zero) e o restante da sincronização continua normalmente.
      let mediaRankings = Array.isArray(preservedRaw.media_rankings) ? preservedRaw.media_rankings : [];
      try {
        const mediaPage = await graph(connection.instagram_user_id + "/media", connection.access_token, {
          fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
          limit: "30",
        });
        const mediaItems = Array.isArray(mediaPage.data) ? mediaPage.data : [];
        const collected: any[] = [];
        for (let i = 0; i < mediaItems.length; i += 5) {
          const batch = await Promise.all(mediaItems.slice(i, i + 5).map(async (media: any) => {
            let insights: any = { data: [] };
            try {
              insights = await graph(String(media.id) + "/insights", connection.access_token, {
                metric: "views,shares",
              });
            } catch (combinedError) {
              // Mantém visualizações mesmo se a Meta rejeitar compartilhamentos
              // para um formato específico ou ainda não tiver liberado esse dado.
              try {
                insights = await graph(String(media.id) + "/insights", connection.access_token, {
                  metric: "views",
                });
              } catch (_) {
                console.warn("Insights indisponíveis para a publicação", media.id);
              }
            }
            const metric = (name: string) => {
              const found = (insights.data || []).find((item: any) => item.name === name);
              const value = found?.values?.[0]?.value ?? found?.total_value?.value ?? null;
              return value === null || value === undefined ? null : Number(value);
            };
            return {
              id: String(media.id),
              caption: String(media.caption || ""),
              media_type: media.media_type || media.media_product_type || "Post",
              media_product_type: media.media_product_type || null,
              permalink: media.permalink || null,
              timestamp: media.timestamp || null,
              views: metric("views"),
              likes: media.like_count === undefined ? null : Number(media.like_count),
              comments: media.comments_count === undefined ? null : Number(media.comments_count),
              shares: metric("shares"),
            };
          }));
          collected.push(...batch);
        }
        if (collected.length) mediaRankings = collected;
      } catch (mediaError) {
        console.error("Falha ao atualizar ranking de publicações:", mediaError instanceof Error ? mediaError.message : mediaError);
      }
      // Conta as publicações do dia usando a data local de Brasília.
      // A métrica fica no mesmo snapshot diário usado pelo calendário de metas.
      const postsToday = mediaItems.length
        ? mediaItems.filter((media: any) => {
            if (!media.timestamp) return false;
            const mediaDate = new Intl.DateTimeFormat("en-CA", {
              timeZone: "America/Sao_Paulo",
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
            }).format(new Date(media.timestamp));
            return mediaDate === today;
          }).length
        : null;

      const rows = [{
        instagram_user_id: connection.instagram_user_id,
        metric_date: today,
        followers_count: profile.followers_count ?? null,
        views: viewsMonth,
        reach: todayCached?.reach ?? null,
        profile_views: todayCached?.profile_views ?? null,
        // Mantém rankings, publicações e demais métricas já coletadas.
        raw: {
          ...preservedRaw,
          views_week: viewsWeek,
          views_month: viewsMonth,
          posts_today: postsToday === null ? (preservedRaw.posts_today ?? null) : String(postsToday),
          media_rankings: mediaRankings,
        },
        synced_at: new Date().toISOString(),
      }];
      if (rows.length) {
        const { error } = await supabase.from("instagram_insights_daily")
          .upsert(rows, { onConflict: "instagram_user_id,metric_date" });
        if (error) throw error;
      }
      await supabase.from("instagram_connections")
        .update({ username: profile.username || connection.username, updated_at: new Date().toISOString() })
        .eq("instagram_user_id", connection.instagram_user_id);
      const { data } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      return json({ connected: true, username: profile.username, followers: profile.followers_count, metrics: data || [], syncedAt: new Date().toISOString() });
    }

    return json({ error: "Ação inválida." }, 404);
  } catch (e) {
    console.error("instagram-insights error:", e instanceof Error ? e.message : e);
    return json({ error: e instanceof Error ? e.message : "Erro inesperado" }, 500);
  }
});