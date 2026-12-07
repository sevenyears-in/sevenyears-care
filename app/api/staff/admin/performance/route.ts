import { NextResponse } from "next/server";
import { hashPassword, normaliseUserId, requireStaff, userIdProblem } from "@/lib/auth";
import { randomBytes } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/server";
import { zohoConfigured, zohoRead } from "@/lib/zoho";
import { setSalespersonOwner, setSalespersonOwnerFrom, staffIdFromSalesperson, syncSalesDayWithRetry, syncStatus } from "@/lib/sales-sync";
import { changedKeys, logAudit } from "@/lib/audit";
import type { StaffUser } from "@/lib/auth";
import { appendSyncLog } from "@/lib/sync-log";
import { reconcileDay } from "@/lib/reconcile";
import { loadIncentiveRules, loadPerformanceSettings, saveIncentiveRules, savePerformanceSettings } from "@/lib/performance-settings";
import { ALERT_AUDIENCES, type AlertAudience } from "@/lib/performance-rules";
import { GROUP_LABEL, groupList, isBuiltInGroup, isGroup, isMonth, isPtCode, type IncentiveGroup } from "@/lib/performance-rules";
import { ruleProblem, type IncentiveRule, type RuleKind } from "@/lib/incentive-rules";
import { todayISO } from "@/lib/helpers";
import { loadBackfill, saveBackfill } from "@/lib/sales-backfill";

// Sales targets & incentives settings (Super Admin and Admin).

type Body = Record<string, unknown>;
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
const money = (v: unknown) => {
  const x = Math.round(Number(String(v ?? "").replace(/[₹,\s]/g, "")));
  return Number.isFinite(x) && x >= 0 && x < 1e10 ? x : null;
};
const isDate = (v: unknown): v is string => typeof v === "string" && /^20\d\d-\d\d-\d\d$/.test(v);

// GET ?q=... → Zoho items matching a name or SKU (to add to Slow-moving / B2G1 lists)
export async function GET(request: Request) {
  const auth = await requireStaff("admin");
  if (auth.response) return auth.response;
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 80);
  if (q.length < 2) return NextResponse.json({ items: [] });
  if (!(await zohoConfigured())) return bad("Zoho POS is not connected.");
  try {
    const res = await zohoRead("items", { search_text: q, per_page: "25", filter_by: "Status.Active" });
    const items = (Array.isArray(res.items) ? (res.items as Body[]) : []).map((i) => ({
      item_id: String(i.item_id ?? ""),
      name: String(i.name ?? ""),
      sku: i.sku ? String(i.sku) : null,
      rate: Number(i.rate) || 0,
      category: String(i.category_name ?? ""),
    }));
    return NextResponse.json({ items });
  } catch (error) {
    return bad(error instanceof Error ? error.message : "Zoho search failed.", 502);
  }
}

// Actions that only read or copy data (not logged as setting changes).
const READ_ONLY = new Set(["stock_probe", "sync", "reconcile_day", "alert_test", "eod_regenerate", "stock_alert_test"]);
// Actions that change tables (targets, salaries, products …): the request is logged as the change.
const TABLE_ACTIONS = new Set(["backfill_settings", "targets", "salaries", "copy_targets", "store_target", "promo_add", "promo_remove", "link", "group", "add_former"]);

export async function POST(request: Request) {
  const auth = await requireStaff("admin");
  if (auth.response) return auth.response;
  const body = (await request.json().catch(() => ({}))) as Body;
  const action = String(body.action ?? "");
  if (READ_ONLY.has(action)) return handle(body, auth.staff);
  // Change history: settings and incentive rules before and after, or the request for table changes.
  const [sBefore, rBefore] = await Promise.all([loadPerformanceSettings(), loadIncentiveRules()]);
  const res = await handle(body, auth.staff);
  if (res.ok) {
    // Targets, groups, rules or links changed: dashboards are worked out again on the next visit.
    const { forgetMonthReport } = await import("@/lib/performance");
    forgetMonthReport();
    const [sAfter, rAfter] = await Promise.all([loadPerformanceSettings(), loadIncentiveRules()]);
    const s = changedKeys(sBefore as unknown as Body, sAfter as unknown as Body);
    // lastSyncAt / returnsError change on their own; not a setting change.
    for (const k of ["lastSyncAt", "returnsError"]) {
      delete (s.before as Body)[k];
      delete (s.after as Body)[k];
    }
    if (Object.keys(s.after).length) await logAudit(auth.staff, "sales_settings", action, s.before, s.after);
    if (JSON.stringify(rBefore) !== JSON.stringify(rAfter)) await logAudit(auth.staff, "incentive_rules", action, { rules: rBefore }, { rules: rAfter });
    if (TABLE_ACTIONS.has(action)) await logAudit(auth.staff, "sales_tables", action, null, body);
  }
  return res;
}

async function handle(body: Body, staff: StaffUser): Promise<Response> {
  const auth = { staff };
  const by = staff.userId;

  switch (body.action) {
    case "stock_probe": {
      // Super Admin: how Zoho returns stock per store (field names and a few numbers only; ~5 reads).
      if (auth.staff.role !== "super_admin") return bad("Only the Super Admin can do this.", 403);
      if (!(await zohoConfigured())) return bad("Zoho POS is not connected.");
      const keys = (o: unknown) => (o && typeof o === "object" ? Object.keys(o as object) : []);
      const out: Record<string, unknown> = {};
      try {
        const locs = await zohoRead("locations").catch((e) => ({ error: String(e) }) as Body);
        const locList = (Array.isArray((locs as Body).locations) ? ((locs as Body).locations as Body[]) : []).flatMap((l) => [l, ...((Array.isArray(l.child_locations) ? l.child_locations : []) as Body[])]);
        out.locations = locList.map((l) => ({ id: String(l.location_id ?? ""), name: String(l.location_name ?? ""), type: String(l.type ?? l.location_type ?? ""), parent: String(l.parent_location_id ?? "") }));
        out.locationsError = (locs as Body).error ?? null;
        const list = await zohoRead("items", { per_page: "3", filter_by: "Status.Active" });
        const items = (Array.isArray(list.items) ? list.items : []) as Body[];
        out.listKeys = keys(items[0]);
        out.listSample = items.map((i) => ({ id: String(i.item_id), stock_on_hand: i.stock_on_hand, available_stock: i.available_stock, actual_available_stock: i.actual_available_stock }));
        out.pageContext = list.page_context;
        const firstLoc = (out.locations as { id: string }[])[0]?.id;
        if (firstLoc) {
          const byLoc = await zohoRead("items", { per_page: "3", filter_by: "Status.Active", location_id: firstLoc }).catch((e) => ({ error: String(e) }) as Body);
          out.listByLocation = ((Array.isArray((byLoc as Body).items) ? (byLoc as Body).items : []) as Body[]).map((i) => ({ id: String(i.item_id), stock_on_hand: i.stock_on_hand, available_stock: i.available_stock }));
          out.listByLocationError = (byLoc as Body).error ?? null;
        }
        if (items.length) {
          const det = await zohoRead("itemdetails", { item_ids: items.map((i) => String(i.item_id)).join(",") }).catch((e) => ({ error: String(e) }) as Body);
          const d = ((Array.isArray((det as Body).items) ? (det as Body).items : []) as Body[])[0] ?? {};
          out.detailKeys = keys(d);
          out.detailLocations = ["locations", "warehouses", "branches"].map((k) => ({ key: k, entries: Array.isArray(d[k]) ? (d[k] as Body[]).map((x) => Object.fromEntries(Object.entries(x).filter(([kk]) => /name|id|stock/i.test(kk)))) : null }));
          out.detailError = (det as Body).error ?? null;
        }
      } catch (error) {
        out.error = error instanceof Error ? error.message : String(error);
      }
      return NextResponse.json(out);
    }

    case "settings": {
      const pct = Number(body.highDiscountPct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return bad("High discount must be between 0 and 100%.");
      // The duties rule is set on Shifts, targets & attendance; changed here only when sent.
      const duties = body.dutiesRequired === undefined ? undefined : Math.round(Number(body.dutiesRequired));
      if (duties !== undefined && (!Number.isFinite(duties) || duties < 1 || duties > 31)) return bad("Duties must be between 1 and 31.");
      // Store targets and "not opened yet" are set on Settings → Stores; changed here only when sent.
      let storeTargets: Record<string, number> | undefined;
      if (body.storeTargets !== undefined) {
        storeTargets = {};
        for (const [store, value] of Object.entries((body.storeTargets ?? {}) as Body)) {
          const v = money(value);
          if (v === null) return bad(`Check the target of ${store}.`);
          if (store.trim()) storeTargets[store.trim().toUpperCase()] = v;
        }
      }
      const excludedStores =
        body.excludedStores === undefined
          ? undefined
          : (Array.isArray(body.excludedStores) ? body.excludedStores : []).map((s) => String(s).trim().toUpperCase()).filter(Boolean);
      const sps = body.salesPerSalary === "" || body.salesPerSalary === undefined || body.salesPerSalary === null ? 0 : Number(body.salesPerSalary);
      if (!Number.isFinite(sps) || sps < 0 || sps > 1000) return bad("Check the sales for every ₹1 of salary.");
      const shifts = (Array.isArray(body.shifts) ? (body.shifts as Body[]) : [])
        .map((x) => ({ name: String(x.name ?? "").replace(/\s+/g, " ").trim().slice(0, 30), start: String(x.start ?? "").trim() }))
        .filter((x) => x.name && /^([01]?\d|2[0-3]):[0-5]\d$/.test(x.start))
        .slice(0, 6);
      if (Array.isArray(body.shifts) && !shifts.length) return bad("Give at least one shift with a name and a start time.");
      const grace = body.lateGraceMinutes === undefined ? undefined : Math.round(Number(body.lateGraceMinutes));
      if (grace !== undefined && (!Number.isFinite(grace) || grace < 0 || grace > 180)) return bad("Late minutes must be between 0 and 180.");
      await savePerformanceSettings({
        highDiscountPct: Math.round(pct * 100) / 100,
        ...(duties !== undefined ? { dutiesRequired: duties } : {}),
        ...(storeTargets ? { storeTargets } : {}),
        ...(excludedStores ? { excludedStores } : {}),
        salesPerSalary: Math.round(sps * 10) / 10,
        ...(shifts.length ? { shifts } : {}),
        ...(grace !== undefined ? { lateGraceMinutes: grace } : {}),
      });
      return NextResponse.json({ ok: true });
    }

    case "link": {
      const name = String(body.salesperson ?? "").replace(/\s+/g, " ").trim().toUpperCase();
      if (!name) return bad("Salesperson missing.");
      const userId = String(body.userId ?? "").trim();
      const current = await loadPerformanceSettings();
      const links = { ...current.salespersonLinks };
      if (userId) links[name] = userId;
      else delete links[name];
      await savePerformanceSettings({ salespersonLinks: links });
      // Bills already copied get the new owner straight away.
      await setSalespersonOwner(name, userId || staffIdFromSalesperson(name, {}));
      return NextResponse.json({ ok: true });
    }

    // A salesperson on old Zoho bills who is no longer with us: add them as an inactive staff
    // member (cannot log in). Their sales then count as known; activate them later if needed.
    case "add_former": {
      const salesperson = String(body.salesperson ?? "").replace(/\s+/g, " ").trim();
      const userId = normaliseUserId(body.userId);
      const idProblem = userIdProblem(userId);
      if (idProblem) return bad(`The code on these bills (${userId || "none"}) cannot be used as a User ID.`);
      const fullName = (salesperson.replace(/^\s*[\w.-]+\s*[-–:]\s*/, "").trim() || salesperson).toUpperCase().slice(0, 80);
      if (!fullName) return bad("Name missing.");
      const { data: existing } = await supabaseAdmin.from("staff_users").select("id, full_name, is_active").eq("user_id", userId).maybeSingle();
      if (existing) return bad(`User ID ${userId} already belongs to ${existing.full_name}${existing.is_active ? "" : " (inactive)"}.`);
      const store = String(body.store ?? "").trim().toUpperCase();
      const { error } = await supabaseAdmin.from("staff_users").insert({
        user_id: userId,
        full_name: fullName,
        // Random password nobody knows; the account is inactive, so it cannot log in anyway.
        password_hash: hashPassword(randomBytes(24).toString("base64url")),
        role: "csa",
        store_name: store || null,
        is_active: false,
        must_change_password: true,
      });
      if (error) {
        console.error("Add former staff error:", error);
        return NextResponse.json({ error: "Could not add the staff member." }, { status: 500 });
      }
      return NextResponse.json({ ok: true });
    }

    case "group_add": {
      const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      if (!name) return bad("Type the group name.");
      const current = await loadPerformanceSettings();
      if (groupList(current).some((g) => g.label.toLowerCase() === name.toLowerCase())) return bad("There is already a group with that name.");
      const key = `g_${Date.now().toString(36)}`;
      await savePerformanceSettings({ customGroups: [...current.customGroups, key], groupLabels: { ...current.groupLabels, [key]: name } });
      return NextResponse.json({ ok: true, key });
    }

    case "group_rename": {
      const key = String(body.key ?? "");
      const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      const current = await loadPerformanceSettings();
      if (!groupList(current).some((g) => g.key === key)) return bad("Group not found.");
      if (!name) return bad("Type the group name.");
      if (groupList(current).some((g) => g.key !== key && g.label.toLowerCase() === name.toLowerCase())) return bad("There is already a group with that name.");
      const labels = { ...current.groupLabels };
      if (isBuiltInGroup(key) && name === GROUP_LABEL[key]) delete labels[key];
      else labels[key] = name;
      await savePerformanceSettings({ groupLabels: labels });
      return NextResponse.json({ ok: true });
    }

    case "group_targets": {
      // Does this group get individual targets? (Store Manager does not.)
      const key = String(body.key ?? "");
      const current = await loadPerformanceSettings();
      if (!groupList(current).some((g) => g.key === key) || key === "none") return bad("Group not found.");
      // mode: "own" (own sales target) · "store" (measured on the store target) · "pool" (no target, store pool only).
      const mode = typeof body.mode === "string" ? body.mode : body.on ? "own" : "store";
      if (!["own", "store", "pool"].includes(mode)) return bad("Unknown choice.");
      const store = new Set(current.noTargetGroups);
      const pool = new Set(current.poolOnlyGroups);
      store.delete(key);
      pool.delete(key);
      if (mode === "store") store.add(key);
      if (mode === "pool") pool.add(key);
      await savePerformanceSettings({ noTargetGroups: [...store], poolOnlyGroups: [...pool] });
      return NextResponse.json({ ok: true });
    }

    case "backfill_settings": {
      // Night copy of earlier months from Zoho POS (11:30–11:59 pm).
      const fromMonth = String(body.fromMonth ?? "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(fromMonth)) return bad("Choose the first month to copy.");
      const quota = Math.round(Number(body.dailyQuota));
      if (!Number.isFinite(quota) || quota < 500 || quota > 1_000_000) return bad("Enter the Zoho daily request quota (for example 7500).");
      const current = await loadBackfill();
      await saveBackfill({
        on: Boolean(body.on),
        fromMonth,
        dailyQuota: quota,
        // "Copy again": forget which months were complete so they are checked again.
        ...(body.recheck ? { doneMonths: [], progress: null } : {}),
        ...(current.fromMonth !== fromMonth ? { progress: null } : {}),
      });
      return NextResponse.json({ ok: true });
    }

    case "business_day": {
      // Store hours, holidays / special days, lean-day rules, alert times and stock velocity.
      // Store hours and holidays are set on Settings → Stores; changed here only when sent.
      const hoursSent = body.storeHours !== undefined;
      const specialSent = body.specialDays !== undefined;
      const hours: Record<string, { open: string; close: string }> = {};
      const time = /^([01]?\d|2[0-3]):[0-5]\d$/;
      for (const [k, v] of Object.entries((body.storeHours ?? {}) as Record<string, Body>)) {
        const open = String(v?.open ?? "").trim();
        const close = String(v?.close ?? "").trim();
        if (!open && !close) continue;
        if (!time.test(open) || !time.test(close)) return bad(`Check the opening and closing time of ${k === "*" ? "all stores" : k}.`);
        hours[k === "*" ? "*" : k.toUpperCase()] = { open, close };
      }
      if (hoursSent && !hours["*"]) return bad("Give the usual opening and closing time.");
      const special = String(body.specialDays ?? "")
        .split(/[\s,]+/)
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);
      for (const d of special) if (!/^([A-Z][A-Z ]*:)?\d{4}-\d{2}-\d{2}$/.test(d)) return bad(`“${d}” is not a date (use 2026-11-14 or VATAKARA:2026-11-14).`);
      const pctIn = (v: unknown, lo: number, hi: number) => {
        const x = Number(v) / 100;
        return Number.isFinite(x) && x >= lo && x <= hi ? Math.round(x * 100) / 100 : null;
      };
      const lean = pctIn(body.leanBelowPct, 0.3, 1);
      const shortDay = pctIn(body.shortDayPct, 0, 0.6);
      if (lean === null || shortDay === null) return bad("Lean days: use 30–100%; short days: 0–60%.");
      // Sales update times are set on Settings → Alerts; changed here only when sent.
      const alertSent = body.alertTimes !== undefined;
      const alertTimes = String(body.alertTimes ?? "")
        .split(/[\s,]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (alertSent && (!alertTimes.length || alertTimes.some((t) => !time.test(t)) || alertTimes.length > 8)) return bad("Alert times: up to 8 times like 11:00, 14:00.");
      const velocity = Math.round(Number(body.velocityDays));
      const reorderTo = Math.round(Number(body.reorderToDays));
      if (!(velocity >= 7 && velocity <= 90) || !(reorderTo >= 7 && reorderTo <= 120)) return bad("Sales days 7–90; reorder up to 7–120 days of stock.");
      await savePerformanceSettings({
        ...(hoursSent ? { storeHours: hours } : {}),
        ...(specialSent ? { specialDays: [...new Set(special)].sort() } : {}),
        leanBelowPct: lean,
        shortDayPct: shortDay,
        ...(alertSent ? { alertTimes: [...new Set(alertTimes.map((t) => t.padStart(5, "0")))].sort() } : {}),
        velocityDays: velocity,
        reorderToDays: reorderTo,
      });
      return NextResponse.json({ ok: true });
    }

    case "alert_plan": {
      // Sales update alerts and end-of-day reports: on / off and who gets them.
      const pick = (v: unknown) => (Array.isArray(v) ? v.map(String).filter((x): x is AlertAudience => ALERT_AUDIENCES.some((a) => a.key === x)) : []);
      if (auth.staff.role !== "super_admin" && (body.alertsOn || body.eodOn || body.stockAlertOn)) {
        const cur = await loadPerformanceSettings();
        if ((Boolean(body.alertsOn) && !cur.alertsOn) || (Boolean(body.eodOn) && !cur.eodOn) || (Boolean(body.stockAlertOn) && !cur.stockAlertOn))
          return bad("Only the Super Admin can switch alerts or reports on.", 403);
      }
      const stockTime = String(body.stockAlertTime ?? "10:00").trim();
      if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(stockTime)) return bad("Stock alert time: use a time like 10:00.");
      // Sales update times (store time), set with the alerts.
      let times: string[] | undefined;
      if (body.alertTimes !== undefined) {
        times = String(body.alertTimes ?? "").split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
        if (!times.length || times.length > 8 || times.some((t) => !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t))) return bad("Sales update times: up to 8 times like 11:00, 14:00.");
        times = [...new Set(times.map((t) => t.padStart(5, "0")))].sort();
      }
      await savePerformanceSettings({
        ...(times ? { alertTimes: times } : {}),
        alertsOn: Boolean(body.alertsOn),
        alertTo: pick(body.alertTo),
        alertEmailTo: pick(body.alertEmailTo),
        eodOn: Boolean(body.eodOn),
        eodEmailTo: pick(body.eodEmailTo).filter((x) => x !== "staff"),
        stockAlertOn: Boolean(body.stockAlertOn),
        stockAlertTime: stockTime.padStart(5, "0"),
        stockAlertEmailTo: pick(body.stockAlertEmailTo).filter((x) => x !== "staff"),
      });
      return NextResponse.json({ ok: true });
    }

    case "alert_test": {
      // Builds the alerts now and sends one copy only to the person pressing the button.
      if (auth.staff.role !== "super_admin") return bad("Only the Super Admin can do this.", 403);
      const { data: me } = await supabaseAdmin.from("staff_users").select("id, full_name, email").eq("id", auth.staff.id).maybeSingle();
      if (!me) return bad("Your account was not found.");
      const { sendTestAlert } = await import("@/lib/sales-alerts");
      const r = await sendTestAlert(me as { id: string; full_name: string; email: string | null });
      if (!r.ok) return bad(r.error);
      return NextResponse.json(r);
    }

    case "stock_alert_test": {
      // Builds today's stock alert of each store and sends it only to the person pressing the button.
      if (auth.staff.role !== "super_admin") return bad("Only the Super Admin can do this.", 403);
      const { data: me } = await supabaseAdmin.from("staff_users").select("id, full_name, email").eq("id", auth.staff.id).maybeSingle();
      if (!me) return bad("Your account was not found.");
      const { sendTestStockAlert } = await import("@/lib/stock-alerts");
      return NextResponse.json({ ok: true, stores: await sendTestStockAlert(me as { id: string; full_name: string; email: string | null }) });
    }

    case "eod_regenerate": {
      if (auth.staff.role !== "super_admin") return bad("Only the Super Admin can do this.", 403);
      const store = String(body.store ?? "").toUpperCase();
      if (!store || !isDate(body.day)) return bad("Store and day needed.");
      if (body.day > todayISO()) return bad("That day has not come yet.");
      const { regenerateEod } = await import("@/lib/eod-report");
      const r = await regenerateEod(store, body.day, Boolean(body.email));
      await logAudit(auth.staff, "eod_report", "regenerate", null, { store, day: body.day, email: Boolean(body.email), status: r.status });
      return NextResponse.json({ ok: true, ...r });
    }

    case "person_shift": {
      const userId = String(body.userId ?? "").trim();
      const name = String(body.shift ?? "").trim();
      if (!userId) return bad("Staff missing.");
      const current = await loadPerformanceSettings();
      if (name && !current.shifts.some((x) => x.name === name)) return bad("Unknown shift.");
      const map = { ...current.personShifts };
      if (name && name !== current.shifts[0]?.name) map[userId] = name;
      else delete map[userId];
      await savePerformanceSettings({ personShifts: map });
      return NextResponse.json({ ok: true });
    }

    case "asm_is_fm": {
      await savePerformanceSettings({ asmIsFm: Boolean(body.on) });
      return NextResponse.json({ ok: true });
    }

    case "group_delete": {
      const key = String(body.key ?? "");
      const current = await loadPerformanceSettings();
      if (!current.customGroups.includes(key)) return bad("Only groups added here can be deleted.");
      const [{ count }, rules] = await Promise.all([
        supabaseAdmin.from("staff_users").select("id", { count: "exact", head: true }).eq("incentive_group", key),
        loadIncentiveRules(),
      ]);
      const pt = Object.values(current.ptPeople).some((p) => p.group === key);
      if ((count ?? 0) > 0 || pt) return bad("Move the people in this group to another group first.");
      if (rules.some((r) => r.groups.includes(key) || (r.kind === "store_pool" && (r.split[key] ?? 0) > 0))) return bad("An incentive is given to this group. Change that incentive first.");
      const labels = { ...current.groupLabels };
      delete labels[key];
      await savePerformanceSettings({ customGroups: current.customGroups.filter((k) => k !== key), groupLabels: labels });
      return NextResponse.json({ ok: true });
    }

    case "incentive_store": {
      const userId = String(body.userId ?? "").trim();
      const store = String(body.store ?? "").trim().toUpperCase();
      if (!userId) return bad("Staff missing.");
      const current = await loadPerformanceSettings();
      const map = { ...current.incentiveStores };
      if (store) map[userId] = store;
      else delete map[userId];
      await savePerformanceSettings({ incentiveStores: map });
      return NextResponse.json({ ok: true });
    }

    case "pt_to_staff": {
      // A "part-time" code that is really a permanent staff member: their Zoho POS name, bills,
      // returns and targets move to the staff account; the PT code is removed.
      const code = String(body.code ?? "").trim().toUpperCase();
      const userId = String(body.userId ?? "").trim();
      if (!isPtCode(code)) return bad("Choose the part-time person.");
      const { data: staffRow } = await supabaseAdmin.from("staff_users").select("user_id, full_name").eq("user_id", userId).eq("is_active", true).maybeSingle();
      if (!staffRow) return bad(`No active staff member has User ID ${userId}. Add them in Staff Users first.`);
      const current = await loadPerformanceSettings();
      const pt = current.ptPeople[code];
      if (!pt) return bad("Person not found.");
      // From a joining day: bills (and targets of months) before it stay part-time; else everything moves.
      const from = typeof body.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : null;
      if (from && from > todayISO()) return bad("The joining day can't be in the future.");
      const links = { ...current.salespersonLinks };
      const names = new Set<string>([pt.name.toUpperCase()]);
      for (const [name, v] of Object.entries(links)) if (v === code) names.add(name.toUpperCase());
      for (const name of names) links[name] = userId;
      const people = { ...current.ptPeople };
      if (from) {
        const lastDay = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
        people[code] = { ...pt, leftOn: lastDay, movedTo: { userId, from, names: [...names] } };
      } else delete people[code];
      await savePerformanceSettings({ salespersonLinks: links, ptPeople: people });
      for (const name of names) {
        if (from) await setSalespersonOwnerFrom(name, userId, from);
        else await setSalespersonOwner(name, userId);
      }
      // Monthly targets: kept where the staff member has none for that month (from the joining month on).
      const { data: tgts } = await supabaseAdmin.from("staff_sales_targets").select("month").eq("user_id", userId);
      const have = new Set(((tgts ?? []) as { month: string }[]).map((t) => t.month));
      const { data: ptTargets } = await supabaseAdmin.from("staff_sales_targets").select("*").eq("user_id", code);
      const fromMonth = from ? from.slice(0, 7) : "";
      for (const t of (ptTargets ?? []) as Record<string, unknown>[]) {
        const month = String(t.month);
        if (month < fromMonth) continue;
        if (!have.has(month)) await supabaseAdmin.from("staff_sales_targets").insert({ ...t, user_id: userId, updated_at: new Date().toISOString(), updated_by: staff.fullName });
        await supabaseAdmin.from("staff_sales_targets").delete().eq("user_id", code).eq("month", month);
      }
      await logAudit(staff, "part_time", "to_staff", { code, names: [...names] }, { userId, from }).catch(() => undefined);
      return NextResponse.json({ ok: true, names: [...names] });
    }

    case "pt_store": {
      // Temporary (daily-wages) staff: their store from this month on. Empty = where they sell most.
      const code = String(body.userId ?? "").trim();
      if (!isPtCode(code)) return bad("Only temporary staff change store here. Others change store with a Transfer.");
      if (!isMonth(body.month)) return bad("Choose a month.");
      const store = String(body.store ?? "").trim().toUpperCase();
      const current = await loadPerformanceSettings();
      if (!current.ptPeople[code]) return bad("Person not found.");
      const people = { ...current.ptPeople };
      const stores = { ...(people[code].stores ?? {}) };
      // A choice made for a month replaces later choices too, so it holds until changed again.
      for (const m of Object.keys(stores)) if (m >= body.month) delete stores[m];
      if (store) stores[body.month] = store;
      else {
        // "Where they sell most" from this month on, unless an earlier month has a store.
        const earlier = Object.keys(stores).filter((m) => m < (body.month as string));
        if (earlier.length) stores[body.month] = "";
      }
      people[code] = { ...people[code], stores };
      await savePerformanceSettings({ ptPeople: people });
      return NextResponse.json({ ok: true });
    }

    case "rule_save": {
      // Add a new incentive, or change one. A change with a date after the start of the current
      // version ends that version the day before and starts a new one (history stays as it was).
      const settingsNow = await loadPerformanceSettings();
      const allowed = groupList(settingsNow).filter((g) => g.key !== "none").map((g) => g.key);
      const rule = cleanRule(body.rule, allowed);
      if (!rule) return bad("Check the incentive details.");
      const problem = ruleProblem(rule);
      if (problem) return bad(problem);
      const rules = await loadIncentiveRules();
      const at = rules.findIndex((r) => r.id === rule.id);
      if (at < 0) {
        if (!rule.from) return bad("Choose the date the new incentive starts.");
        rule.id = `${rule.kind}_${Date.now().toString(36)}`;
        if ((rule.kind === "product_units" || rule.kind === "product_value") && !rule.list) rule.list = rule.id;
        await saveIncentiveRules([...rules, rule]);
        return NextResponse.json({ ok: true, id: rule.id });
      }
      const old = rules[at];
      const from = rule.from;
      if (!from && old.from) return bad("Choose the date the change starts.");
      if (from && (!old.from || from > old.from)) {
        if (old.to && old.to < from) return bad("This incentive had already ended before that date.");
        const dayBefore = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
        const ended = { ...old, to: dayBefore } as IncentiveRule;
        const next = { ...rule, id: `${rule.kind}_${Date.now().toString(36)}`, to: old.to } as IncentiveRule;
        if ((next.kind === "product_units" || next.kind === "product_value") && (old.kind === "product_units" || old.kind === "product_value")) next.list = old.list;
        const list = [...rules];
        list.splice(at, 1, ended, next);
        await saveIncentiveRules(list);
        return NextResponse.json({ ok: true, id: next.id });
      }
      // Same start date (or a correction before it started): change in place.
      const list = [...rules];
      list[at] = { ...rule, id: old.id, ...(old.kind === "product_units" || old.kind === "product_value" ? { list: (old as { list: string }).list } : {}) } as IncentiveRule;
      await saveIncentiveRules(list);
      return NextResponse.json({ ok: true, id: old.id });
    }

    case "rule_stop": {
      const id = String(body.id ?? "");
      const to = isDate(body.to) ? body.to : null;
      if (!to) return bad("Choose the last day this incentive is in force.");
      const rules = await loadIncentiveRules();
      const r = rules.find((x) => x.id === id);
      if (!r) return bad("Incentive not found.");
      if (r.from && to < r.from) return bad("That date is before the incentive starts. Delete it instead.");
      await saveIncentiveRules(rules.map((x) => (x.id === id ? ({ ...x, to } as IncentiveRule) : x)));
      return NextResponse.json({ ok: true });
    }

    case "rule_restart": {
      const id = String(body.id ?? "");
      const rules = await loadIncentiveRules();
      if (!rules.some((x) => x.id === id)) return bad("Incentive not found.");
      await saveIncentiveRules(rules.map((x) => (x.id === id ? ({ ...x, to: null } as IncentiveRule) : x)));
      return NextResponse.json({ ok: true });
    }

    case "rule_delete": {
      const id = String(body.id ?? "");
      const rules = await loadIncentiveRules();
      const r = rules.find((x) => x.id === id);
      if (!r) return bad("Incentive not found.");
      if (!r.from || r.from <= todayISO()) return bad("This incentive has already been in force. Stop it from a date instead of deleting it.");
      await saveIncentiveRules(rules.filter((x) => x.id !== id));
      return NextResponse.json({ ok: true });
    }

    case "targets": {
      if (!isMonth(body.month)) return bad("Choose a month.");
      const rows = Array.isArray(body.rows) ? (body.rows as Body[]) : [];
      const save: { user_id: string; month: string; sales_target: number; abv_target: number | null; updated_at: string; updated_by: string }[] = [];
      const remove: string[] = [];
      for (const r of rows) {
        const userId = String(r.userId ?? "").trim();
        if (!userId) continue;
        const sales = r.sales === "" || r.sales === null || r.sales === undefined ? null : money(r.sales);
        const abv = r.abv === "" || r.abv === null || r.abv === undefined ? null : money(r.abv);
        if (sales === null && abv === null) {
          remove.push(userId);
          continue;
        }
        save.push({ user_id: userId, month: body.month, sales_target: sales ?? 0, abv_target: abv, updated_at: new Date().toISOString(), updated_by: by });
      }
      if (save.length) {
        const { error } = await supabaseAdmin.from("staff_sales_targets").upsert(save);
        if (error) return bad(error.message, 500);
      }
      if (remove.length) await supabaseAdmin.from("staff_sales_targets").delete().eq("month", body.month).in("user_id", remove);
      return NextResponse.json({ ok: true, saved: save.length });
    }

    case "salaries": {
      // Monthly salaries (management view only). Empty = remove.
      const rows = Array.isArray(body.rows) ? (body.rows as Body[]) : [];
      const save: { user_id: string; monthly_salary: number; updated_at: string; updated_by: string }[] = [];
      const remove: string[] = [];
      for (const r of rows) {
        const userId = String(r.userId ?? "").trim();
        if (!userId) continue;
        const v = r.salary === "" || r.salary === null || r.salary === undefined ? null : money(r.salary);
        if (v === null || v === 0) remove.push(userId);
        else save.push({ user_id: userId, monthly_salary: v, updated_at: new Date().toISOString(), updated_by: by });
      }
      if (save.length) {
        const { error } = await supabaseAdmin.from("staff_salaries").upsert(save);
        if (error) return bad(error.message, 500);
      }
      if (remove.length) await supabaseAdmin.from("staff_salaries").delete().in("user_id", remove);
      return NextResponse.json({ ok: true });
    }

    case "copy_targets": {
      if (!isMonth(body.from) || !isMonth(body.to)) return bad("Choose a month.");
      const [{ data: prev }, { data: now }] = await Promise.all([
        supabaseAdmin.from("staff_sales_targets").select("user_id, sales_target, abv_target").eq("month", body.from),
        supabaseAdmin.from("staff_sales_targets").select("user_id").eq("month", body.to),
      ]);
      const have = new Set((now ?? []).map((r) => r.user_id as string));
      const rows = (prev ?? [])
        .filter((r) => !have.has(r.user_id as string))
        .map((r) => ({ user_id: r.user_id, month: body.to as string, sales_target: r.sales_target, abv_target: r.abv_target, updated_at: new Date().toISOString(), updated_by: by }));
      if (rows.length) {
        const { error } = await supabaseAdmin.from("staff_sales_targets").insert(rows);
        if (error) return bad(error.message, 500);
      }
      return NextResponse.json({ ok: true, copied: rows.length });
    }

    case "store_target": {
      if (!isMonth(body.month)) return bad("Choose a month.");
      const store = String(body.store ?? "").trim().toUpperCase();
      if (!store) return bad("Store missing.");
      const v = body.target === "" || body.target === null ? null : money(body.target);
      if (v === null) await supabaseAdmin.from("store_sales_targets").delete().eq("store", store).eq("month", body.month);
      else await supabaseAdmin.from("store_sales_targets").upsert({ store, month: body.month, target: v, updated_at: new Date().toISOString() });
      return NextResponse.json({ ok: true });
    }

    case "group": {
      const staffId = String(body.staffId ?? "");
      const group = body.group === "" || body.group === null ? null : body.group;
      if (!staffId) return bad("Staff missing.");
      if (group !== null && !(isGroup(group) && groupList(await loadPerformanceSettings()).some((g) => g.key === group))) return bad("Unknown group.");
      if (isPtCode(staffId)) {
        const current = await loadPerformanceSettings();
        const people = { ...current.ptPeople };
        people[staffId] = { ...(people[staffId] ?? { name: staffId }), group: (group ?? undefined) as IncentiveGroup | undefined };
        await savePerformanceSettings({ ptPeople: people });
        return NextResponse.json({ ok: true });
      }
      const { error } = await supabaseAdmin.from("staff_users").update({ incentive_group: group }).eq("id", staffId);
      if (error) return bad(error.message, 500);
      return NextResponse.json({ ok: true });
    }

    case "promo_add": {
      const kind = typeof body.kind === "string" && /^[a-z0-9_]{2,60}$/.test(body.kind) ? body.kind : null;
      if (!kind) return bad("Choose the product list.");
      const items = (Array.isArray(body.items) ? (body.items as Body[]) : []).slice(0, 200);
      const from = isDate(body.from) ? body.from : null;
      const to = isDate(body.to) ? body.to : null;
      if (from && to && to < from) return bad("The end date is before the start date.");
      const rows = items
        .map((i) => ({
          kind,
          item_id: i.item_id ? String(i.item_id) : null,
          sku: i.sku ? String(i.sku).trim() : null,
          name: String(i.name ?? i.sku ?? "").trim().slice(0, 200),
          from_date: from,
          to_date: to,
          created_by: by,
        }))
        .filter((r) => r.name && (r.item_id || r.sku));
      if (!rows.length) return bad("Pick at least one product.");
      let added = 0;
      for (const row of rows) {
        // Already on the list → update its dates instead.
        let q = supabaseAdmin.from("promo_products").select("id").eq("kind", kind);
        q = row.item_id ? q.eq("item_id", row.item_id) : q.is("item_id", null).eq("sku", row.sku as string);
        const { data: existing } = await q.maybeSingle();
        if (existing) await supabaseAdmin.from("promo_products").update({ from_date: from, to_date: to }).eq("id", existing.id);
        else {
          const { error } = await supabaseAdmin.from("promo_products").insert(row);
          if (error) return bad(error.message, 500);
          added++;
        }
      }
      return NextResponse.json({ ok: true, added });
    }

    case "promo_remove": {
      const id = Number(body.id);
      if (!Number.isInteger(id)) return bad("Product missing.");
      await supabaseAdmin.from("promo_products").delete().eq("id", id);
      return NextResponse.json({ ok: true });
    }

    case "sync": {
      const date = isDate(body.date) ? body.date : todayISO();
      if (date > todayISO()) return NextResponse.json({ date, bills: 0, billsSaved: 0, returns: 0, returnsSaved: 0, pending: 0 });
      const started = Date.now();
      try {
        const { result, retried } = await syncSalesDayWithRetry(date, 30);
        if (date === todayISO() || result.pending === 0) {
          await savePerformanceSettings({ lastSyncAt: new Date().toISOString(), returnsError: result.returnsError ?? null });
        }
        const { date: d, bills, billsSaved, returns, returnsSaved, pending } = result;
        await appendSyncLog({ at: new Date().toISOString(), kind: "manual", status: syncStatus([result], null), ms: Date.now() - started, days: [{ date: d, bills, billsSaved, returns, returnsSaved, pending }], error: result.error ?? result.returnsError ?? null, retried, by: auth.staff.fullName });
        return NextResponse.json(result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Sync failed.";
        await appendSyncLog({ at: new Date().toISOString(), kind: "manual", status: "failed", ms: Date.now() - started, days: [], error: msg, retried: false, by: auth.staff.fullName });
        return bad(msg, 502);
      }
    }

    case "reconcile_day": {
      // Compare one day with Zoho POS (a few list requests, no bill details).
      const date = isDate(body.date) ? body.date : null;
      if (!date || date > todayISO()) return bad("Choose a past or today's date.");
      try {
        return NextResponse.json(await reconcileDay(date));
      } catch (error) {
        return bad(error instanceof Error ? error.message : "Could not check with Zoho.", 502);
      }
    }
  }
  return bad("Unknown action.");
}

// ------------------------------------------------------------------

const KINDS: RuleKind[] = ["store_pool", "achievement", "abv", "bill_value", "wow", "product_units", "product_value", "yearly_achievement"];
const num = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : NaN;
};

/** Takes only the known fields of an incentive from the request. */
function cleanRule(raw: unknown, allowed: string[]): IncentiveRule | null {
  const r = (raw ?? {}) as Body;
  const kind = r.kind as RuleKind;
  if (!KINDS.includes(kind)) return null;
  const base = {
    id: String(r.id ?? ""),
    name: String(r.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    groups: (Array.isArray(r.groups) ? r.groups : []).filter((g): g is IncentiveGroup => isGroup(g) && allowed.includes(g)),
    from: isDate(r.from) ? r.from : null,
    to: isDate(r.to) ? r.to : null,
  };
  const slabs = (Array.isArray(r.slabs) ? (r.slabs as Body[]) : []).slice(0, 20);
  switch (kind) {
    case "store_pool": {
      const split: Partial<Record<IncentiveGroup, number>> = {};
      for (const g of allowed) {
        const v = num(((r.split ?? {}) as Body)[g]);
        if (v > 0) split[g] = v;
      }
      return { ...base, kind, groups: allowed.filter((g) => (split[g] ?? 0) > 0), slabs: slabs.map((x) => ({ from: num(x.from), rate: num(x.rate) })), split };
    }
    case "achievement":
    case "yearly_achievement":
      return { ...base, kind, slabs: slabs.map((x) => ({ from: num(x.from), amount: num(x.amount) })) };
    case "product_value":
      return { ...base, kind, list: String(r.list ?? ""), slabs: slabs.map((x) => ({ from: num(x.from), amount: num(x.amount) })) };
    case "abv":
      return { ...base, kind, slabs: slabs.map((x) => ({ from: num(x.from), abv: num(x.abv), amount: num(x.amount) })) };
    case "bill_value":
      return { ...base, kind, minBill: num(r.minBill), amount: num(r.amount) };
    case "wow":
      return { ...base, kind, minBill: num(r.minBill), minItems: num(r.minItems), minCategories: num(r.minCategories), minCheap: num(r.minCheap), maxShare: num(r.maxShare), amount: num(r.amount) };
    case "product_units":
      return { ...base, kind, list: String(r.list ?? ""), amount: num(r.amount), freeNotDiscount: r.freeNotDiscount !== false };
  }
}
