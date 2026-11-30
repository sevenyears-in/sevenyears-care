"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

const CATS: [string, string][] = [
  ["customer", "Customer"],
  ["staff", "Staff"],
  ["store_manager", "Store Manager"],
  ["unclassified", "Can't tell"],
  ["non_human", "Not a person"],
];

/** Verify / correct one camera event. Verified corrections are what the local model learns from. */
export function VisionEventReview({ id, category, age, note, verified }: { id: string; category: string; age: string; note: string | null; verified: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [cat, setCat] = useState(category === "staff_unknown_role" ? "staff" : category);
  const [ag, setAg] = useState(age);
  const [text, setText] = useState(note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/staff/vision", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event_id: id, ...body }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Could not save.");
      setEditing(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };
  if (!editing)
    return (
      <div className="flex flex-wrap gap-2">
        {!verified && category !== "unclassified" && category !== "staff_unknown_role" && (
          <button type="button" disabled={busy} onClick={() => save({})} className="rounded-full bg-emerald-600 px-3 py-1 text-xs font-semibold text-white disabled:opacity-50">
            ✓ Correct
          </button>
        )}
        <button type="button" onClick={() => setEditing(true)} className="rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-black/15">
          Edit
        </button>
        {error && <span className="text-xs text-red-700">{error}</span>}
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <select value={cat} onChange={(e) => setCat(e.target.value)} className="rounded-lg border border-black/15 px-2 py-1">
        {CATS.map(([k, l]) => (
          <option key={k} value={k}>{l}</option>
        ))}
      </select>
      <select value={ag} onChange={(e) => setAg(e.target.value)} className="rounded-lg border border-black/15 px-2 py-1">
        <option value="adult">Adult</option>
        <option value="child">Child</option>
        <option value="unknown">Age unknown</option>
      </select>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Note (optional)" className="w-40 rounded-lg border border-black/15 px-2 py-1" />
      <button type="button" disabled={busy} onClick={() => save({ category: cat, age: ag, note: text })} className="rounded-full bg-[#8883d7] px-3 py-1 font-semibold text-white disabled:opacity-50">
        {busy ? "Saving…" : "Save"}
      </button>
      <button type="button" disabled={busy} onClick={() => setEditing(false)} className="rounded-full px-3 py-1 font-semibold ring-1 ring-black/15">
        Cancel
      </button>
      {error && <span className="text-red-700">{error}</span>}
    </div>
  );
}
