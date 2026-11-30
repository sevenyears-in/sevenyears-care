import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentStaff } from "@/lib/auth";
import { istNow } from "@/lib/business-day";
import { CATEGORY_LABEL, STATUS_TEXT, VISION_CORRECTORS, dayEvents, finalAge, finalCategory, listCameras, metrics, storeStatus, visionPhotos, type VisionEvent } from "@/lib/vision";
import { VisionEventReview } from "@/components/VisionEventReview";

export const dynamic = "force-dynamic";
export const metadata = { title: "Camera counts" };

const VIEWERS = [...VISION_CORRECTORS, "hr_executive"];
const clock = (t: string | null) => (t ? new Date(t).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" }) : "—");
const BAD = new Set(["counting_unavailable", "camera_disconnected", "not_set_up"]);

export default async function CameraCountsPage({ searchParams }: { searchParams: Promise<{ store?: string; day?: string; show?: string }> }) {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/staff/login");
  if (!VIEWERS.includes(staff.role)) redirect("/staff");
  const sp = await searchParams;
  const cams = await listCameras();
  const stores = [...new Set(cams.map((c) => c.store))].sort();
  if (!stores.length)
    return (
      <div className="rounded-3xl bg-white p-6 soft-card ring-1 ring-black/5">
        <h1 className="text-2xl font-bold">Camera counts</h1>
        <p className="mt-2 text-sm text-black/60">No entrance camera is set up for the local counting engine yet (Settings → Attendance → Cameras).</p>
      </div>
    );
  const store = stores.includes((sp.store ?? "").toUpperCase()) ? (sp.store ?? "").toUpperCase() : stores[0];
  const today = istNow().date;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(sp.day ?? "") && (sp.day as string) <= today ? (sp.day as string) : today;
  const { loadCctv } = await import("@/lib/cctv");
  const [events, status, { watch }] = await Promise.all([dayEvents(store, day), storeStatus(store, day), loadCctv()]);
  const m = metrics(events, watch.groupSec);
  const show = sp.show === "all" ? "all" : "review";
  const list = show === "all" ? events : events.filter((e) => e.review_status === "needs_review");
  const highlights = [m.firstEntry, m.lastExit, m.firstStaffEntry, m.lastStaffExit].filter((e): e is VisionEvent => Boolean(e));
  const urls = await visionPhotos([...highlights, ...list.slice(0, 150)].map((e) => e.event_id));
  const canCorrect = VISION_CORRECTORS.includes(staff.role);
  const bad = BAD.has(status.status);
  const q = (o: Record<string, string>) => `?${new URLSearchParams({ store, day, show, ...o })}`;
  const prev = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

  const tile = (label: string, value: number | string, sub?: string) => (
    <div className="rounded-2xl bg-white px-4 py-3 soft-card ring-1 ring-black/5">
      <p className="text-[11px] font-bold uppercase tracking-wide text-black/45">{label}</p>
      <p className={`text-2xl font-bold tabular-nums ${bad && day === today ? "text-black/35" : ""}`}>{value}</p>
      {sub && <p className="text-xs text-black/50">{sub}</p>}
    </div>
  );
  const edge = (title: string, e: VisionEvent | null) => (
    <div className="rounded-2xl bg-white p-3 soft-card ring-1 ring-black/5">
      <p className="text-[11px] font-bold uppercase tracking-wide text-black/45">{title}</p>
      {e ? (
        <>
          <p className="text-lg font-bold">{clock(e.event_at)}</p>
          <p className="text-xs text-black/60">{CATEGORY_LABEL[finalCategory(e)]}{e.review_status === "needs_review" ? " · to review" : ""}{e.source === "recovery" ? " · recovered from recording" : ""}</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {urls.get(e.event_id) && <a href={urls.get(e.event_id)} target="_blank" rel="noreferrer"><img src={urls.get(e.event_id)} alt={title} className="mt-2 w-full rounded-lg" /></a>}
        </>
      ) : (
        <p className="text-sm text-black/50">None {day === today ? "yet" : ""}</p>
      )}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#ff5e79]">Camera counts</p>
          <h1 className="mt-1 text-2xl font-bold sm:text-3xl">{store} · {new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}</h1>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          {stores.map((s) => (
            <Link key={s} href={`?${new URLSearchParams({ store: s, day, show })}`} className={`rounded-full px-3 py-1.5 font-semibold ${s === store ? "bg-[#8883d7] text-white" : "ring-1 ring-black/10"}`}>{s}</Link>
          ))}
          <Link href={q({ day: prev })} className="rounded-full px-3 py-1.5 font-semibold ring-1 ring-black/10">← {prev.slice(5)}</Link>
          {day < today && <Link href={q({ day: next })} className="rounded-full px-3 py-1.5 font-semibold ring-1 ring-black/10">{next.slice(5)} →</Link>}
        </div>
      </div>

      <div className={`rounded-2xl px-4 py-3 text-sm font-semibold ${bad ? "bg-red-50 text-red-800 ring-1 ring-red-200" : status.status === "ok" || status.status === "no_movement" ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-800"}`}>
        {events.length === 0 && status.status === "ok" ? STATUS_TEXT.no_movement : status.note}
        {status.gaps.length > 0 && (
          <p className="mt-1 font-normal">
            Not processed (counts missing for these periods, nothing estimated):{" "}
            {status.gaps.map((g) => `${clock(g.from)}–${clock(g.to)}${g.state === "no_data" ? " (no engine data)" : ""}`).join(", ")}
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
        {tile("Customer walk-ins", m.customerWalkins, "parties: people together count once")}
        {tile("Customers came in", m.customerPeople, `${m.adultCustomers} adult · ${m.childCustomers} child · ${m.unknownAgeCustomers} age unknown`)}
        {tile("Total human entries", m.humanEntries)}
        {tile("Total human exits", m.humanExits)}
        {tile("Staff entries / exits", `${m.staffEntries} / ${m.staffExits}`)}
        {tile("Store Manager movements", m.managerMovements)}
        {tile("Unclassified people", m.unclassified, "not counted as customers until reviewed")}
        {tile("To review", m.needsReview)}
        {tile("Not a person (removed)", m.nonHuman)}
        {tile("Classified with confidence", m.classifiedShare === null ? "—" : `${Math.round(m.classifiedShare * 100)}%`, "share of human crossings")}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {edge("First person in", m.firstEntry)}
        {edge("First staff in", m.firstStaffEntry)}
        {edge("Last staff out", m.lastStaffExit)}
        {edge("Last person out", m.lastExit)}
      </div>
      <p className="text-xs text-black/50">
        A uniform shows that someone is staff, not who they are. Camera events are supporting evidence only — never proof on their own of who opened or closed the store or of misconduct.
      </p>

      <div className="rounded-3xl bg-white p-5 soft-card ring-1 ring-black/5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold">{show === "all" ? `All crossings (${events.length})` : `To review (${list.length})`}</h2>
          <Link href={q({ show: show === "all" ? "review" : "all" })} className="text-sm font-bold text-[#8883d7] hover:underline">{show === "all" ? "Only those to review" : "Show all crossings"}</Link>
        </div>
        <div className="mt-3 divide-y divide-black/5">
          {list.slice(0, 150).map((e) => (
            <div key={e.event_id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {urls.get(e.event_id) ? <a href={urls.get(e.event_id)} target="_blank" rel="noreferrer"><img src={urls.get(e.event_id)} alt="" className="h-16 w-24 rounded-lg object-cover" /></a> : <div className="h-16 w-24 rounded-lg bg-black/5" />}
              <div className="min-w-48 flex-1">
                <p className="font-semibold">{clock(e.event_at)} · {e.kind === "entry" ? "came in" : "went out"} · {CATEGORY_LABEL[finalCategory(e)]} ({finalAge(e)})</p>
                <p className="text-xs text-black/50">
                  confidence {e.confidence ?? "—"}{e.flags.length ? ` · ${e.flags.join(", ")}` : ""}{e.corrected_by ? ` · checked by ${e.corrected_by}` : ""}{e.review_note ? ` · “${e.review_note}”` : ""}
                  {e.source === "recovery" ? " · recovered from recording" : ""} · received {clock(e.received_at)}
                </p>
              </div>
              {canCorrect && <VisionEventReview id={e.event_id} category={finalCategory(e)} age={finalAge(e)} note={e.review_note} verified={e.review_status === "verified"} />}
            </div>
          ))}
          {!list.length && <p className="py-3 text-sm text-black/50">Nothing {show === "all" ? "recorded" : "to review"}.</p>}
        </div>
      </div>
    </div>
  );
}
