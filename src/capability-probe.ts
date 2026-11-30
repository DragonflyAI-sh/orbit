import { createHash } from "node:crypto";
import type { Backend } from "./model-capability.ts";
import { PROBE_JPEG } from "./probe-images.ts";
import { oneWord, SMOKE_PROMPT, smokeCases, type SmokeCase, type SmokeCheck } from "./photo-route-smoke.ts";
import type { Store } from "./store.ts";

// Automatic photo-capability detection (docs/photos.md, "Automatic detection"). When no provider metadata and no operator declaration
// answers for the configured model, ORBIT checks the exact route itself, once per setup: backend + model + account. "Setup" changes when
// ORBIT_MODEL, the route (ChatGPT login or OpenAI API key) or the signed-in account changes; a restart is not a new setup, because the
// result is kept in <state>/model-capability-probes.json.
//
// The check is the operator smoke test's (src/photo-route-smoke.ts), run in the background: two synthetic solid-colour JPEGs plus one
// no-image control, each asking for the colour in one word. It passes only if both colours are named and the control says "none", so a
// model that ignores, guesses or always answers the same cannot pass, and a plain HTTP 200 proves nothing. It never sends a stored or
// personal photo, never uses the paid fallback or any other route, never writes the operator file and never changes configuration.
//
// Outcomes:
//   supported    every check right: photos are allowed (source "probe").
//   unsupported  the provider explicitly refused image input while the no-image control worked: photos stay blocked (source "probe").
//   inconclusive anything else (login problem, usage limit, timeout, wrong or missing colours): photos stay blocked, the check is retried
//                with backoff, and the owner is told exactly what would settle it.
// An operator declaration always wins over a probe result, and an explicit provider answer wins over both.

export type ProbeOutcome = "supported" | "unsupported" | "inconclusive";
export type ProbeRecord = {
  key: string;
  backend: Backend;
  model: string;
  // A one-way hash of the account (ChatGPT subject or API key), never the account itself.
  account: string;
  outcome: ProbeOutcome;
  // Why, in ORBIT's words (provider error text is cleaned and bounded; never image data, never reply text beyond one word).
  detail: string;
  // inconclusive only: what kind of failure, for the owner's next step.
  reason?: "unreachable" | "wrong-answer";
  checks: SmokeCheck[];
  probedAt: string;
  attempts: number;
  retryAt?: string;
};
export type ProbeFile = { version: 1; records: ProbeRecord[] };
export const PROBE_FILE_INITIAL: ProbeFile = { version: 1, records: [] };
const MAX_RECORDS = 16;

// What the probe says right now about the current setup, for the resolver and diagnostics.
export type ProbeState =
  | { state: "off"; detail: string }
  | { state: "not-needed"; detail: string }
  | { state: "waiting"; detail: string }
  | { state: "due" | "running"; detail: string }
  | { state: "done"; outcome: "supported" | "unsupported"; detail: string; probedAt: string }
  | { state: "retrying"; reason: "unreachable" | "wrong-answer"; detail: string; probedAt: string; retryAt: string; attempts: number };

// One request straight to the configured route, beneath ORBIT's photo gate: the adapter's own transport, no fallback, no thread, and it
// does not count as the model's last answer or failure in /status. Returns the reply text.
export type ProbeSend = (prompt: string, jpeg: Buffer | undefined, signal: AbortSignal) => Promise<string>;

export type ProbeOptions = {
  backend: Backend;
  model: string;
  send?: ProbeSend;
  // The account the route uses right now, raw (hashed here). Undefined: not signed in, so no check is possible yet.
  account: () => string | undefined;
  // false: ORBIT_CAPABILITY_PROBE=off.
  enabled?: boolean;
  store?: Store<ProbeFile>;
  now?: () => number;
  random?: () => number;
  requestTimeoutMs?: number;
  log?: (line: Record<string, unknown>) => void;
};

export const PROBE_REQUEST_TIMEOUT_MS = 90 * 1000;
// Retry after an inconclusive check: 15 minutes, 1 hour, 6 hours, then daily.
export const PROBE_BACKOFF_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];

export const accountHash = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 16);

// A provider error that explicitly refuses image input (as opposed to a login, limit, timeout or server problem).
export function isImageRefusal(message: string): boolean {
  if (/HTTP (401|403|408|429|5\d\d)\b|timed? ?out|rate limit|usage limit|sign in|login|cancel/i.test(message)) return false;
  return /\b(HTTP 4\d\d|invalid_request|unsupported|not support|does not support|cannot|can't|invalid)\b/i.test(message) && /image|input_image|vision|modalit|multimodal/i.test(message);
}

const clean = (s: string) => s.replace(/data:[a-z/+.-]+;base64,[A-Za-z0-9+/=]*/gi, "[image data]").replace(/\s+/g, " ").trim().slice(0, 240);

export function classify(checks: SmokeCheck[]): Pick<ProbeRecord, "outcome" | "detail" | "reason"> {
  const images = checks.filter((c) => c.kind === "image");
  const control = checks.find((c) => c.kind === "no-image");
  if (images.length >= 2 && control && checks.every((c) => c.ok)) {
    return { outcome: "supported", detail: "named the colour of both synthetic test images and answered none without an image" };
  }
  const refused = images.find((c) => c.error && isImageRefusal(c.error));
  if (refused && control && !control.error) {
    return { outcome: "unsupported", detail: `the provider refused image input: ${clean(refused.error!)}` };
  }
  const failed = checks.find((c) => c.error);
  if (failed) return { outcome: "inconclusive", reason: "unreachable", detail: `the check could not reach the model: ${clean(failed.error!)}` };
  if (control && !control.ok) return { outcome: "inconclusive", reason: "wrong-answer", detail: `the model did not follow the check (asked with no image, it answered "${control.answered ?? ""}" instead of none)` };
  const wrong = images.filter((c) => !c.ok).map((c) => `${c.expected} → "${c.answered ?? ""}"`);
  return { outcome: "inconclusive", reason: "wrong-answer", detail: `the model answered but named the wrong colour (${wrong.join(", ")}), so it may not be looking at images on this route` };
}

export type CapabilityProbe = {
  // `needed`: whether anything stronger answers right now (the resolver knows); defaults to what the last run was told.
  state(needed?: boolean): ProbeState;
  // The current setup's result, if any (for the resolver).
  result(): ProbeRecord | undefined;
  // Runs the check when needed and due. Single-flight, bounded, never throws. `needed`: no stronger source answered.
  run(needed: boolean): Promise<void>;
  // Forget results (all setups), so the next run checks again.
  reset(): void;
};

export function capabilityProbe(o: ProbeOptions): CapabilityProbe {
  const now = o.now ?? Date.now;
  const iso = (ms: number) => new Date(ms).toISOString();
  const log = o.log ?? ((line) => console.log(JSON.stringify(line)));
  let memory: ProbeFile = PROBE_FILE_INITIAL;
  const store: Store<ProbeFile> = o.store ?? { read: () => memory, write: (v) => void (memory = v), persisted: false };
  let inflight: Promise<void> | undefined;
  let runningKey: string | undefined;
  let lastNeeded = true;

  const account = () => {
    const raw = o.account();
    return raw ? accountHash(raw) : undefined;
  };
  const keyFor = (acct: string) => `${o.backend}|${o.model}|${acct}`;
  const records = (): ProbeRecord[] => {
    const f = store.read();
    return f && f.version === 1 && Array.isArray(f.records) ? f.records.filter((r) => r && typeof r.key === "string") : [];
  };
  const current = (): ProbeRecord | undefined => {
    const a = account();
    return a ? records().find((r) => r.key === keyFor(a)) : undefined;
  };
  const save = (r: ProbeRecord) => {
    const rest = records().filter((x) => x.key !== r.key);
    try {
      store.write({ version: 1, records: [r, ...rest].slice(0, MAX_RECORDS) });
    } catch {
      memory = { version: 1, records: [r, ...rest].slice(0, MAX_RECORDS) };
    }
  };

  const state = (needed = lastNeeded): ProbeState => {
    if (o.enabled === false) return { state: "off", detail: "automatic photo-capability detection is turned off (ORBIT_CAPABILITY_PROBE=off)" };
    if (!o.send) return { state: "off", detail: "this model adapter cannot run the automatic check" };
    if (!needed) return { state: "not-needed", detail: "provider metadata or an operator declaration already answers for this model" };
    const a = account();
    if (!a) return { state: "waiting", detail: "the model is not signed in yet, so the check cannot run" };
    if (runningKey === keyFor(a)) return { state: "running", detail: "checking now with two synthetic test images and one no-image control" };
    const r = current();
    if (!r) return { state: "due", detail: "not checked yet for this model, route and account; it runs in the background within a minute" };
    if (r.outcome !== "inconclusive") return { state: "done", outcome: r.outcome, detail: r.detail, probedAt: r.probedAt };
    return { state: "retrying", reason: r.reason ?? "unreachable", detail: r.detail, probedAt: r.probedAt, retryAt: r.retryAt ?? r.probedAt, attempts: r.attempts };
  };

  const run = async (needed: boolean): Promise<void> => {
    lastNeeded = needed;
    if (!needed || o.enabled === false || !o.send) return;
    if (inflight) return inflight;
    const a = account();
    if (!a) return;
    const key = keyFor(a);
    const prev = current();
    if (prev && prev.outcome !== "inconclusive") return;
    if (prev?.retryAt && now() < Date.parse(prev.retryAt)) return;
    const send = o.send;
    runningKey = key;
    inflight = (async () => {
      const started = now();
      const cases: SmokeCase[] = smokeCases((_rgb, colour) => PROBE_JPEG[colour], o.random);
      const checks: SmokeCheck[] = [];
      for (const c of cases) {
        const jpeg = c.kind === "image" ? c.jpeg : undefined;
        const base = { kind: c.kind, expected: c.expected, ...(jpeg ? { imageBytes: jpeg.length } : {}) };
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), o.requestTimeoutMs ?? PROBE_REQUEST_TIMEOUT_MS);
        try {
          const text = await send(SMOKE_PROMPT, jpeg, ctl.signal);
          const answered = oneWord(text);
          checks.push({ ...base, answered, ok: answered === c.expected });
        } catch (err) {
          const message = ctl.signal.aborted ? "the request timed out" : err instanceof Error ? err.message : "the request failed";
          checks.push({ ...base, ok: false, error: clean(message) });
          // A login, limit or network problem will not clear within this check: stop spending requests. An image refusal is a result,
          // so the remaining cases (above all the no-image control) still run.
          if (!(jpeg && isImageRefusal(message))) break;
        } finally {
          clearTimeout(timer);
        }
      }
      // The setup changed while this ran (other account, other model): the answer belongs to nobody.
      if (account() !== a) return;
      const verdict = classify(checks);
      const attempts = (prev?.outcome === "inconclusive" ? prev.attempts : 0) + 1;
      const t = now();
      const record: ProbeRecord = {
        key,
        backend: o.backend,
        model: o.model,
        account: a,
        ...verdict,
        checks,
        probedAt: iso(t),
        attempts,
        ...(verdict.outcome === "inconclusive" ? { retryAt: iso(t + PROBE_BACKOFF_MS[Math.min(attempts, PROBE_BACKOFF_MS.length) - 1]!) } : {}),
      };
      save(record);
      log({ at: iso(t), event: "model_capability_probe", backend: o.backend, model: o.model, outcome: record.outcome, ...(record.reason ? { reason: record.reason } : {}), attempts, ms: t - started, answers: checks.map((c) => c.answered ?? (c.error ? "error" : "")) });
    })()
      .catch(() => {})
      .finally(() => {
        inflight = undefined;
        runningKey = undefined;
      });
    return inflight;
  };

  return {
    state,
    result: () => (o.enabled === false || !o.send ? undefined : current()),
    run,
    reset: () => {
      try {
        store.write(PROBE_FILE_INITIAL);
      } catch {
        memory = PROBE_FILE_INITIAL;
      }
    },
  };
}

