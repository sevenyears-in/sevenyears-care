// Feedback questions as changed in Feedback → Questions (server only). Saved in app_settings;
// a form nobody has changed uses DEFAULT_QUESTIONS.
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  askedQuestions,
  DEFAULT_QUESTIONS,
  OVERALL_ID,
  type FeedbackFormKind,
  type FeedbackQuestion,
} from "@/lib/feedback-forms";

const KEY = "feedback_questions";
export const FORM_KINDS: FeedbackFormKind[] = ["sales", "service", "complaint"];
type Sets = Record<FeedbackFormKind, FeedbackQuestion[]>;

let cache: { at: number; sets: Sets } | null = null;

export async function loadQuestionSets(fresh = false): Promise<Sets> {
  if (!fresh && cache && Date.now() - cache.at < 60_000) return cache.sets;
  const { data } = await supabaseAdmin.from("app_settings").select("value").eq("key", KEY).maybeSingle();
  const saved = (data?.value ?? {}) as Partial<Sets>;
  const sets = Object.fromEntries(
    FORM_KINDS.map((k) => [k, Array.isArray(saved[k]) && saved[k]!.length ? saved[k]! : DEFAULT_QUESTIONS[k]])
  ) as Sets;
  cache = { at: Date.now(), sets };
  return sets;
}

/** Questions the customer is asked now. */
export async function activeQuestions(kind: FeedbackFormKind, staffBehaviour = false) {
  return askedQuestions((await loadQuestionSets())[kind], kind, staffBehaviour);
}

/** Every question the form ever had (deleted ones too), so old answers keep their wording. */
export async function allQuestions(kind: FeedbackFormKind) {
  const list = (await loadQuestionSets())[kind];
  const ids = new Set(list.map((q) => q.id));
  return [...list, ...DEFAULT_QUESTIONS[kind].filter((q) => !ids.has(q.id))];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "option";

/** Checks a form's edited list; returns the clean list or an error. */
export function cleanQuestionList(kind: FeedbackFormKind, raw: unknown, before: FeedbackQuestion[]): { list: FeedbackQuestion[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "No questions sent." };
  const out: FeedbackQuestion[] = [];
  const ids = new Set<string>();
  for (const r of raw as Record<string, unknown>[]) {
    const label = String(r.label ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const type = String(r.type ?? "");
    let id = String(r.id ?? "").trim().replace(/[^\w-]/g, "").slice(0, 40);
    if (!id) id = `q_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    if (ids.has(id)) return { error: "Two questions have the same id." };
    ids.add(id);
    const deleted = Boolean(r.deleted);
    if (!label && !deleted) return { error: "Every question needs its wording." };
    if (!["stars", "choice", "comment"].includes(type)) return { error: `Choose the answer type of “${label}”.` };
    // A question that was already answered keeps its answer type, so old answers still read right.
    const was = before.find((q) => q.id === id);
    if (was && was.type !== type) return { error: `“${label || was.label}” keeps its answer type (old answers depend on it). Delete it and add a new question instead.` };
    const only = kind === "complaint" && (r.only === "staff" || r.only === "other") ? (r.only as "staff" | "other") : undefined;
    const extra = { ...(only ? { only } : {}), ...(deleted ? { deleted: true } : {}) };
    if (type === "choice") {
      const labels = (Array.isArray(r.options) ? r.options : [])
        .map((o) => String(typeof o === "object" && o ? (o as { label?: unknown }).label ?? "" : o).replace(/\s+/g, " ").trim().slice(0, 60))
        .filter(Boolean);
      if (!deleted && (labels.length < 2 || labels.length > 8)) return { error: `“${label}” needs 2 to 8 answer choices.` };
      const oldOptions = was && was.type === "choice" ? was.options : [];
      const used = new Set<string>();
      const options = labels.map((l) => {
        // Keep the saved value of a choice whose wording is unchanged or only edited in place.
        let value = oldOptions.find((o) => o.label === l)?.value ?? slug(l);
        while (used.has(value)) value = `${value}_x`;
        used.add(value);
        return { value, label: l };
      });
      out.push({ id, type: "choice", label: label || (was?.label ?? ""), options, ...extra });
    } else out.push({ id, type: type as "stars" | "comment", label: label || (was?.label ?? ""), ...extra });
  }
  const overall = out.find((q) => q.id === OVERALL_ID);
  if (!overall || overall.deleted || overall.type !== "stars") return { error: "The first star question (overall rating) must stay: it is used for averages and review summaries." };
  // Overall stays first.
  return { list: [overall, ...out.filter((q) => q.id !== OVERALL_ID)] };
}

export async function saveQuestionList(kind: FeedbackFormKind, list: FeedbackQuestion[]) {
  const sets = await loadQuestionSets(true);
  const value = { ...sets, [kind]: list };
  const { error } = await supabaseAdmin.from("app_settings").upsert({ key: KEY, value, updated_at: new Date().toISOString() });
  if (error) throw error;
  cache = { at: Date.now(), sets: value };
}
