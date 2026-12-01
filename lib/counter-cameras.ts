// Billing-counter cameras (safe to import anywhere, no database).
// When a bill is made, the person standing on the customer side of the counter is a customer: their look
// confirms the matching person in the doorway photos (lib/server-vision.ts). The recorder sends a photo when
// someone stands there (Area Intrusion on that channel → the same alarm server as the doorway line).

export type CounterCamera = {
  /** NVR channel number of the camera over the billing counter. */
  channel: number;
  /** Where a customer's feet are (fractions of the photo); staff stand on the other side of the counter. */
  zone: { x1: number; x2: number; y1: number; y2: number };
  /** Slanted left edge of the zone: the smallest x at the top and at the bottom of the photo. */
  slant?: [number, number];
};

export const COUNTER_CAMERAS: Record<string, CounterCamera> = {
  // Perambra channel 4 (VIGI C440 over the counter): customers stand on the far side, top right.
  PERAMBRA: { channel: 4, zone: { x1: 0.46, x2: 1, y1: 0, y2: 0.5 } },
  // Vatakara channel 5 (VIGI C485 over the wooden counter): staff inside the counter on the left, customers
  // across it and on the right (same area as the recorder's Human Detection box).
  VATAKARA: { channel: 5, zone: { x1: 0.36, x2: 1, y1: 0, y2: 1 }, slant: [0.36, 0.74] },
};

export const counterChannel = (store: string) => COUNTER_CAMERAS[store]?.channel ?? null;
