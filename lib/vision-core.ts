// Free photo check that runs on the website server (no paid AI): YOLOX finds the people in a doorway
// photo, then each person's clothes are measured so staff in uniform can be told from customers.
// YOLOX (Apache-2.0, Megvii) runs with ONNX Runtime on the server's processor.
// Pure functions only (no database): used by lib/server-vision.ts and by tests.

import jpeg from "jpeg-js";

export type Box = { x1: number; y1: number; x2: number; y2: number; score: number };
export type RGBImage = { width: number; height: number; data: Uint8Array /* RGBA */ };

export const INPUT = 640;

/** Decode a JPEG (the recorder's photos) to RGBA. */
export function decodeJpeg(buf: Uint8Array): RGBImage {
  const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
  return { width: img.width, height: img.height, data: img.data as Uint8Array };
}

/** Letterbox to 640×640, BGR, 0–255, CHW (what the official YOLOX ONNX models expect). */
export function preprocess(img: RGBImage): { tensor: Float32Array; ratio: number } {
  const ratio = Math.min(INPUT / img.width, INPUT / img.height);
  const w = Math.round(img.width * ratio);
  const h = Math.round(img.height * ratio);
  const plane = INPUT * INPUT;
  const t = new Float32Array(3 * plane).fill(114);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y / ratio));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor(x / ratio));
      const i = (sy * img.width + sx) * 4;
      const o = y * INPUT + x;
      t[o] = img.data[i + 2]; // B
      t[plane + o] = img.data[i + 1]; // G
      t[2 * plane + o] = img.data[i]; // R
    }
  }
  return { tensor: t, ratio };
}

function iou(a: Box, b: Box) {
  const ix = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const iy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const inter = ix * iy;
  const u = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return u > 0 ? inter / u : 0;
}
export { iou };

/** YOLOX raw output [1, 8400, 85] → person boxes in the original photo's pixels. */
export function decodePersons(out: Float32Array, ratio: number, width: number, height: number, minScore = 0.4): Box[] {
  const boxes: Box[] = [];
  let k = 0;
  for (const stride of [8, 16, 32]) {
    const n = INPUT / stride;
    for (let gy = 0; gy < n; gy++) {
      for (let gx = 0; gx < n; gx++, k++) {
        const o = k * 85;
        const score = out[o + 4] * out[o + 5]; // objectness × "person"
        if (score < minScore) continue;
        const cx = (out[o] + gx) * stride;
        const cy = (out[o + 1] + gy) * stride;
        const bw = Math.exp(out[o + 2]) * stride;
        const bh = Math.exp(out[o + 3]) * stride;
        boxes.push({
          x1: Math.max(0, (cx - bw / 2) / ratio),
          y1: Math.max(0, (cy - bh / 2) / ratio),
          x2: Math.min(width, (cx + bw / 2) / ratio),
          y2: Math.min(height, (cy + bh / 2) / ratio),
          score,
        });
      }
    }
  }
  boxes.sort((a, b) => b.score - a.score);
  const keep: Box[] = [];
  for (const b of boxes) if (keep.every((k2) => iou(k2, b) < 0.45)) keep.push(b);
  // Leave out tiny detections (far away / through the glass) and odd shapes.
  return keep.filter((b) => b.y2 - b.y1 >= height * 0.12 && (b.y2 - b.y1) / Math.max(1, b.x2 - b.x1) > 1.1);
}

function hsv(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b) / 255;
  const mn = Math.min(r, g, b) / 255;
  const d = mx - mn;
  let h = 0;
  if (d > 0) {
    if (mx === r / 255) h = ((g - b) / 255 / d) % 6;
    else if (mx === g / 255) h = (b - r) / 255 / d + 2;
    else h = (r - g) / 255 / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, mx > 0 ? d / mx : 0, mx];
}

export type Region = { dark: number; maroon: number; light: number; colour: number; grey: boolean; hist: number[] };

/** Colours of one part of a person (fractions of the pixels), plus a small colour histogram for learning. */
function region(img: RGBImage, b: Box, top: number, bottom: number, left = 0.25, right = 0.75): Region {
  const bw = b.x2 - b.x1;
  const bh = b.y2 - b.y1;
  const x1 = Math.round(b.x1 + bw * left);
  const x2 = Math.round(b.x1 + bw * right);
  const y1 = Math.round(b.y1 + bh * top);
  const y2 = Math.round(b.y1 + bh * bottom);
  const hist = new Array(14).fill(0); // 0 dark, 1 grey, 2 light, 3–13 hue bins of coloured pixels
  let n = 0;
  let dark = 0;
  let maroon = 0;
  let light = 0;
  let colour = 0;
  let satSum = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(((x2 - x1) * (y2 - y1)) / 900)));
  for (let y = Math.max(0, y1); y < Math.min(img.height, y2); y += step) {
    for (let x = Math.max(0, x1); x < Math.min(img.width, x2); x += step) {
      const i = (y * img.width + x) * 4;
      const [h, s, v] = hsv(img.data[i], img.data[i + 1], img.data[i + 2]);
      n++;
      satSum += s;
      // Black cloth on these cameras looks dark navy (about RGB 40,48,64); maroon looks dark purple-red.
      if ((h >= 285 || h <= 20) && s > 0.22 && v >= 0.15 && v < 0.6) {
        maroon++;
        colour++;
        hist[3 + Math.min(10, Math.floor(h / 33))]++;
      } else if (v < 0.32) {
        dark++;
        hist[0]++;
      } else if (s < 0.18) {
        if (v > 0.7) {
          light++;
          hist[2]++;
        } else hist[1]++;
      } else {
        colour++;
        hist[3 + Math.min(10, Math.floor(h / 33))]++;
      }
    }
  }
  const f = (x: number) => (n ? x / n : 0);
  return { dark: f(dark), maroon: f(maroon), light: f(light), colour: f(colour), grey: n > 0 && satSum / n < 0.06, hist: hist.map(f) };
}

export type PersonLook = {
  box: Box;
  torso: Region;
  legs: Region;
  /** Feature vector for learning from the manager's marks. */
  vec: number[];
  /** The clothes say: "staff" (black / maroon uniform), "customer", or "unsure" (e.g. infra-red at night). */
  guess: "staff" | "customer" | "unsure";
  why: string;
};

export function look(img: RGBImage, b: Box): PersonLook {
  const torso = region(img, b, 0.2, 0.48);
  const legs = region(img, b, 0.58, 0.9, 0.3, 0.7);
  const vec = [...torso.hist, ...legs.hist];
  let guess: PersonLook["guess"];
  let why: string;
  if (torso.grey && legs.grey) {
    guess = "unsure";
    why = "no colour (night camera)";
  } else if (torso.maroon >= 0.3 && torso.maroon + torso.dark >= 0.6 && legs.dark >= 0.4) {
    guess = "staff";
    why = "maroon shirt, dark trousers (Store Manager uniform)";
  } else if (torso.dark >= 0.5 && legs.dark >= 0.45) {
    guess = "staff";
    why = "black top and black trousers (staff uniform)";
  } else if (torso.dark >= 0.5) {
    guess = "unsure";
    why = "black top, other trousers";
  } else {
    guess = "customer";
    why = torso.colour > 0.3 ? "coloured clothes" : torso.light > 0.3 ? "light clothes" : "not in uniform";
  }
  return { box: b, torso, legs, vec, guess, why };
}

/** Cosine similarity of two feature vectors. */
export function similarity(a: number[], b: number[]) {
  let d = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    d += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}
