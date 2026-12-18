import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v27.0/";
const TZ = "America/Sao_Paulo";
const FACTORY = "https://universo-fabricaa.onrender.com";
const db = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function dateKey(value: Date | string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(value));
  const v = (type: string) => parts.find((p) => p.type === type)?.value || "";
  return v("year") + "-" + v("month") + "-" + v("day");
}
function nextDay(key: string) {
  const d = new Date(key + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10);
}
async function hash(value: string) {
  const bytes = new TextEncoder().encode(value);
  const out = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(out)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function graphUrl(path: string, token: string, params: Record<string, string> = {}) {
  const url = new URL(GRAPH + (path.startsWith("/") ? path.slice(1) : path));
  for (const [k, v] of Object.entries({ ...params, access_token: token })) url.searchParams.set(k, v);
  return url;
}
async function graphGet(path: string, token: string, params: Record<string, string> = {}) {
  const r = await fetch(graphUrl(path, token, params), { signal: AbortSignal.timeout(30000) });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error?.message || "Erro Graph API HTTP " + r.status);
  return d;
}
async function graphPost(path: string, token: string, params: Record<string, string>) {
  const r = await fetch(GRAPH + (path.startsWith("/") ? path.slice(1) : path), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, access_token: token }), signal: AbortSignal.timeout(45000),
  });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error?.message || "Erro Graph API HTTP " + r.status);
  return d;
}
async function checkVideo(url: string) {
  const r = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(25000) });
  const type = r.headers.get("content-type") || "";
  const length = Number(r.headers.get("content-length") || 0);
  if (!r.ok) throw new Error("Vídeo indisponível para a Meta (HTTP " + r.status + ").");
  if (r.body) await r.body.cancel();
  if (type && !type.toLowerCase().includes("video") && !type.toLowerCase().includes("octet-stream")) throw new Error("A URL não entregou um arquivo de vídeo.");
  return { http_status: r.status, content_type: type || null, bytes: length || null };
}
async function targetState(supabase: any) {
  const { data, error } = await supabase.from("publication_orders")
    .select("id,order_number,caption,video_url,source_order_id,source_status,download_status,feed_status,feed_published_at,imported_at")
    .in("source_status", ["approved", "deleted"])
    .order("order_number", { ascending: true, nullsFirst: false }).limit(2000);
  if (error) throw error;
  const allOrders = data || [];
  const orders = allOrders.filter((row: any) => row.source_status === "approved");
  const today = dateKey(new Date());
  const first = allOrders.map((r: any) => r.imported_at ? dateKey(r.imported_at) : null).filter(Boolean).sort()[0] || today;
  const counts = new Map<string, number>();
  // Exclusões são terminais: baixadas e concluídas para a fila e para o saldo,
  // mas não são elegíveis para uma nova publicação.
  for (const row of allOrders) if (row.feed_status === "published" && row.feed_published_at) {
    const k = dateKey(row.feed_published_at); counts.set(k, (counts.get(k) || 0) + 1);
  }
  const { data: todayTargetRow, error: todayTargetError } = await supabase
    .from("publication_daily_targets").select("target_override").eq("target_date", today).maybeSingle();
  if (todayTargetError) throw todayTargetError;
  const targetOverride = todayTargetRow?.target_override == null ? null : Number(todayTargetRow.target_override);
  const history: any[] = [];
  let carry = 0, target = 3, completed = 0, carryIn = 0;
  for (let day = first; day <= today; day = nextDay(day)) {
    const done = counts.get(day) || 0;
    const dailyCarryIn = day === today && targetOverride !== null ? Math.max(0, targetOverride - 3) : carry;
    const dailyTarget = 3 + dailyCarryIn;
    const carryOut = Math.max(0, dailyTarget - done);
    history.push({ target_date: day, base_target: 3, carry_in: dailyCarryIn, target_total: dailyTarget, completed_count: done, carry_out: carryOut, updated_at: new Date().toISOString() });
    if (day === today) { target = dailyTarget; completed = done; carryIn = dailyCarryIn; }
    carry = carryOut;
  }
  if (history.length) {
    const { error: upsertError } = await supabase.from("publication_daily_targets").upsert(history, { onConflict: "target_date" });
    if (upsertError) throw upsertError;
  }
  return { today, target, completed, carry_in: carryIn, remaining: Math.max(0, target - completed), orders };
}
async function syncFactoryOrders(supabase: any) {
  // Sincroniza a fonte antes de cada tentativa de publicação. Se a Fábrica estiver
  // indisponível, a execução falha fechada e não usa uma fila potencialmente antiga.
  const response = await fetch(FACTORY + "/api/videos?limit=all", {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error("Fábrica respondeu HTTP " + response.status + "; publicação pausada por segurança.");
  const body = await response.json();
  if (!Array.isArray(body.videos)) throw new Error("Fábrica retornou lista inválida; publicação pausada por segurança.");
  const { data: existingRows, error: existingError } = await supabase.from("publication_orders")
    .select("source_order_id,source_status,download_status,feed_status,feed_published_at,metadata,video_url,caption,source_created_at")
    .limit(2000);
  if (existingError) throw existingError;
  const existingById = new Map((existingRows || []).map((item: any) => [String(item.source_order_id), item]));
  const factoryIds = new Set<string>();
  const rows: any[] = [];
  for (const row of body.videos) {
    if (row.id === null || row.id === undefined) continue;
    const id = String(row.id);
    factoryIds.add(id);
    const prior: any = existingById.get(id) || {};
    const legacyDeleted = row.status === "rejected" && /Excluída manualmente/i.test(String(row.error || ""));
    const deleted = row.status === "deleted" || legacyDeleted;
    const isPublished = row.status === "published";
    const isApproved = row.status === "approved" || isPublished;
    if (!deleted && !isApproved && !prior.source_order_id) continue;
    const terminalAt = row.t_deleted || row.t_published || row.t_rejected || row.created_at || new Date().toISOString();
    rows.push({
      source_order_id: id, order_number: Number(row.id),
      caption: String(row.caption_final || row.caption_src || prior.caption || ""),
      video_url: row.has_final ? FACTORY + "/api/media/" + encodeURIComponent(id) + "/final" : prior.video_url || null,
      source_status: deleted ? "deleted" : isApproved ? "approved" : "rejected",
      source_created_at: row.created_at || prior.source_created_at || null,
      updated_at: new Date().toISOString(),
      download_status: deleted || row.t_user_downloaded || prior.feed_status === "published"
        ? "downloaded" : prior.download_status || "not_downloaded",
      feed_status: deleted || isPublished ? "published" : prior.feed_status || "pending",
      feed_published_at: deleted ? (prior.feed_published_at || terminalAt)
        : isPublished ? (row.t_published || prior.feed_published_at || terminalAt)
          : prior.feed_published_at || null,
      metadata: {
        ...(prior.metadata && typeof prior.metadata === "object" ? prior.metadata : {}),
        handle: row.handle || null, has_final: Boolean(row.has_final),
        source_downloaded_at: row.t_user_downloaded || (deleted ? terminalAt : null),
        source_duration: row.final_duration ?? row.duration_src ?? null,
        excluded: deleted, source_status: row.status, source_deleted_at: deleted ? terminalAt : null,
      },
    });
  }
  for (const prior of existingRows || []) {
    const id = String(prior.source_order_id);
    if (prior.source_status !== "approved" || factoryIds.has(id)) continue;
    const at = prior.feed_published_at || prior.updated_at || new Date().toISOString();
    rows.push({
      source_order_id: id, order_number: Number(id) || null,
      source_status: "deleted", download_status: "downloaded", feed_status: "published",
      feed_published_at: at, updated_at: new Date().toISOString(),
      metadata: { ...(prior.metadata || {}), excluded: true, source_status: "missing_from_factory", source_deleted_at: at },
    });
  }
  if (rows.length) {
    const { error } = await supabase.from("publication_orders").upsert(rows, { onConflict: "source_order_id" });
    if (error) throw error;
  }
}

async function connection(supabase: any) {
  const { data, error } = await supabase.from("instagram_connections").select("instagram_user_id,username,access_token,scopes")
    .order("updated_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Instagram não conectado à Meta.IA.");
  const scopes = Array.isArray(data.scopes) ? data.scopes : [];
  return { ...data, canPublish: scopes.includes("instagram_content_publish") };
}
async function lease(supabase: any, token: string) {
  const now = new Date().toISOString();
  const { data, error } = await supabase.from("publication_automation_config")
    .update({ lease_token: token, lease_until: new Date(Date.now() + 8 * 60 * 1000).toISOString(), updated_at: now })
    .eq("id", 1).or("lease_until.is.null,lease_until.lt." + now).select("id").maybeSingle();
  if (error) throw error;
  return Boolean(data);
}
async function release(supabase: any, token: string, result: unknown) {
  await supabase.from("publication_automation_config").update({
    lease_token: null, lease_until: null, last_run_at: new Date().toISOString(), last_result: result, updated_at: new Date().toISOString(),
  }).eq("id", 1).eq("lease_token", token);
}
async function publishOne(supabase: any, order: any, ig: any) {
  const { data: prior, error: priorError } = await supabase.from("publication_attempts")
    .select("id,status,container_id,media_id,error_message")
    .eq("order_id", order.id).eq("destination", "feed").limit(1).maybeSingle();
  if (priorError) throw priorError;

  // Retoma apenas contêineres que ainda não chegaram à chamada media_publish.
  // Uma tentativa com resultado incerto após media_publish nunca é repetida.
  const safeResume = Boolean(
    prior && prior.container_id && !prior.media_id &&
    prior.status === "failed" &&
    String(prior.error_message || "").startsWith("Meta ainda processando o vídeo.")
  );
  if (prior && !safeResume) {
    throw new Error("Ordem #" + order.order_number + " já possui tentativa " + prior.status +
      "; bloqueada para evitar publicação duplicada.");
  }

  const mediaUrl = order.video_url || (order.source_order_id
    ? FACTORY + "/api/media/" + encodeURIComponent(String(order.source_order_id)) + "/final" : "");
  if (!mediaUrl) throw new Error("Ordem #" + order.order_number + " sem vídeo.");

  let attemptId: string;
  let containerId: string | null = safeResume ? String(prior.container_id) : null;
  let orderClaimed = false;
  let publishRequestStarted = false;
  let keepResumable = false;

  if (safeResume) {
    attemptId = String(prior.id);
    const { error: resumeError } = await supabase.from("publication_attempts").update({
      status: "processing", error_message: null, completed_at: null, updated_at: new Date().toISOString(),
    }).eq("id", attemptId).eq("status", "failed");
    if (resumeError) throw resumeError;
    const { data: claimedOrder, error: claimError } = await supabase.from("publication_orders")
      .update({ feed_status: "publishing", last_error: null, updated_at: new Date().toISOString() })
      .eq("id", order.id).in("feed_status", ["pending", "failed"]).select("id").maybeSingle();
    if (claimError) throw claimError;
    if (!claimedOrder) throw new Error("Ordem #" + order.order_number + " não está disponível para retomada.");
    orderClaimed = true;
  } else {
    await checkVideo(mediaUrl);
    const { data: attempt, error: insertError } = await supabase.from("publication_attempts").insert({
      order_id: order.id, destination: "feed", status: "processing",
      idempotency_key: "feed:" + order.id, started_at: new Date().toISOString(),
    }).select("id").single();
    if (insertError) throw insertError;
    attemptId = String(attempt.id);
    const { data: claimedOrder, error: claimError } = await supabase.from("publication_orders")
      .update({ feed_status: "publishing", last_error: null, updated_at: new Date().toISOString() })
      .eq("id", order.id).eq("feed_status", "pending").select("id").maybeSingle();
    if (claimError) throw claimError;
    if (!claimedOrder) throw new Error("Ordem #" + order.order_number + " não está mais pendente; execução interrompida para evitar duplicidade.");
    orderClaimed = true;
  }

  try {
    if (!containerId) {
      const container = await graphPost(ig.instagram_user_id + "/media", ig.access_token, {
        media_type: "REELS", video_url: mediaUrl, caption: String(order.caption || "").slice(0, 2200), share_to_feed: "true",
      });
      containerId = String(container.id || "");
      if (!containerId) throw new Error("Meta não retornou o ID do contêiner.");
      const { error: containerSaveError } = await supabase.from("publication_attempts")
        .update({ container_id: containerId, updated_at: new Date().toISOString() }).eq("id", attemptId);
      if (containerSaveError) throw containerSaveError;
    }

    // A Meta pode levar mais de um minuto. Em vez de transformar demora em falha,
    // preservamos o mesmo contêiner para a próxima execução, sem criar outra mídia.
    let ready = false, state = "";
    for (let i = 0; i < 18; i++) {
      const status = await graphGet(containerId, ig.access_token, { fields: "status_code,status" });
      state = String(status.status_code || "");
      if (state === "FINISHED") { ready = true; break; }
      if (state === "ERROR" || state === "EXPIRED") {
        throw new Error("Meta não processou o vídeo: " + String(status.status || state));
      }
      await pause(5000);
    }
    if (!ready) {
      keepResumable = true;
      const message = "Meta ainda processando o vídeo. Estado: " + (state || "desconhecido") +
        ". O mesmo contêiner será retomado na próxima execução; nenhuma nova mídia foi criada.";
      await supabase.from("publication_attempts").update({
        status: "failed", error_message: message, completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq("id", attemptId);
      await supabase.from("publication_orders").update({
        feed_status: "pending", last_error: message, updated_at: new Date().toISOString(),
      }).eq("id", order.id).eq("feed_status", "publishing");
      throw new Error(message);
    }

    // Grava o bloqueio ANTES de chamar media_publish. Se houver timeout na rede,
    // a próxima execução não repetirá uma publicação cujo resultado seja incerto.
    publishRequestStarted = true;
    const { error: markerError } = await supabase.from("publication_attempts").update({
      error_message: "PUBLISH_REQUEST_STARTED", updated_at: new Date().toISOString(),
    }).eq("id", attemptId);
    if (markerError) throw markerError;

    const response = await graphPost(ig.instagram_user_id + "/media_publish", ig.access_token, { creation_id: containerId });
    const mediaId = String(response.id || "");
    if (!mediaId) throw new Error("Meta não retornou o ID da publicação.");
    const { error: mediaSaveError } = await supabase.from("publication_attempts")
      .update({ media_id: mediaId, updated_at: new Date().toISOString() }).eq("id", attemptId);
    if (mediaSaveError) throw mediaSaveError;

    const verified = await graphGet(mediaId, ig.access_token, { fields: "id,media_type,permalink,timestamp" });
    if (!verified.id) throw new Error("A consulta de confirmação da Meta não retornou a mídia.");

    const now = new Date().toISOString();
    const { error: orderError } = await supabase.from("publication_orders").update({
      feed_status: "published", download_status: "downloaded", feed_media_id: mediaId,
      feed_published_at: now, last_error: null, updated_at: now,
    }).eq("id", order.id).eq("feed_status", "publishing");
    if (orderError) throw orderError;
    const { error: attemptUpdateError } = await supabase.from("publication_attempts").update({
      status: "published", media_id: mediaId, completed_at: now, updated_at: now, error_message: null,
    }).eq("id", attemptId);
    if (attemptUpdateError) throw attemptUpdateError;
    return { order_number: order.order_number, status: "published", media_id: mediaId, permalink: verified.permalink || null };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Erro na publicação.";
    if (keepResumable) {
      // O status volta a pendente, mas o registro da tentativa e seu container_id
      // continuam preservados para retomada idempotente.
    } else if (publishRequestStarted) {
      await supabase.from("publication_orders").update({
        feed_status: "publishing", last_error: "Confirmação pendente; não repetir: " + message,
        updated_at: new Date().toISOString(),
      }).eq("id", order.id).neq("feed_status", "published");
      await supabase.from("publication_attempts").update({
        container_id: containerId,
        error_message: "Resultado incerto; bloqueado para evitar duplicidade: " + message,
        updated_at: new Date().toISOString(),
      }).eq("id", attemptId);
    } else {
      if (orderClaimed) {
        await supabase.from("publication_orders").update({
          feed_status: "failed", last_error: message, updated_at: new Date().toISOString(),
        }).eq("id", order.id).eq("feed_status", "publishing");
      }
      await supabase.from("publication_attempts").update({
        status: "failed", container_id: containerId, error_message: message,
        completed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("id", attemptId);
    }
    throw e;
  }
}
Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply({ error: "Método não permitido." }, 405);
  const supabase = db();
  try {
    const token = req.headers.get("x-automation-token") || "";
    const suppliedHash = token ? await hash(token) : "";
    const { data: config, error: configError } = await supabase.from("publication_automation_config")
      .select("enabled,schedule_times,token_hash,last_slot_key").eq("id", 1).maybeSingle();
    if (configError || !config || suppliedHash !== config.token_hash) return reply({ error: "Não autorizado." }, 401);

    let body: any = {}; try { body = await req.json(); } catch { body = {}; }
    const mode = String(body.mode || "scheduled");
    if (!["preview", "run", "scheduled"].includes(mode)) return reply({ error: "Modo inválido." }, 400);
    let scheduledSlotKey: string | null = null;
    if (mode === "scheduled") {
      if (!config.enabled) return reply({ ok: true, skipped: "automation_disabled" });
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
      const hh = parts.find((p) => p.type === "hour")?.value || "00";
      const mm = parts.find((p) => p.type === "minute")?.value || "00";
      const slot = hh + ":" + mm;
      if (!Array.isArray(config.schedule_times) || !config.schedule_times.includes(slot)) return reply({ ok: true, skipped: "outside_scheduled_times", current_time: slot });
      scheduledSlotKey = dateKey(new Date()) + ":" + slot;
      if (config.last_slot_key === scheduledSlotKey) return reply({ ok: true, skipped: "slot_already_processed" });
    }
    if (mode === "run" && !config.enabled && body.allow_manual !== true) return reply({ error: "Robô desativado." }, 409);

    await syncFactoryOrders(supabase);
    const ig = await connection(supabase);
    const state = await targetState(supabase);
    const eligible = state.orders.filter((o: any) => o.source_status === "approved" && o.download_status === "not_downloaded" && o.feed_status === "pending");
    if (mode === "preview") {
      const next = eligible[0] || null;
      const media = next ? await checkVideo(next.video_url) : null;
      return reply({
        ok: true, account: ig.username, publish_permission: ig.canPublish,
        target: state.target, carry_in: state.carry_in, completed: state.completed, remaining: state.remaining,
        eligible_orders: eligible.length,
        next_order: next ? { order_number: next.order_number, has_caption: Boolean(next.caption), media_check: media } : null,
        ready_to_publish: Boolean(ig.canPublish && next && state.remaining > 0),
        note: "Prévia sem publicar conteúdo.",
      });
    }
    if (!ig.canPublish) return reply({ error: "Reconecte o Instagram e conceda instagram_content_publish.", publish_permission: false }, 409);

    const lock = crypto.randomUUID();
    if (!await lease(supabase, lock)) return reply({ ok: true, skipped: "another_run_is_active" }, 409);
    let result: any = null;
    try {
      if (scheduledSlotKey) {
        const { data: currentConfig, error: currentConfigError } = await supabase.from("publication_automation_config")
          .select("last_slot_key").eq("id", 1).eq("lease_token", lock).single();
        if (currentConfigError) throw currentConfigError;
        if (currentConfig.last_slot_key === scheduledSlotKey) {
          result = { ok: true, skipped: "slot_already_processed" };
          return reply(result);
        }
        const { error: slotError } = await supabase.from("publication_automation_config")
          .update({ last_slot_key: scheduledSlotKey, updated_at: new Date().toISOString() })
          .eq("id", 1).eq("lease_token", lock);
        if (slotError) throw slotError;
      }
      const published: any[] = [];
      let stopped: string | null = null;
      // Uma publicação por execução: evita que a função exceda o limite de tempo
      // enquanto a Meta processa vários vídeos em sequência. O botão manual
      // chama novamente até completar a meta; o cron usa os slots 10:00/10:05/10:10.
      const runLimit = body.allow_manual === true ? 1 : Math.min(state.remaining, 1);
      for (let i = 0; i < runLimit; i++) {
        const order = eligible[i];
        if (!order) { stopped = "sem_ordens_elegiveis"; break; }
        try { published.push(await publishOne(supabase, order, ig)); }
        catch (e) { stopped = e instanceof Error ? e.message : "falha"; break; }
      }
      const finalState = await targetState(supabase);
      result = {
        ok: true, account: ig.username, target: finalState.target, carry_in: finalState.carry_in,
        completed: finalState.completed, remaining: finalState.remaining, published_this_run: published, stopped_reason: stopped,
      };
      return reply(result);
    } finally {
      await release(supabase, lock, result);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Erro inesperado.";
    return reply({ error: message }, 500);
  }
});