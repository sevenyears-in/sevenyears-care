import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { markEvent, recheckToday, unmarkEvent } from "@/lib/camera-ai";

// Walk-in photos (management): correct the AI and teach it.
// POST { action: "mark", id, verdict: "staff" | "customer", note? } | { action: "unmark", id } | { action: "recheck", store }
//      | { action: "check" | "uncheck", store, day } (HR's daily check)
const ROLES = ["super_admin", "director", "admin", "operations_manager", "hr_head", "hr_executive"];

export async function POST(request: Request) {
  const auth = await requireStaff();
  if (auth.response) return auth.response;
  if (!ROLES.includes(auth.staff.role)) return NextResponse.json({ error: "Only management can correct the camera count." }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const id = Number(body.id);
  try {
    if (body.action === "mark" && Number.isInteger(id) && (body.verdict === "staff" || body.verdict === "customer")) {
      await markEvent(id, body.verdict, String(body.note ?? ""), auth.staff.fullName);
      await logAudit(auth.staff, "camera_ai", "mark", null, { id, verdict: body.verdict, note: body.note ?? null }).catch(() => undefined);
      return NextResponse.json({ ok: true });
    }
    if (body.action === "unmark" && Number.isInteger(id)) {
      await unmarkEvent(id);
      await logAudit(auth.staff, "camera_ai", "unmark", null, { id }).catch(() => undefined);
      return NextResponse.json({ ok: true });
    }
    // HR's daily check: "Day checked" makes the day's camera walk-in count show on the dashboards.
    if ((body.action === "check" || body.action === "uncheck") && typeof body.store === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(body.day ?? ""))) {
      const { CHECK_ROLES, setDayCheck } = await import("@/lib/walkin-check");
      if (!CHECK_ROLES.includes(auth.staff.role)) return NextResponse.json({ error: "Only HR or the Super Admin can check the day." }, { status: 403 });
      await setDayCheck(body.store, String(body.day), body.action === "check" ? auth.staff.fullName : null);
      await logAudit(auth.staff, "camera_ai", `day_${body.action}`, null, { store: body.store, day: body.day }).catch(() => undefined);
      return NextResponse.json({ ok: true });
    }
    if (body.action === "recheck" && typeof body.store === "string" && body.store) {
      const n = await recheckToday(body.store.toUpperCase());
      await logAudit(auth.staff, "camera_ai", "recheck", null, { store: body.store, photos: n }).catch(() => undefined);
      return NextResponse.json({ ok: true, photos: n });
    }
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Something went wrong.";
    return NextResponse.json({ error: /relation|does not exist|schema cache/i.test(message) ? "The database update for marking photos has not been run yet." : message }, { status: 400 });
  }
}
