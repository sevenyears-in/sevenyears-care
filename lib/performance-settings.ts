// Settings for the sales performance dashboard (Supabase app_settings). Server only.

import { supabaseAdmin } from "@/lib/supabase/server";
import { ALERT_AUDIENCES, DEFAULT_PERFORMANCE_SETTINGS, type AlertAudience, type PerformanceSettings } from "@/lib/performance-rules";

const audiences = (v: unknown, fallback: AlertAudience[]): AlertAudience[] =>
  Array.isArray(v) ? v.filter((x): x is AlertAudience => ALERT_AUDIENCES.some((a) => a.key === x)) : fallback;
import { DEFAULT_RULES, type IncentiveRule } from "@/lib/incentive-rules";

const KEY = "sales_performance";
const RULES_KEY = "incentive_rules";

// Settings are read on almost every page: kept for 20 seconds (cleared at once when saved here).
const SETTINGS_TTL = 20_000;
let settingsCache: { at: number; value: PerformanceSettings } | null = null;
let rulesCache: { at: number; value: IncentiveRule[] } | null = null;

export async function loadPerformanceSettings(fresh = false): Promise<PerformanceSettings> {
  if (!fresh && settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL) return settingsCache.value;
  const value = await readPerformanceSettings();
  settingsCache = { at: Date.now(), value };
  return value;
}

async function readPerformanceSettings(): Promise<PerformanceSettings> {
  try {
    const { data } = await supabaseAdmin.from("app_settings").select("value").eq("key", KEY).maybeSingle();
    const v = (data?.value ?? {}) as Partial<PerformanceSettings>;
    return {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      ...v,
      storeTargets: { ...DEFAULT_PERFORMANCE_SETTINGS.storeTargets, ...(v.storeTargets ?? {}) },
      salespersonLinks: v.salespersonLinks ?? {},
      excludedStores: v.excludedStores ?? DEFAULT_PERFORMANCE_SETTINGS.excludedStores,
      ptPeople: v.ptPeople ?? {},
      targetStores: v.targetStores ?? {},
      groupLabels: v.groupLabels ?? {},
      customGroups: v.customGroups ?? [],
      incentiveStores: v.incentiveStores ?? {},
      salesPerSalary: Number(v.salesPerSalary) || 0,
      noTargetGroups: Array.isArray(v.noTargetGroups) ? v.noTargetGroups : DEFAULT_PERFORMANCE_SETTINGS.noTargetGroups,
      poolOnlyGroups: Array.isArray(v.poolOnlyGroups) ? v.poolOnlyGroups : DEFAULT_PERFORMANCE_SETTINGS.poolOnlyGroups,
      asmIsFm: v.asmIsFm === undefined ? true : Boolean(v.asmIsFm),
      shifts: Array.isArray(v.shifts) && v.shifts.length ? v.shifts : DEFAULT_PERFORMANCE_SETTINGS.shifts,
      lateGraceMinutes: Number.isFinite(Number(v.lateGraceMinutes)) && v.lateGraceMinutes !== undefined ? Number(v.lateGraceMinutes) : DEFAULT_PERFORMANCE_SETTINGS.lateGraceMinutes,
      personShifts: v.personShifts ?? {},
      storeHours: v.storeHours && typeof v.storeHours === "object" && Object.keys(v.storeHours).length ? v.storeHours : DEFAULT_PERFORMANCE_SETTINGS.storeHours,
      specialDays: Array.isArray(v.specialDays) ? v.specialDays.map(String) : [],
      leanBelowPct: Number.isFinite(Number(v.leanBelowPct)) && v.leanBelowPct !== undefined ? Number(v.leanBelowPct) : DEFAULT_PERFORMANCE_SETTINGS.leanBelowPct,
      shortDayPct: Number.isFinite(Number(v.shortDayPct)) && v.shortDayPct !== undefined ? Number(v.shortDayPct) : DEFAULT_PERFORMANCE_SETTINGS.shortDayPct,
      alertTimes: Array.isArray(v.alertTimes) && v.alertTimes.length ? v.alertTimes.map(String) : DEFAULT_PERFORMANCE_SETTINGS.alertTimes,
      velocityDays: Number(v.velocityDays) >= 7 ? Number(v.velocityDays) : DEFAULT_PERFORMANCE_SETTINGS.velocityDays,
      reorderToDays: Number(v.reorderToDays) >= 7 ? Number(v.reorderToDays) : DEFAULT_PERFORMANCE_SETTINGS.reorderToDays,
      alertsOn: Boolean(v.alertsOn),
      alertTo: audiences(v.alertTo, DEFAULT_PERFORMANCE_SETTINGS.alertTo),
      alertEmailTo: audiences(v.alertEmailTo, DEFAULT_PERFORMANCE_SETTINGS.alertEmailTo),
      eodOn: Boolean(v.eodOn),
      eodEmailTo: audiences(v.eodEmailTo, DEFAULT_PERFORMANCE_SETTINGS.eodEmailTo),
      stockAlertOn: Boolean(v.stockAlertOn),
      stockAlertTime: typeof v.stockAlertTime === "string" && /^\d{1,2}:\d{2}$/.test(v.stockAlertTime) ? v.stockAlertTime : DEFAULT_PERFORMANCE_SETTINGS.stockAlertTime,
      stockAlertEmailTo: audiences(v.stockAlertEmailTo, DEFAULT_PERFORMANCE_SETTINGS.stockAlertEmailTo),
    };
  } catch {
    return { ...DEFAULT_PERFORMANCE_SETTINGS };
  }
}

/** Name shown for the ASM group: "ASM / Floor Manager" while they are one role (unless renamed). */
export function withRoleNames(s: PerformanceSettings): PerformanceSettings {
  if (s.asmIsFm && !s.groupLabels.asm) return { ...s, groupLabels: { ...s.groupLabels, asm: "ASM / Floor Manager" } };
  return s;
}

export async function savePerformanceSettings(change: Partial<PerformanceSettings>) {
  const current = await loadPerformanceSettings(true);
  const value = { ...current, ...change };
  settingsCache = null;
  const { error } = await supabaseAdmin.from("app_settings").upsert({ key: KEY, value, updated_at: new Date().toISOString() });
  if (error) throw error;
  settingsCache = null;
  return value;
}

/**
 * "Leave out (not opened yet)" ends by itself: a left-out store whose first bill has come in from Zoho
 * is taken off the list, so it appears on the dashboard, sales alerts and reports without anyone
 * changing Settings. Returns the stores that were opened.
 */
export async function openStoresThatBill(): Promise<string[]> {
  const s = await loadPerformanceSettings();
  if (!s.excludedStores.length) return [];
  const { storeOpenedOn } = await import("@/lib/daily-sales");
  const opened = await storeOpenedOn(s.excludedStores.map((x) => x.toUpperCase()));
  const nowOpen = s.excludedStores.filter((x) => opened.get(x.toUpperCase()));
  if (!nowOpen.length) return [];
  await savePerformanceSettings({ excludedStores: s.excludedStores.filter((x) => !nowOpen.includes(x)) });
  console.log("Stores now billing, no longer left out:", nowOpen.join(", "));
  return nowOpen.map((x) => x.toUpperCase());
}

/** Incentive schemes (the policy defaults until something is changed in Settings). */
export async function loadIncentiveRules(fresh = false): Promise<IncentiveRule[]> {
  if (!fresh && rulesCache && Date.now() - rulesCache.at < SETTINGS_TTL) return rulesCache.value;
  let value: IncentiveRule[];
  try {
    const { data } = await supabaseAdmin.from("app_settings").select("value").eq("key", RULES_KEY).maybeSingle();
    const rules = (data?.value as { rules?: IncentiveRule[] } | null)?.rules;
    value = Array.isArray(rules) && rules.length ? rules : DEFAULT_RULES;
  } catch {
    return DEFAULT_RULES;
  }
  rulesCache = { at: Date.now(), value };
  return value;
}

export async function saveIncentiveRules(rules: IncentiveRule[]) {
  rulesCache = null;
  const { error } = await supabaseAdmin.from("app_settings").upsert({ key: RULES_KEY, value: { rules }, updated_at: new Date().toISOString() });
  if (error) throw error;
}
