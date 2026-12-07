import { redirect } from "next/navigation";
import { getCurrentStaff } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { supabaseAdmin } from "@/lib/supabase/server";
import { todayISO } from "@/lib/helpers";
import { loadPerformanceSettings } from "@/lib/performance-settings";
import { monthRange } from "@/lib/performance-rules";
import { loadBackfill, monthsToCopy } from "@/lib/sales-backfill";
import { loadStockState } from "@/lib/stock";
import { zohoCallsToday } from "@/lib/zoho";
import { CORPORATE_OFFICE, getStores } from "@/lib/stores";
import ZohoConnection from "@/components/ZohoConnection";
import { ZohoDataCards } from "@/components/PerformanceAdmin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Zoho POS" };

// Settings → Connections → Zoho POS: the connection (Super Admin) and everything copied from Zoho.
export default async function ZohoPage() {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/staff/login");
  if (!isAdmin(staff.role)) redirect("/staff");
  const superAdmin = staff.role === "super_admin";
  const today = todayISO();
  const month = today.slice(0, 7);
  const { from, to } = monthRange(month);

  const [settings, backfill, zohoToday, stock, counts, last, storeList] = await Promise.all([
    loadPerformanceSettings(),
    loadBackfill(),
    zohoCallsToday().catch(() => 0),
    loadStockState().catch(() => null),
    supabaseAdmin.from("sales_invoices").select("invoice_id", { count: "exact", head: true }).gte("invoice_date", from).lte("invoice_date", to),
    supabaseAdmin.from("sales_invoices").select("invoice_date").order("invoice_date", { ascending: false }).limit(1).maybeSingle(),
    getStores().catch(() => ({ stores: [] as { name: string }[] })),
  ]);
  const stores = [...new Set([...Object.keys(settings.storeTargets), ...storeList.stores.map((s) => s.name.toUpperCase())])].filter(
    (s) => s && s !== CORPORATE_OFFICE
  );

  return (
    <div className="space-y-8">
      {superAdmin ? (
        <ZohoConnection />
      ) : (
        <div>
          <h1 className="text-3xl font-bold">Zoho POS</h1>
          <p className="mt-2 text-sm text-black/60">Bills and stock copied from Zoho POS. Only the Super Admin can change the connection.</p>
        </div>
      )}
      <section className="space-y-3">
        <h2 className="text-xl font-bold">Bills and stock from Zoho POS</h2>
        <ZohoDataCards
          month={month}
          thisMonth={month}
          today={today}
          settings={settings}
          stores={stores}
          billsCopied={counts.count ?? 0}
          lastBillDate={(last.data?.invoice_date as string | undefined)?.slice(0, 10) ?? null}
          backfill={{ ...backfill, pending: monthsToCopy(backfill), zohoToday }}
          stock={stock}
          isSuperAdmin={superAdmin}
        />
      </section>
    </div>
  );
}
