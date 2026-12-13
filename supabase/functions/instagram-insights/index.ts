import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const APP_ID = "1985108555797843";
const API_VERSION = "v27.0";
const GRAPH = `https://graph.facebook.com/${API_VERSION}`;
const REDIRECT_URI = "https://piewhfwladrfpbwnnpyv.supabase.co/functions/v1/instagram-insights";
const FRONTEND = "https://metas-universo-ia.vercel.app";
const PREVIEW_ORIGIN = /^https:\/\/metas-universo-[a-z0-9-]+-herrisons-projects\.vercel\.app$/;
const TARGET_USERNAME = "universo___ai";
const SCOPES = ["instagram_basic", "instagram_manage_insights", "pages_show_list", "pages_read_engagement", "instagram_content_publish"];
const cors = {
  "Access-Control-Allow-Origin": FRONTEND,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (data: unknown, status = 200, origin = FRONTEND) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, "Access-Control-Allow-Origin": PREVIEW_ORIGIN.test(origin) ? origin : FRONTEND, "Content-Type": "application/json", "Cache-Control": "no-store" },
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

function dateInSaoPaulo(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function saoPauloMidnight(dateKey: string) {
  // São Paulo currently uses UTC-03:00 year-round.
  return new Date(`${dateKey}T00:00:00-03:00`);
}

async function fetchTodayMediaCount(igUserId: string, token: string, today: string) {
  let count = 0;
  let after: string | undefined;
  for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
    const page = await graph(`${igUserId}/media`, token, {
      fields: "id,timestamp,media_type,permalink",
      limit: "100",
      ...(after ? { after } : {}),
    });
    const items = Array.isArray(page.data) ? page.data : [];
    for (const item of items) {
      if (!item.timestamp) continue;
      if (dateInSaoPaulo(item.timestamp) === today) count++;
    }
    const oldest = items.length ? items[items.length - 1] : null;
    if (!oldest?.timestamp || dateInSaoPaulo(oldest.timestamp) < today) break;
    after = page.paging?.cursors?.after;
    if (!after || items.length === 0) break;
  }
  return count;
}

function redirectError(reason: string) {
  return Response.redirect(FRONTEND + "?instagram_error=" + encodeURIComponent(reason), 302);
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || FRONTEND;
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...cors, "Access-Control-Allow-Origin": PREVIEW_ORIGIN.test(origin) ? origin : FRONTEND } });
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

      const permissionResult = await graph("me/permissions", userToken);
      const grantedScopes = (permissionResult.data || [])
        .filter((item: any) => item.status === "granted")
        .map((item: any) => String(item.permission));
      if (!grantedScopes.includes("instagram_content_publish")) {
        throw new Error("A Meta não concedeu instagram_content_publish. Autorize a permissão de publicação e tente conectar novamente.");
      }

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
        scopes: grantedScopes,
        updated_at: new Date().toISOString(),
      }, { onConflict: "instagram_user_id" });
      if (saveError) throw saveError;
      return Response.redirect(FRONTEND + "?instagram=connected", 302);
    }

    const { data: connection, error: connectionError } = await supabase.from("instagram_connections")
      .select("instagram_user_id,username,access_token,token_expires_at,scopes")
      .order("updated_at", { ascending: false }).limit(1).maybeSingle();
    if (connectionError) throw connectionError;

    if (action === "preflight") {
      if (!connection) return json({ connected: false, publish_permission: false, story_eligible: false }, 200, origin);
      const profile = await graph(connection.instagram_user_id, connection.access_token, {
        fields: "id,username,account_type",
      });
      const scopes = Array.isArray(connection.scopes) ? connection.scopes : [];
      return json({
        connected: true,
        username: profile.username || connection.username,
        account_type: profile.account_type || null,
        publish_permission: scopes.includes("instagram_content_publish"),
        story_eligible: String(profile.account_type || "").toUpperCase() === "BUSINESS",
        granted_scopes: scopes,
      }, 200, origin);
    }

    if (action === "status") {
      if (!connection) return json({ connected: false, username: "@universo__ai", metrics: [] }, 200, origin);
      const { data } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      return json({ connected: true, username: connection.username, metrics: data || [], syncedAt: data?.at(-1)?.synced_at || null }, 200, origin);
    }

    if (action === "sync") {
      if (!connection) return json({ connected: false, error: "Conecte o Instagram primeiro." }, 400, origin);
      const { data: cached } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      const lastSync = cached?.length ? new Date(cached[cached.length - 1].synced_at).getTime() : 0;
      if (url.searchParams.get("force") !== "1" && Date.now() - lastSync < 15 * 60 * 1000) {
        return json({ connected: true, username: connection.username, metrics: cached || [], syncedAt: cached?.at(-1)?.synced_at || null, cached: true }, 200, origin);
      }

      const now = new Date();
      const today = dateInSaoPaulo(now);
      const until = String(Math.floor(now.getTime() / 1000));
      const [year, month, day] = today.split("-").map(Number);
      const weekAnchor = new Date(Date.UTC(year, month - 1, day, 12));
      weekAnchor.setUTCDate(weekAnchor.getUTCDate() - ((weekAnchor.getUTCDay() + 6) % 7));
      const weekStartDate = weekAnchor.toISOString().slice(0, 10);
      const monthStartDate = `${year}-${String(month).padStart(2, "0")}-01`;
      const weekSince = String(Math.floor(saoPauloMidnight(weekStartDate).getTime() / 1000));
      const monthSince = String(Math.floor(saoPauloMidnight(monthStartDate).getTime() / 1000));

      // Keep the existing profile and Insights sync intact. Media counting is
      // isolated so a temporary /media permission or API error cannot stop
      // follower and view metrics from being saved.
      const mediaCountPromise = fetchTodayMediaCount(
        connection.instagram_user_id, connection.access_token, today,
      ).catch((error) => {
        console.error("instagram media sync failed:", error instanceof Error ? error.message : error);
        return null;
      });
      const [profile, weekInsights, monthInsights, postsToday] = await Promise.all([
        graph(connection.instagram_user_id, connection.access_token, {
          fields: "id,username,followers_count",
        }),
        graph(connection.instagram_user_id + "/insights", connection.access_token, {
          metric: "views", period: "day", metric_type: "total_value", since: weekSince, until,
        }),
        graph(connection.instagram_user_id + "/insights", connection.access_token, {
          metric: "views", period: "day", metric_type: "total_value", since: monthSince, until,
        }),
        mediaCountPromise,
      ]);
      const readTotal = (result: any, name: string) => {
        const metric = (result.data || []).find((item: any) => item.name === name);
        const value = metric?.total_value?.value ?? metric?.total_value ??
          metric?.values?.[0]?.value ?? metric?.value ?? null;
        return value === null || value === undefined ? null : Number(value);
      };
      const viewsWeek = readTotal(weekInsights, "views");
      const viewsMonth = readTotal(monthInsights, "views");
      const todayExisting = cached?.find((row: any) => row.metric_date === today);
      const latestRankings = cached?.slice().reverse().find((row: any) =>
        Array.isArray(row.raw?.media_rankings)
      )?.raw;
      const raw: Record<string, unknown> = {
        ...(latestRankings?.media_rankings ? {
          media_rankings: latestRankings.media_rankings,
          media_rankings_synced_at: latestRankings.media_rankings_synced_at,
        } : {}),
        ...(todayExisting?.raw || {}),
        views_week: viewsWeek,
        views_month: viewsMonth,
      };
      if (postsToday !== null) raw.posts_today = postsToday;
      const rows = [{
        instagram_user_id: connection.instagram_user_id,
        metric_date: today,
        followers_count: profile.followers_count ?? null,
        views: viewsMonth,
        reach: todayExisting?.reach ?? null,
        profile_views: todayExisting?.profile_views ?? null,
        raw,
        synced_at: new Date().toISOString(),
      }];
      const { error: upsertError } = await supabase.from("instagram_insights_daily")
        .upsert(rows, { onConflict: "instagram_user_id,metric_date" });
      if (upsertError) throw upsertError;
      await supabase.from("instagram_connections")
        .update({ username: profile.username || connection.username, updated_at: new Date().toISOString() })
        .eq("instagram_user_id", connection.instagram_user_id);
      const { data } = await supabase.from("instagram_insights_daily")
        .select("metric_date,followers_count,views,reach,profile_views,raw,synced_at")
        .eq("instagram_user_id", connection.instagram_user_id)
        .order("metric_date", { ascending: true }).limit(1000);
      return json({ connected: true, username: profile.username, followers: profile.followers_count, postsToday, mediaSyncOk: postsToday !== null, metrics: data || [], syncedAt: new Date().toISOString() }, 200, origin);
    }

    return json({ error: "Ação inválida." }, 404, origin);
  } catch (e) {
    console.error("instagram-insights error:", e instanceof Error ? e.message : e);
    return json({ error: e instanceof Error ? e.message : "Erro inesperado" }, 500, origin);
  }
});