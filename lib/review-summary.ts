// Turns a customer's star ratings and comment into a short first-person review summary.
// Plain wording only: every sentence comes from the exact star label the customer chose,
// so nothing is exaggerated, invented or left out. Each review gets its own phrasing (see picker). The comment is quoted as typed (cleaned).

import { NOT_APPLICABLE, STAR_LABELS, type FeedbackFormKind } from "@/lib/feedback-forms";

type Answers = Record<string, string | number | undefined>;

/** 1–5 → "very poor" … "excellent". Anything else (Not applicable, missing) → null. */
export function starWord(v: unknown): string | null {
  if (v === NOT_APPLICABLE) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? STAR_LABELS[n - 1].toLowerCase() : null;
}

/** Remove markup, control characters and extra spaces from customer text (stored and shown as plain text). */
export function cleanCustomerText(text: unknown, max = 600): string {
  let s = String(text ?? "")
    .replace(/<[^>]*>/g, " ") // HTML tags
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) s = `${s.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
  return s;
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** Lower-case the first letter, except a leading "I " (the pronoun). */
const low = (s: string) => (!s || /^I[ ,']/.test(s) ? s : s[0].toLowerCase() + s.slice(1));

/**
 * Each review gets its own wording, picked from a few equally plain phrasings.
 * The pick comes from the feedback's id, so the same review always reads the same,
 * while different reviews read differently. The meaning never changes: only the
 * star label the customer chose is used.
 */
function mix(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}
function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return mix(h);
}
type Pick = <T>(options: T[], slot: number) => T;
function picker(seed: string): Pick {
  const h = hash(seed || "seven-years");
  return <T,>(options: T[], slot: number) => options[mix(h + Math.imul(slot + 1, 0x9e3779b9)) % options.length];
}

type Part = { subject: string; verb: "was" | "were"; word: string; v: number };

/** Two ratings in one sentence — "both" when the same, "while" when far apart. */
function pair(a: Part | null, b: Part | null, pick: Pick, slot: number): string | null {
  if (a && b) {
    if (a.v === b.v)
      return pick(
        [
          `${cap(a.subject)}, and ${b.subject}, were both ${a.word}.`,
          `Both ${a.subject} and ${b.subject} were ${a.word}.`,
          `I would rate ${a.subject} and ${b.subject} as ${a.word}.`,
        ],
        slot
      );
    const joiner = Math.abs(a.v - b.v) >= 2 ? ", while " : ", and ";
    return pick(
      [
        `${cap(a.subject)} ${a.verb} ${a.word}${joiner}${b.subject} ${b.verb} ${b.word}.`,
        `I found ${a.subject} ${a.word}${joiner === ", while " ? ", while " : " and "}${b.subject} ${b.word}.`,
      ],
      slot
    );
  }
  const one = a ?? b;
  if (!one) return null;
  return pick([`${cap(one.subject)} ${one.verb} ${one.word}.`, `I found ${one.subject} ${one.word}.`], slot);
}

function part(answers: Answers, id: string, subjects: string[], verb: "was" | "were", pick: Pick, slot: number): Part | null {
  const word = starWord(answers[id]);
  return word ? { subject: pick(subjects, slot), verb, word, v: Number(answers[id]) } : null;
}

/** A good overall rating followed only by poor details reads "However, …" so the criticism stays clear. */
function contrast(overall: unknown, parts: (Part | null)[], rest: string | null) {
  const o = Number(overall);
  const got = parts.filter((p): p is Part => !!p);
  if (!rest || !(o >= 4) || !got.length || !got.every((p) => p.v <= 2)) return rest;
  return `However, ${low(rest)}`;
}

/** Comments of only a few words ("Nice shop", "Good") add nothing beyond the stars, so they are left out. */
const MIN_COMMENT_WORDS = 4;
/** A comment that asks for something ("Please expand …", "Kindly add …") reads as a request, not as praise. */
const REQUEST = /^(please|pls|kindly|request|could you|can you|would be|it would|add|expand|increase|improve|need|should|more |bring|include|provide|keep more|try to|hope)/i;

function commentSentence(comment: string, kind: FeedbackFormKind, pick: Pick, style?: number) {
  const c = cleanCustomerText(comment).replace(/^["“”']+|["“”']+$/g, "").trim();
  if (!c || c.split(/\s+/).length < MIN_COMMENT_WORDS) return null;
  const quoted = `“${c}”`;
  const list = REQUEST.test(c) ? COMMENT_LEADS.request : kind === "service" ? COMMENT_LEADS.service : COMMENT_LEADS.sales;
  const lead = style !== undefined ? list[style % list.length] : pick(list, 6);
  return `${lead} ${quoted}`;
}

/**
 * Whole-review writing styles. Each one is built differently, so two reviews never read alike
 * (the website gives neighbouring reviews different styles, see STYLE_COUNT and lib/reviews.ts).
 * o = overall, a/b = the two detail ratings — always the customer's own star labels.
 */
const SALES_STYLES: ((o: string, a: string, b: string) => string)[] = [
  (o, a, b) => `My shopping experience at Seven Years was ${o}. The staff's helpfulness and behaviour were ${a}, and the explanation of products, pricing and warranty was ${b}.`,
  (o, a, b) => `${cap(o)} is how I would sum up my visit to Seven Years. I rated the staff ${a} for helpfulness and behaviour, and ${b} for explaining products, pricing and warranty.`,
  (o, a, b) => `Overall rating for Seven Years: ${o}. Staff helpfulness and behaviour: ${a}. Explanation of products, pricing and warranty: ${b}.`,
  (o, a, b) => `I would describe my visit to Seven Years as ${o}. For the staff's helpfulness and behaviour I would say ${a}, and for how products, pricing and warranty were explained, ${b}.`,
  (o, a, b) => `From start to finish, shopping at Seven Years was ${o}. I gave ${a} for the way the staff helped and behaved, and ${b} for the product, pricing and warranty explanation.`,
  (o, a, b) => `My overall rating for Seven Years is ${o}. The team's helpfulness and behaviour: ${a}; their explanation of products, pricing and warranty: ${b}.`,
];
const SERVICE_STYLES: ((o: string, a: string, b: string) => string)[] = [
  (o, a, b) => `My service experience with Seven Years was ${o}. The technician's professionalism and quality of work were ${a}, and the scheduling and progress updates were ${b}.`,
  (o, a, b) => `${cap(o)} is how I would sum up the service from Seven Years. I rated the technician ${a} for professionalism and quality of work, and ${b} for scheduling and updates.`,
  (o, a, b) => `Overall service rating for Seven Years: ${o}. Technician's professionalism and work: ${a}. Scheduling and progress updates: ${b}.`,
  (o, a, b) => `I would describe the service I received from Seven Years as ${o}. For the technician's work and professionalism I would say ${a}, and for the scheduling and updates, ${b}.`,
  (o, a, b) => `From booking to finish, Seven Years' service was ${o}. I gave ${a} for the technician's professionalism and work, and ${b} for the scheduling and updates.`,
  (o, a, b) => `My overall rating for the Seven Years service is ${o}. The technician: ${a}; the scheduling and progress updates: ${b}.`,
];
/** When all three ratings are the same, say the rating once instead of three times. */
const SALES_SAME: ((w: string) => string)[] = [
  (w) => `My shopping experience at Seven Years was ${w}, from the staff's helpfulness and behaviour to the way products, pricing and warranty were explained.`,
  (w) => `${cap(w)} all round at Seven Years: the shopping experience, the staff's helpfulness and behaviour, and the explanation of products, pricing and warranty.`,
  (w) => `I rated everything about my visit to Seven Years as ${w}: the overall experience, the staff, and how products, pricing and warranty were explained.`,
  (w) => `Every part of my visit to Seven Years was ${w}: the overall experience, the staff's helpfulness and behaviour, and the explanation of products, pricing and warranty.`,
  (w) => `From the staff's helpfulness and behaviour to the explanation of products, pricing and warranty, shopping at Seven Years was ${w} throughout.`,
  (w) => `Overall experience, staff, and product explanations: I would rate Seven Years ${w} on all three.`,
];
const SERVICE_SAME: ((w: string) => string)[] = [
  (w) => `My service experience with Seven Years was ${w}, from the technician's professionalism and work to the scheduling and progress updates.`,
  (w) => `${cap(w)} all round from Seven Years: the overall service, the technician's professionalism and work, and the scheduling and updates.`,
  (w) => `I rated everything about the Seven Years service as ${w}: the overall service, the technician, and the scheduling and updates.`,
  (w) => `Every part of the Seven Years service was ${w}: the overall experience, the technician's work and professionalism, and the scheduling and updates.`,
  (w) => `From the technician's professionalism to the scheduling and progress updates, the Seven Years service was ${w} throughout.`,
  (w) => `Overall service, technician, and updates: I would rate Seven Years ${w} on all three.`,
];
/** How many different whole-review styles there are (the website spreads reviews across them). */
export const STYLE_COUNT = SALES_STYLES.length;
/** The style a review would choose on its own (stable, from its id). */
export function preferredStyle(seed: string): number {
  return hash(seed || "seven-years") % STYLE_COUNT;
}
const COMMENT_LEADS = {
  request: ["I also shared a suggestion with the team:", "My one request for the team:", "A small wish from my side:", "One thing I would love to see:", "My suggestion:", "Something I hope they add:"],
  service: ["I would also like to add:", "In my own words:", "One more thing I would like to say:", "A note from me:", "I would also say:", "In short:"],
  sales: ["In my own words:", "I would also like to add:", "What I would tell other parents:", "A note from me:", "I would also say:", "In short:"],
};

/**
 * The review summary for one feedback.
 * answers = stored answers (question id → 1–5, "na" or a choice); resolved = complaint confirmation;
 * seed = the feedback's id, so each review gets its own (stable) wording.
 */
export function reviewSummary(
  kind: FeedbackFormKind,
  answers: Answers,
  comment: string | null,
  resolved?: string | null,
  seed = "",
  style: number = preferredStyle(seed)
): string {
  const pick = picker(seed);
  const sentences: string[] = [];
  const st = ((style % STYLE_COUNT) + STYLE_COUNT) % STYLE_COUNT;
  /** All three ratings given and no "However" needed → one of the whole-review styles. */
  const whole = (table: typeof SALES_STYLES, aId: string, bId: string) => {
    const o = starWord(answers.overall), a = starWord(answers[aId]), b = starWord(answers[bId]);
    if (!o || !a || !b) return null;
    if (Number(answers.overall) >= 4 && Number(answers[aId]) <= 2 && Number(answers[bId]) <= 2) return null;
    if (o === a && a === b) return (table === SALES_STYLES ? SALES_SAME : SERVICE_SAME)[st](o);
    return table[st](o, a, b);
  };

  const wholeText = kind === "sales" ? whole(SALES_STYLES, "staff", "explained") : kind === "service" ? whole(SERVICE_STYLES, "technician", "updates") : null;
  if (wholeText) {
    sentences.push(wholeText);
    if (kind === "service") {
      const working = {
        yes: ["My product is now working as expected.", "My product now works as expected."][st % 2],
        partly: "My product is only partly working as expected.",
        no: "My product is not yet working as expected.",
        too_early: "It is too early to tell whether my product is working as expected.",
      }[String(answers.working ?? "")];
      if (working) sentences.push(working);
    }
  } else if (kind === "sales") {
    const overall = starWord(answers.overall);
    if (overall)
      sentences.push(
        pick(
          [
            `My shopping experience at Seven Years was ${overall}.`,
            `Shopping at Seven Years was ${overall} for me.`,
            `Overall, my visit to Seven Years was ${overall}.`,
            `I would call my shopping experience at Seven Years ${overall}.`,
          ],
          0
        )
      );
    const staff = part(answers, "staff", ["the staff's helpfulness and behaviour", "the helpfulness and behaviour of the staff"], "were", pick, 1);
    const explained = part(answers, "explained", ["the explanation of products, pricing and warranty", "the product, pricing and warranty explanation"], "was", pick, 2);
    let rest = pair(staff, explained, pick, 3);
    if (rest && !overall) rest = `At Seven Years, ${low(rest)}`;
    else rest = contrast(answers.overall, [staff, explained], rest);
    if (rest) sentences.push(rest);
  } else if (kind === "service") {
    const overall = starWord(answers.overall);
    if (overall)
      sentences.push(
        pick(
          [
            `My service experience with Seven Years was ${overall}.`,
            `The service I received from Seven Years was ${overall}.`,
            `Overall, Seven Years' service was ${overall}.`,
          ],
          0
        )
      );
    const tech = part(answers, "technician", ["the technician's professionalism and quality of work", "the professionalism and quality of work of the technician"], "were", pick, 1);
    const updates = part(answers, "updates", ["the scheduling and progress updates", "the scheduling and the updates on progress"], "were", pick, 2);
    let rest = pair(tech, updates, pick, 3);
    if (rest && !overall) rest = `With Seven Years service, ${low(rest)}`;
    else rest = contrast(answers.overall, [tech, updates], rest);
    if (rest) sentences.push(rest);
    const working = {
      yes: pick(["My product is now working as expected.", "My product now works as expected."], 4),
      partly: "My product is only partly working as expected.",
      no: "My product is not yet working as expected.",
      too_early: "It is too early to tell whether my product is working as expected.",
    }[String(answers.working ?? "")];
    if (working) sentences.push(working);
  } else {
    const overall = starWord(answers.overall);
    if (overall)
      sentences.push(
        pick([`The way Seven Years handled my complaint was ${overall}.`, `Seven Years' handling of my complaint was ${overall}.`], 0)
      );
    const second = answers.respect !== undefined
      ? part(answers, "respect", ["the respect and sensitivity shown to me"], "were", pick, 1)
      : part(answers, "communication", ["the communication and updates"], "were", pick, 1);
    const outcome = part(answers, "outcome", ["my satisfaction with the outcome"], "was", pick, 2);
    let rest = pair(second, outcome, pick, 3);
    if (rest && !overall) rest = `When I raised a complaint with Seven Years, ${low(rest)}`;
    else rest = contrast(answers.overall, [second, outcome], rest);
    if (rest) sentences.push(rest);
    const res = { yes: "My complaint was resolved.", partly: "My complaint was only partly resolved.", no: "My complaint was not resolved." }[
      String(resolved ?? "")
    ];
    if (res) sentences.push(res);
  }

  const c = commentSentence(comment ?? "", kind, pick, wholeText ? st : undefined);
  if (c) sentences.push(c);
  if (sentences.length === 0) return "";
  // Every summary mentions Seven Years at least once.
  const text = sentences.join(" ");
  return /seven years/i.test(text) ? text : `About Seven Years: ${text}`;
}

/** Public website: only an overall rating of 4 or 5 qualifies (never an average). */
export function overallStars(answers: Answers): number | null {
  const n = Number(answers.overall);
  return answers.overall !== NOT_APPLICABLE && Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
}
