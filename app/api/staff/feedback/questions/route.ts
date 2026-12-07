import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { canManageReviews } from "@/lib/feedback-access";
import { cleanQuestionList, FORM_KINDS, loadQuestionSets, saveQuestionList } from "@/lib/feedback-questions";
import type { FeedbackFormKind } from "@/lib/feedback-forms";

// Feedback → Questions: add, change, reorder and delete the questions of a form (admins and Directors).
// PUT { kind: "sales" | "service" | "complaint", questions: [...] }
export async function PUT(request: Request) {
  const auth = await requireStaff();
  if (auth.response) return auth.response;
  if (!canManageReviews(auth.staff.role)) return NextResponse.json({ error: "Only admins can change the feedback questions." }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as { kind?: string; questions?: unknown };
  const kind = String(body.kind ?? "") as FeedbackFormKind;
  if (!FORM_KINDS.includes(kind)) return NextResponse.json({ error: "Choose a form." }, { status: 400 });
  const before = (await loadQuestionSets(true))[kind];
  const result = cleanQuestionList(kind, body.questions, before);
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  await saveQuestionList(kind, result.list);
  await logAudit(auth.staff, "feedback_questions", kind, before, result.list);
  return NextResponse.json({ ok: true, questions: result.list });
}
