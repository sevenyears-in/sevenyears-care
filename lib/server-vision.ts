// Free photo check on the website server (no paid AI, nothing installed in the stores).
// The recorders already send every doorway photo (people coming IN) to Care. Here each photo is checked
// with YOLOX (free, Apache-2.0) on the server's processor:
//   1. find the people;
//   2. leave out mannequins and anything that never moves (same box in many photos of that camera);
//   3. staff by uniform colour (black top and trousers / maroon Store Manager shirt), or learned from
//      the manager's "Not a walk-in" / "This is a customer" marks on similar-looking people;
//   4. a customer who was already counted in the last 45 minutes (looks the same) is not counted again;
//   5. it keeps learning by itself during the day, and earlier photos are corrected too:
//      - black clothes are the staff uniform (not counted; this colour check can't tell a black burqa apart);
//      - whoever walks in just before a punch on the store's attendance machine is staff (their look that day);
//      - whoever comes in before the store opens is staff;
//      - someone who looks the same in many photos over hours (housekeeping, staff in their own clothes)
//        works there and is not a walk-in;
//      - the billing counter: when a bill is made, the person on the customer side of the counter is a
//        customer, so the same person in the doorway photos before it is counted for sure.
// The result goes into cctv_events.ai in the same shape the walk-in count (lib/walkins.ts) reads.

import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { supabaseAdmin } from "@/lib/supabase/server";
import { decodeJpeg, decodePersons, iou, look, preprocess, similarity, INPUT, type Box } from "@/lib/vision-core";
import { COUNTER_CAMERAS, counterChannel } from "@/lib/counter-cameras";
import { clipCustomer, clipError } from "@/lib/clip-check";

type Ort = typeof import("onnxruntime-node");
type Session = import("onnxruntime-node").InferenceSession;

const MODEL = "yolox_s";
const MODEL_URL = `https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/${MODEL}.onnx`;
const RECENT_MIN = 90;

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
  /** Per store: looks seen all day today (people who work there), and when they were last worked out. */
  __svRegulars?: Map<string, { day: string; at: number; vecs: number[][] }>;
  /** Checked photos of a store-day, kept in memory (store|day → rows), so each photo check doesn't read
   *  hundreds of rows from the database again (that used up the free plan's data transfer). */
  __svDays?: Map<string, { rows: Map<number, DayRow>; maxAiAt: string; checkedAt: number }>;
  __svCounter?: Map<string, { event_at: string; ai: { persons: ServerPerson[] } }[]>;
  __svCounterBusy?: boolean;
  __svCounterLast?: Map<string, number>;
};

type DayRow = { id: number; channel: number | null; event_at: string; ai_at: string | null; ai: { persons: ServerPerson[]; engine?: string; kind?: string; [k: string]: unknown } | null };

/**
 * The checked photos of one store on one day (India time), from memory. The first time a day is needed it
 * is read once; after that only photos checked since (ai_at newer) are read, at most once a minute.
 */
async function dayRows(store: string, day: string): Promise<DayRow[]> {
  g.__svDays ??= new Map();
  const key = `${store}|${day}`;
  let c = g.__svDays.get(key);
  if (c && Date.now() - c.checkedAt < 60_000) return [...c.rows.values()];
  const start = new Date(Date.parse(`${day}T00:00:00+05:30`)).toISOString();
  const end = new Date(Date.parse(`${day}T00:00:00+05:30`) + 86_400_000).toISOString();
  let q = supabaseAdmin
    .from("cctv_events")
    .select("id, channel, event_at, ai_at, ai")
    .eq("store", store)
    .gte("event_at", start)
    .lt("event_at", end)
    .not("ai_at", "is", null)
    .order("ai_at")
    .limit(3000);
  if (c?.maxAiAt) q = q.gt("ai_at", c.maxAiAt);
  const { data, error } = await q;
  if (error) throw error;
  if (!c) {
    c = { rows: new Map(), maxAiAt: "", checkedAt: 0 };
    g.__svDays.set(key, c);
    // Keep only the last few days in memory.
    for (const k of [...g.__svDays.keys()]) if (k.split("|")[1] < istDay(Date.now() - 4 * 86_400_000)) g.__svDays.delete(k);
  }
  for (const r of (data ?? []) as DayRow[]) {
    c.rows.set(Number(r.id), r);
    if (r.ai_at && r.ai_at > c.maxAiAt) c.maxAiAt = r.ai_at;
  }
  c.checkedAt = Date.now();
  return [...c.rows.values()];
}

/** A photo just checked (or corrected) here: put it in the memory copy too. */
function rememberRow(store: string, r: Omit<DayRow, "ai_at">) {
  const c = g.__svDays?.get(`${store}|${istDay(r.event_at)}`);
  if (!c) return;
  c.rows.set(Number(r.id), { ...r, ai_at: new Date().toISOString() });
}

export type ServerPerson = {
  box: [number, number, number, number];
  role: "staff" | "customer" | "static";
  why: string;
  already?: boolean;
  /** Standing at the doorway line (the one who just came in). */
  door?: boolean;
  vec: number[];
  /** Dressed in black (staff uniform or burqa / abaya): decided by the attendance punches, not by looks. */
  dark?: boolean;
  /** Confirmed by a bill at the counter: always a customer (the other checks don't change it). */
  confirmed?: boolean;
  /** People in black at the door: CLIP's opinion that this is a customer (burqa / abaya), 0–1. Shadow only. */
  clip?: number | null;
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

type Row = { id: number; store: string; channel: number | null; event_at: string; photo_path: string; ai?: { persons?: ServerPerson[]; engine?: string; kind?: string } | null };

/** Boxes of the recent checked photos of this camera (to find what never moves: mannequins). */
async function recentBoxes(store: string, channel: number | null, before: string) {
  const t = Date.parse(before);
  const days = [...new Set([istDay(t), istDay(t - 86_400_000), istDay(t - 2 * 86_400_000)])];
  const rows = (await Promise.all(days.map((d) => dayRows(store, d)))).flat();
  return rows
    .filter((r) => r.event_at < before && Date.parse(r.event_at) >= t - 2 * 86_400_000 && (channel === null || r.channel === channel))
    .filter((r) => r.ai?.engine === "server" && r.ai.kind !== "counter")
    .sort((a, b) => (a.event_at < b.event_at ? 1 : -1))
    .slice(0, 80)
    .map((r) => (r.ai?.persons ?? []).map((p) => toBox(p.box)));
}

/** Customers already counted at this store in the last minutes. */
async function recentCustomers(store: string, before: string) {
  const t = Date.parse(before);
  const from = t - RECENT_MIN * 60_000;
  const days = [...new Set([istDay(t), istDay(from)])];
  const data = (await Promise.all(days.map((d) => dayRows(store, d)))).flat().filter((r) => r.event_at < before && Date.parse(r.event_at) >= from);
  const out: { vec: number[]; at: number; dark: boolean }[] = [];
  for (const r of data)
    if (r.ai?.kind !== "counter")
    for (const p of r.ai?.persons ?? []) if (p.role === "customer" && p.door !== false && !p.already && p.vec) out.push({ vec: p.vec, at: Date.parse(r.event_at), dark: isDark(p) });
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
  const regulars = g.__svRegulars?.get(row.store)?.day === istDay(row.event_at) ? g.__svRegulars.get(row.store)!.vecs : [];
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
    // No colour (night camera) is not counted. The maroon Store Manager shirt is staff.
    let role: "staff" | "customer" = l.guess === "customer" ? "customer" : "staff";
    let why = l.why;
    // Black top: the staff uniform. (A black burqa / abaya looks the same to this check; counting every
    // person in black as a customer counted staff walking in and out all day, so black = staff.)
    const dark = l.torso.dark >= 0.5 && !/maroon|night/.test(l.why);
    if (dark) {
      role = "staff";
      why = "black clothes (staff uniform) — not counted";
    }
    // Learned by itself today: this look has been in the store all day (someone who works there).
    if (role === "customer" && !dark && regulars.some((v) => similarity(vec, v) >= SAME_LOOK)) {
      role = "staff";
      why = `same look as someone who works here today (staff punch / seen all day) — not a walk-in (${l.why})`;
    }
    // Learned from the manager's marks: the most similar marked person decides.
    let best = 0;
    let bestLabel: "staff" | "customer" | null = null;
    // (Not for people in black: every black uniform and every burqa look alike in colour.)
    for (const t of dark ? [] : taught) {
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
    // The same customer coming back is counted once. People in black all look alike, so for them only a
    // crossing within the same few minutes is taken as the same person.
    const now = Date.parse(row.event_at);
    const already =
      role === "customer" && door && recent.some((r) => similarity(vec, r.vec) >= 0.92 && (!dark || (r.dark && now - r.at <= 5 * 60_000)));
    if (role === "customer" && !door) why = `${why} — already inside, away from the door (not counted)`;
    // Second opinion (recorded only, the count doesn't use it yet): staff uniform or burqa / abaya?
    const clip = dark && door ? await clipCustomer(img, b) : undefined;
    persons.push({ box, role, why, already, door, vec, dark, ...(clip !== undefined ? { clip } : {}), clothes: why, staff: role !== "customer", moving: door ? "in" : "inside", new: door && !already });
  }
  const ce = persons.some((p) => p.clip === null) ? clipError() : null;
  return { ...summarise(persons), ...(ce ? { clipError: ce.slice(0, 200) } : {}) };
}

/** Check one billing-counter photo: who stands on the customer side (their looks, for the bills). */
export async function checkCounterPhoto(row: Row, photo: Uint8Array) {
  const cam = COUNTER_CAMERAS[row.store];
  const { img, boxes } = await detect(photo);
  const persons: ServerPerson[] = boxes.map((b) => {
    const l = look(img, b);
    const cx = (b.x1 + b.x2) / 2 / img.width;
    const feet = b.y2 / img.height;
    const z = cam?.zone;
    const slantOk = !cam?.slant || cx >= cam.slant[0] + (cam.slant[1] - cam.slant[0]) * feet;
    const front = !!z && slantOk && cx >= z.x1 && cx <= z.x2 && feet >= z.y1 && feet <= z.y2;
    const why = front ? "at the counter, customer side" : "behind the counter / elsewhere";
    return {
      box: [Math.round(b.x1), Math.round(b.y1), Math.round(b.x2), Math.round(b.y2)] as [number, number, number, number],
      role: front ? ("customer" as const) : ("staff" as const),
      why,
      door: false,
      vec: l.vec.map(r3),
      dark: l.torso.dark >= 0.5,
      clothes: why,
      staff: !front,
      moving: "counter",
    };
  });
  return { engine: "server" as const, kind: "counter" as const, model: MODEL, people: 0, staff: 0, customers: 0, groups: 0, persons };
}

/** Counts of one photo from its people. */
function summarise(persons: ServerPerson[]) {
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

const SAME_LOOK = 0.95;
/** Dressed in black (also for photos checked before the flag existed: torso mostly dark). */
function isDark(p: ServerPerson) {
  if (typeof p.dark === "boolean") return p.dark;
  return (p.vec?.[0] ?? 0) >= 0.5 && !/maroon/.test(p.why ?? "");
}
const SEEN_ALL_DAY = "seen in the store all day — works here, not a walk-in";
/** The store day (India time) of a moment. */
function istDay(at: string | number) {
  return new Date(new Date(at).getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/**
 * Self-learning, every few minutes: looks at everyone in today's photos of the store. A look that keeps
 * coming back — in many photos, over more than two hours, also standing inside the store — is someone who
 * works there (staff in their own clothes, housekeeping, a delivery boy), not a customer. Those people are
 * taken out of today's earlier photos too, and new photos use it straight away.
 * A look the manager marked "This is a customer" is never taken out.
 */
export async function relearnDay(store: string, day = istDay(Date.now())) {
  const fetched = (await dayRows(store, day)).filter((r) => r.ai?.engine === "server" && r.ai.persons).sort((a, b) => (a.event_at < b.event_at ? -1 : 1));
  const rows = fetched.filter((r) => r.ai!.kind !== "counter");
  const counterRows = [...fetched.filter((r) => r.ai!.kind === "counter"), ...(g.__svCounter?.get(`${store}|${day}`) ?? [])];
  const all: { row: number; t: number; p: ServerPerson }[] = [];
  rows.forEach((r, row) => {
    for (const p of r.ai!.persons) if (p.role !== "static" && p.vec?.length) all.push({ row, t: Date.parse(r.event_at), p });
  });
  const customerMarks = (await learned(store)).filter((t) => t.label === "customer").map((t) => t.vec);
  const regulars: number[][] = [];
  const markedCustomer = (vec: number[]) => customerMarks.some((v) => similarity(vec, v) >= 0.93);
  // Known staff of the day: who walked in just before punching on the store's attendance machine,
  // and who came in before the store opened.
  const why = new Map<number[], string>();
  const known = await staffOfDay(store, day, rows);
  for (const { vec, reason } of known.seeds) {
    if (markedCustomer(vec)) continue;
    regulars.push(vec);
    why.set(vec, reason);
  }
  const isRegular = (vec: number[]) => {
    if (markedCustomer(vec)) return false;
    const rowsSeen = new Set<number>();
    const hours = new Set<number>();
    let inside = 0;
    let first = Infinity;
    let last = -Infinity;
    for (const o of all) {
      if (isDark(o.p) || similarity(vec, o.p.vec) < SAME_LOOK) continue;
      if (!rowsSeen.has(o.row)) {
        rowsSeen.add(o.row);
        if (o.p.door === false) inside++;
      }
      hours.add(Math.floor(o.t / 3_600_000));
      first = Math.min(first, o.t);
      last = Math.max(last, o.t);
    }
    return rowsSeen.size >= 5 && hours.size >= 2 && last - first >= 90 * 60_000 && inside >= 1;
  };
  const changed = new Set<number>();
  for (const o of all) {
    if (o.p.role !== "customer" || o.p.confirmed) continue;
    if (isDark(o.p)) {
      // Black clothes: staff only when a staff punch matches, or the store was not open yet.
      const reason = o.p.door && known.punchedAt(o.t);
      if (!reason) continue;
      o.p.role = "staff";
      o.p.staff = true;
      o.p.why = o.p.clothes = reason;
      o.p.new = false;
      changed.add(o.row);
      continue;
    }
    if (markedCustomer(o.p.vec)) continue;
    const knownLook = regulars.find((v) => similarity(o.p.vec, v) >= SAME_LOOK);
    if (!knownLook && !isRegular(o.p.vec)) continue;
    if (!knownLook) regulars.push(o.p.vec);
    o.p.role = "staff";
    o.p.staff = true;
    o.p.why = o.p.clothes = `${(knownLook && why.get(knownLook)) || SEEN_ALL_DAY} (${o.p.why.replace(/ — already inside.*$/, "")})`;
    o.p.new = false;
    changed.add(o.row);
  }
  // Confirmed by the bills: the customer at the counter when a bill was made came in through the door
  // before it. That doorway person is a customer, whatever the other checks said.
  for (const c of await billBuyers(store, day, counterRows)) {
    // People in black all look alike: a bill can't tell which of them it was.
    if (c.dark) continue;
    const before = all.filter((o) => o.p.door && o.t <= c.bill && o.t >= c.bill - (c.dark ? 60 : 120) * 60_000 && isDark(o.p) === c.dark);
    let pick: (typeof all)[number] | null = null;
    if (c.dark) {
      // Everyone in black looks alike: the latest person in black who came in before the bill and isn't counted.
      pick = [...before].reverse().find((o) => o.p.role !== "customer" && !o.p.confirmed) ?? null;
    } else {
      let best = 0.93;
      for (const o of before) {
        const s = similarity(o.p.vec, c.vec);
        if (s >= best) {
          best = s;
          pick = o;
        }
      }
    }
    if (!pick || pick.p.confirmed) continue;
    pick.p.confirmed = true;
    if (pick.p.role !== "customer") {
      pick.p.role = "customer";
      pick.p.staff = false;
      pick.p.new = !pick.p.already;
    }
    pick.p.why = pick.p.clothes = `bought at the counter (bill at ${new Date(c.bill + 330 * 60_000).toISOString().slice(11, 16)}) — customer`;
    changed.add(pick.row);
  }
  g.__svRegulars ??= new Map();
  if (day === istDay(Date.now())) g.__svRegulars.set(store, { day, at: Date.now(), vecs: regulars });
  for (const row of changed) {
    const r = rows[row];
    const ai = { ...r.ai!, ...summarise(r.ai!.persons) };
    await supabaseAdmin.from("cctv_events").update({ ai }).eq("id", r.id);
    rememberRow(store, { ...r, ai });
  }
  return changed.size;
}

/**
 * The customers seen at the billing counter when each bill of the day was made (one look per bill):
 * the person on the customer side in the counter photo nearest to the bill time (up to 8 minutes before
 * or 1 minute after).
 */
async function billBuyers(store: string, day: string, counterRows: { event_at: string; ai: { persons: ServerPerson[] } | null }[]) {
  const out: { bill: number; vec: number[]; dark: boolean }[] = [];
  if (!counterRows.length) return out;
  const { data } = await supabaseAdmin
    .from("sales_invoices")
    .select("billed_at, status")
    .ilike("store", store)
    .eq("invoice_date", day)
    .not("billed_at", "is", null)
    .limit(2000);
  for (const b of (data ?? []) as { billed_at: string; status: string | null }[]) {
    if (/void|draft/i.test(b.status ?? "")) continue;
    const bill = Date.parse(b.billed_at);
    let best: { d: number; p: ServerPerson } | null = null;
    for (const r of counterRows) {
      const t = Date.parse(r.event_at);
      if (t < bill - 8 * 60_000 || t > bill + 60_000) continue;
      for (const p of r.ai?.persons ?? []) {
        if (p.role !== "customer" || !p.vec?.length) continue;
        const d = Math.abs(t - bill);
        if (!best || d < best.d) best = { d, p };
      }
    }
    if (best) out.push({ bill, vec: best.p.vec, dark: isDark(best.p) });
  }
  return out;
}

/**
 * Looks of the people who work at the store that day, learned without anyone marking:
 *  - the person who came through the door in the few minutes before each punch on the store's
 *    attendance machine (staff arriving, coming back from lunch);
 *  - everyone who came in before the store was opened.
 */
async function staffOfDay(store: string, day: string, rows: { event_at: string; ai: { persons: ServerPerson[] } | null }[]) {
  const out: { vec: number[]; reason: string }[] = [];
  const punches: number[] = [];
  let openedAt: number | null = null;
  const doorPeople = (from: number, to: number) =>
    rows
      .filter((r) => {
        const t = Date.parse(r.event_at);
        return t >= from && t <= to;
      })
      // Not people in black: their look matches every black uniform and every burqa (handled by punch time).
      .flatMap((r) => (r.ai?.persons ?? []).filter((p) => p.role !== "static" && p.door && p.vec?.length && !isDark(p) && !p.confirmed));
  try {
    const { deviceStores, loadOpenClose } = await import("@/lib/store-open-close");
    const devices = Object.entries(await deviceStores())
      .filter(([, st]) => st === store)
      .map(([d]) => d);
    const start = Date.parse(`${day}T00:00:00+05:30`);
    if (devices.length) {
      const { data } = await supabaseAdmin
        .from("attendance_punches")
        .select("emp_code, punch_time")
        .in("device", devices)
        .gte("punch_time", new Date(start).toISOString())
        .lt("punch_time", new Date(start + 86_400_000).toISOString())
        .limit(1000);
      // Coming-in punches: each person's 1st, 3rd, … punch of the day (2nd, 4th, … are going out).
      const byPerson = new Map<string, number[]>();
      for (const p of (data ?? []) as { emp_code: string; punch_time: string }[]) byPerson.set(p.emp_code, [...(byPerson.get(p.emp_code) ?? []), Date.parse(p.punch_time)]);
      for (const times of byPerson.values()) times.sort((a, b) => a - b).forEach((t, i) => i % 2 === 0 && punches.push(t));
      for (const p of (data ?? []) as { punch_time: string }[]) {
        const at = Date.parse(p.punch_time);
        const people = doorPeople(at - 5 * 60_000, at + 2 * 60_000);
        // Only when it is clear who it was (one or two people at the door then).
        if (people.length && people.length <= 2) for (const q of people) out.push({ vec: q.vec, reason: "came in just before a staff punch on the attendance machine — staff" });
      }
    }
    const oc = await loadOpenClose(store, day);
    if (oc?.openedAt) {
      openedAt = Date.parse(oc.openedAt);
      for (const q of doorPeople(start, Date.parse(oc.openedAt) + 2 * 60_000)) out.push({ vec: q.vec, reason: "came in before the store opened — staff" });
    }
  } catch {
    // Attendance not available: the other checks still run.
  }
  // Each coming-in punch belongs to ONE person in black who came through the door just before it
  // (staff walk in, then punch; the recorder and machine clocks differ a little). The nearest one is taken,
  // so a customer in a burqa who happens to come in at the same time is still counted.
  const darkAtDoor = rows
    .flatMap((r) => (r.ai?.persons ?? []).filter((p) => p.door && p.role !== "static" && isDark(p)).map(() => Date.parse(r.event_at)))
    .sort((a, b) => a - b);
  const claimed = new Map<number, number>(); // entry time → how many people in black at that time are staff
  for (const at of [...punches].sort((a, b) => a - b)) {
    let best: number | null = null;
    for (const t of darkAtDoor) {
      if (t < at - 8 * 60_000 || t > at + 3 * 60_000) continue;
      const free = darkAtDoor.filter((x) => x === t).length - (claimed.get(t) ?? 0);
      if (free <= 0) continue;
      if (best === null || Math.abs(at - t) < Math.abs(at - best)) best = t;
    }
    if (best !== null) claimed.set(best, (claimed.get(best) ?? 0) + 1);
  }
  const used = new Map<number, number>();
  /** Why a person in black who came in at this moment is staff, or null (then: a customer). */
  const punchedAt = (t: number) => {
    if (openedAt !== null && t <= openedAt + 2 * 60_000) return "black uniform, came in before the store opened — staff";
    const n = used.get(t) ?? 0;
    if (n < (claimed.get(t) ?? 0)) {
      used.set(t, n + 1);
      return "black uniform, matched to a staff punch on the attendance machine — staff";
    }
    return null;
  };
  return { seeds: out, punchedAt };
}

export async function serverVisionOn() {
  const { loadAiSettings } = await import("@/lib/camera-ai");
  return (await loadAiSettings()).on;
}

/** Every minute: checks the next unchecked doorway photos, oldest first, store by store. */
/**
 * A billing-counter photo (camera count on), checked straight away and kept in the server's memory only:
 * the photo is never uploaded and nothing is written to the database. Only the customer-side people's
 * looks are kept, for matching the day's bills. At most one photo per store every 20 seconds, one at a
 * time, so the counter camera can never slow the website down.
 */
export async function counterPhotoInMemory(store: string, at: number, photo: Blob) {
  if (!COUNTER_CAMERAS[store] || g.__svCounterBusy) return;
  g.__svCounterLast ??= new Map();
  if (Date.now() - (g.__svCounterLast.get(store) ?? 0) < 20_000) return;
  g.__svCounterLast.set(store, Date.now());
  g.__svCounterBusy = true;
  try {
    const event_at = new Date(at).toISOString();
    const ai = await checkCounterPhoto({ id: 0, store, channel: counterChannel(store), event_at, photo_path: "" }, new Uint8Array(await photo.arrayBuffer()));
    const persons = ai.persons.filter((p) => p.role === "customer");
    if (!persons.length) return;
    g.__svCounter ??= new Map();
    const day = istDay(at);
    const key = `${store}|${day}`;
    const list = g.__svCounter.get(key) ?? [];
    list.push({ event_at, ai: { persons } });
    if (list.length > 3000) list.splice(0, list.length - 3000);
    g.__svCounter.set(key, list);
    for (const k of [...g.__svCounter.keys()]) if (k.split("|")[1] < istDay(Date.now() - 86_400_000)) g.__svCounter.delete(k);
  } finally {
    g.__svCounterBusy = false;
  }
}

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
    // Learn from today's photos every 10 minutes (and correct earlier photos).
    let fixed = 0;
    for (const store of [...new Set(links.map((l) => l.store))]) {
      const last = g.__svRegulars?.get(store);
      if (last && last.day === istDay(Date.now()) && Date.now() - last.at < 10 * 60_000) continue;
      fixed += await relearnDay(store).catch(() => 0);
    }
    const learnedNote = fixed ? `${fixed} earlier photo(s) corrected (seen all day — works there)` : "";
    if (!rows.length) return learnedNote;
    let done = 0;
    const earlierDays = new Set<string>();
    for (const r of rows) {
      const link = links.find((l) => l.store === r.store);
      const isCounter = r.channel !== null && r.channel === counterChannel(r.store);
      if (!link || (!isCounter && link.channels.length && r.channel !== null && !link.channels.includes(r.channel))) {
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai: { skipped: true } }).eq("id", r.id);
        continue;
      }
      const { data: blob } = await supabaseAdmin.storage.from(CCTV_BUCKET).download(r.photo_path);
      if (!blob) {
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai: { error: "photo missing" } }).eq("id", r.id);
        continue;
      }
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const ai = isCounter ? await checkCounterPhoto(r, bytes) : await checkPhoto(r, bytes);
        await supabaseAdmin.from("cctv_events").update({ ai_at: new Date().toISOString(), ai }).eq("id", r.id);
        rememberRow(r.store, { id: r.id, channel: r.channel, event_at: r.event_at, ai: ai as DayRow["ai"] });
        g.__svError = null;
        done++;
        if (istDay(r.event_at) !== istDay(Date.now())) earlierDays.add(`${r.store}|${istDay(r.event_at)}`);
      } catch (e) {
        g.__svError = e instanceof Error ? e.message : String(e);
        return `free photo check error: ${g.__svError}`;
      }
    }
    // Photos of earlier days checked now (e.g. after a re-check): learn from those days too.
    for (const k of earlierDays) {
      const [store, day] = k.split("|");
      fixed += await relearnDay(store, day).catch(() => 0);
    }
    return [done ? `${done} doorway photo(s) checked on the server` : "", fixed ? `${fixed} earlier photo(s) corrected (seen all day — works there)` : ""].filter(Boolean).join("; ");
  } finally {
    g.__svBusy = false;
  }
}
