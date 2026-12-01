// Groups, settings and helpers for the sales performance dashboard.
// The incentive schemes themselves are in lib/incentive-rules.ts.
// Shared by server and client code (no server-only imports here).

import type { Role } from "@/lib/roles";

/**
 * Daily-wages (temporary) salesperson without a staff account. Their store is chosen in
 * Settings → Targets: `stores` maps a month (YYYY-MM) to the store from that month on.
 * Without a choice, their store is where they sold most that month.
 */
export type PtPerson = {
  name: string;
  group?: IncentiveGroup;
  stores?: Record<string, string>;
  /** Last working day (YYYY-MM-DD) once they have left; they show again if they bill after it. */
  leftOn?: string;
  /**
   * Became a permanent staff member: bills from `from` on count for `userId`; earlier bills of
   * these Zoho POS names stay with this part-time code.
   */
  movedTo?: { userId: string; from: string; names: string[] };
};

/** Left before this month started (they may still come back by billing again). */
export function ptLeftBefore(p: PtPerson | undefined, month: string): boolean {
  return Boolean(p?.leftOn && p.leftOn < `${month}-01`);
}

/** The store chosen for a temporary salesperson in a month: the latest choice up to that month. */
export function ptStoreIn(p: PtPerson | undefined, month: string): string | null {
  const keys = Object.keys(p?.stores ?? {}).filter((m) => m <= month).sort();
  const s = keys.length ? p!.stores![keys[keys.length - 1]] : "";
  return s ? s.toUpperCase() : null;
}

export type AlertAudience = "staff" | "sm" | "management";
export const ALERT_AUDIENCES: { key: AlertAudience; label: string }[] = [
  { key: "staff", label: "Sales staff (own sales)" },
  { key: "sm", label: "Store Managers / ASM (own store)" },
  { key: "management", label: "Management (Admins, Operations, Directors)" },
];

export type PerformanceSettings = {
  /** A bill is flagged when its discount is more than this % of the bill (before discount). */
  highDiscountPct: number;
  /** Monthly target of each store (₹, net sales with GST). A month can be changed separately. */
  storeTargets: Record<string, number>;
  /** Stores left out (e.g. not opened yet). */
  excludedStores: string[];
  /** Duties needed in a month (the 26-duty rule). */
  dutiesRequired: number;
  /** Zoho salesperson names → staff User ID (or a PT code for daily-wages staff). */
  salespersonLinks: Record<string, string>;
  /** Daily-wages staff (no employee code): PT1, PT2 … */
  ptPeople: Record<string, PtPerson>;
  /** Staff whose sales target is set by another store's Store Manager (User ID → store), e.g. a CSA in
   *  the Corporate Office who sells for Vatakara. */
  targetStores: Record<string, string>;
  /** Own names for the groups (e.g. "CSA" instead of "Sales Team (CSA)"), also the names of added groups. */
  groupLabels: Partial<Record<IncentiveGroup, string>>;
  /** Groups added in Settings (keys; their names are in groupLabels). */
  customGroups: string[];
  /** Store whose pool a person shares when their own store is the Corporate Office (User ID → store). */
  incentiveStores: Record<string, string>;
  /** Expected net sales for every ₹1 of salary (0 = not set). Management view only. */
  salesPerSalary: number;
  /** Groups that do not get individual targets (e.g. Store Manager — measured on the store target). */
  noTargetGroups: string[];
  /** Groups with no sales target at all (e.g. Backend Staff / data entry): they only share the store pool. */
  poolOnlyGroups: string[];
  /** Assistant Store Manager and Floor Manager are one role for now. */
  asmIsFm: boolean;
  /** Shifts (24-hour "09:00" / "19:00"). The first one is everyone's unless another is given (Settings → Shifts & transfers). */
  shifts: { name: string; start: string; end?: string }[];
  /** Minutes after the start before a first punch counts as late. */
  lateGraceMinutes: number;
  /** User ID / PT code → shift name. */
  personShifts: Record<string, string>;
  /** Opening and closing time of each store ("09:30", "22:00"); "*" is the default for all stores. */
  storeHours: Record<string, { open: string; close: string }>;
  /** Days not counted as normal trading days (holidays, special days): "2026-11-14" or "VATAKARA:2026-11-14". */
  specialDays: string[];
  /** A closed day counts as lean only if its sales are below this share of the usual day (median). */
  leanBelowPct: number;
  /** A closed day with sales below this share of the usual day is treated as a short / incomplete day, not a lean day. */
  shortDayPct: number;
  /** Times of the performance alerts (store time), e.g. ["11:00", "14:00", "17:00", "20:00"]. */
  alertTimes: string[];
  /** Days of sales used for "average daily sales" (stock cover, fast movers). */
  velocityDays: number;
  /** Days of stock a reorder should bring the item up to. */
  reorderToDays: number;
  /** Sales update alerts at the alert times (switched on by the Super Admin after a test). */
  alertsOn: boolean;
  /** Who gets the sales updates: "staff" (own sales), "sm" (own store), "management" (all their stores). */
  alertTo: AlertAudience[];
  /** Who also gets them by e-mail (everyone above gets them in the app and as a phone notification). */
  alertEmailTo: AlertAudience[];
  /** End-of-day report per store (after closing and the last copy from Zoho). */
  eodOn: boolean;
  /** Who gets the end-of-day report by e-mail ("sm", "management"). */
  eodEmailTo: AlertAudience[];
  /** Daily stock alert per store (fast movers low / out of stock), after the nightly stock read. */
  stockAlertOn: boolean;
  /** Time of the stock alert (store time, e.g. "10:00"). */
  stockAlertTime: string;
  /** Who gets the stock alert by e-mail ("sm", "management"); everyone gets it in the app and on the phone. */
  stockAlertEmailTo: AlertAudience[];
  lastSyncAt?: string | null;
  returnsError?: string | null;
};

export const DEFAULT_PERFORMANCE_SETTINGS: PerformanceSettings = {
  highDiscountPct: 5,
  storeTargets: { VATAKARA: 5_000_000, PERAMBRA: 4_000_000 },
  excludedStores: ["PERINTHALMANNA"],
  dutiesRequired: 26,
  salespersonLinks: {},
  ptPeople: {},
  targetStores: {},
  groupLabels: {},
  customGroups: [],
  incentiveStores: {},
  salesPerSalary: 0,
  noTargetGroups: ["sm"],
  poolOnlyGroups: ["backend", "vm", "housekeeping"],
  asmIsFm: true,
  shifts: [{ name: "Regular", start: "09:30" }],
  lateGraceMinutes: 10,
  personShifts: {},
  storeHours: { "*": { open: "09:30", close: "22:00" } },
  specialDays: [],
  leanBelowPct: 0.85,
  shortDayPct: 0.25,
  alertTimes: ["11:00", "14:00", "17:00", "20:00"],
  velocityDays: 28,
  reorderToDays: 30,
  alertsOn: false,
  alertTo: ["staff", "sm", "management"],
  alertEmailTo: ["sm", "management"],
  eodOn: false,
  eodEmailTo: ["sm", "management"],
  stockAlertOn: false,
  stockAlertTime: "10:00",
  stockAlertEmailTo: ["sm", "management"],
};

/** "09:30" → 570 minutes after midnight. */
export const timeToMinutes = (t: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};
export const minutesToTime = (m: number) => {
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, "0");
  return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? "am" : "pm"}`;
};
/** Late-coming time: "45 min" under an hour, "1 hr 01 min" / "16 hrs 08 min" from an hour up. */
export function lateTime(minutes: number) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} ${h === 1 ? "hr" : "hrs"} ${String(m % 60).padStart(2, "0")} min`;
}

/** Start (minutes) of a person's shift. */
export function shiftStartOf(s: Pick<PerformanceSettings, "shifts" | "personShifts">, userId: string) {
  const list = s.shifts?.length ? s.shifts : DEFAULT_PERFORMANCE_SETTINGS.shifts;
  const chosen = list.find((x) => x.name === s.personShifts?.[userId]) ?? list[0];
  return { name: chosen.name, start: timeToMinutes(chosen.start) };
}

// ------------------------------------------------------------------
// Groups (who shares which part of the store pool, who can earn what)
// ------------------------------------------------------------------

export const INCENTIVE_GROUPS = [
  { key: "sm", label: "Store Manager" },
  { key: "asm", label: "Assistant Store Manager" },
  { key: "sales", label: "Sales Team (CSA)" },
  { key: "cashier_cre", label: "Cashier / CRE" },
  { key: "backend", label: "Backend Staff" },
  { key: "vm", label: "Visual Merchandiser" },
  { key: "housekeeping", label: "Housekeeping" },
  { key: "none", label: "Not in incentive" },
] as const;
export type BuiltInGroup = (typeof INCENTIVE_GROUPS)[number]["key"];
/** A built-in group key or one added in Settings. */
export type IncentiveGroup = string;
export const GROUP_LABEL = Object.fromEntries(INCENTIVE_GROUPS.map((g) => [g.key, g.label])) as Record<string, string>;
export const isBuiltInGroup = (key: string) => INCENTIVE_GROUPS.some((g) => g.key === key);

/** Group name, using the names set in Settings. */
export function groupName(key: IncentiveGroup, labels?: Partial<Record<IncentiveGroup, string>>) {
  return labels?.[key]?.trim() || GROUP_LABEL[key] || key;
}

export function isGroup(v: unknown): v is IncentiveGroup {
  return typeof v === "string" && /^[a-z][a-z0-9_]{0,40}$/.test(v);
}

/** Every group in order: built-in ones, added ones, then "Not in incentive". */
export function groupList(s: Pick<PerformanceSettings, "groupLabels" | "customGroups">) {
  const out: { key: string; label: string; custom: boolean }[] = INCENTIVE_GROUPS.filter((g) => g.key !== "none").map((g) => ({ key: g.key, label: groupName(g.key, s.groupLabels), custom: false }));
  for (const k of s.customGroups ?? []) out.push({ key: k, label: groupName(k, s.groupLabels), custom: true });
  out.push({ key: "none", label: groupName("none", s.groupLabels), custom: false });
  return out;
}

/** Group used when none is chosen in Settings. */
export function defaultGroup(role: Role, roleLabel: string, asmIsFm = true): IncentiveGroup {
  const label = roleLabel.toLowerCase();
  if (/assistant\s*(store)?\s*manager|\basm\b/.test(label)) return "asm";
  // While ASM and Floor Manager are one role, floor managers share the ASM part.
  if (asmIsFm && (role === "floor_incharge" || /floor\s*(manager|in\s*charge|incharge)/.test(label))) return "asm";
  if (/visual/.test(label)) return "vm";
  if (/house\s*keep/.test(label)) return "housekeeping";
  if (/cashier/.test(label)) return "cashier_cre";
  if (/back\s*end|backend/.test(label)) return "backend";
  if (/data\s*entry|clerk|hr\b|accounts?/.test(label)) return "none";
  switch (role) {
    case "store_manager":
      return "sm";
    case "csa":
    case "floor_incharge":
    case "staff":
      return "sales";
    case "cre":
      return "cashier_cre";
    case "technician":
      return "backend";
    default:
      return "none";
  }
}

/** Attendance: unauthorised absences (26-duty rule) → share of incentive paid. */
export function attendanceShare(absences: number) {
  if (absences <= 0) return 1;
  if (absences === 1) return 0.75;
  if (absences === 2) return 0.5;
  return 0;
}

export const monthOf = (isoDate: string) => isoDate.slice(0, 7);

export function monthRange(month: string) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}`, days: last };
}

export function isMonth(v: unknown): v is string {
  return typeof v === "string" && /^20\d\d-(0[1-9]|1[0-2])$/.test(v);
}

export const isPtCode = (v: string) => /^PT\d+$/.test(v);

export const rupees = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN", { maximumFractionDigits: 0 });
export const pct = (n: number, digits = 0) => `${(n * 100).toFixed(digits)}%`;
