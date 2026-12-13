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
  const response = await fetch(FACTORY_API + "/api/videos?status=approved&limit=all", {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(110000),
  });
  if (!response.ok) throw new Error("Fábrica respondeu HTTP " + response.status);
  const body = await response.json();
  if (!Array.isArray(body.videos)) throw new Error("Resposta da fábrica sem a lista de vídeos aprovados.");
  return body.videos
    .filter((row: any) => row.status === "approved" && row.id !== null && row.id !== undefined)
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

    if (factoryOrders.length) {
      const rows = factoryOrders.map((row: any) => {
        const item: Record<string, unknown> = {
          source_order_id: String(row.id),
          order_number: Number(row.id),
          caption: String(row.caption_final || ""),
          video_url: row.has_final ? FACTORY_API + "/api/media/" + encodeURIComponent(String(row.id)) + "/final" : null,
          source_status: "approved",
          source_created_at: row.created_at || null,
          updated_at: new Date().toISOString(),
          metadata: {
            handle: row.handle || null,
            has_final: Boolean(row.has_final),
            source_downloaded_at: row.t_user_downloaded || null,
            source_duration: row.final_duration ?? row.duration_src ?? null,
          },
        };
        // A Fábrica só registra o download manual. Não sobrescreva um download
        // já confirmado pela Meta.IA quando a origem ainda não tiver esse carimbo.
        if (row.t_user_downloaded) item.download_status = "downloaded";
        return item;
      });
      const { error: upsertError } = await supabase.from("publication_orders")
        .upsert(rows, { onConflict: "source_order_id" });
      if (upsertError) throw upsertError;
    }

    const { data: orders, error: ordersError } = await supabase
      .from("publication_orders")
      .select("id,source_order_id,order_number,source_status,download_status,feed_status,feed_published_at,metadata")
      .eq("source_status", "approved")
      .order("order_number", { ascending: true, nullsFirst: false })
      .limit(2000);
    if (ordersError) throw ordersError;

    const approved = orders || [];
    const pendingDownload = approved.filter((row: any) =>
      row.download_status === "not_downloaded" && row.metadata?.has_final === true
    ).length;
    const downloaded = approved.filter((row: any) => row.download_status === "downloaded").length;
    const published = approved.filter((row: any) => row.feed_status === "published").length;
    const failed = approved.filter((row: any) => row.feed_status === "failed").length;
    const availableForPublication = approved.filter((row: any) => row.feed_status !== "published").length;

    const { error: stockUpsertError } = await supabase.from("publication_stock_history").upsert({
      snapshot_date: today,
      pending_download: pendingDownload,
      approved_total: approved.length,
      downloaded_total: downloaded,
      checked_at: new Date().toISOString(),
    }, { onConflict: "snapshot_date" });
    if (stockUpsertError) throw stockUpsertError;

    const completedToday = approved.filter((row: any) =>
      row.feed_status === "published" && row.feed_published_at &&
      localDate(new Date(row.feed_published_at)) === today
    ).length;

    const { data: todayTarget, error: todayError } = await supabase
      .from("publication_daily_targets").select("*").eq("target_date", today).maybeSingle();
    if (todayError) throw todayError;
    let carryIn = Number(todayTarget?.carry_in || 0);
    if (!todayTarget) {
      const { data: previous, error: previousError } = await supabase
        .from("publication_daily_targets").select("carry_out")
        .lt("target_date", today).order("target_date", { ascending: false }).limit(1).maybeSingle();
      if (previousError) throw previousError;
      carryIn = Number(previous?.carry_out || 0);
    }
    const baseTarget = Number(todayTarget?.base_target ?? 3);
    const targetTotal = Number(todayTarget?.target_total ?? (baseTarget + carryIn));
    const remainingToday = Math.max(0, targetTotal - completedToday);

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
      source_order_count: approved.length,
      source_updated_at: new Date().toISOString(),
      no_orders: availableForPublication === 0,
      available_for_publication: availableForPublication,
      pending_feed: approved.filter((row: any) => row.feed_status === "pending").length,
      pending_download: pendingDownload,
      downloaded,
      published_total: published,
      failed,
      target_base: baseTarget,
      carry_in: carryIn,
      target_total: targetTotal,
      completed_today: completedToday,
      remaining_today: remainingToday,
      low_stock: availableForPublication > 0 && availableForPublication <= 3,
      queue: approved.slice(0, 30).map((row: any) => ({
        order_number: row.order_number,
        download_status: row.download_status,
        feed_status: row.feed_status,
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
