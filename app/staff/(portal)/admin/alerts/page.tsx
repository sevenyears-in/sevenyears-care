import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentStaff } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { loadPerformanceSettings, withRoleNames } from "@/lib/performance-settings";
import { loadAlertRuns } from "@/lib/sales-alerts";
import { loadServiceAccount } from "@/lib/push";
import { emailConfigured, whatsappConfigured } from "@/lib/notify";
import { AlertsCard } from "@/components/PerformanceAdmin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Alerts" };

type Row = { alert: string; when: string; who: string; how: string; change?: { href: string; label: string } };

// Settings → Alerts: every alert the app sends, who gets it, and where it is changed.
export default async function AlertsPage() {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/staff/login");
  if (!isAdmin(staff.role)) redirect("/staff");
  const superAdmin = staff.role === "super_admin";

  const [raw, runs, pushReady, emailReady, waReady] = await Promise.all([
    loadPerformanceSettings(),
    loadAlertRuns(30).catch(() => []),
    loadServiceAccount().then(Boolean).catch(() => false),
    emailConfigured().catch(() => false),
    whatsappConfigured().catch(() => false),
  ]);
  const settings = withRoleNames(raw);

  const appPhone = "App + phone";
  const perPerson = "App + phone; e-mail / WhatsApp for people who have it on (Staff users)";
  const rows: Row[] = [
    { alert: "Sales update", when: `During the day at ${settings.alertTimes.join(", ")}`, who: "Chosen below", how: "App + phone; e-mail for the groups ticked below", change: { href: "/staff/admin/performance#store-hours", label: "Alert times" } },
    { alert: "End-of-day report", when: "After each store closes and its bills are copied", who: "That store's manager and management", how: "App + phone; e-mail as ticked below" },
    { alert: "Stock alert", when: `Every morning at ${settings.stockAlertTime}`, who: "That store's manager and management", how: "App + phone; e-mail as ticked below" },
    { alert: "Store opened / closed", when: "When the opening or closing punch comes in", who: "Same people as the end-of-day report; a wrong person opening or closing also goes to the store's Directors", how: appPhone, change: { href: "/staff/admin/stores", label: "Stores (hours)" } },
    { alert: "Camera check (opening / closing)", when: "When the camera photo doesn't match the punch (early, late, someone else)", who: "Super Admin, HR, that store's manager and Directors", how: appPhone, change: superAdmin ? { href: "/staff/admin/attendance", label: "Cameras" } : undefined },
    { alert: "New punching machine", when: "When a machine nobody is linked to starts sending punches", who: "Super Admin", how: appPhone, change: superAdmin ? { href: "/staff/admin/attendance", label: "Punching machines" } : undefined },
    { alert: "Service requests & complaints", when: "New, updated, and when late (escalation goes up level by level)", who: "Roles whose work includes them; late ones also to Directors", how: perPerson, change: superAdmin ? { href: "/staff/admin/roles", label: "Roles & access" } : undefined },
    { alert: "Explanation needed / received", when: "When an explanation is asked for, and when it is answered", who: "The staff member asked; HR when it comes back", how: perPerson },
    { alert: "Warning letters", when: "When a letter needs review or approval, and when it is issued", who: "HR and the approvers; the staff member once issued", how: appPhone },
    { alert: "Customer feedback", when: "When feedback comes in or needs follow-up", who: "That store's team and Directors (not for confidential feedback)", how: perPerson },
    { alert: "Extended warranty inspection", when: "When a customer asks for an extended warranty", who: "That store's manager, technicians and Service Head", how: perPerson },
    { alert: "Offer waiting for approval", when: "When an offer is sent for approval", who: "The offer approver", how: perPerson, change: { href: "/staff/admin/offers", label: "Offers" } },
  ];

  const chip = (ok: boolean, label: string, off: string) => (
    <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${ok ? "bg-green-50 text-green-700" : "bg-amber-100 text-amber-800"}`}>
      {label}: {ok ? "set up" : off}
    </span>
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Alerts 🔔</h1>
        <p className="mt-2 text-sm text-black/60">
          Every alert the app sends, when, and who gets it. Everyone always gets their alerts in the app (🔔) and as a phone
          notification; e-mail and WhatsApp are extra.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {chip(pushReady, "Phone notifications", "not set up")}
          {chip(emailReady, "E-mail", "not set up")}
          {chip(waReady, "WhatsApp", "not set up")}
          {superAdmin && (
            <Link href="/staff/admin/notifications" className="rounded-full px-2.5 py-1 text-xs font-semibold text-[#5b55c9] underline">
              E-mail & WhatsApp connection →
            </Link>
          )}
        </div>
      </div>

      <section className="overflow-hidden rounded-3xl bg-white soft-card ring-1 ring-black/5">
        <h2 className="px-5 pt-5 text-lg font-bold">Every alert at a glance</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr className="border-b border-black/5 text-left text-xs uppercase tracking-wide text-black/45">
                <th className="px-5 py-2">Alert</th>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2">Who gets it</th>
                <th className="px-3 py-2">How</th>
                <th className="px-5 py-2">Change</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.alert} className="border-b border-black/5 align-top last:border-0">
                  <td className="px-5 py-3 font-semibold">{r.alert}</td>
                  <td className="px-3 py-3 text-black/70">{r.when}</td>
                  <td className="px-3 py-3 text-black/70">{r.who}</td>
                  <td className="px-3 py-3 text-black/55">{r.how}</td>
                  <td className="px-5 py-3">
                    {r.change ? (
                      <Link href={r.change.href} className="text-xs font-semibold text-[#5b55c9] underline">
                        {r.change.label} →
                      </Link>
                    ) : r.alert === "Sales update" || r.alert === "End-of-day report" || r.alert === "Stock alert" ? (
                      <span className="text-xs text-black/45">Below</span>
                    ) : (
                      <span className="text-xs text-black/35">Fixed</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <AlertsCard settings={settings} runs={runs} isSuperAdmin={superAdmin} pushReady={pushReady} emailReady={emailReady} />
    </div>
  );
}
