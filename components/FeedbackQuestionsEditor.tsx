"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { FORM_TITLES, OVERALL_ID, type FeedbackFormKind, type FeedbackQuestion } from "@/lib/feedback-forms";

type Draft = { id: string; type: "stars" | "choice" | "comment"; label: string; options: string; only: "" | "staff" | "other"; deleted: boolean; isNew: boolean };

const KINDS: FeedbackFormKind[] = ["sales", "service", "complaint"];
const TYPE_LABEL = { stars: "★ 1–5 stars", choice: "Choices", comment: "Written answer (optional)" } as const;
const input = "w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-sm outline-none focus:border-[#8883d7]";
const primary = "rounded-full bg-[#161616] px-4 py-2 text-sm font-bold text-white disabled:opacity-40";
const ghost = "rounded-full px-4 py-2 text-sm font-semibold ring-1 ring-black/10 hover:bg-black/5 disabled:opacity-40";
const small = "rounded-lg px-2 py-1 text-xs font-semibold ring-1 ring-black/10 hover:bg-black/5 disabled:opacity-30";

const toDraft = (q: FeedbackQuestion): Draft => ({
  id: q.id,
  type: q.type,
  label: q.label,
  options: q.type === "choice" ? q.options.map((o) => o.label).join("\n") : "",
  only: q.only ?? "",
  deleted: Boolean(q.deleted),
  isNew: false,
});

/** Feedback → Questions: add, change, reorder and delete the questions of each form. */
export function FeedbackQuestionsEditor({ initial }: { initial: Record<FeedbackFormKind, FeedbackQuestion[]> }) {
  const router = useRouter();
  const [sets, setSets] = useState(initial);
  const [kind, setKind] = useState<FeedbackFormKind>("sales");
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const list = sets[kind];
  const shown = list.filter((q) => !q.deleted);
  const deletedCount = list.length - shown.length;

  const start = () => {
    setDraft(list.map(toDraft));
    setError("");
    setMsg("");
  };
  const cancel = () => {
    setDraft(null);
    setError("");
  };
  const change = (i: number, patch: Partial<Draft>) => setDraft((d) => (d ? d.map((x, k) => (k === i ? { ...x, ...patch } : x)) : d));
  const move = (i: number, by: number) =>
    setDraft((d) => {
      if (!d) return d;
      const j = i + by;
      if (j < 1 || j >= d.length) return d; // the overall question stays first
      const copy = [...d];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });
  const remove = (i: number) =>
    setDraft((d) => {
      if (!d) return d;
      const q = d[i];
      if (q.isNew) return d.filter((_, k) => k !== i);
      return d.map((x, k) => (k === i ? { ...x, deleted: true } : x));
    });
  const add = () =>
    setDraft((d) => (d ? [...d, { id: "", type: "stars", label: "", options: "Yes\nNo", only: "", deleted: false, isNew: true }] : d));

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError("");
    try {
      const questions = draft.map((q) => ({
        id: q.id,
        type: q.type,
        label: q.label,
        options: q.options.split(/\n|,/).map((x) => x.trim()).filter(Boolean),
        only: q.only || undefined,
        deleted: q.deleted || undefined,
      }));
      const r = await fetch("/api/staff/feedback/questions", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, questions }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string; questions?: FeedbackQuestion[] };
      if (!r.ok || !j.questions) throw new Error(j.error ?? "Could not save.");
      setSets({ ...sets, [kind]: j.questions });
      setDraft(null);
      setMsg(`✓ ${FORM_TITLES[kind]} questions saved. New feedback links ask these from now on.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="group rounded-3xl bg-white soft-card ring-1 ring-black/5">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-5 sm:p-6">
        <span>
          <span className="block text-lg font-bold">📝 Questions on the feedback forms</span>
          <span className="block text-sm text-black/55">Add, change, reorder or delete the questions customers are asked.</span>
        </span>
        <span className="text-sm text-black/45 transition group-open:rotate-180">▼</span>
      </summary>
      <div className="space-y-4 px-5 pb-6 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                disabled={!!draft}
                onClick={() => {
                  setKind(k);
                  setMsg("");
                }}
                className={`rounded-full px-3.5 py-1.5 text-sm font-semibold disabled:opacity-50 ${k === kind ? "bg-[#161616] text-white" : "ring-1 ring-black/10"}`}
              >
                {FORM_TITLES[k]}
              </button>
            ))}
          </div>
          {draft ? (
            <div className="flex gap-2">
              <button className={primary} disabled={busy} onClick={save}>
                {busy ? "Saving…" : "Save"}
              </button>
              <button className={ghost} disabled={busy} onClick={cancel}>
                Cancel
              </button>
            </div>
          ) : (
            <button className={ghost} onClick={start}>
              ✎ Edit
            </button>
          )}
        </div>
        {error && <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        {msg && <p className="rounded-xl bg-green-50 px-3 py-2 text-sm text-green-800">{msg}</p>}

        {!draft ? (
          <>
            <ol className="space-y-2">
              {shown.map((q, i) => (
                <li key={q.id} className="rounded-2xl bg-black/[0.02] p-3 ring-1 ring-black/5">
                  <p className="text-sm font-semibold">
                    {i + 1}. {q.label}
                  </p>
                  <p className="mt-1 flex flex-wrap gap-1.5 text-xs text-black/55">
                    <span className="rounded-full bg-white px-2 py-0.5 ring-1 ring-black/10">{TYPE_LABEL[q.type]}</span>
                    {q.type === "choice" && <span className="rounded-full bg-white px-2 py-0.5 ring-1 ring-black/10">{q.options.map((o) => o.label).join(" · ")}</span>}
                    {q.only && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-800">{q.only === "staff" ? "Only staff-behaviour complaints" : "Only other complaints"}</span>}
                    {q.id === OVERALL_ID && <span className="rounded-full bg-[#8883d7]/10 px-2 py-0.5 text-[#5b55c9]">Overall rating (always first)</span>}
                  </p>
                </li>
              ))}
            </ol>
            {kind === "complaint" && <p className="text-xs text-black/45">&ldquo;Has your complaint been resolved?&rdquo; is always asked first, before these questions.</p>}
            {deletedCount > 0 && <p className="text-xs text-black/45">{deletedCount} deleted question(s): no longer asked; their old answers still show below.</p>}
          </>
        ) : (
          <>
            <ol className="space-y-3">
              {draft.map((q, i) =>
                q.deleted ? null : (
                  <li key={q.id || `new-${i}`} className="rounded-2xl bg-black/[0.02] p-3 ring-1 ring-black/5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-black/45">
                        Question {draft.slice(0, i + 1).filter((x) => !x.deleted).length}
                        {q.id === OVERALL_ID ? " · overall rating" : ""}
                      </span>
                      {q.id !== OVERALL_ID && (
                        <span className="flex gap-1.5">
                          <button type="button" className={small} disabled={i <= 1} onClick={() => move(i, -1)} aria-label="Move up">
                            ↑
                          </button>
                          <button type="button" className={small} disabled={i >= draft.length - 1} onClick={() => move(i, 1)} aria-label="Move down">
                            ↓
                          </button>
                          <button
                            type="button"
                            className={`${small} text-red-700`}
                            onClick={() => (q.isNew || confirm(`Delete “${q.label}”? Customers won't be asked it any more; old answers stay.`)) && remove(i)}
                          >
                            Delete
                          </button>
                        </span>
                      )}
                    </div>
                    <input className={`${input} mt-2`} placeholder="Question wording" value={q.label} maxLength={200} onChange={(e) => change(i, { label: e.target.value })} />
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                      <label className="flex items-center gap-2">
                        Answer
                        <select
                          className={`${input} w-auto py-1.5`}
                          value={q.type}
                          disabled={!q.isNew}
                          onChange={(e) => change(i, { type: e.target.value as Draft["type"] })}
                        >
                          {(Object.keys(TYPE_LABEL) as Draft["type"][]).map((t) => (
                            <option key={t} value={t}>
                              {TYPE_LABEL[t]}
                            </option>
                          ))}
                        </select>
                      </label>
                      {kind === "complaint" && q.id !== OVERALL_ID && (
                        <label className="flex items-center gap-2">
                          Ask for
                          <select className={`${input} w-auto py-1.5`} value={q.only} onChange={(e) => change(i, { only: e.target.value as Draft["only"] })}>
                            <option value="">All complaints</option>
                            <option value="staff">Only staff-behaviour complaints</option>
                            <option value="other">Only other complaints</option>
                          </select>
                        </label>
                      )}
                    </div>
                    {!q.isNew && q.id !== OVERALL_ID && <p className="mt-1 text-[11px] text-black/40">The answer type of a saved question can&apos;t change (old answers depend on it).</p>}
                    {q.type === "choice" && (
                      <label className="mt-2 block text-xs text-black/55">
                        Choices, one per line (2 to 8)
                        <textarea className={`${input} mt-1`} rows={3} value={q.options} onChange={(e) => change(i, { options: e.target.value })} />
                      </label>
                    )}
                  </li>
                )
              )}
            </ol>
            <button type="button" className={ghost} onClick={add}>
              + Add question
            </button>
          </>
        )}
      </div>
    </details>
  );
}
