import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  TUNING,
  addRef,
  deleteCamera,
  deleteRef,
  deployModel,
  healthOf,
  listCameras,
  listRefs,
  loadEngineSettings,
  newEngineKey,
  requestSnapshots,
  saveCamera,
  saveUniformSettings,
  snapshotUrl,
} from "@/lib/vision";

// Settings → Attendance → Cameras (local vision engine). Super Admin only.

export const dynamic = "force-dynamic";

export async function GET() {
  const auth = await requireStaff("super_admin");
  if (auth.response) return auth.response;
  const [cams, health, s, refs, models, engine, stores] = await Promise.all([
    listCameras(),
    healthOf(),
    loadEngineSettings(),
    listRefs().catch(() => []),
    supabaseAdmin.from("vision_models").select("version, test, baseline, deployed, created_at, deployed_at, deployed_by").order("created_at", { ascending: false }).limit(20),
    supabaseAdmin.from("app_settings").select("value").eq("key", "vision_engine_status").maybeSingle(),
    supabaseAdmin.from("staff_users").select("store_name").eq("is_active", true),
  ]);
  const storeList = [...new Set(((stores.data ?? []) as { store_name: string | null }[]).map((r) => (r.store_name ?? "").toUpperCase()).filter((x) => x && x !== "CORPORATE OFFICE"))].sort();
  return NextResponse.json({
    cameras: await Promise.all(cams.map(async (c) => ({ ...c, snapshot: await snapshotUrl(c.camera_id), health: health.find((h) => h.camera_id === c.camera_id) ?? null }))),
    engine: engine.data?.value ?? null,
    key: s.key,
    keyCreatedAt: s.keyCreatedAt,
    uniform: s.uniform,
    tuning: TUNING,
    refs,
    models: models.data ?? [],
    stores: storeList,
  });
}

export async function POST(request: Request) {
  const auth = await requireStaff("super_admin");
  if (auth.response) return auth.response;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const by = auth.staff.fullName;
  try {
    switch (body.action) {
      case "save_camera": {
        const before = (await listCameras()).find((c) => c.camera_id === String((body.camera as { camera_id?: string })?.camera_id ?? "").toUpperCase()) ?? null;
        const cam = await saveCamera((body.camera ?? {}) as Record<string, unknown>, by);
        await logAudit(auth.staff, "vision", "camera", before, cam);
        return NextResponse.json({ ok: true, camera: cam });
      }
      case "delete_camera":
        await deleteCamera(String(body.id ?? ""));
        await logAudit(auth.staff, "vision", "delete camera", { id: body.id }, null);
        return NextResponse.json({ ok: true });
      case "new_key": {
        const key = await newEngineKey();
        await logAudit(auth.staff, "vision", "new engine key", null, { at: new Date().toISOString() });
        return NextResponse.json({ ok: true, key });
      }
      case "snapshots":
        await requestSnapshots();
        return NextResponse.json({ ok: true });
      case "uniform":
        await saveUniformSettings((body.uniform ?? {}) as Record<string, unknown>);
        await logAudit(auth.staff, "vision", "uniform thresholds", null, body.uniform);
        return NextResponse.json({ ok: true });
      case "add_ref": {
        const b64 = String(body.image ?? "");
        const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(b64);
        if (!m) throw new Error("Choose a JPEG or PNG image.");
        const bytes = Buffer.from(m[2], "base64");
        if (bytes.length > 4 * 1024 * 1024) throw new Error("The image is too large (4 MB at most).");
        const kind = String(body.kind ?? "");
        if (!["logo", "uniform_staff", "uniform_manager", "customer_black", "customer_maroon", "customer_other", "mannequin", "other"].includes(kind)) throw new Error("Choose what the image shows.");
        await addRef(kind, body.view ? String(body.view).slice(0, 20) : null, body.store ? String(body.store).toUpperCase().slice(0, 60) : null, { bytes, type: m[1] }, by);
        return NextResponse.json({ ok: true });
      }
      case "delete_ref":
        await deleteRef(String(body.id ?? ""));
        return NextResponse.json({ ok: true });
      case "deploy_model":
        await deployModel(body.version ? String(body.version) : null, by);
        await logAudit(auth.staff, "vision", "deploy model", null, { version: body.version ?? null });
        return NextResponse.json({ ok: true });
    }
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed." }, { status: 400 });
  }
  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
