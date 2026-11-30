// Local vision engine (sy-vision) — the Care side (server only).
//
// The engine runs on a PC that can reach the stores' VIGI recorders. It detects, tracks and counts
// people at each entrance camera locally (no paid AI), and sends Care one event per confirmed crossing
// (entry / exit) with an evidence photo, plus a health report every minute. Care keeps the business
// rules: customer footfall, staff movements, first entry / last exit, review and corrections.
//
//   Engine → POST /api/vision/events   (x-vision-key)   idempotent by event_id
//   Engine → POST /api/vision/health   (x-vision-key)
//   Engine → GET  /api/vision/config   (x-vision-key)   cameras, zones, uniform settings, model, logo refs
//   Engine → GET  /api/vision/training (x-vision-key)   verified photos for controlled retraining
//   Engine → POST /api/vision/model    (x-vision-key)   a new uniform model (deployed only if not worse)
//
// Times: event_at is when the crossing happened (camera / footage time); processed_at and received_at
// are kept separately, and op_day (the operational day) always comes from event_at — a late delivery
// can never move an event to another day.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/server";
import { istNow } from "@/lib/business-day";

export const VISION_BUCKET = "vision-photos";
const KEY = "vision_engine";
/** Health older than this: the engine is not reporting → counting unavailable. */
const HEALTH_STALE_MIN = 4;
/** Event photos are kept this long (opening / closing / letter / verified ones longer). */
const PHOTO_DAYS = 30;
const KEPT_PHOTO_DAYS = 400;

export const CATEGORIES = ["customer", "staff", "store_manager", "staff_unknown_role", "unclassified", "non_human"] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Record<Category, string> = {
  customer: "Customer",
  staff: "Staff",
  store_manager: "Store Manager",
  staff_unknown_role: "Staff (role not seen — night picture)",
  unclassified: "Unclassified person",
  non_human: "Not a person (mannequin / object)",
};

export type Zone = [number, number][];
export type VisionCamera = {
  camera_id: string;
  store: string;
  name: string;
  enabled: boolean;
  fps: number;
  roi: [number, number, number, number] | null;
  zone_outside: Zone | null;
  zone_threshold: Zone | null;
  zone_inside: Zone | null;
  exclusions: Zone[];
  tuning: Record<string, number | boolean>;
  open_confirm_min: number;
  close_confirm_min: number;
  updated_at?: string;
  updated_by?: string | null;
};

/** What an administrator may tune per camera (names used by the engine), with allowed ranges. */
export const TUNING: Record<string, { label: string; min: number; max: number; step: number; def: number; help: string }> = {
  min_score: { label: "Human detection sensitivity", min: 0.15, max: 0.8, step: 0.05, def: 0.3, help: "Lower = finds people in poor light but more false shapes. Counting still needs a full crossing." },
  track_high: { label: "Tracking confidence", min: 0.3, max: 0.9, step: 0.05, def: 0.5, help: "Score needed to START following a person." },
  min_hits: { label: "Frames before a person is trusted", min: 2, max: 10, step: 1, def: 3, help: "A single-frame detection never counts." },
  confirm_frames: { label: "Event confirmation (frames)", min: 1, max: 8, step: 1, def: 2, help: "Frames seen inside (entry) / outside (exit) before the crossing is confirmed." },
  static_sec: { label: "Stationary object after (seconds)", min: 15, max: 600, step: 5, def: 45, help: "A shape that has not moved at all for this long is treated as a mannequin / object until it moves." },
  static_forget_h: { label: "Forget a moved mannequin's old place after (hours)", min: 1, max: 72, step: 1, def: 6, help: "" },
  evidence_sec: { label: "Evidence photo window (seconds)", min: 0.5, max: 5, step: 0.5, def: 2, help: "Best photo chosen from this long after entering / before leaving." },
};

// ---------------------------------------------------------------------------------------------
// Engine key and settings
// ---------------------------------------------------------------------------------------------

type EngineSettings = {
  key: string | null;
  keyCreatedAt: string | null;
  snapshotRequest: number;
  uniform: Record<string, number>;
};
const DEFAULT_SETTINGS: EngineSettings = { key: null, keyCreatedAt: null, snapshotRequest: 0, uniform: {} };

export async function loadEngineSettings(): Promise<EngineSettings> {
  const { data } = await supabaseAdmin.from("app_settings").select("value").eq("key", KEY).maybeSingle();
  return { ...DEFAULT_SETTINGS, ...((data?.value as Partial<EngineSettings>) ?? {}) };
}
async function saveEngineSettings(s: EngineSettings) {
  const { error } = await supabaseAdmin.from("app_settings").upsert({ key: KEY, value: s, updated_at: new Date().toISOString() });
  if (error) throw error;
}
export async function newEngineKey(): Promise<string> {
  const s = await loadEngineSettings();
  const key = `syv_${randomBytes(24).toString("base64url")}`;
  await saveEngineSettings({ ...s, key, keyCreatedAt: new Date().toISOString() });
  return key;
}
export async function requestSnapshots() {
  const s = await loadEngineSettings();
  await saveEngineSettings({ ...s, snapshotRequest: Date.now() / 1000 });
}
export async function saveUniformSettings(u: Record<string, unknown>) {
  const s = await loadEngineSettings();
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(u)) {
    const n = Number(v);
    if (/^[a-z_]+$/.test(k) && Number.isFinite(n)) clean[k] = n;
  }
  await saveEngineSettings({ ...s, uniform: clean });
}

/** Checks the engine's key (x-vision-key). */
export async function engineAuthorised(request: Request): Promise<boolean> {
  const got = request.headers.get("x-vision-key") ?? "";
  const { key } = await loadEngineSettings();
  if (!key || got.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(key));
}

// ---------------------------------------------------------------------------------------------
// Cameras
// ---------------------------------------------------------------------------------------------

const unit = (n: unknown) => Math.min(1, Math.max(0, Math.round(Number(n) * 10000) / 10000));
function cleanZone(z: unknown): Zone | null {
  if (!Array.isArray(z)) return null;
  const pts = z.filter((p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(Number(v)))).map((p) => [unit(p[0]), unit(p[1])] as [number, number]);
  return pts.length >= 3 ? pts.slice(0, 40) : null;
}

export function cleanCamera(c: Partial<VisionCamera>): VisionCamera {
  const id = String(c.camera_id ?? "").trim().toUpperCase().replace(/[^A-Z0-9_-]+/g, "-").slice(0, 40);
  const store = String(c.store ?? "").trim().toUpperCase().slice(0, 60);
  if (!id || !store) throw new Error("Camera ID and store are required.");
  const tuning: Record<string, number | boolean> = {};
  for (const [k, spec] of Object.entries(TUNING)) {
    const n = Number((c.tuning ?? {})[k]);
    if (Number.isFinite(n) && n >= spec.min && n <= spec.max) tuning[k] = n;
  }
  if (typeof c.tuning?.require_threshold === "boolean") tuning.require_threshold = c.tuning.require_threshold;
  const roi = Array.isArray(c.roi) && c.roi.length === 4 ? (c.roi.map(unit) as [number, number, number, number]) : null;
  const fps = Number(c.fps);
  const mins = (v: unknown, d: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 && n <= 120 ? n : d;
  };
  return {
    camera_id: id,
    store,
    name: String(c.name ?? "").trim().slice(0, 80),
    enabled: c.enabled !== false,
    fps: Number.isFinite(fps) && fps >= 1 && fps <= 15 ? fps : 4,
    roi: roi && roi[2] > roi[0] && roi[3] > roi[1] ? roi : null,
    zone_outside: cleanZone(c.zone_outside),
    zone_threshold: cleanZone(c.zone_threshold),
    zone_inside: cleanZone(c.zone_inside),
    exclusions: (Array.isArray(c.exclusions) ? c.exclusions : []).map(cleanZone).filter((z): z is Zone => Boolean(z)).slice(0, 12),
    tuning,
    open_confirm_min: mins(c.open_confirm_min, 10),
    close_confirm_min: mins(c.close_confirm_min, 20),
  };
}

export async function listCameras(): Promise<VisionCamera[]> {
  const { data, error } = await supabaseAdmin.from("vision_cameras").select("*").order("store").order("camera_id");
  if (error) return []; // table not created yet
  return (data ?? []) as VisionCamera[];
}

export async function saveCamera(c: Partial<VisionCamera>, by: string) {
  const cam = cleanCamera(c);
  const { error } = await supabaseAdmin.from("vision_cameras").upsert({ ...cam, updated_at: new Date().toISOString(), updated_by: by });
  if (error) throw error;
  return cam;
}

export async function deleteCamera(id: string) {
  const { error } = await supabaseAdmin.from("vision_cameras").delete().eq("camera_id", id);
  if (error) throw error;
}

/** Stores that have an enabled vision camera. */
export async function visionStores(): Promise<Set<string>> {
  return new Set((await listCameras()).filter((c) => c.enabled).map((c) => c.store));
}

// ---------------------------------------------------------------------------------------------
// Engine API: config, events, health, training, model
// ---------------------------------------------------------------------------------------------

export async function engineConfig() {
  const [cams, s, refs, model] = await Promise.all([
    listCameras(),
    loadEngineSettings(),
    supabaseAdmin.from("vision_refs").select("id, kind, path").in("kind", ["logo"]).limit(50),
    supabaseAdmin.from("vision_models").select("version, model").eq("deployed", true).maybeSingle(),
  ]);
  const refList = ((refs.data ?? []) as { id: string; kind: string; path: string }[]);
  const signed = refList.length ? (await supabaseAdmin.storage.from(VISION_BUCKET).createSignedUrls(refList.map((r) => r.path), 3600)).data ?? [] : [];
  return {
    generated_at: Date.now() / 1000,
    snapshot_request: s.snapshotRequest,
    uniform: s.uniform,
    cameras: cams.map((c) => ({ ...c, tuning: { ...c.tuning } })),
    logo_refs: refList.map((r, i) => ({ name: `${r.id}.${r.path.split(".").pop()}`, url: signed[i]?.signedUrl })).filter((r) => r.url),
    model: model.data ? { version: (model.data as { version: string }).version, json: (model.data as { model: unknown }).model } : null,
  };
}

const istDate = (ms: number) => istNow(new Date(ms)).date;
const secToIso = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 1.5e9 ? new Date(n * 1000).toISOString() : null;
};

export type IngestResult = { ok: true; duplicate: boolean } | { ok: false; error: string };

export async function ingestEvent(b: Record<string, unknown>): Promise<IngestResult> {
  const eventId = String(b.event_id ?? "");
  if (!/^[a-f0-9]{12,40}$/.test(eventId)) return { ok: false, error: "bad event_id" };
  const kind = b.kind === "entry" || b.kind === "exit" ? b.kind : null;
  const eventAt = secToIso(b.event_at);
  if (!kind || !eventAt) return { ok: false, error: "bad kind / event_at" };
  const eventMs = Date.parse(eventAt);
  if (eventMs > Date.now() + 5 * 60_000) return { ok: false, error: "event time is in the future (engine PC clock?)" };
  const camId = String(b.camera_id ?? "").slice(0, 40);
  const cam = (await listCameras()).find((c) => c.camera_id === camId);
  if (!cam) return { ok: false, error: `unknown camera ${camId}` };
  const { data: existing } = await supabaseAdmin.from("vision_events").select("event_id").eq("event_id", eventId).maybeSingle();
  if (existing) return { ok: true, duplicate: true };

  const cls = (b.classification && typeof b.classification === "object" ? b.classification : {}) as Record<string, unknown>;
  const category: Category = CATEGORIES.includes(cls.category as Category) ? (cls.category as Category) : "unclassified";
  const age = cls.age === "adult" || cls.age === "child" ? cls.age : "unknown";
  const flags = [...(Array.isArray(b.flags) ? b.flags : []), ...(Array.isArray(cls.flags) ? cls.flags : [])].map(String).slice(0, 20);
  const confidence = Number(b.confidence);
  // Anything the engine could not establish is flagged for a person to check — never forced.
  const needsReview = category === "unclassified" || category === "staff_unknown_role" || flags.some((f) => /possible_|started_on_threshold|skipped_threshold/.test(f)) || !(confidence >= 0.6);
  const opDay = istDate(eventMs);
  let photoPath: string | null = null;
  if (typeof b.photo_b64 === "string" && b.photo_b64.length > 100) {
    const bytes = Buffer.from(b.photo_b64, "base64");
    if (bytes.length <= 5 * 1024 * 1024) {
      photoPath = `${cam.store.replace(/[^A-Z0-9]+/g, "-")}/${opDay}/${eventId}.jpg`;
      const { error } = await supabaseAdmin.storage.from(VISION_BUCKET).upload(photoPath, bytes, { contentType: "image/jpeg", upsert: true });
      if (error) {
        console.warn("vision photo upload failed:", error.message);
        photoPath = null;
      }
    }
  }
  const { error } = await supabaseAdmin.from("vision_events").insert({
    event_id: eventId,
    camera_id: cam.camera_id,
    store: cam.store,
    kind,
    event_at: eventAt,
    processed_at: secToIso(b.processed_at),
    photo_at: secToIso(b.photo_at),
    op_day: opDay,
    photo_path: photoPath,
    track_id: Number.isFinite(Number(b.track_id)) ? Number(b.track_id) : null,
    confidence: Number.isFinite(confidence) ? confidence : null,
    flags,
    box: Array.isArray(b.box) ? b.box.slice(0, 4) : null,
    classification: cls,
    category,
    age,
    source: b.source === "recovery" ? "recovery" : "live",
    review_status: needsReview ? "needs_review" : null,
  });
  if (error) {
    if (/duplicate key/i.test(error.message)) return { ok: true, duplicate: true };
    return { ok: false, error: error.message };
  }
  return { ok: true, duplicate: false };
}

export async function saveHealth(b: Record<string, unknown>) {
  const now = new Date().toISOString();
  const cams = Array.isArray(b.cameras) ? (b.cameras as Record<string, unknown>[]) : [];
  const engine = { ...b, cameras: cams.map((c) => ({ ...c, snapshot_b64: undefined })) };
  await supabaseAdmin.from("app_settings").upsert({ key: "vision_engine_status", value: { ...engine, reported_at: now }, updated_at: now });
  for (const c of cams) {
    const id = String(c.camera_id ?? "").slice(0, 40);
    if (!id) continue;
    const state = String(c.state ?? "unknown").slice(0, 40);
    let snapshot: string | undefined;
    if (typeof c.snapshot_b64 === "string" && c.snapshot_b64.length > 100) {
      const path = `snapshots/${id}.jpg`;
      const { error } = await supabaseAdmin.storage.from(VISION_BUCKET).upload(path, Buffer.from(c.snapshot_b64, "base64"), { contentType: "image/jpeg", upsert: true });
      if (!error) snapshot = now;
    }
    const { data: prev } = await supabaseAdmin.from("vision_health").select("payload").eq("camera_id", id).maybeSingle();
    const payload = { ...c, snapshot_b64: undefined, snapshot_at: snapshot ?? (prev?.payload as { snapshot_at?: string } | null)?.snapshot_at ?? null };
    await supabaseAdmin.from("vision_health").upsert({ camera_id: id, store: String(c.store ?? ""), state, payload, reported_at: now });
    await supabaseAdmin.from("vision_health_log").insert({ camera_id: id, store: String(c.store ?? ""), state, at: now });
  }
}

/** Verified photos for retraining (labels confirmed by a manager). */
export async function trainingSet() {
  const { data } = await supabaseAdmin
    .from("vision_events")
    .select("event_id, camera_id, event_at, photo_path, box, corrected_category, category, review_status")
    .eq("review_status", "verified")
    .not("photo_path", "is", null)
    .order("event_at", { ascending: false })
    .limit(3000);
  const rows = (data ?? []) as { event_id: string; camera_id: string; event_at: string; photo_path: string; box: number[] | null; corrected_category: string | null; category: string }[];
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const part = rows.slice(i, i + 200);
    const { data: signed } = await supabaseAdmin.storage.from(VISION_BUCKET).createSignedUrls(part.map((r) => r.photo_path), 3600);
    part.forEach((r, k) => {
      const url = signed?.[k]?.signedUrl;
      const label = r.corrected_category ?? r.category;
      if (url) out.push({ event_id: r.event_id, camera_id: r.camera_id, event_at: r.event_at, url, box: r.box, label, verified: true });
    });
  }
  const { data: cur } = await supabaseAdmin.from("vision_models").select("model").eq("deployed", true).maybeSingle();
  return { examples: out, current: (cur as { model: unknown } | null)?.model ?? null };
}

/** A model uploaded by train.py. Stored; deployed only when it is not worse than the deployed one. */
export async function receiveModel(m: Record<string, unknown>) {
  const version = String(m.version ?? "").slice(0, 60);
  if (!/^uniform-\d{8}-\d{4}$/.test(version)) throw new Error("bad model version");
  const test = (m.test ?? null) as { accuracy?: number } | null;
  const base = (m.baseline ?? null) as { accuracy?: number } | null;
  const better = !base || (test?.accuracy ?? 0) >= (base.accuracy ?? 0);
  await supabaseAdmin.from("vision_models").upsert({ version, model: m, test, baseline: base, deployed: false });
  if (better) await deployModel(version, "engine (train.py)");
  return { version, deployed: better };
}

export async function deployModel(version: string | null, by: string) {
  await supabaseAdmin.from("vision_models").update({ deployed: false }).eq("deployed", true);
  if (version) await supabaseAdmin.from("vision_models").update({ deployed: true, deployed_at: new Date().toISOString(), deployed_by: by }).eq("version", version);
}

// ---------------------------------------------------------------------------------------------
// Status (what the dashboards may say about a store's camera counting)
// ---------------------------------------------------------------------------------------------

export type CountStatus =
  | "ok" // camera online and processing normally
  | "no_movement" // processing normally, nobody crossed yet
  | "counting_unavailable" // camera online but the counting service is not running / not reporting
  | "camera_disconnected"
  | "delayed" // events still being delivered (engine backlog)
  | "restored" // working again after a gap today (gap shown)
  | "not_set_up";

export const STATUS_TEXT: Record<CountStatus, string> = {
  ok: "Camera online, counting normally",
  no_movement: "Counting normally — no one has crossed the entrance yet",
  counting_unavailable: "Counting service unavailable — the count below is NOT complete",
  camera_disconnected: "Camera disconnected — the count below is NOT complete",
  delayed: "Data processing delayed — events are still arriving",
  restored: "Service restored — there was a gap today (see below)",
  not_set_up: "Camera counting is not set up for this store",
};

type HealthRow = { camera_id: string; store: string; state: string; payload: Record<string, unknown>; reported_at: string };

export async function healthOf(store?: string): Promise<HealthRow[]> {
  let q = supabaseAdmin.from("vision_health").select("camera_id, store, state, payload, reported_at");
  if (store) q = q.eq("store", store);
  const { data, error } = await q;
  if (error) return [];
  return (data ?? []) as HealthRow[];
}

/** Gaps in processing on a day (from the health log): periods when the engine did not report "ok". */
export async function gapsOf(cameraIds: string[], day: string): Promise<{ from: string; to: string; state: string }[]> {
  if (!cameraIds.length) return [];
  const from = Date.parse(`${day}T00:00:00+05:30`);
  const to = Math.min(Date.now(), from + 86_400_000);
  const { data } = await supabaseAdmin
    .from("vision_health_log")
    .select("camera_id, state, at")
    .in("camera_id", cameraIds)
    .gte("at", new Date(from).toISOString())
    .lt("at", new Date(to).toISOString())
    .order("at")
    .limit(5000);
  const rows = (data ?? []) as { camera_id: string; state: string; at: string }[];
  const gaps: { from: string; to: string; state: string }[] = [];
  let lastOk = from;
  let cur: { from: number; state: string } | null = null;
  const close = (end: number) => {
    if (cur && end - cur.from >= 3 * 60_000) gaps.push({ from: new Date(cur.from).toISOString(), to: new Date(end).toISOString(), state: cur.state });
    cur = null;
  };
  for (const r of rows) {
    const t = Date.parse(r.at);
    if (t - lastOk > HEALTH_STALE_MIN * 60_000 && !cur) cur = { from: lastOk, state: "no_report" };
    if (r.state === "ok") {
      close(t);
      lastOk = t;
    } else if (!cur) cur = { from: t, state: r.state };
  }
  if (!cur && to - lastOk > HEALTH_STALE_MIN * 60_000) cur = { from: lastOk, state: rows.length ? "no_report" : "no_data" };
  close(to);
  return gaps;
}

export async function storeStatus(store: string, day: string): Promise<{ status: CountStatus; note: string; gaps: { from: string; to: string; state: string }[]; cameras: HealthRow[] }> {
  const cams = (await listCameras()).filter((c) => c.enabled && c.store === store);
  if (!cams.length) return { status: "not_set_up", note: STATUS_TEXT.not_set_up, gaps: [], cameras: [] };
  const health = (await healthOf(store)).filter((h) => cams.some((c) => c.camera_id === h.camera_id));
  const today = istNow().date;
  const gaps = await gapsOf(cams.map((c) => c.camera_id), day);
  if (day !== today) return { status: gaps.length ? "restored" : "ok", note: gaps.length ? "Some periods were not processed (see gaps)." : "Processed all day.", gaps, cameras: health };
  const stale = (h: HealthRow) => Date.now() - Date.parse(h.reported_at) > HEALTH_STALE_MIN * 60_000;
  let status: CountStatus = "ok";
  if (!health.length || health.every(stale)) status = "counting_unavailable";
  else if (health.some((h) => h.state === "camera_disconnected" || h.state === "stream_stalled")) status = "camera_disconnected";
  else if (health.some((h) => h.state !== "ok")) status = "counting_unavailable";
  else {
    const { data: eng } = await supabaseAdmin.from("app_settings").select("value").eq("key", "vision_engine_status").maybeSingle();
    const backlog = Number((eng?.value as { outbox_backlog?: number } | null)?.outbox_backlog ?? 0);
    if (backlog > 5) status = "delayed";
    else if (gaps.some((g) => Date.parse(g.from) > Date.parse(`${day}T06:00:00+05:30`))) status = "restored";
  }
  return { status, note: STATUS_TEXT[status], gaps, cameras: health };
}

// ---------------------------------------------------------------------------------------------
// Day report: footfall, staff, opening / closing (business rules)
// ---------------------------------------------------------------------------------------------

export type VisionEvent = {
  event_id: string;
  camera_id: string;
  store: string;
  kind: "entry" | "exit";
  event_at: string;
  processed_at: string | null;
  received_at: string;
  photo_at: string | null;
  photo_path: string | null;
  confidence: number | null;
  flags: string[];
  category: Category;
  age: "adult" | "child" | "unknown";
  source: "live" | "recovery";
  review_status: "needs_review" | "verified" | null;
  corrected_category: Category | null;
  corrected_age: "adult" | "child" | "unknown" | null;
  corrected_by: string | null;
  review_note: string | null;
  classification: Record<string, unknown>;
};

export const finalCategory = (e: Pick<VisionEvent, "category" | "corrected_category">): Category => e.corrected_category ?? e.category;
export const finalAge = (e: Pick<VisionEvent, "age" | "corrected_age">) => e.corrected_age ?? e.age;
const isStaffCat = (c: Category) => c === "staff" || c === "store_manager" || c === "staff_unknown_role";

export async function dayEvents(store: string, day: string): Promise<VisionEvent[]> {
  const { data, error } = await supabaseAdmin.from("vision_events").select("*").eq("store", store).eq("op_day", day).order("event_at").limit(5000);
  if (error) return [];
  return (data ?? []) as VisionEvent[];
}

export type DayMetrics = {
  humanEntries: number;
  humanExits: number;
  customerWalkins: number; // parties (people who came in together count once) — the walk-in figure
  customerPeople: number;
  adultCustomers: number;
  childCustomers: number;
  unknownAgeCustomers: number;
  staffEntries: number;
  staffExits: number;
  managerMovements: number;
  unclassified: number;
  nonHuman: number;
  needsReview: number;
  firstEntry: VisionEvent | null;
  lastExit: VisionEvent | null;
  firstStaffEntry: VisionEvent | null;
  lastStaffExit: VisionEvent | null;
  classifiedShare: number | null; // share of human crossings with a confident category
};

export function metrics(events: VisionEvent[], groupSec: number): DayMetrics {
  const human = events.filter((e) => finalCategory(e) !== "non_human");
  const entries = human.filter((e) => e.kind === "entry");
  const exits = human.filter((e) => e.kind === "exit");
  const custIn = entries.filter((e) => finalCategory(e) === "customer");
  // A party (family, friends) entering within groupSec of each other counts as one walk-in.
  let walkins = 0;
  let last = -Infinity;
  for (const e of custIn) {
    const t = Date.parse(e.event_at);
    if (t - last > groupSec * 1000) walkins++;
    last = t;
  }
  const staffIn = entries.filter((e) => isStaffCat(finalCategory(e)));
  const staffOut = exits.filter((e) => isStaffCat(finalCategory(e)));
  const confident = human.filter((e) => finalCategory(e) !== "unclassified").length;
  return {
    humanEntries: entries.length,
    humanExits: exits.length,
    customerWalkins: walkins,
    customerPeople: custIn.length,
    adultCustomers: custIn.filter((e) => finalAge(e) === "adult").length,
    childCustomers: custIn.filter((e) => finalAge(e) === "child").length,
    unknownAgeCustomers: custIn.filter((e) => finalAge(e) === "unknown").length,
    staffEntries: staffIn.length,
    staffExits: staffOut.length,
    managerMovements: human.filter((e) => finalCategory(e) === "store_manager").length,
    unclassified: human.filter((e) => finalCategory(e) === "unclassified").length,
    nonHuman: events.length - human.length,
    needsReview: events.filter((e) => e.review_status === "needs_review").length,
    firstEntry: entries[0] ?? null,
    lastExit: exits[exits.length - 1] ?? null,
    firstStaffEntry: staffIn[0] ?? null,
    lastStaffExit: staffOut[staffOut.length - 1] ?? null,
    classifiedShare: human.length ? confident / human.length : null,
  };
}

/** First entry / last exit from the engine in a window (used by the opening / closing camera check). */
export async function visionEdge(store: string, fromMs: number, toMs: number, last: boolean): Promise<{ id: string; at: number } | null> {
  const { data, error } = await supabaseAdmin
    .from("vision_events")
    .select("event_id, event_at, category, corrected_category")
    .eq("store", store)
    .eq("kind", last ? "exit" : "entry")
    .gte("event_at", new Date(fromMs).toISOString())
    .lt("event_at", new Date(toMs).toISOString())
    .order("event_at", { ascending: !last })
    .limit(20);
  if (error) return null;
  const e = ((data ?? []) as { event_id: string; event_at: string; category: Category; corrected_category: Category | null }[]).find((x) => finalCategory(x) !== "non_human");
  return e ? { id: e.event_id, at: Date.parse(e.event_at) } : null;
}

export async function keepVisionPhoto(eventId: string) {
  await supabaseAdmin.from("vision_events").update({ keep: true }).eq("event_id", eventId);
}

/** Signed photo links (1 hour) for vision events. */
export async function visionPhotos(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return out;
  const { data } = await supabaseAdmin.from("vision_events").select("event_id, photo_path").in("event_id", list);
  const rows = ((data ?? []) as { event_id: string; photo_path: string | null }[]).filter((r) => r.photo_path);
  if (!rows.length) return out;
  const { data: signed } = await supabaseAdmin.storage.from(VISION_BUCKET).createSignedUrls(rows.map((r) => r.photo_path!), 3600);
  rows.forEach((r, i) => {
    const u = signed?.[i]?.signedUrl;
    if (u) out.set(r.event_id, u);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Review and corrections (authorised managers); verified corrections become training examples
// ---------------------------------------------------------------------------------------------

/** Who may verify / correct camera events. */
export const VISION_CORRECTORS = ["super_admin", "director", "admin", "operations_manager", "hr_head"];

export async function correctEvent(eventId: string, input: { category?: string; age?: string; note?: string; verify?: boolean }, by: string) {
  const patch: Record<string, unknown> = { review_status: "verified", corrected_by: by, corrected_at: new Date().toISOString(), keep: true };
  if (input.category) {
    if (!CATEGORIES.includes(input.category as Category) || input.category === "staff_unknown_role") throw new Error("Choose a valid category.");
    patch.corrected_category = input.category;
  }
  if (input.age) {
    if (!["adult", "child", "unknown"].includes(input.age)) throw new Error("Choose a valid age group.");
    patch.corrected_age = input.age;
  }
  if (input.note !== undefined) patch.review_note = input.note.trim().slice(0, 300) || null;
  const { data: before } = await supabaseAdmin.from("vision_events").select("category, corrected_category, age, corrected_age, review_status").eq("event_id", eventId).maybeSingle();
  if (!before) throw new Error("Event not found.");
  const { error } = await supabaseAdmin.from("vision_events").update(patch).eq("event_id", eventId);
  if (error) throw error;
  return { before, after: patch };
}

// ---------------------------------------------------------------------------------------------
// Reference images (logo, uniforms) uploaded by the administrator
// ---------------------------------------------------------------------------------------------

export async function addRef(kind: string, view: string | null, store: string | null, file: { bytes: Buffer; type: string }, by: string) {
  const ext = file.type === "image/png" ? "png" : "jpg";
  const path = `refs/${kind}/${Date.now()}-${randomBytes(3).toString("hex")}.${ext}`;
  const { error } = await supabaseAdmin.storage.from(VISION_BUCKET).upload(path, file.bytes, { contentType: file.type, upsert: false });
  if (error) throw error;
  const { error: e2 } = await supabaseAdmin.from("vision_refs").insert({ kind, view, store, path, created_by: by });
  if (e2) throw e2;
}

export async function listRefs() {
  const { data } = await supabaseAdmin.from("vision_refs").select("id, kind, view, store, path, created_at").order("created_at", { ascending: false }).limit(200);
  const rows = (data ?? []) as { id: string; kind: string; view: string | null; store: string | null; path: string; created_at: string }[];
  const signed = rows.length ? (await supabaseAdmin.storage.from(VISION_BUCKET).createSignedUrls(rows.map((r) => r.path), 3600)).data ?? [] : [];
  return rows.map((r, i) => ({ ...r, url: signed[i]?.signedUrl ?? null }));
}

export async function deleteRef(id: string) {
  const { data } = await supabaseAdmin.from("vision_refs").select("path").eq("id", id).maybeSingle();
  if (data) await supabaseAdmin.storage.from(VISION_BUCKET).remove([(data as { path: string }).path]);
  await supabaseAdmin.from("vision_refs").delete().eq("id", id);
}

export async function snapshotUrl(cameraId: string) {
  const { data } = await supabaseAdmin.storage.from(VISION_BUCKET).createSignedUrl(`snapshots/${cameraId}.jpg`, 3600);
  return data?.signedUrl ?? null;
}

// ---------------------------------------------------------------------------------------------
// Clean-up (hourly): photos only; event rows are kept (historical records are never deleted)
// ---------------------------------------------------------------------------------------------

const gc = globalThis as unknown as { __syVisionCleanAt?: number };
export async function visionCleanupTick(): Promise<string> {
  if (gc.__syVisionCleanAt && Date.now() - gc.__syVisionCleanAt < 60 * 60_000) return "";
  gc.__syVisionCleanAt = Date.now();
  let removed = 0;
  for (const [keep, days] of [
    [false, PHOTO_DAYS],
    [true, KEPT_PHOTO_DAYS],
  ] as const) {
    const before = new Date(Date.now() - days * 86_400_000).toISOString();
    for (let round = 0; round < 10; round++) {
      const { data, error } = await supabaseAdmin.from("vision_events").select("event_id, photo_path").eq("keep", keep).not("photo_path", "is", null).lt("event_at", before).limit(500);
      if (error) return "";
      const list = (data ?? []) as { event_id: string; photo_path: string }[];
      if (!list.length) break;
      await supabaseAdmin.storage.from(VISION_BUCKET).remove(list.map((r) => r.photo_path));
      await supabaseAdmin.from("vision_events").update({ photo_path: null }).in("event_id", list.map((r) => r.event_id));
      removed += list.length;
      if (list.length < 500) break;
    }
  }
  await supabaseAdmin.from("vision_health_log").delete().lt("at", new Date(Date.now() - 60 * 86_400_000).toISOString());
  return removed ? `vision: removed ${removed} old photo(s) (events kept)` : "";
}
