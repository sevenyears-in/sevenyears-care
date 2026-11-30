// Free photo check on the website server (no paid AI, nothing installed in the stores).
// The recorders already send every doorway photo (people coming IN) to Care. Here each photo is checked
// with YOLOX (free, Apache-2.0) on the server's processor:
//   1. find the people;
//   2. leave out mannequins and anything that never moves (same box in many photos of that camera);
//   3. staff by uniform colour (black top and trousers / maroon Store Manager shirt), or learned from
//      the manager's "Not a walk-in" / "This is a customer" marks on similar-looking people;
//   4. a customer who was already counted in the last 45 minutes (looks the same) is not counted again.
// The result goes into cctv_events.ai in the same shape the walk-in count (lib/walkins.ts) reads.

import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { supabaseAdmin } from "@/lib/supabase/server";
import { decodeJpeg, decodePersons, iou, look, preprocess, similarity, INPUT, type Box } from "@/lib/vision-core";

type Ort = typeof import("onnxruntime-node");
type Session = import("onnxruntime-node").InferenceSession;

const MODEL = "yolox_s";
const MODEL_URL = `https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/${MODEL}.onnx`;
const RECENT_MIN = 45;

/**
 * Where the doorway line is on each entrance camera (fractions of the photo: left, right, height).
 * The recorder sends a photo when someone crosses this line coming IN, so only the person standing at the
 * line is the one who just walked in; people elsewhere in the photo are already inside.
 * (Perambra channel 9: the walkway right of the mannequin; Vatakara channel 4: just inside the glass door.)
 */
const DOOR_LINES: Record<string, { x1: number; x2: number; y: number }> = {
  PERAMBRA: { x1: 0.55, x2: 0.73, y: 0.33 },
  VATAKARA: { x1: 0.35, x2: 0.48, y: 0.31 },
};

/** Is this person standing at the doorway line (feet just past it, inside the door's width)? */
function atDoor(store: string, b: Box, width: number, height: number) {
  const line = DOOR_LINES[store];
  if (!line) return true; // no line known: everyone counts as before
  const cx = (b.x1 + b.x2) / 2 / width;
  const feet = b.y2 / height;
  const margin = 0.08;
  return cx >= line.x1 - margin && cx <= line.x2 + margin && feet >= line.y - 0.08 && feet <= line.y + 0.15;
}
/** Photos per minute (the server also serves the website). */
const PER_TICK = 40;
/** How far back unchecked photos are picked up (the recorder photos are kept 3 days). */
const BACK_DAYS = 3;

const g = globalThis as unknown as {
  __svSession?: Promise<Session>;
  __svBusy?: boolean;
  __svError?: string | null;
  __svLearned?: Map<string, { at: number; items: { vec: number[]; label: "staff" | "customer" }[] }>;
};

export type ServerPerson = {
  box: [number, number, number, number];
  role: "staff" | "customer" | "static";
  why: string;
  already?: boolean;
  /** Standing at the doorway line (the one who just came in). */
  door?: boolean;
  vec: number[];
  // Shape the Walk-in photos page shows ("What the AI saw").
  clothes: string;
  staff: boolean;
  moving: string;
  new?: boolean;
};

export const serverVisionError = () => g.__svError ?? null;

async function session(): Promise<Session> {
  if (!g.__svSession) {
    g.__svSession = (async () => {
      const dir = path.join(tmpdir(), "sy-vision");
      const file = path.join(dir, `${MODEL}.onnx`);
      const have = await stat(file).then((s) => s.size > 10_000_000).catch(() => false);
      if (!have) {
        await mkdir(dir, { recursive: true });
        const res = await fetch(MODEL_URL, { redirect: "follow" });
        if (!res.ok) throw new Error(`Could not download the free model (${res.status}).`);
        await writeFile(file, Buffer.from(await res.arrayBuffer()));
      }
      const ort: Ort = await import("onnxruntime-node");
      return ort.InferenceSession.create(file, { intraOpNumThreads: 2, interOpNumThreads: 1 });
    })();
    g.__svSession.catch(() => {
      g.__svSession = undefined; // try again next time
    });
  }
  return g.__svSession;
}

async function detect(photo: Uint8Array) {
  const s = await session();
  const ort: Ort = await import("onnxruntime-node");
  const img = decodeJpeg(photo);
  const { tensor, ratio } = preprocess(img);
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", tensor, [1, 3, INPUT, INPUT]) });
  const boxes = decodePersons(out[s.outputNames[0]].data as Float32Array, ratio, img.width, img.height);
  return { img, boxes };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const toBox = (b: [number, number, number, number]): Box => ({ x1: b[0], y1: b[1], x2: b[2], y2: b[3], score: 1 });

type Row = { id: number; store: string; channel: number | null; event_at: string; photo_path: string; ai?: { persons?: ServerPerson[]; engine?: string } | null };

/** Boxes of the recent checked photos of this camera (to find what never moves: mannequins). */
async function recentBoxes(store: string, channel: number | null, before: string) {
  let q = supabaseAdmin
    .from("cctv_events")
    .select("ai")
    .eq("store", store)
    .lt("event_at", before)
    .gte("event_at", new Date(Date.parse(before) - 2 * 86_400_000).toISOString())
    .not("ai_at", "is", null)
    .order("event_at", { ascending: false })
    .limit(80);
  if (channel !== null) q = q.eq("channel", channel);
  const { data } = await q;
  return ((data ?? []) as { ai: Row["ai"] }[])
    .filter((r) => r.ai?.engine === "server")
    .map((r) => (r.ai?.persons ?? []).map((p) => toBox(p.box)));
}

/** Customers already counted at this store in the last minutes. */
async function recentCustomers(store: string, before: string) {
  const { data } = await supabaseAdmin
    .from("cctv_events")
    .select("ai")
    .eq("store", store)
    .lt("event_at", before)
    .gte("event_at", new Date(Date.parse(before) - RECENT_MIN * 60_000).toISOString())
    .not("ai_at", "is", null)
    .limit(300);
  const out: number[][] = [];
  for (const r of (data ?? []) as { ai: Row["ai"] }[]) for (const p of r.ai?.persons ?? []) if (p.role === "customer" && p.door !== false && !p.already && p.vec) out.push(p.vec);
  return out;
}

/** What the manager taught by marking photos of this store. */
async function learned(store: string) {
  g.__svLearned ??= new Map();
  const hit = g.__svLearned.get(store);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
  const items: { vec: number[]; label: "staff" | "customer" }[] = [];
  const { data: marks, error } = await supabaseAdmin.from("camera_ai_marks").select("event_id, verdict").eq("store", store).order("created_at", { ascending: false }).limit(400);
  if (!error && marks?.length) {
    const { data: ev } = await supabaseAdmin.from("cctv_events").select("id, ai").in("id", marks.map((m) => m.event_id));
    const byId = new Map(((ev ?? []) as { id: number; ai: Row["ai"] }[]).map((e) => [Number(e.id), e.ai]));
    for (const m of marks as { event_id: number; verdict: "staff" | "customer" }[]) {
      const persons = (byId.get(Number(m.event_id))?.persons ?? []).filter((p) => p.vec);
      if (!persons.length) continue;
      if (m.verdict === "staff") for (const p of persons) items.push({ vec: p.vec, label: "staff" });
      else {
        // "This is a customer": the person least like the uniform is the customer.
        const c = persons.find((p) => p.role === "customer") ?? persons.find((p) => p.role !== "static") ?? persons[0];
        items.push({ vec: c.vec, label: "customer" });
      }
    }
  }
  g.__svLearned.set(store, { at: Date.now(), items });
  return items;
}

export function forgetLearned(store?: string) {
  if (store) g.__svLearned?.delete(store);
  else g.__svLearned?.clear();
}

/** Check one doorway photo. */
export async function checkPhoto(row: Row, photo: Uint8Array) {
  const { img, boxes } = await detect(photo);
  const [history, recent, taught] = await Promise.all([recentBoxes(row.store, row.channel, row.event_at), recentCustomers(row.store, row.event_at), learned(row.store)]);
  const persons: ServerPerson[] = [];
  for (const b of boxes) {
    const l = look(img, b);
    const vec = l.vec.map(r3);
    const box: [number, number, number, number] = [Math.round(b.x1), Math.round(b.y1), Math.round(b.x2), Math.round(b.y2)];
    // Never moves: the same box in many recent photos of this camera (a mannequin, a poster).
    const seen = history.filter((boxesOf) => boxesOf.some((h) => iou(h, b) > 0.75)).length;
    if (history.length >= 8 && seen >= Math.max(6, history.length * 0.3)) {
      persons.push({ box, role: "static", why: "does not move (mannequin / display)", vec, clothes: "does not move (mannequin / display)", staff: true, moving: "still" });
      continue;
    }
    // "Unsure" (no colour at night, or a black top with other trousers) is not counted as a customer.
    let role: "staff" | "customer" = l.guess === "customer" ? "customer" : "staff";
    let why = l.why;
    // Learned from the manager's marks: the most similar marked person decides.
    let best = 0;
    let bestLabel: "staff" | "customer" | null = null;
    for (const t of taught) {
      const s = similarity(vec, t.vec);
      if (s > best) {
        best = s;
        bestLabel = t.label;
      }
    }
    if (bestLabel && best >= 0.93) {
      role = bestLabel;
      why = `${bestLabel === "staff" ? "looks like someone you marked Not a walk-in" : "looks like a customer you marked"} (${l.why})`;
    }
    const door = atDoor(row.store, b, img.width, img.height);
    const already = role === "customer" && door && recent.some((v) => similarity(vec, v) >= 0.92);
    if (role === "customer" && !door) why = `${why} — already inside, away from the door (not counted)`;
    persons.push({ box, role, why, already, door, vec, clothes: why, staff: role !== "customer", moving: door ? "in" : "inside", new: door && !already });
  }
  const fresh = persons.filter((p) => p.role === "customer" && p.door && !p.already);
  // People coming in together (close to each other) are one party.
  const sorted = [...fresh].sort((a, b) => a.box[0] - b.box[0]);
  let groups = 0;
  let lastRight = -Infinity;
  for (const p of sorted) {
    const w = p.box[2] - p.box[0];
    if (p.box[0] - lastRight > w) groups++;
    lastRight = Math.max(lastRight, p.box[2]);
  }
  return {
    engine: "server" as const,
    model: MODEL,
    people: persons.filter((p) => p.role !== "static").length,
    staff: persons.filter((p) => p.role === "staff").length,
    customers: fresh.length,
    groups: fresh.length ? Math.max(1, groups) : 0,
    direction: "in" as const,
    persons,
    newCustomers: fresh.map((p) => p.why),
  };
}

export async function serverVisionOn() {
  const { loadAiSettings } = await import("@/lib/camera-ai");
  return (await loadAiSettings()).on;
}

/** Every minute: checks the next unchecked doorway photos, oldest first, store by store. */
export async function serverVisionTick(): Promise<string> {
  if (g.__svBusy) return "";
  const { paidAiAllowed } = await import("@/lib/camera-ai");
  if (paidAiAllowed() || !(await serverVisionOn())) return "";
  g.__svBusy = true;
  try {
    const { loadCctv, CCTV_BUCKET } = await import("@/lib/cctv");
    const { links, watch } = await loadCctv(true);
    if (!watch.walkinCode || !links.length) return "";
    const { data } = await supabaseAdmin
      .from("cctv_events")
      .select("id, store, channel, event_at, photo_path")
      .is("ai_at", null)
      .not("photo_path", "is", null)
      .filter("raw->sub_type", "cs", `[${watch.walkinCode}]`)
      .gte("event_at", new Date(Date.now() - BACK_DAYS * 86_400_000).toISOString())
      .order("event_at")
      .limit(PER_TICK);
    const rows = (data ?? []) as Row[];
    if (!rows.length) return "";
    let done = 0;
    for (const r of rows) {
      const link = links.find((l) => l.store === r.store);
      if (!link || (link.channels.length && r.channel !== null && !link.channels.includes(r.channel))) {
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai: { skipped: true } }).eq("id", r.id);
        continue;
      }
      const { data: blob } = await supabaseAdmin.storage.from(CCTV_BUCKET).download(r.photo_path);
      if (!blob) {
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai: { error: "photo missing" } }).eq("id", r.id);
        continue;
      }
      try {
        const ai = await checkPhoto(r, new Uint8Array(await blob.arrayBuffer()));
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai }).eq("id", r.id);
        g.__svError = null;
        done++;
      } catch (e) {
        g.__svError = e instanceof Error ? e.message : String(e);
        return `free photo check error: ${g.__svError}`;
      }
    }
    return done ? `${done} doorway photo(s) checked on the server` : "";
  } finally {
    g.__svBusy = false;
  }
}
