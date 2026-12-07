import { redirect } from "next/navigation";
import { getCurrentStaff } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadPerformanceSettings, openStoresThatBill } from "@/lib/performance-settings";
import { CORPORATE_OFFICE, getStores } from "@/lib/stores";
import { StoresAdmin, type StoreView } from "@/components/StoresAdmin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Stores" };

const up = (s: string) => s.replace(/\s+/g, " ").trim().toUpperCase();

// Settings → Stores: everything about each store in one place.
export default async function StoresPage() {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/staff/login");
  if (!isAdmin(staff.role)) redirect("/staff");
  const superAdmin = staff.role === "super_admin";

  // A store left out as "not opened yet" that has started billing is opened first.
  await openStoresThatBill().catch(() => []);
  const [settings, storeList, devices, cctv, keyholders] = await Promise.all([
    loadPerformanceSettings(true),
    getStores().catch(() => ({ stores: [] as { name: string; code: string | null; manual?: boolean }[], source: "zoho" as const, fetchedAt: null, error: "Could not read the store list." })),
    import("@/lib/store-open-close").then((m) => m.deviceStores()).catch(() => ({}) as Record<string, string>),
    import("@/lib/cctv").then((m) => m.loadCctv()).catch(() => ({ links: [] as { store: string; channels: number[] }[] })),
    import("@/lib/store-keyholders").then((m) => m.loadKeyHolders()).catch(() => [] as { store: string; name: string; kinds: string[] }[]),
  ]);

  const zohoNames = new Map(storeList.stores.map((s) => [up(s.name), s]));
  const names = new Set<string>([
    ...zohoNames.keys(),
    ...Object.keys(settings.storeTargets).map(up),
    ...settings.excludedStores.map(up),
    ...Object.keys(settings.storeHours).filter((s) => s !== "*").map(up),
    ...Object.values(devices).map(up),
    ...cctv.links.map((l) => up(l.store)),
  ]);
  names.delete(CORPORATE_OFFICE);
  names.delete("");

  const { storeOpenedOn } = await import("@/lib/daily-sales");
  const opened = await storeOpenedOn([...names]).catch(() => new Map<string, string | null>());
  const excluded = new Set(settings.excludedStores.map(up));

  const stores: StoreView[] = [...names].sort().map((name) => {
    const z = zohoNames.get(name);
    const hours = Object.entries(settings.storeHours).find(([k]) => k !== "*" && up(k) === name)?.[1] ?? null;
    const target = Object.entries(settings.storeTargets).find(([k]) => up(k) === name)?.[1] ?? null;
    return {
      name,
      zohoName: z?.name ?? null,
      addedByHand: Boolean(z?.manual),
      notOpened: excluded.has(name),
      firstBill: opened.get(name) ?? null,
      target,
      hours,
      holidays: settings.specialDays.filter((d) => d.toUpperCase().startsWith(`${name}:`)).map((d) => d.slice(d.indexOf(":") + 1)),
      machines: Object.entries(devices).filter(([, s]) => up(s) === name).map(([d]) => d).sort(),
      cameras: cctv.links.filter((l) => up(l.store) === name).map((l) => (l.channels.length ? `channel ${l.channels.join(", ")}` : "all cameras")),
      keyholders: keyholders.filter((k) => up(k.store) === name).map((k) => `${k.name} (${k.kinds.join(" & ")})`),
    };
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Stores 🏬</h1>
        <p className="mt-2 text-sm text-black/60">
          Everything about each store in one place: whether it is open, its monthly target, opening hours, holidays and the
          technician for service requests. A new store appears here by itself once Zoho POS lists it or it gets a punching
          machine, and starts showing on the dashboard as soon as its first bill comes in.
        </p>
      </div>
      <StoresAdmin
        stores={stores}
        usualHours={settings.storeHours["*"] ?? { open: "09:30", close: "22:00" }}
        allHolidays={settings.specialDays.filter((d) => !d.includes(":"))}
        superAdmin={superAdmin}
        listError={storeList.error}
      />
    </div>
  );
}
