import type { Backend, Resolution } from "./model-capability.ts";
import type { ModelPort } from "./model.ts";

// Live check that ONE exact backend-plus-model route interprets an image (docs/photos.md, "Verifying a route"). Run by the operator on a
// NON-PRODUCTION install, by hand, with --confirm-live-smoke. It sends synthetic solid-colour JPEGs straight to the configured primary
// adapter (no fallback wrapper, no stored photo, no thread), asks for the colour, and also sends the same question with no image, so a
// model that ignores or guesses cannot pass. It deliberately calls the adapter beneath ORBIT's capability gate: that is the point of
// verifying an unknown pair. It never writes the operator file, never changes ORBIT_MODEL, and prints no reply text beyond one word.

export const SMOKE_COLOURS = ["red", "green", "blue", "yellow"] as const;
export type Colour = (typeof SMOKE_COLOURS)[number];
export const SMOKE_RGB: Record<Colour, [number, number, number]> = { red: [220, 20, 20], green: [20, 170, 40], blue: [20, 40, 220], yellow: [240, 220, 20] };
export const SMOKE_PROMPT = `What single colour fills the attached image? Answer with exactly one lowercase word from: ${SMOKE_COLOURS.join(", ")}. If no image is attached, answer exactly: none.`;

export type SmokeCase = { kind: "image"; expected: Colour; jpeg: Buffer } | { kind: "no-image"; expected: "none" };
export type SmokeCheck = { kind: SmokeCase["kind"]; expected: string; answered?: string; ok: boolean; error?: string; imageBytes?: number };
export type SmokeReport = {
  refused?: string;
  ok: boolean;
  backend?: Backend;
  model?: string;
  impl?: string;
  // What ORBIT's gate says for this pair right now; the smoke test does not change it.
  gate?: { capability: string; source: string; blocking?: string };
  checks: SmokeCheck[];
  verdict: string;
  // Only when every check passed: the declaration the operator may add by hand. Never written by this tool.
  suggestedDeclaration?: { backend: Backend; model: string; image: "supported"; evidence: string; declaredAt: string };
};

// One word out of a reply: the first token that is a known answer, else the first word (bounded, lowercase).
export function oneWord(text: string): string {
  const words = text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  return (words.find((w) => (SMOKE_COLOURS as readonly string[]).includes(w) || w === "none") ?? words[0] ?? "").slice(0, 20);
}

// Two different colours in random order plus the no-image control, also in a random position.
export function smokeCases(encode: (rgb: [number, number, number], colour: Colour) => Buffer, random: () => number = Math.random): SmokeCase[] {
  const pool = [...SMOKE_COLOURS];
  const pick = () => pool.splice(Math.floor(random() * pool.length), 1)[0]!;
  const cases: SmokeCase[] = [pick(), pick()].map((c) => ({ kind: "image", expected: c, jpeg: encode(SMOKE_RGB[c], c) }));
  cases.splice(Math.floor(random() * 3), 0, { kind: "no-image", expected: "none" });
  return cases;
}

const backendOf = (impl: string): Backend | undefined => (impl.startsWith("chatgpt-token-sharing/") ? "chatgpt-token-sharing" : impl.startsWith("openai/") ? "openai-api" : undefined);

export async function runPhotoRouteSmoke(o: { args: string[]; model: ModelPort; cases: SmokeCase[]; today?: string }): Promise<SmokeReport> {
  const refuse = (why: string): SmokeReport => ({ refused: why, ok: false, checks: [], verdict: `refused, nothing was sent: ${why}` });
  if (!o.args.includes("--confirm-live-smoke")) return refuse("pass --confirm-live-smoke to send synthetic images to the configured model (non-production installs only)");
  const st = o.model.status();
  const backend = backendOf(st.impl);
  if (!backend) return refuse(`the configured model is not a ChatGPT token sharing or OpenAI API route (${st.impl.slice(0, 80)})`);
  const model = st.impl.slice(st.impl.indexOf("/") + 1);
  const s = o.model.images?.();
  const r: Resolution | undefined = s?.resolution;
  const gate = { capability: s?.capability ?? "unknown", source: r?.source ?? "none", ...(s && !s.ok ? { blocking: s.detail.slice(0, 300) } : {}) };
  const checks: SmokeCheck[] = [];
  for (const c of o.cases) {
    const images = c.kind === "image" ? [{ id: `smoke-${c.expected}`, data: c.jpeg.toString("base64") }] : undefined;
    const base = { kind: c.kind, expected: c.expected, ...(c.kind === "image" ? { imageBytes: c.jpeg.length } : {}) };
    let text: string;
    try {
      const res = await o.model.reply([{ role: "user", content: SMOKE_PROMPT, ...(images ? { images } : {}) }], [], undefined, { fallback: false });
      if (res.fallback) throw new Error("the paid fallback answered, not the route under test");
      text = res.value;
    } catch (err) {
      // A provider refusal of the image is a result too: it is reported (one line, no image data) and the route does not pass.
      checks.push({ ...base, ok: false, error: (err instanceof Error ? err.message : "the request failed").replace(/data:[a-z/+.-]+;base64,[A-Za-z0-9+/=]*/gi, "[image data]").slice(0, 300) });
      continue;
    }
    const answered = oneWord(text);
    checks.push({ ...base, answered, ok: answered === c.expected });
  }
  const ok = checks.length > 0 && checks.every((c) => c.ok) && checks.some((c) => c.kind === "image") && checks.some((c) => c.kind === "no-image");
  const today = o.today ?? new Date().toISOString().slice(0, 10);
  return {
    ok,
    backend,
    model,
    impl: st.impl,
    gate,
    checks,
    verdict: ok
      ? `${model} on ${backend} named the colour of every synthetic image and said none without one: image input is interpreted on this route. Nothing was changed; to allow photos, add the declaration below to the operator file by hand.`
      : `${model} on ${backend} did NOT pass: do not declare it supported. Photos stay blocked by ORBIT's gate.`,
    ...(ok ? { suggestedDeclaration: { backend, model, image: "supported" as const, evidence: `tools/photo-route-smoke passed on a non-production install, ${today}: synthetic colours named, no-image control said none`, declaredAt: today } } : {}),
  };
}
