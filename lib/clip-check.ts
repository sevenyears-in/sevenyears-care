// Second opinion on people in black at the door: staff uniform or a customer's burqa / abaya?
// CLIP (OpenAI, MIT licence; ONNX export by Xenova, quantized) runs on the website server — free, no paid AI.
// The photo of the person is compared with a few short descriptions; the closest description wins.
// For now this only RECORDS its opinion (shadow mode): the counts don't change until it has been checked
// against the managers' marks.

import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Box, RGBImage } from "@/lib/vision-core";

type Ort = typeof import("onnxruntime-node");
type Session = import("onnxruntime-node").InferenceSession;

const REPO = "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx";
const FILES = { vision: "vision_model_quantized.onnx", text: "text_model_quantized.onnx" };

/**
 * The descriptions, already split into CLIP tokens (OpenAI's BPE vocabulary; start 49406, end 49407).
 * staff: black uniform t-shirt and trousers, cleaning; customer: burqa, abaya with headscarf, long black
 * dress with hijab, a child.
 */
const PROMPTS: Record<"staff" | "customer", number[][]> = {
  staff: [
    [49406, 320, 1125, 539, 320, 1557, 2813, 1640, 3309, 320, 1449, 339, 268, 2523, 11075, 537, 1449, 23172, 49407],
    [49406, 320, 1125, 539, 320, 2533, 3309, 320, 1449, 339, 268, 2523, 537, 1449, 5003, 49407],
    [49406, 320, 1125, 539, 320, 15619, 617, 1682, 518, 4125, 530, 320, 1449, 11075, 49407],
    [49406, 320, 1125, 539, 320, 786, 3309, 320, 1449, 2523, 49407],
  ],
  customer: [
    [49406, 320, 1125, 539, 320, 2308, 3309, 320, 1449, 1039, 16360, 49407],
    [49406, 320, 1125, 539, 320, 2308, 3309, 320, 1449, 596, 5917, 537, 320, 1603, 13365, 49407],
    [49406, 320, 1125, 539, 320, 2308, 530, 320, 1538, 1449, 2595, 537, 320, 31407, 49407],
    [49406, 320, 1125, 539, 320, 2913, 49407],
  ],
};

const g = globalThis as unknown as {
  __clip?: Promise<{ vision: Session; text: { label: "staff" | "customer"; vec: Float32Array }[] }>;
  __clipError?: string | null;
};

export const clipError = () => g.__clipError ?? null;

async function file(name: string) {
  const dir = path.join(tmpdir(), "sy-vision");
  const f = path.join(dir, name);
  const have = await stat(f).then((s) => s.size > 1_000_000).catch(() => false);
  if (!have) {
    await mkdir(dir, { recursive: true });
    const res = await fetch(`${REPO}/${name}`, { redirect: "follow" });
    if (!res.ok) throw new Error(`Could not download ${name} (${res.status}).`);
    await writeFile(f, Buffer.from(await res.arrayBuffer()));
  }
  return f;
}

function norm(v: Float32Array) {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  return v.map((x) => x / n);
}

function pickOutput(out: Record<string, { data: unknown; dims: readonly number[] }>, want: string) {
  const o = out[want] ?? Object.values(out).find((t) => t.dims.length === 2);
  if (!o) throw new Error(`CLIP output ${want} not found (${Object.keys(out).join(", ")}).`);
  return o.data as Float32Array;
}

async function load() {
  if (!g.__clip) {
    g.__clip = (async () => {
      const ort: Ort = await import("onnxruntime-node");
      const [vf, tf] = await Promise.all([file(FILES.vision), file(FILES.text)]);
      const opts = { intraOpNumThreads: 2, interOpNumThreads: 1 };
      const [vision, textModel] = await Promise.all([ort.InferenceSession.create(vf, opts), ort.InferenceSession.create(tf, opts)]);
      const text: { label: "staff" | "customer"; vec: Float32Array }[] = [];
      for (const label of ["staff", "customer"] as const) {
        for (const ids of PROMPTS[label]) {
          const feeds: Record<string, import("onnxruntime-node").Tensor> = {};
          for (const name of textModel.inputNames) {
            if (/mask/.test(name)) feeds[name] = new ort.Tensor("int64", BigInt64Array.from(ids.map(() => BigInt(1))), [1, ids.length]);
            else feeds[name] = new ort.Tensor("int64", BigInt64Array.from(ids.map((x) => BigInt(x))), [1, ids.length]);
          }
          const out = await textModel.run(feeds);
          text.push({ label, vec: norm(Float32Array.from(pickOutput(out, "text_embeds"))) });
        }
      }
      return { vision, text };
    })();
    g.__clip.catch((e) => {
      g.__clipError = e instanceof Error ? e.message : String(e);
      g.__clip = undefined;
    });
  }
  return g.__clip;
}

const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

/** The person's crop, padded to a square (grey) and scaled to 224×224, CLIP-normalised, CHW. */
function crop(img: RGBImage, b: Box) {
  const S = 224;
  const bw = b.x2 - b.x1;
  const bh = b.y2 - b.y1;
  const x1 = Math.max(0, b.x1 - bw * 0.08);
  const y1 = Math.max(0, b.y1 - bh * 0.04);
  const x2 = Math.min(img.width, b.x2 + bw * 0.08);
  const y2 = Math.min(img.height, b.y2 + bh * 0.04);
  const w = x2 - x1;
  const h = y2 - y1;
  const side = Math.max(w, h);
  const ox = x1 - (side - w) / 2;
  const oy = y1 - (side - h) / 2;
  const plane = S * S;
  const t = new Float32Array(3 * plane);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const sx = Math.floor(ox + ((x + 0.5) * side) / S);
      const sy = Math.floor(oy + ((y + 0.5) * side) / S);
      const inside = sx >= x1 && sx < x2 && sy >= y1 && sy < y2;
      const i = (Math.min(img.height - 1, Math.max(0, sy)) * img.width + Math.min(img.width - 1, Math.max(0, sx))) * 4;
      for (let c = 0; c < 3; c++) {
        const v = inside ? img.data[i + c] / 255 : 0.5;
        t[c * plane + y * S + x] = (v - MEAN[c]) / STD[c];
      }
    }
  }
  return t;
}

/** How sure CLIP is that this person is a customer (0–1), not staff in uniform. Null if it can't run. */
export async function clipCustomer(img: RGBImage, b: Box): Promise<number | null> {
  try {
    const { vision, text } = await load();
    const ort: Ort = await import("onnxruntime-node");
    const out = await vision.run({ [vision.inputNames[0]]: new ort.Tensor("float32", crop(img, b), [1, 3, 224, 224]) });
    const v = norm(Float32Array.from(pickOutput(out, "image_embeds")));
    const logits = text.map((t) => {
      let s = 0;
      for (let i = 0; i < v.length; i++) s += v[i] * t.vec[i];
      return 100 * s;
    });
    const m = Math.max(...logits);
    const e = logits.map((l) => Math.exp(l - m));
    const sum = e.reduce((a, x) => a + x, 0);
    const pc = text.reduce((a, t, i) => a + (t.label === "customer" ? e[i] : 0), 0) / sum;
    g.__clipError = null;
    return Math.round(pc * 1000) / 1000;
  } catch (e) {
    g.__clipError = e instanceof Error ? e.message : String(e);
    return null;
  }
}
