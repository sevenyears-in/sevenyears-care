"use client";

import { useEffect, useRef, useState } from "react";
import { ErrorBox, inputClass } from "@/components/SiteChrome";
import { formatDateTime } from "@/lib/helpers";

type Pt = [number, number];
type Zone = Pt[];
type Health = { state: string; reported_at: string; payload: Record<string, unknown> } | null;
type Camera = {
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
  snapshot?: string | null;
  health?: Health;
  updated_at?: string;
  updated_by?: string | null;
};
type Spec = { label: string; min: number; max: number; step: number; def: number; help: string };
type Ref = { id: string; kind: string; view: string | null; store: string | null; url: string | null; created_at: string };
type Model = { version: string; test: { accuracy?: number } | null; baseline: { accuracy?: number } | null; deployed: boolean; created_at: string; deployed_by: string | null };
type Data = { cameras: Camera[]; engine: Record<string, unknown> | null; key: string | null; keyCreatedAt: string | null; uniform: Record<string, number>; tuning: Record<string, Spec>; refs: Ref[]; models: Model[]; stores: string[] };

const card = "rounded-3xl bg-white p-6 soft-card ring-1 ring-black/5";
const btn = "rounded-full px-4 py-2 text-sm font-semibold ring-1 ring-black/10 disabled:opacity-50";
const primary = "rounded-full bg-[#8883d7] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";

const STATE: Record<string, [string, string]> = {
  ok: ["Online · counting normally", "bg-emerald-100 text-emerald-800"],
  counting_unavailable: ["Camera online · counting unavailable", "bg-amber-100 text-amber-800"],
  camera_disconnected: ["Camera disconnected", "bg-red-100 text-red-800"],
  stream_stalled: ["Camera stream stalled", "bg-red-100 text-red-800"],
  no_report: ["Engine not reporting", "bg-red-100 text-red-800"],
};
const ZONES = [
  { key: "zone_outside", label: "A · Outside", color: "#ef4444" },
  { key: "zone_threshold", label: "B · Entrance threshold", color: "#f59e0b" },
  { key: "zone_inside", label: "C · Inside", color: "#10b981" },
  { key: "exclusion", label: "Exclusion (mannequin / poster)", color: "#6b7280" },
] as const;
type ZoneKey = (typeof ZONES)[number]["key"];

const blank = (store: string): Camera => ({
  camera_id: "",
  store,
  name: "Entrance",
  enabled: true,
  fps: 4,
  roi: null,
  zone_outside: null,
  zone_threshold: null,
  zone_inside: null,
  exclusions: [],
  tuning: {},
  open_confirm_min: 10,
  close_confirm_min: 20,
});

function stale(h: Health) {
  return !h || Date.now() - Date.parse(h.reported_at) > 4 * 60_000;
}

/** Settings → Attendance → Cameras (local vision engine): calibration and health. Super Admin. */
export default function VisionCameras() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<Camera | null>(null);
  const [showKey, setShowKey] = useState(false);

  const load = async () => {
    const res = await fetch("/api/staff/admin/vision", { cache: "no-store" }).catch(() => null);
    const d = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok) return setError(d.error ?? "Could not load the camera settings (has supabase/vision-engine.sql been run?).");
    setData(d);
  };
  useEffect(() => {
    void load();
  }, []);

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/staff/admin/vision", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Failed.");
      await load();
      return d;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className={card}>{error ? <ErrorBox message={error} /> : <p className="text-sm text-black/50">Loading cameras…</p>}</div>;
  const eng = data.engine as { reported_at?: string; engine_version?: string; host?: string; cpu_percent?: number; memory_percent?: number; outbox_backlog?: number; outbox_error?: string } | null;
  const engOnline = eng?.reported_at && Date.now() - Date.parse(eng.reported_at) < 4 * 60_000;

  return (
    <div className={card}>
      <h2 className="text-lg font-bold">📷 Cameras — local counting engine (no paid AI)</h2>
      <p className="mt-1 text-sm text-black/60">
        The engine runs on a PC that can see the store recorders. It follows each person and counts an <b>entry</b> only when they walk from <b>A · Outside</b> through <b>B · the threshold</b> into <b>C · Inside</b> (an exit the other way). Mannequins and anything that never moves can never complete that walk.
      </p>
      {error && <div className="mt-3"><ErrorBox message={error} /></div>}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl bg-black/[0.03] p-4 text-sm">
          <p className="font-bold">Engine</p>
          {eng?.reported_at ? (
            <p className={engOnline ? "text-emerald-700" : "text-red-700"}>
              {engOnline ? "● Online" : "● Not reporting"} · last report {formatDateTime(eng.reported_at)}
              <br />
              <span className="text-black/60">
                {eng.host} · v{eng.engine_version} · CPU {eng.cpu_percent ?? "—"}% · memory {eng.memory_percent ?? "—"}% · waiting to send: {eng.outbox_backlog ?? 0}
                {eng.outbox_error ? ` · last send error: ${eng.outbox_error}` : ""}
              </span>
            </p>
          ) : (
            <p className="text-black/60">Not installed yet — see the setup guide (sy-vision/README.md).</p>
          )}
        </div>
        <div className="rounded-2xl bg-black/[0.03] p-4 text-sm">
          <p className="font-bold">Engine key</p>
          <p className="text-black/60">Pasted into the engine PC’s settings.json. A new key stops the old one at once.</p>
          {data.key ? (
            <p className="mt-1 break-all font-mono text-xs">{showKey ? data.key : `${data.key.slice(0, 8)}…`} </p>
          ) : (
            <p className="mt-1 text-xs text-black/50">No key yet.</p>
          )}
          <div className="mt-2 flex gap-2">
            {data.key && (
              <button type="button" className={btn} onClick={() => setShowKey(!showKey)}>
                {showKey ? "Hide" : "Show"}
              </button>
            )}
            <button type="button" className={btn} disabled={busy} onClick={() => (!data.key || window.confirm("Make a new key? The engine stops sending until the new key is in its settings.json.")) && post({ action: "new_key" }).then(() => setShowKey(true))}>
              {data.key ? "New key" : "Create key"}
            </button>
          </div>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold">Entrance cameras</h3>
        <div className="flex gap-2">
          <button type="button" className={btn} disabled={busy} onClick={() => post({ action: "snapshots" })}>
            Refresh snapshots
          </button>
          <button type="button" className={primary} disabled={busy || Boolean(edit)} onClick={() => setEdit(blank(data.stores[0] ?? ""))}>
            + Add camera
          </button>
        </div>
      </div>

      <div className="mt-3 space-y-3">
        {data.cameras.map((c) => {
          const h = c.health ?? null;
          const st = stale(h) ? "no_report" : (h?.state ?? "no_report");
          const [txt, cls] = STATE[st] ?? [st, "bg-black/5"];
          const p = (h?.payload ?? {}) as { last_frame_at?: number; last_processed_at?: number; last_event_at?: number; detect_ms?: number; inside_now?: number; static_objects?: unknown[]; error?: string };
          const t = (v?: number) => (v ? formatDateTime(new Date(v * 1000).toISOString()) : "—");
          return (
            <div key={c.camera_id} className="rounded-2xl p-4 ring-1 ring-black/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-bold">
                    {c.store} · {c.name || c.camera_id} <span className="font-mono text-xs text-black/50">({c.camera_id})</span>
                    {!c.enabled && <span className="ml-2 rounded-full bg-black/10 px-2 py-0.5 text-xs">off</span>}
                  </p>
                  <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${cls}`}>{txt}</span>
                </div>
                <button type="button" className={btn} disabled={Boolean(edit)} onClick={() => setEdit(JSON.parse(JSON.stringify(c)))}>
                  Edit
                </button>
              </div>
              <p className="mt-2 text-xs text-black/60">
                Last frame {t(p.last_frame_at)} · last processed {t(p.last_processed_at)} · last count {t(p.last_event_at)} · detection {p.detect_ms ?? "—"} ms · inside now {p.inside_now ?? "—"} · objects
                treated as mannequins: {Array.isArray(p.static_objects) ? p.static_objects.length : "—"}
                {p.error ? ` · ${p.error}` : ""}
              </p>
              {!c.zone_outside || !c.zone_inside ? <p className="mt-1 text-xs font-semibold text-amber-700">Zones A and C are not drawn yet — this camera cannot count.</p> : null}
            </div>
          );
        })}
        {!data.cameras.length && <p className="text-sm text-black/50">No camera yet. Add the entrance camera of each store (Perambra ch 9, Vatakara ch 4, Perinthalmanna ch 4).</p>}
      </div>

      {edit && <CameraEditor cam={edit} stores={data.stores} tuning={data.tuning} busy={busy} onCancel={() => setEdit(null)} onDelete={async () => { if (window.confirm(`Remove camera ${edit.camera_id}? Its past counts are kept.`) && (await post({ action: "delete_camera", id: edit.camera_id }))) setEdit(null); }} onSave={async (c) => { if (await post({ action: "save_camera", camera: c })) setEdit(null); }} />}

      <UniformSettings uniform={data.uniform} busy={busy} onSave={(u) => post({ action: "uniform", uniform: u })} />
      <References refs={data.refs} stores={data.stores} busy={busy} post={post} />
      <Models models={data.models} busy={busy} post={post} />
    </div>
  );
}

function CameraEditor({ cam, stores, tuning, busy, onSave, onCancel, onDelete }: { cam: Camera; stores: string[]; tuning: Record<string, Spec>; busy: boolean; onSave: (c: Camera) => void; onCancel: () => void; onDelete: () => void }) {
  const [c, setC] = useState<Camera>(cam);
  const [drawing, setDrawing] = useState<ZoneKey>("zone_outside");
  const [pts, setPts] = useState<Pt[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const isNew = !cam.updated_at;

  const click = (e: React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect();
    setPts([...pts, [Math.round(((e.clientX - r.left) / r.width) * 1000) / 1000, Math.round(((e.clientY - r.top) / r.height) * 1000) / 1000]]);
  };
  const finish = () => {
    if (pts.length < 3) return;
    if (drawing === "exclusion") setC({ ...c, exclusions: [...c.exclusions, pts] });
    else setC({ ...c, [drawing]: pts });
    setPts([]);
  };
  const poly = (z: Zone | null, color: string, k: string) => (z && z.length >= 3 ? <polygon key={k} points={z.map((p) => p.join(",")).join(" ")} fill={color} fillOpacity={0.22} stroke={color} strokeWidth={0.004} /> : null);

  return (
    <div className="mt-4 rounded-2xl p-4 ring-2 ring-[#8883d7]">
      <h4 className="font-bold">{isNew ? "Add camera" : `Edit ${c.camera_id}`}</h4>
      <div className="mt-3 grid gap-3 sm:grid-cols-4">
        <label className="text-sm">
          Camera ID
          <input className={inputClass} value={c.camera_id} disabled={!isNew} placeholder="PERAMBRA-9" onChange={(e) => setC({ ...c, camera_id: e.target.value.toUpperCase() })} />
        </label>
        <label className="text-sm">
          Store
          <select className={inputClass} value={c.store} onChange={(e) => setC({ ...c, store: e.target.value })}>
            {[...new Set([c.store, ...stores])].filter(Boolean).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Name
          <input className={inputClass} value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} />
        </label>
        <label className="text-sm">
          Frames checked per second
          <input className={inputClass} type="number" min={1} max={15} step={1} value={c.fps} onChange={(e) => setC({ ...c, fps: Number(e.target.value) })} />
        </label>
      </div>
      <label className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={c.enabled} onChange={(e) => setC({ ...c, enabled: e.target.checked })} /> Counting on
      </label>

      <p className="mt-4 text-sm font-semibold">Zones — click on the picture to place points, then “Finish shape”. Draw on the floor: a person’s position is where their feet are.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {ZONES.map((z) => (
          <button key={z.key} type="button" onClick={() => { setDrawing(z.key); setPts([]); }} className={`rounded-full px-3 py-1 text-xs font-semibold ring-2 ${drawing === z.key ? "text-white" : ""}`} style={{ borderColor: z.color, background: drawing === z.key ? z.color : "transparent", boxShadow: `0 0 0 2px ${z.color}` }}>
            {z.label}
          </button>
        ))}
        <button type="button" className={btn} onClick={finish} disabled={pts.length < 3}>Finish shape</button>
        <button type="button" className={btn} onClick={() => setPts([])}>Undo points</button>
        <button type="button" className={btn} onClick={() => setC({ ...c, exclusions: [] })}>Clear exclusions</button>
      </div>
      <div ref={box} className="relative mt-2 w-full max-w-3xl cursor-crosshair overflow-hidden rounded-xl bg-black/80" onClick={click} style={{ aspectRatio: "16 / 9" }}>
        {cam.snapshot ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={cam.snapshot} alt="Camera snapshot" className="absolute inset-0 h-full w-full object-fill" draggable={false} />
        ) : (
          <p className="absolute inset-0 grid place-items-center p-4 text-center text-sm text-white/70">No snapshot yet — the engine sends one when it is running (press “Refresh snapshots” and wait a minute).</p>
        )}
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
          {poly(c.zone_outside, "#ef4444", "a")}
          {poly(c.zone_threshold, "#f59e0b", "b")}
          {poly(c.zone_inside, "#10b981", "c")}
          {c.exclusions.map((z, i) => poly(z, "#6b7280", `x${i}`))}
          {pts.length > 0 && <polyline points={pts.map((p) => p.join(",")).join(" ")} fill="none" stroke="#fff" strokeWidth={0.004} strokeDasharray="0.01" />}
          {pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={0.006} fill="#fff" />)}
        </svg>
      </div>

      <p className="mt-4 text-sm font-semibold">Sensitivity and confirmation</p>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        {Object.entries(tuning).map(([k, s]) => {
          const v = Number(c.tuning[k] ?? s.def);
          return (
            <label key={k} className="text-sm">
              {s.label}: <b>{v}</b>
              <input type="range" className="w-full" min={s.min} max={s.max} step={s.step} value={v} onChange={(e) => setC({ ...c, tuning: { ...c.tuning, [k]: Number(e.target.value) } })} />
              {s.help && <span className="text-xs text-black/50">{s.help}</span>}
            </label>
          );
        })}
        <label className="text-sm">
          Opening judged after (minutes)
          <input className={inputClass} type="number" min={1} max={120} value={c.open_confirm_min} onChange={(e) => setC({ ...c, open_confirm_min: Number(e.target.value) })} />
        </label>
        <label className="text-sm">
          Closing final after no movement for (minutes)
          <input className={inputClass} type="number" min={1} max={120} value={c.close_confirm_min} onChange={(e) => setC({ ...c, close_confirm_min: Number(e.target.value) })} />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={c.tuning.require_threshold === true} onChange={(e) => setC({ ...c, tuning: { ...c.tuning, require_threshold: e.target.checked } })} />
          A crossing must be seen on the threshold (B) itself
        </label>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={busy} onClick={() => onSave(c)}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className={btn} disabled={busy} onClick={onCancel}>Cancel</button>
        {!isNew && <button type="button" className={`${btn} text-red-700`} disabled={busy} onClick={onDelete}>Remove camera</button>}
      </div>
    </div>
  );
}

const UNIFORM_FIELDS: [string, string, number][] = [
  ["torso_black_min", "Black uniform: share of black on the upper body (0–1)", 0.55],
  ["legs_black_min", "Black uniform: share of black on the legs (0–1)", 0.45],
  ["torso_maroon_min", "Store Manager: share of maroon on the upper body (0–1)", 0.4],
  ["black_v_max", "What counts as black: brightness up to (0–255)", 70],
  ["maroon_s_min", "What counts as maroon: colour strength from (0–255)", 70],
  ["child_ratio", "Child: shorter than this share of an adult at the same spot", 0.7],
];

function UniformSettings({ uniform, busy, onSave }: { uniform: Record<string, number>; busy: boolean; onSave: (u: Record<string, number>) => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [u, setU] = useState<Record<string, number>>(uniform);
  return (
    <div className="mt-6 rounded-2xl p-4 ring-1 ring-black/10">
      <div className="flex items-center justify-between">
        <h3 className="font-bold">Uniform recognition thresholds (all stores)</h3>
        {!editing && <button type="button" className={btn} onClick={() => { setU(uniform); setEditing(true); }}>Edit</button>}
      </div>
      <p className="mt-1 text-xs text-black/60">Black or maroon clothes alone never make someone staff: the logo / “7” or the model trained on your verified photos must agree, otherwise the person stays “Unclassified” for review.</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {UNIFORM_FIELDS.map(([k, label, def]) => (
          <label key={k} className="text-sm">
            {label}
            <input className={inputClass} type="number" step="0.01" disabled={!editing} value={u[k] ?? def} onChange={(e) => setU({ ...u, [k]: Number(e.target.value) })} />
          </label>
        ))}
      </div>
      {editing && (
        <div className="mt-3 flex gap-2">
          <button type="button" className={primary} disabled={busy} onClick={async () => { await onSave(u); setEditing(false); }}>Save</button>
          <button type="button" className={btn} onClick={() => setEditing(false)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

const REF_KINDS: [string, string][] = [
  ["logo", "Seven Years logo / rotated “7”"],
  ["uniform_staff", "Staff uniform (black)"],
  ["uniform_manager", "Store Manager uniform (maroon)"],
  ["customer_black", "Customer wearing black"],
  ["customer_maroon", "Customer wearing maroon"],
  ["customer_other", "Other customer clothing"],
  ["mannequin", "Mannequin"],
  ["other", "Other non-human object"],
];

function References({ refs, stores, busy, post }: { refs: Ref[]; stores: string[]; busy: boolean; post: (b: Record<string, unknown>) => Promise<unknown> }) {
  const [kind, setKind] = useState("logo");
  const [view, setView] = useState("front");
  const [store, setStore] = useState("");
  const pick = (f: File | undefined) => {
    if (!f) return;
    const r = new FileReader();
    r.onload = () => void post({ action: "add_ref", kind, view, store, image: r.result });
    r.readAsDataURL(f);
  };
  return (
    <div className="mt-6 rounded-2xl p-4 ring-1 ring-black/10">
      <h3 className="font-bold">Reference photos</h3>
      <p className="mt-1 text-xs text-black/60">Logo / “7” photos are used directly for matching. Uniform and customer photos are kept as labelled examples for training (front, rear and side views, different stores and lighting).</p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <select className={inputClass} value={kind} onChange={(e) => setKind(e.target.value)}>
          {REF_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select className={inputClass} value={view} onChange={(e) => setView(e.target.value)}>
          {["front", "rear", "side"].map((v) => <option key={v}>{v}</option>)}
        </select>
        <select className={inputClass} value={store} onChange={(e) => setStore(e.target.value)}>
          <option value="">All stores</option>
          {stores.map((s) => <option key={s}>{s}</option>)}
        </select>
        <label className={`${primary} cursor-pointer`}>
          {busy ? "Uploading…" : "Upload photo"}
          <input type="file" accept="image/jpeg,image/png" className="hidden" disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {refs.map((r) => (
          <div key={r.id} className="w-28 text-[11px]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {r.url && <img src={r.url} alt={r.kind} className="h-20 w-28 rounded-lg object-cover" />}
            <p className="truncate">{REF_KINDS.find((k) => k[0] === r.kind)?.[1] ?? r.kind} · {r.view}</p>
            <button type="button" className="text-red-700" disabled={busy} onClick={() => window.confirm("Delete this reference photo?") && post({ action: "delete_ref", id: r.id })}>Delete</button>
          </div>
        ))}
      </div>
    </div>
  );
}

function Models({ models, busy, post }: { models: Model[]; busy: boolean; post: (b: Record<string, unknown>) => Promise<unknown> }) {
  const pct = (x?: number) => (typeof x === "number" ? `${Math.round(x * 100)}%` : "—");
  return (
    <div className="mt-6 rounded-2xl p-4 ring-1 ring-black/10">
      <h3 className="font-bold">Uniform model versions</h3>
      <p className="mt-1 text-xs text-black/60">Trained on the engine PC from verified corrections only (sy-vision train). A version is used only if it is at least as accurate as the current one on photos it never saw. You can roll back at any time.</p>
      {!models.length && <p className="mt-2 text-sm text-black/50">No trained model yet — colour + logo rules are used until there are 15 verified photos of each kind.</p>}
      <div className="mt-2 space-y-1">
        {models.map((m) => (
          <div key={m.version} className="flex flex-wrap items-center gap-3 text-sm">
            <span className="font-mono">{m.version}</span>
            <span>test accuracy {pct(m.test?.accuracy)} (previous {pct(m.baseline?.accuracy)})</span>
            {m.deployed ? <span className="rounded-full bg-emerald-100 px-2 text-xs font-semibold text-emerald-800">in use</span> : <button type="button" className={btn} disabled={busy} onClick={() => window.confirm(`Use ${m.version}?`) && post({ action: "deploy_model", version: m.version })}>Use this version</button>}
          </div>
        ))}
        {models.some((m) => m.deployed) && <button type="button" className={`${btn} mt-2`} disabled={busy} onClick={() => window.confirm("Stop using a trained model (colour + logo rules only)?") && post({ action: "deploy_model", version: null })}>Use no trained model</button>}
      </div>
    </div>
  );
}
