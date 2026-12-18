import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const FRONTEND = "https://metas-universo-ia.vercel.app";
const PREVIEW_ORIGIN = /^https:\/\/metas-universo-[a-z0-9-]+-herrisons-projects\.vercel\.app$/;
const FACTORY_API = "https://universo-fabricaa.onrender.com";
const cors = {
  "Access-Control-Allow-Origin": FRONTEND,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const json = (data: unknown, status = 200, origin = FRONTEND) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, "Access-Control-Allow-Origin": PREVIEW_ORIGIN.test(origin) ? origin : FRONTEND, "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const db = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

function localDate(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

async function readFactoryOrders() {
  const response = await fetch(FACTORY_API + "/api/videos?limit=all", {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(110000),
  });
  if (!response.ok) throw new Error("Fábrica respondeu HTTP " + response.status);
  const body = await response.json();
  if (!Array.isArray(body.videos)) throw new Error("Resposta da fábrica sem a lista de ordens.");
  return body.videos
    .filter((row: any) => row.id !== null && row.id !== undefined)
    .sort((a: any, b: any) => Number(a.id) - Number(b.id));
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || FRONTEND;
  if (req.method === "OPTIONS") return new Response("ok", {
    headers: { ...cors, "Access-Control-Allow-Origin": PREVIEW_ORIGIN.test(origin) ? origin : FRONTEND },
  });
  if (req.method !== "GET") return json({ error: "Método não permitido." }, 405, origin);

  try {
    const supabase = db();
    const today = localDate(new Date());
    const factoryOrders = await readFactoryOrders();

    {
      const { data: existingRows, error: existingRowsError } = await supabase
        .from("publication_orders")
        .select("source_order_id,source_status,download_status,feed_status,feed_published_at,metadata,video_url,caption,source_created_at")
        .limit(2000);
      if (existingRowsError) throw existingRowsError;
      const existingById = new Map((existingRows || []).map((item: any) => [String(item.source_order_id), item]));
      const factoryIds = new Set<string>();
      const rows: any[] = [];
      for (const row of factoryOrders) {
        const id = String(row.id);
        factoryIds.add(id);
        const prior: any = existingById.get(id) || {};
        const legacyDeleted = row.status === "rejected" && /Excluída manualmente/i.test(String(row.error || ""));
        const deleted = row.status === "deleted" || legacyDeleted;
        const isPublished = row.status === "published";
        const isApproved = row.status === "approved" || isPublished;
        if (!deleted && !isApproved && !prior.source_order_id) continue;
        const terminalAt = row.t_deleted || row.t_published || row.t_rejected || row.created_at || new Date().toISOString();
        const sourceStatus = deleted ? "deleted" : isApproved ? "approved" : "rejected";
        rows.push({
          source_order_id: id,
          order_number: Number(row.id),
          caption: String(row.caption_final || row.caption_src || prior.caption || ""),
          video_url: row.has_final ? FACTORY_API + "/api/media/" + encodeURIComponent(id) + "/final" : prior.video_url || null,
          source_status: sourceStatus,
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
            handle: row.handle || null,
            has_final: Boolean(row.has_final),
            source_downloaded_at: row.t_user_downloaded || (deleted ? terminalAt : null),
            source_duration: row.final_duration ?? row.duration_src ?? null,
            excluded: deleted,
            source_status: row.status,
            source_deleted_at: deleted ? terminalAt : null,
          },
        });
      }
      // OPs que existiam no Meta.IA mas já não existem na Fábrica foram apagadas
      // pela versão antiga do endpoint. Encerramos como baixadas/publicadas.
      for (const prior of existingRows || []) {
        const id = String(prior.source_order_id);
        if (prior.source_status !== "approved" || factoryIds.has(id)) continue;
        const at = prior.feed_published_at || prior.updated_at || new Date().toISOString();
        rows.push({
          source_order_id: id,
          order_number: Number(id) || null,
          source_status: "deleted",
          download_status: "downloaded",
          feed_status: "published",
          feed_published_at: at,
          updated_at: new Date().toISOString(),
          metadata: { ...(prior.metadata || {}), excluded: true, source_status: "missing_from_factory", source_deleted_at: at },
        });
      }
      if (rows.length) {
        const { error: upsertError } = await supabase.from("publication_orders")
          .upsert(rows, { onConflict: "source_order_id" });
        if (upsertError) throw upsertError;
      }
    }

    const { data: orders, error: ordersError } = await supabase
      .from("publication_orders")
      .select("id,source_order_id,order_number,source_status,download_status,feed_status,feed_published_at,imported_at,metadata")
      .in("source_status", ["approved", "deleted"])
      .order("order_number", { ascending: true, nullsFirst: false })
      .limit(2000);
    if (ordersError) throw ordersError;

    const approved = orders || [];
    const activeOrders = approved.filter((row: any) => row.source_status === "approved");
    const pendingDownload = activeOrders.filter((row: any) =>
      row.download_status === "not_downloaded" && row.metadata?.has_final === true
    ).length;
    const downloaded = activeOrders.filter((row: any) => row.download_status === "downloaded").length;
    const published = activeOrders.filter((row: any) => row.feed_status === "published").length;
    const failed = activeOrders.filter((row: any) => row.feed_status === "failed").length;
    const availableForPublication = activeOrders.filter((row: any) => row.feed_status !== "published").length;

    const { error: stockUpsertError } = await supabase.from("publication_stock_history").upsert({
      snapshot_date: today,
      pending_download: pendingDownload,
      approved_total: activeOrders.length,
      downloaded_total: downloaded,
      checked_at: new Date().toISOString(),
    }, { onConflict: "snapshot_date" });
    if (stockUpsertError) throw stockUpsertError;

    // Recalcula o saldo desde a primeira importação de ordens. Assim, dias
    // sem publicações acumulam a meta de 3 e não reiniciam a cota no dia seguinte.
    // Só contam publicações confirmadas pelo Instagram (feed_status=published).
    const firstImported = activeOrders
      .map((row: any) => row.imported_at ? localDate(new Date(row.imported_at)) : null)
      .filter((value: string | null): value is string => Boolean(value))
      .sort()[0] || today;
    const publishedByDate = new Map<string, number>();
    for (const row of activeOrders as any[]) {
      if (row.feed_status !== "published" || !row.feed_published_at) continue;
      const key = localDate(new Date(row.feed_published_at));
      publishedByDate.set(key, (publishedByDate.get(key) || 0) + 1);
    }
    const addDay = (key: string) => {
      const date = new Date(key + "T12:00:00Z");
      date.setUTCDate(date.getUTCDate() + 1);
      return date.toISOString().slice(0, 10);
    };
    const { data: todayTargetRow, error: todayTargetError } = await supabase
      .from("publication_daily_targets").select("target_override").eq("target_date", today).maybeSingle();
    if (todayTargetError) throw todayTargetError;
    const targetOverride = todayTargetRow?.target_override == null ? null : Number(todayTargetRow.target_override);
    const dailyTargets: any[] = [];
    let carry = 0;
    let baseTarget = 3;
    let targetTotal = 3;
    let completedToday = 0;
    let carryIn = 0;
    for (let day = firstImported; day <= addDay(today); day = addDay(day)) {
      const completed = publishedByDate.get(day) || 0;
      const dailyCarryIn = day === today && targetOverride !== null ? Math.max(0, targetOverride - 3) : carry;
      const target = 3 + dailyCarryIn;
      const carryOut = Math.max(0, target - completed);
      dailyTargets.push({
        target_date: day,
        base_target: 3,
        carry_in: dailyCarryIn,
        target_total: target,
        completed_count: completed,
        carry_out: carryOut,
        target_override: day === today ? targetOverride : null,
        updated_at: new Date().toISOString(),
      });
      if (day === today) {
        baseTarget = 3;
        carryIn = dailyCarryIn;
        targetTotal = target;
        completedToday = completed;
      }
      carry = carryOut;
    }
    if (!dailyTargets.length) {
      dailyTargets.push({
        target_date: today, base_target: 3, carry_in: 0,
        target_total: 3, completed_count: 0, carry_out: 3,
        updated_at: new Date().toISOString(),
      });
      baseTarget = 3; carryIn = 0; targetTotal = 3; completedToday = 0;
    }
    const { error: targetsError } = await supabase.from("publication_daily_targets")
      .upsert(dailyTargets, { onConflict: "target_date" });
    if (targetsError) throw targetsError;
    const remainingToday = Math.max(0, targetTotal - completedToday);
    // Previsão de cobertura: considera a meta pendente de hoje, o saldo levado para amanhã e depois a meta-base de 3/dia.
    let stockLeft = availableForPublication;
    let stockDays = 0;
    while (stockLeft > 0 && stockDays < 3660) {
      const dailyQuota = stockDays === 0 ? Math.max(3, remainingToday) : stockDays === 1 ? 3 + remainingToday : 3;
      stockLeft -= dailyQuota;
      stockDays++;
    }
    const stockEndDate = stockDays > 0 ? (() => { const date = new Date(today + "T12:00:00Z"); date.setUTCDate(date.getUTCDate() + stockDays - 1); return date.toISOString().slice(0, 10); })() : null;

    const { data: history, error: historyError } = await supabase
      .from("publication_stock_history").select("snapshot_date,pending_download,approved_total,downloaded_total")
      .order("snapshot_date", { ascending: false }).limit(14);
    if (historyError) throw historyError;

    const { data: instagramConnection, error: instagramConnectionError } = await supabase
      .from("instagram_connections").select("username,scopes")
      .order("updated_at", { ascending: false }).limit(1).maybeSingle();
    if (instagramConnectionError) throw instagramConnectionError;
    const grantedScopes = Array.isArray(instagramConnection?.scopes) ? instagramConnection.scopes : [];
    const publishPermission = grantedScopes.includes("instagram_content_publish");

    return json({
      source_connected: true,
      instagram_connected: Boolean(instagramConnection),
      instagram_username: instagramConnection?.username || null,
      publish_permission: publishPermission,
      source_order_count: activeOrders.length,
      source_updated_at: new Date().toISOString(),
      no_orders: availableForPublication === 0,
      available_for_publication: availableForPublication,
      daily_base_target: 3,
      stock_days: stockDays,
      stock_end_date: stockEndDate,
      pending_feed: activeOrders.filter((row: any) => row.feed_status === "pending").length,
      pending_download: pendingDownload,
      downloaded,
      published_total: published,
      failed,
      target_base: baseTarget,
      carry_in: carryIn,
      target_total: targetTotal,
      tomorrow_target: 3 + Math.max(0, targetTotal - completedToday),
      completed_today: completedToday,
      remaining_today: remainingToday,
      // Indicadores refletem somente publicações realmente confirmadas pelo Instagram.
      display_reset_today: false,
      display_completed_today: completedToday,
      display_remaining_today: remainingToday,
      low_stock: availableForPublication > 0 && availableForPublication <= 3,
      queue: activeOrders.map((row: any) => ({
        order_number: row.order_number,
        source_status: row.source_status,
        download_status: row.download_status,
        feed_status: row.feed_status,
      })),
      orders_table: approved.map((row: any) => ({
        order_number: row.order_number,
        source_status: row.source_status,
        download_status: row.download_status,
        feed_status: row.feed_status,
        excluded: row.source_status === "deleted" || row.metadata?.excluded === true,
      })),
      stock_history: (history || []).reverse().map((row: any) => ({
        label: String(row.snapshot_date).slice(5),
        count: Number(row.pending_download || 0),
      })),
    }, 200, origin);
  } catch (error) {
    console.error("orders-dashboard error:", error);
    return json({ error: error instanceof Error ? error.message : "Erro inesperado." }, 502, origin);
  }
});
