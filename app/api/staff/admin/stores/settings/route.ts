import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { loadPerformanceSettings, savePerformanceSettings } from "@/lib/performance-settings";

// Settings → Stores: one store's own settings (or "*" = every store's usual hours and holidays).
// PUT { store, notOpened?, target?, hours?: { open, close } | null, holidays?: string[] }
// Only the fields sent are changed; every other store stays as it is.

const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function PUT(request: Request) {
  const auth = await requireStaff("admin");
  if (auth.response) return auth.response;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const raw = String(body.store ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return bad("Store missing.");
  const all = raw === "*";
  const store = all ? "*" : raw.toUpperCase();

  const current = await loadPerformanceSettings(true);
  const change: Partial<typeof current> = {};

  if (!all && body.notOpened !== undefined) {
    const rest = current.excludedStores.filter((s) => s.toUpperCase() !== store);
    change.excludedStores = body.notOpened ? [...rest, store] : rest;
  }

  if (!all && body.target !== undefined) {
    const t = body.target === "" || body.target === null ? null : Number(String(body.target).replace(/[^\d.]/g, ""));
    if (t !== null && (!Number.isFinite(t) || t < 0 || t > 1e10)) return bad("Check the monthly target.");
    const targets = { ...current.storeTargets };
    for (const k of Object.keys(targets)) if (k.toUpperCase() === store) delete targets[k];
    if (t) targets[store] = Math.round(t);
    change.storeTargets = targets;
  }

  if (body.hours !== undefined) {
    const h = body.hours as { open?: string; close?: string } | null;
    const open = String(h?.open ?? "").trim();
    const close = String(h?.close ?? "").trim();
    const hours = { ...current.storeHours };
    if (!open && !close) {
      if (all) return bad("Give the usual opening and closing time.");
      delete hours[store];
    } else {
      if (!TIME.test(open) || !TIME.test(close)) return bad("Check the opening and closing time.");
      hours[store] = { open: open.padStart(5, "0"), close: close.padStart(5, "0") };
    }
    change.storeHours = hours;
  }

  if (body.holidays !== undefined) {
    const days = (Array.isArray(body.holidays) ? body.holidays : []).map((d) => String(d).trim()).filter(Boolean);
    for (const d of days) if (!DAY.test(d)) return bad(`“${d}” is not a date.`);
    // Holidays of every store are plain dates; one store's are "STORE:date".
    const own = (d: string) => (all ? !d.includes(":") : d.toUpperCase().startsWith(`${store}:`));
    const others = current.specialDays.filter((d) => !own(d));
    const mine = [...new Set(days)].map((d) => (all ? d : `${store}:${d}`));
    change.specialDays = [...others, ...mine].sort();
  }

  if (!Object.keys(change).length) return bad("Nothing to save.");
  const before = Object.fromEntries(Object.keys(change).map((k) => [k, current[k as keyof typeof current]]));
  await savePerformanceSettings(change);
  await logAudit(auth.staff, "sales_settings", `store ${all ? "all stores" : store}`, before, change);
  return NextResponse.json({ ok: true });
}
