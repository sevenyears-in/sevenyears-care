import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { VISION_CORRECTORS, correctEvent } from "@/lib/vision";

// Camera counts → correct / verify an event (management). Verified corrections are the only
// examples the local uniform model learns from.

export async function POST(request: Request) {
  const auth = await requireStaff("staff");
  if (auth.response) return auth.response;
  if (!VISION_CORRECTORS.includes(auth.staff.role)) return NextResponse.json({ error: "You can't correct camera events." }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const r = await correctEvent(String(body.event_id ?? ""), { category: body.category ? String(body.category) : undefined, age: body.age ? String(body.age) : undefined, note: body.note !== undefined ? String(body.note) : undefined }, auth.staff.fullName);
    await logAudit(auth.staff, "vision", "correct event", { event_id: body.event_id, ...r.before }, r.after);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed." }, { status: 400 });
  }
}
