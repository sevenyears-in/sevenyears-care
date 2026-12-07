"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export type StoreView = {
  name: string;
  zohoName: string | null;
  addedByHand: boolean;
  notOpened: boolean;
  firstBill: string | null;
  target: number | null;
  hours: { open: string; close: string } | null;
  holidays: string[];
  machines: string[];
  cameras: string[];
  keyholders: string[];
};

type Tech = { stores: { name: string; staffId: string }[]; people: { id: string; fullName: string; role: string; storeName: string | null }[] };

const input = "rounded-xl border border-black/10 bg-white px-3 py-2 text-sm outline-none focus:border-[#8883d7]";
const primary = "rounded-full bg-[#5b55c9] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const ghost = "rounded-full px-4 py-2 text-sm font-semibold ring-1 ring-black/10 hover:bg-black/5 disabled:opacity-50";
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const dates = (text: string) => text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

async function put(body: Record<string, unknown>) {
  const r = await fetch("/api/staff/admin/stores/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) throw new Error(j.error ?? "Could not save.");
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1 border-t border-black/5 py-2.5 text-sm first:border-t-0">
      <span className="w-40 shrink-0 text-black/50">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function StoresAdmin(props: { stores: StoreView[]; usualHours: { open: string; close: string }; allHolidays: string[]; superAdmin: boolean; listError: string | null }) {
  const [tech, setTech] = useState<Tech | null>(null);
  useEffect(() => {
    fetch("/api/staff/admin/store-technicians")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setTech(j as Tech | null))
      .catch(() => setTech(null));
  }, []);
  return (
    <div className="space-y-5">
      {props.listError && <p className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">Zoho store list: {props.listError}</p>}
      <AllStoresCard usualHours={props.usualHours} allHolidays={props.allHolidays} />
      {props.stores.map((s) => (
        <StoreCard key={s.name} store={s} usualHours={props.usualHours} tech={tech} superAdmin={props.superAdmin} />
      ))}
      {!props.stores.length && <p className="rounded-3xl bg-white p-6 text-sm text-black/55 soft-card ring-1 ring-black/5">No stores yet. Check the Zoho POS connection.</p>}
      <p className="text-xs text-black/45">
        A store that is not in Zoho POS yet can be added by hand on{" "}
        <Link href="/staff/admin/zoho" className="font-semibold underline">
          Connections → Zoho POS
        </Link>
        .
      </p>
    </div>
  );
}

function Shell({ title, badge, editing, busy, onEdit, onSave, onCancel, error, children }: {
  title: string;
  badge?: React.ReactNode;
  editing: boolean;
  busy: boolean;
  onEdit: () => void;
  onSave: () => void;
  onCancel: () => void;
  error: string;
  children: React.ReactNode;
}) {
  return (
    <section className="relative overflow-hidden rounded-3xl bg-white p-5 soft-card ring-1 ring-black/5 sm:p-6">
      <span className="absolute inset-y-0 left-0 w-1.5 bg-[#8883d7]" aria-hidden />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-bold">{title}</h2>
          {badge}
        </div>
        {editing ? (
          <div className="flex gap-2">
            <button className={primary} disabled={busy} onClick={onSave}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button className={ghost} disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          </div>
        ) : (
          <button className={ghost} onClick={onEdit}>
            ✎ Edit
          </button>
        )}
      </div>
      {error && <p className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function AllStoresCard({ usualHours, allHolidays }: { usualHours: { open: string; close: string }; allHolidays: string[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(usualHours.open);
  const [close, setClose] = useState(usualHours.close);
  const [hol, setHol] = useState("");
  const start = () => {
    setOpen(usualHours.open);
    setClose(usualHours.close);
    setHol(allHolidays.join(", "));
    setError("");
    setEditing(true);
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await put({ store: "*", hours: { open, close }, holidays: dates(hol) });
      setEditing(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="All stores (usual)" editing={editing} busy={busy} onEdit={start} onSave={save} onCancel={() => setEditing(false)} error={error}>
      <Row label="Opening & closing">
        {editing ? (
          <span className="flex flex-wrap items-center gap-2">
            <input type="time" className={`${input} w-32`} value={open} onChange={(e) => setOpen(e.target.value)} /> to
            <input type="time" className={`${input} w-32`} value={close} onChange={(e) => setClose(e.target.value)} />
          </span>
        ) : (
          <b>
            {usualHours.open} – {usualHours.close}
          </b>
        )}
      </Row>
      <Row label="Holidays (every store)">
        {editing ? (
          <>
            <input className={`${input} w-full`} placeholder="2026-12-25, 2027-01-01" value={hol} onChange={(e) => setHol(e.target.value)} />
            <p className="mt-1 text-xs text-black/45">Dates like 2026-12-25, separated by commas. These days are not compared with normal days.</p>
          </>
        ) : allHolidays.length ? (
          allHolidays.map(day).join(" · ")
        ) : (
          <span className="text-black/45">None</span>
        )}
      </Row>
    </Shell>
  );
}

function StoreCard({ store: s, usualHours, tech, superAdmin }: { store: StoreView; usualHours: { open: string; close: string }; tech: Tech | null; superAdmin: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notOpened, setNotOpened] = useState(s.notOpened);
  const [target, setTarget] = useState("");
  const [open, setOpen] = useState("");
  const [close, setClose] = useState("");
  const [hol, setHol] = useState("");
  const [techId, setTechId] = useState("");

  const techRow = tech?.stores.find((t) => t.name.toLowerCase() === (s.zohoName ?? s.name).toLowerCase());
  const techName = techRow?.staffId ? tech?.people.find((p) => p.id === techRow.staffId)?.fullName ?? "—" : null;
  const techChoices = (tech?.people ?? []).filter((p) => {
    const ps = (p.storeName ?? "").toLowerCase();
    return !ps || ps === "corporate office" || ps === (s.zohoName ?? s.name).toLowerCase();
  });

  const start = () => {
    setNotOpened(s.notOpened);
    setTarget(s.target ? String(s.target) : "");
    setOpen(s.hours?.open ?? "");
    setClose(s.hours?.close ?? "");
    setHol(s.holidays.join(", "));
    setTechId(techRow?.staffId ?? "");
    setError("");
    setEditing(true);
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await put({ store: s.name, notOpened, target, hours: open || close ? { open, close } : null, holidays: dates(hol) });
      if (techRow && techId !== (techRow.staffId ?? "")) {
        const r = await fetch("/api/staff/admin/store-technicians", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ storeName: techRow.name, staffId: techId }),
        });
        const j = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok) throw new Error(`Technician: ${j.error ?? "could not save."}`);
      }
      setEditing(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  const badge = s.notOpened ? (
    <span className="rounded-full bg-black/5 px-2.5 py-0.5 text-xs font-semibold text-black/55">Not opened yet</span>
  ) : s.firstBill ? (
    <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">Selling since {day(s.firstBill)}</span>
  ) : (
    <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800">No bills yet</span>
  );
  const change = (href: string, label = "Change") =>
    superAdmin ? (
      <Link href={href} className="ml-2 text-xs font-semibold text-[#5b55c9] underline">
        {label} →
      </Link>
    ) : null;

  return (
    <Shell title={s.name} badge={badge} editing={editing} busy={busy} onEdit={start} onSave={save} onCancel={() => setEditing(false)} error={error}>
      <Row label="Open for sales">
        {editing ? (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={notOpened} onChange={(e) => setNotOpened(e.target.checked)} />
            Not opened yet (left out of the dashboard, alerts and reports)
          </label>
        ) : s.notOpened ? (
          "Not opened yet — shows on the dashboard by itself once its first bill comes in from Zoho"
        ) : (
          "Yes — on the dashboard, alerts and reports"
        )}
      </Row>
      <Row label="Monthly target">
        {editing ? (
          <input className={`${input} w-44`} inputMode="numeric" placeholder="₹ (empty = no target)" value={target} onChange={(e) => setTarget(e.target.value.replace(/[^\d]/g, ""))} />
        ) : s.target ? (
          <>
            <b>{rupees(s.target)}</b> <span className="text-xs text-black/45">(a month can be changed on Targets & incentives)</span>
          </>
        ) : (
          <span className="text-amber-800">No target — needed for end-of-day reports and stock alerts</span>
        )}
      </Row>
      <Row label="Opening & closing">
        {editing ? (
          <>
            <span className="flex flex-wrap items-center gap-2">
              <input type="time" className={`${input} w-32`} value={open} onChange={(e) => setOpen(e.target.value)} /> to
              <input type="time" className={`${input} w-32`} value={close} onChange={(e) => setClose(e.target.value)} />
            </span>
            <p className="mt-1 text-xs text-black/45">
              Leave empty to use the usual {usualHours.open} – {usualHours.close}.
            </p>
          </>
        ) : s.hours ? (
          <b>
            {s.hours.open} – {s.hours.close}
          </b>
        ) : (
          <span>
            {usualHours.open} – {usualHours.close} <span className="text-xs text-black/45">(usual)</span>
          </span>
        )}
      </Row>
      <Row label="Holidays (this store)">
        {editing ? (
          <input className={`${input} w-full`} placeholder="2026-11-14, 2026-12-31" value={hol} onChange={(e) => setHol(e.target.value)} />
        ) : s.holidays.length ? (
          s.holidays.map(day).join(" · ")
        ) : (
          <span className="text-black/45">None (holidays of every store still apply)</span>
        )}
      </Row>
      <Row label="Service technician">
        {editing && techRow ? (
          <select className={`${input} w-64`} value={techId} onChange={(e) => setTechId(e.target.value)}>
            <option value="">No default — assign by hand</option>
            {techChoices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.fullName} ({p.role})
              </option>
            ))}
          </select>
        ) : !techRow ? (
          <span className="text-black/45">Only for stores in Zoho POS</span>
        ) : techName ? (
          techName
        ) : (
          <span className="text-black/45">No default — assigned by hand</span>
        )}
      </Row>
      <Row label="Zoho POS">
        {s.zohoName ? (s.addedByHand ? "Added by hand (no Zoho bill yet)" : `Listed as “${s.zohoName}”`) : <span className="text-black/45">Not in the Zoho store list</span>}
        {change("/staff/admin/zoho")}
      </Row>
      <Row label="Punching machine">
        {s.machines.length ? `Machine ${s.machines.join(", ")}` : <span className="text-black/45">None</span>}
        {change("/staff/admin/attendance")}
      </Row>
      <Row label="Cameras">
        {s.cameras.length ? s.cameras.join(" · ") : <span className="text-black/45">Not linked</span>}
        {change("/staff/admin/attendance")}
      </Row>
      <Row label="Who opens / closes">
        {s.keyholders.length ? `Store staff, plus ${s.keyholders.join(", ")}` : "Store staff"}
        {change("/staff/admin/attendance")}
      </Row>
    </Shell>
  );
}
