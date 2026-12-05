import { redirect } from "next/navigation";
import { getCurrentStaff } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/server";
import { formatDateTime } from "@/lib/helpers";
import { MarkAlertsRead } from "@/components/MarkAlertsRead";
import { AlertItem } from "@/components/AlertItem";
import { SyncUnreadCount } from "@/components/LiveAlerts";
import { LETTER_ALERT } from "@/lib/letter-kinds";

export default async function AlertsPage() {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/staff/login");

  const { data } = await supabaseAdmin
    .from("staff_notifications")
    .select("id, ticket_type, ticket_id, title, body, read_at, created_at")
    .eq("staff_id", staff.id)
    .is("read_at", null) // read alerts disappear
    .order("created_at", { ascending: false })
    .limit(100);

  const alerts = data ?? [];
  const unread = alerts.length;

  return (
    <div className="space-y-6">
      <SyncUnreadCount count={unread} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold">Alerts</h1>
          <p className="mt-2 text-sm text-black/60">
            New requests, assignments, approvals and escalations for you. Open an alert (or tap ✓) and it disappears. The
            same alerts go to your e-mail and WhatsApp.
          </p>
        </div>
        {unread > 0 && <MarkAlertsRead />}
      </div>

      {alerts.length === 0 ? (
        <div className="rounded-3xl bg-white p-8 text-center text-sm text-black/55 soft-card ring-1 ring-black/5">
          You&apos;re all caught up — no new alerts. 🎉
        </div>
      ) : (
        <ul className="divide-y divide-black/5 overflow-hidden rounded-3xl bg-white soft-card ring-1 ring-black/5">
          {alerts.map((a) => {
            const href = /explanation is needed/i.test(a.title)
              ? "/staff/explanations"
              : LETTER_ALERT.test(a.title)
                ? a.ticket_id ? `/staff/letters/${a.ticket_id}` : "/staff/letters"
              : /extended warranty/i.test(a.title)
                ? "/staff/extended-warranty"
              : /^(TEST · )?(Updated: )?End of day /.test(a.title)
                ? "/staff/performance/reports"
              : /^(TEST · )?[A-Z][A-Z ]+ stock alert$/.test(a.title)
                ? `/staff/performance/stock?store=${encodeURIComponent(a.title.replace(/^TEST · /, "").replace(/ stock alert$/, ""))}`
              : /^(TEST · )?(Sales update|Your sales|[A-Z][A-Z ]+ sales) \d/.test(a.title)
                ? "/staff/performance"
              : /^Store (Opened|Closed( \(updated\))?) · /.test(a.title)
                ? `/staff/performance/open-close?store=${encodeURIComponent(a.title.replace(/^.* · /, ""))}`
              : /^⚠ Camera check · .+ (opening|closing)$/.test(a.title)
                ? `/staff/performance/open-close?store=${encodeURIComponent(a.title.replace(/^⚠ Camera check · /, "").replace(/ (opening|closing)$/, ""))}`
              : a.ticket_id
              ? `/staff/${a.ticket_type === "service" ? "service" : "complaints"}/${a.ticket_id}`
              : /feedback/i.test(a.title)
                ? "/staff/feedback"
                : "/staff";
            return (
              <AlertItem
                key={a.id}
                id={String(a.id)}
                href={href}
                title={a.title}
                body={a.body}
                when={formatDateTime(a.created_at)}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}
