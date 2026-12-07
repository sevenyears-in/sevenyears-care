// Background timer started once when the server starts (instrumentation.ts). Server only.
// Every minute between 11:30 and 11:59 pm (India time):
//   1. reads stock per store from Zoho POS (once a night), then
//   2. copies earlier months (lib/sales-backfill.ts).
// Each job makes sure it runs once at a time and stays inside the Zoho request limits.

import { inNightWindow, loadBackfill, runNightBackfill } from "@/lib/sales-backfill";
import { isStockReading, loadStockState, readStockFromZoho } from "@/lib/stock";
import { zohoCallsToday } from "@/lib/zoho";
import { todayISO } from "@/lib/helpers";

const g = globalThis as unknown as { __syNightJobs?: boolean; __syNightBusy?: boolean; __syKickAt?: number };

/** One check (safe to call often). */
export async function nightTick(): Promise<string> {
  if (!inNightWindow()) return "outside 11:30–11:59 pm";
  if (g.__syNightBusy || isStockReading()) return "already running";
  g.__syNightBusy = true;
  try {
    const stock = await loadStockState();
    let stockNote = "";
    if (!stock.lastAt || todayISO(new Date(stock.lastAt)) !== todayISO()) {
      const settings = await loadBackfill();
      const room = settings.dailyQuota - (await zohoCallsToday()) - 250;
      if (room > 50) stockNote = `stock: ${await readStockFromZoho(Math.min(1200, Math.floor(room / 2)))}; `;
    }
    return stockNote + `earlier months: ${await runNightBackfill()}`;
  } finally {
    g.__syNightBusy = false;
  }
}

/** Daytime jobs every minute: sales update alerts (at the alert times) and end-of-day reports (after closing). */
async function dayTick() {
  // Store opening / closing first, so slower jobs (Zoho, photos) never hold it up.
  const { openCloseTick } = await import("@/lib/store-open-close");
  const oc = await openCloseTick().catch((e) => `open/close error: ${e instanceof Error ? e.message : e}`);
  if (!/nothing due|already running|no store devices/.test(oc)) console.log("Store open/close:", oc);
  // A store left out as "not opened yet" that has started billing is opened (checked every 15 minutes).
  if (new Date().getMinutes() % 15 === 0) {
    const { openStoresThatBill } = await import("@/lib/performance-settings");
    await openStoresThatBill().catch((e) => console.error("Opening stores that bill failed:", e));
  }
  const { alertTick } = await import("@/lib/sales-alerts");
  const { eodTick } = await import("@/lib/eod-report");
  const a = await alertTick().catch((e) => `alerts error: ${e instanceof Error ? e.message : e}`);
  if (!/alerts off|no slot due|already/.test(a)) console.log("Sales alerts:", a);
  const { stockAlertTick } = await import("@/lib/stock-alerts");
  const st = await stockAlertTick().catch((e) => `stock alert error: ${e instanceof Error ? e.message : e}`);
  if (!/off|no slot due|already/.test(st)) console.log("Stock alert:", st);
  // CCTV photos: keep the ones at opening / closing punches, delete the rest after a few days (hourly).
  const { cctvCleanupTick } = await import("@/lib/cctv");
  const { punchMoments } = await import("@/lib/store-open-close");
  const cam = await cctvCleanupTick(async (store, day) => {
    const m = (await punchMoments(store, [day])).get(day);
    return [m?.open, m?.close].filter((x): x is number => typeof x === "number");
  }).catch((e) => `cctv clean-up error: ${e instanceof Error ? e.message : e}`);
  if (cam) console.log(cam);
  // Local vision engine: old event photos (events themselves are kept).
  const { visionCleanupTick } = await import("@/lib/vision");
  const vc = await visionCleanupTick().catch((e) => `vision clean-up error: ${e instanceof Error ? e.message : e}`);
  if (vc) console.log(vc);
  // AI photo check of the doorway photos, and the daily e-mail about the people to watch (paid AI: off unless CAMERA_AI_PAID=1).
  const ai = await import("@/lib/camera-ai");
  const aiRes = await ai.cameraAiTick().catch((e) => `camera AI error: ${e instanceof Error ? e.message : e}`);
  const sv = await import("@/lib/server-vision");
  const svRes = await sv.serverVisionTick().catch((e) => `free photo check error: ${e instanceof Error ? e.message : e}`);
  if (svRes) console.log("Camera photos:", svRes);
  if (aiRes) console.log("Camera AI:", aiRes);
  const rep = await ai.watchReportTick().catch((e) => `watch report error: ${e instanceof Error ? e.message : e}`);
  if (rep) console.log("Watch report:", rep);
  // Automatic reminders / warnings / PIP (once a day, after 11 am).
  const { disciplineTick } = await import("@/lib/discipline");
  const dis = await disciplineTick().catch((e) => `automatic letters error: ${e instanceof Error ? e.message : e}`);
  if (!/^(not yet|already)$/.test(dis)) console.log("Automatic letters:", dis);
  const { applyDueStores } = await import("@/lib/assignments");
  const moved = await applyDueStores().catch(() => 0);
  if (moved) console.log("Transfers applied:", moved);
  const r = await eodTick().catch((e) => `end-of-day error: ${e instanceof Error ? e.message : e}`);
  if (!/off|nothing due|already running/.test(r)) console.log("End-of-day reports:", r);
}

export function startNightJobs() {
  if (g.__syNightJobs) return;
  g.__syNightJobs = true;
  const tick = () => {
    void dayTick().catch((e) => console.error("Day jobs error:", e));
    if (!inNightWindow()) return;
    nightTick()
      .then((r) => {
        if (!/already running|nothing to copy/.test(r)) console.log("Night jobs:", r);
      })
      .catch((e) => console.error("Night jobs error:", e));
  };
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
}

/**
 * Backup for the every-minute timer. Called by requests that keep coming in (punch sync from the office
 * PC, camera events, staff with the app open, the scheduled job): starts the timer if it isn't running,
 * and runs the store opening / closing check now if it hasn't finished in the last 2 minutes. At most
 * once a minute; never slows the request (runs in the background).
 */
export function kickDayJobs() {
  try {
    startNightJobs();
    if (g.__syKickAt && Date.now() - g.__syKickAt < 60_000) return;
    g.__syKickAt = Date.now();
    void import("@/lib/store-open-close")
      .then(async (m) => {
        if (!m.openCloseStale()) return;
        const oc = await m.openCloseTick();
        console.log("Store open/close (backup run):", oc);
      })
      .catch((e) => console.error("Store open/close backup run failed:", e));
  } catch {
    // never affects the request
  }
}
