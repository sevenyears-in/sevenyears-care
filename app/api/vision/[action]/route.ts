import { NextResponse } from "next/server";
import { engineAuthorised, engineConfig, ingestEvent, receiveModel, saveHealth, trainingSet } from "@/lib/vision";

// The local vision engine (sy-vision) talks to Care here, with its key in the x-vision-key header.
// GET  /api/vision/config | /api/vision/training
// POST /api/vision/events | /api/vision/health | /api/vision/model

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const deny = () => NextResponse.json({ error: "Not allowed." }, { status: 401 });

export async function GET(request: Request, { params }: { params: Promise<{ action: string }> }) {
  if (!(await engineAuthorised(request))) return deny();
  const { action } = await params;
  if (action === "config") return NextResponse.json(await engineConfig());
  if (action === "training") return NextResponse.json(await trainingSet());
  return NextResponse.json({ error: "Unknown." }, { status: 404 });
}

export async function POST(request: Request, { params }: { params: Promise<{ action: string }> }) {
  if (!(await engineAuthorised(request))) return deny();
  const { action } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Bad body." }, { status: 400 });
  try {
    if (action === "events") {
      const r = await ingestEvent(body);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 422 });
      return NextResponse.json({ ok: true, duplicate: r.duplicate });
    }
    if (action === "health") {
      await saveHealth(body);
      return NextResponse.json({ ok: true });
    }
    if (action === "model") return NextResponse.json(await receiveModel((body.model ?? {}) as Record<string, unknown>));
  } catch (e) {
    console.error("vision", action, e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed." }, { status: 500 });
  }
  return NextResponse.json({ error: "Unknown." }, { status: 404 });
}
