// Daily check of the camera walk-in count: HR (or the Super Admin) looks through the day's counted
// doorway photos, marks any mistake "Not a walk-in", then presses "Day checked". Only checked days show a
// camera walk-in number on the dashboards (a person has confirmed it).

import { supabaseAdmin } from "@/lib/supabase/server";

const KEY = "walkin_day_checks";

export type DayCheck = { by: string; at: string };

/** Who may check the camera walk-ins and correct them. */
export const CHECK_ROLES = ["super_admin", "hr_head", "hr_executive"];

async function load(): Promise<Record<string, DayCheck>> {
  const { data } = await supabaseAdmin.from("app_settings").select("value").eq("key", KEY).maybeSingle();
  return ((data?.value as Record<string, DayCheck> | null) ?? {}) as Record<string, DayCheck>;
}

export async function dayCheck(store: string, day: string): Promise<DayCheck | null> {
  return (await load())[`${store.toUpperCase()}|${day}`] ?? null;
}

export async function setDayCheck(store: string, day: string, by: string | null) {
  const all = await load();
  const key = `${store.toUpperCase()}|${day}`;
  if (by) all[key] = { by, at: new Date().toISOString() };
  else delete all[key];
  // Keep about a year of checks.
  const keys = Object.keys(all).sort((a, b) => a.split("|")[1].localeCompare(b.split("|")[1]));
  for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete all[k];
  const { error } = await supabaseAdmin.from("app_settings").upsert({ key: KEY, value: all, updated_at: new Date().toISOString() });
  if (error) throw error;
}
