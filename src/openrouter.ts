import { PERSONA } from "./persona.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_RESET_MS, ProviderError } from "./chatgpt.ts";
import { instructions } from "./model.ts";
import type { Completion, CompleteRequest, Item, Step, TokenUsage, ToolCall, ToolDef, ToolRounds } from "./model.ts";
import { SpendError, toMicro } from "./spend-ledger.ts";
import type { SpendCaps, SpendLedger } from "./spend-ledger.ts";

// OpenRouter as a paid, explicitly identified fallback behind the ChatGPT token-sharing model. This file is only the client: when to use
// it is src/fallback.ts, and the money rules are src/spend-ledger.ts. docs/openrouter-fallback.md describes the whole feature.

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
export const DEFAULT_DAILY_CAP_USD = 5;
// The LIFETIME cap used when ORBIT_OPENROUTER_TOTAL_CAP_USD is unset and no monthly cap is set (unchanged from before monthly caps
// existed, so an existing configuration keeps exactly the protection it had). It is not a monthly budget.
export const DEFAULT_TOTAL_CAP_USD = 150;
// The word that turns the lifetime cap off. Accepted only together with a monthly cap, and only when written out.
export const CAP_OFF = "off";
export const DEFAULT_MAX_OUTPUT_TOKENS = 2048;
export const HARD_MAX_OUTPUT_TOKENS = 8192;
// Largest billable-output bound accepted (ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS). It is set from the chosen model's context length,
// which today is at most about one million tokens; four times that is a typo guard, not a recommendation.
export const HARD_MAX_OUTPUT_BOUND_TOKENS = 4_194_304;
// Fixed reasoning request. OpenRouter documents `effort: "none"` as "Disables reasoning entirely"; the reservation does NOT depend on it
// (see `outputBoundTokens`), it only keeps the normal cost low. A model whose reasoning is mandatory rejects it (HTTP 400: released,
// nothing charged), so such a model simply never answers as the fallback.
export const REASONING = { effort: "none" } as const;
export const DEFAULT_TIMEOUT_MS = 60_000;
// The order in which OpenRouter tries the model's endpoints (ORBIT_OPENROUTER_SORT): with provider fallbacks on
// (ORBIT_OPENROUTER_ALLOW_FALLBACKS, the default), the first one, then the next when it errors; with them off, the only one. Default routing weighs towards the cheapest endpoint, which for deepseek/deepseek-v4-flash could be one
// too slow to answer a long conversation within the timeout (2026-11-23: "no answer within 60 s"). "throughput" picks the endpoint with
// the most tokens per second over OpenRouter's last few minutes. max_price still applies, so the reservation and caps are unchanged.
export const SORTS = ["throughput", "latency", "price"] as const;
export type ProviderSort = (typeof SORTS)[number];
export const DEFAULT_SORT: ProviderSort = "throughput";
// A call that got no answer (timeout or network) or a provider error (HTTP 408 or 5xx) is sent once more, TRANSIENT_RETRY_MS later,
// with its own reservation and deadline, when the ledger recorded the first one. At most one such retry per model step.
export const TRANSIENT_RETRY_MS = 2_000;
export const MAX_REQUEST_BYTES = 300_000;
export const MAX_RESPONSE_BYTES = 1_000_000;
// Error bodies and the key/balance body are small by nature: they get a much smaller bound than a completion.
export const MAX_ERROR_BODY_BYTES = 64_000;
export const MAX_BALANCE_BODY_BYTES = 32_000;
export const MAX_REPLY_CHARS = 32_000;
export const MAX_TOOL_CALLS = 8;
// Largest cap accepted: far above any sane value, far below the ledger's integer range (2^53 micro-USD is about 9.0e9 USD).
export const MAX_CAP_USD = 10_000;
export const BALANCE_EVERY_MS = 10 * 60_000;
// HTTP 429 from OpenRouter (docs/openrouter-fallback.md, "Rate limits and balance"). A rate limit is retried once inside the turn, after
// the provider's reset time when it is this close, or after RETRY_DEFAULT_MS when it gave none. A reset further away is not waited for
// in a turn (Rai is waiting): the call fails at once with the reset time, and src/fallback.ts holds the route until then.
export const RETRY_DEFAULT_MS = 2_000;
export const MAX_RETRY_WAIT_MS = 10_000;
// The codes ORBIT puts on an OpenRouter limit error (OpenRouterLimit), so the fallback can tell them from every other failure.
export const RATE_LIMITED = "openrouter_rate_limited";
export const NO_BALANCE = "openrouter_insufficient_balance";

const MODEL_ID = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*(:[a-z0-9_-]+)?$/;
// Suffixes that change what is billed or where the call goes (web search, routing by speed). Never accepted.
const BILLABLE_SUFFIX = /:(online|nitro|floor|exacto|extended)$/;

export type OpenRouterConfig =
  | { state: "disabled"; reason: string }
  | { state: "unavailable"; reason: string }
  | {
      state: "ready";
      key: string;
      model: string;
      // USD per million tokens. Both are required: there is no default price.
      priceIn: number;
      priceOut: number;
      maxOutputTokens: number;
      // Upper bound on the billable output tokens of one call, reasoning included, whatever a provider does with max_tokens. OpenRouter
      // says reasoning counts against max_tokens only "on most providers", so max_tokens alone does not bound what is billed. Every
      // generated token, reasoning or visible, occupies the model's context window, so the owner sets this to the largest
      // context_length (and max_completion_tokens) of every endpoint the routing can admit; tools/openrouter-price-check checks it.
      // Required, no default: without it the reservation could understate a call.
      outputBoundTokens: number;
      timeoutMs: number;
      // OpenRouter's provider sort (SORTS), or null for its default routing (ORBIT_OPENROUTER_SORT=off).
      sort: ProviderSort | null;
      // OpenRouter's provider fallbacks (ORBIT_OPENROUTER_ALLOW_FALLBACKS, default on): when the first endpoint errors, it tries the
      // next admitted one. Every admitted endpoint is under max_price and inside the output bound, so the reservation is unchanged.
      allowFallbacks: boolean;
      // USD per UTC calendar day. Always set.
      dailyCapUsd: number;
      // USD per UTC calendar month (ORBIT_OPENROUTER_MONTHLY_CAP_USD); null when not configured.
      monthlyCapUsd: number | null;
      // USD lifetime, never resets (ORBIT_OPENROUTER_TOTAL_CAP_USD); null only when explicitly set to "off" with a monthly cap.
      totalCapUsd: number | null;
    };

// The ledger caps for a ready configuration.
export const spendCapsOf = (cfg: { dailyCapUsd: number; monthlyCapUsd: number | null; totalCapUsd: number | null }): SpendCaps => ({
  dailyMicro: toMicro(cfg.dailyCapUsd),
  ...(cfg.monthlyCapUsd !== null ? { monthlyMicro: toMicro(cfg.monthlyCapUsd) } : {}),
  ...(cfg.totalCapUsd !== null ? { totalMicro: toMicro(cfg.totalCapUsd) } : {}),
});

// One spend cap setting. Unset or blank: undefined. A plain non-negative decimal (an exponent is read but then held to MAX_CAP_USD):
// a number. "off" (any case) is returned as "off" only where `offOk`. Everything else, zero included, is an error text: 0 never means
// "unlimited" and never means "spend nothing" (to make no paid call at all, set ORBIT_OPENROUTER_ENABLED=0).
const CAP_NUMBER = /^\+?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
export function capSetting(name: string, raw: string | undefined, offOk: boolean): number | "off" | undefined | { error: string } {
  if (raw === undefined || raw.trim() === "") return undefined;
  const v = raw.trim();
  if (v.toLowerCase() === CAP_OFF) return offOk ? "off" : { error: `${name} cannot be off.` };
  if (!CAP_NUMBER.test(v)) return { error: `${name} must be a plain number of USD${offOk ? ` or ${CAP_OFF}` : ""} (got something else; negative, non-numeric and non-finite values are refused).` };
  const n = Number(v);
  if (!Number.isFinite(n)) return { error: `${name} must be a finite number of USD.` };
  if (n > MAX_CAP_USD) return { error: `The spend caps must be at most ${MAX_CAP_USD} USD (${name}).` };
  if (n === 0) return { error: `${name} is 0, which is not accepted: a cap is a positive amount. To make no paid call at all, set ORBIT_OPENROUTER_ENABLED=0${offOk ? `; to have no lifetime cap, set it to ${CAP_OFF} together with a monthly cap` : ""}.` };
  return n;
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

// The systemd credential that holds the OpenRouter API key ($CREDENTIALS_DIRECTORY/orbit.openrouter, root only). There is no
// environment-variable form of the key: a key in orbit.env or the process environment would be readable far more widely.
export const OPENROUTER_CREDENTIAL = `${PERSONA.id}.openrouter`;

// Every orbit.env setting the fallback reads. None of them is secret (the key is only ever the credential above), so the config view
// shows them as they are running.
export const OPENROUTER_SETTINGS = [
  "ORBIT_OPENROUTER_ENABLED",
  "ORBIT_OPENROUTER_MODEL",
  "ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK",
  "ORBIT_OPENROUTER_PRICE_OUT_USD_PER_MTOK",
  "ORBIT_OPENROUTER_MAX_OUTPUT_TOKENS",
  "ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS",
  "ORBIT_OPENROUTER_TIMEOUT_MS",
  "ORBIT_OPENROUTER_SORT",
  "ORBIT_OPENROUTER_ALLOW_FALLBACKS",
  "ORBIT_OPENROUTER_DAILY_CAP_USD",
  "ORBIT_OPENROUTER_MONTHLY_CAP_USD",
  "ORBIT_OPENROUTER_TOTAL_CAP_USD",
] as const;

// The one startup log line for the fallback's configuration, so the journal says at each start whether the fallback is off, armed, or
// set up but unusable (and why: a missing orbit.openrouter credential, a missing price, ...). It never contains the key.
export function openrouterStartupLog(config: OpenRouterConfig, at: Date = new Date()): string {
  const base = { at: at.toISOString(), event: "openrouter_fallback_config", state: config.state };
  if (config.state !== "ready") return JSON.stringify({ ...base, reason: config.reason });
  return JSON.stringify({ ...base, model: config.model, credential: `${OPENROUTER_CREDENTIAL} loaded`, sort: config.sort ?? "off", allowFallbacks: config.allowFallbacks });
}

// Reads the settings and the root-only credential orbit.openrouter. Never throws and never returns the key anywhere but in `key`.
// Anything missing or wrong is "unavailable" with a reason that is safe to show; the fallback then does nothing.
export function openrouterConfig(env: NodeJS.ProcessEnv, readKey: (dir: string) => string = (d) => readFileSync(join(d, OPENROUTER_CREDENTIAL), "utf8")): OpenRouterConfig {
  const on = (env.ORBIT_OPENROUTER_ENABLED ?? "").trim().toLowerCase();
  if (on !== "1" && on !== "true") return { state: "disabled", reason: "The OpenRouter fallback is disabled (ORBIT_OPENROUTER_ENABLED is not 1)." };
  const bad = (reason: string): OpenRouterConfig => ({ state: "unavailable", reason });
  const model = (env.ORBIT_OPENROUTER_MODEL ?? "").trim();
  if (!model) return bad("ORBIT_OPENROUTER_MODEL is not set. There is no default model.");
  if (!MODEL_ID.test(model) || BILLABLE_SUFFIX.test(model)) return bad("ORBIT_OPENROUTER_MODEL must be a plain OpenRouter model id like vendor/name, without a routing or web-search suffix.");
  const priceIn = num(env.ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK);
  const priceOut = num(env.ORBIT_OPENROUTER_PRICE_OUT_USD_PER_MTOK);
  if (priceIn === undefined || priceOut === undefined) return bad("The model's price is not set (ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK and ..._OUT_...). Spend cannot be bounded without it.");
  for (const p of [priceIn, priceOut]) if (!(p > 0) || p > 1000) return bad("The model price must be a positive number of USD per million tokens, at most 1000.");
  const maxOut = num(env.ORBIT_OPENROUTER_MAX_OUTPUT_TOKENS) ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (!Number.isInteger(maxOut) || maxOut < 16 || maxOut > HARD_MAX_OUTPUT_TOKENS) return bad(`ORBIT_OPENROUTER_MAX_OUTPUT_TOKENS must be a whole number from 16 to ${HARD_MAX_OUTPUT_TOKENS}.`);
  const outputBound = num(env.ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS);
  if (outputBound === undefined) return bad("ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS is not set: the largest number of output tokens (reasoning included) one call can be billed for, from the model's context length. There is no default; without it spend cannot be bounded.");
  if (!Number.isInteger(outputBound) || outputBound < maxOut || outputBound > HARD_MAX_OUTPUT_BOUND_TOKENS) return bad(`ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS must be a whole number from ORBIT_OPENROUTER_MAX_OUTPUT_TOKENS (${maxOut}) to ${HARD_MAX_OUTPUT_BOUND_TOKENS}.`);
  const timeoutMs = num(env.ORBIT_OPENROUTER_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) return bad("ORBIT_OPENROUTER_TIMEOUT_MS must be a whole number from 1000 to 120000.");
  const sortRaw = (env.ORBIT_OPENROUTER_SORT ?? "").trim().toLowerCase();
  if (sortRaw && sortRaw !== "off" && !(SORTS as readonly string[]).includes(sortRaw)) return bad(`ORBIT_OPENROUTER_SORT must be one of ${SORTS.join(", ")} or off.`);
  const sort: ProviderSort | null = sortRaw === "off" ? null : ((sortRaw || DEFAULT_SORT) as ProviderSort);
  const fbRaw = (env.ORBIT_OPENROUTER_ALLOW_FALLBACKS ?? "").trim().toLowerCase();
  const fbOn = ["", "1", "on", "true", "yes"], fbOff = ["0", "off", "false", "no"];
  if (!fbOn.includes(fbRaw) && !fbOff.includes(fbRaw)) return bad("ORBIT_OPENROUTER_ALLOW_FALLBACKS must be on or off.");
  const allowFallbacks = fbOn.includes(fbRaw);
  // Spend caps. Daily: default 5. Monthly (UTC calendar month): optional, no default. Lifetime: the long-standing
  // ORBIT_OPENROUTER_TOTAL_CAP_USD, never relabelled. With no monthly cap it defaults to 150 as before. With a monthly cap it must be
  // stated (a number, or "off"), so adding a monthly budget never silently brings the old default lifetime cutoff with it.
  const dailyRaw = capSetting("ORBIT_OPENROUTER_DAILY_CAP_USD", env.ORBIT_OPENROUTER_DAILY_CAP_USD, false);
  const monthlyRaw = capSetting("ORBIT_OPENROUTER_MONTHLY_CAP_USD", env.ORBIT_OPENROUTER_MONTHLY_CAP_USD, false);
  const totalRaw = capSetting("ORBIT_OPENROUTER_TOTAL_CAP_USD", env.ORBIT_OPENROUTER_TOTAL_CAP_USD, true);
  for (const r of [dailyRaw, monthlyRaw, totalRaw]) if (r !== undefined && typeof r === "object") return bad(r.error);
  const dailyCapUsd = (dailyRaw as number | undefined) ?? DEFAULT_DAILY_CAP_USD;
  const monthlyCapUsd = (monthlyRaw as number | undefined) ?? null;
  if (totalRaw === undefined && monthlyCapUsd !== null) {
    return bad(`ORBIT_OPENROUTER_MONTHLY_CAP_USD is set, so ORBIT_OPENROUTER_TOTAL_CAP_USD (the LIFETIME cap, which never resets) must be set explicitly too: a number of USD, or ${CAP_OFF} for no lifetime cap. Left unset it would default to ${DEFAULT_TOTAL_CAP_USD} USD lifetime, a cutoff a monthly budget does not intend.`);
  }
  if (totalRaw === "off" && monthlyCapUsd === null) return bad(`ORBIT_OPENROUTER_TOTAL_CAP_USD can be ${CAP_OFF} only when ORBIT_OPENROUTER_MONTHLY_CAP_USD is set: there is always a cap beyond one day.`);
  const totalCapUsd = totalRaw === "off" ? null : ((totalRaw as number | undefined) ?? DEFAULT_TOTAL_CAP_USD);
  if (totalCapUsd !== null && dailyCapUsd > totalCapUsd) return bad("The spend caps must be positive and the daily cap cannot exceed the lifetime cap.");
  if (monthlyCapUsd !== null && dailyCapUsd > monthlyCapUsd) return bad("The daily cap cannot exceed the monthly cap.");
  if (monthlyCapUsd !== null && totalCapUsd !== null && monthlyCapUsd > totalCapUsd) return bad("The monthly cap cannot exceed the lifetime cap (the lifetime cap would always bind first).");
  // A cap below the reservation for the largest request would refuse long conversations for good: say so now, not at the first call.
  const largest = reservationUsd(MAX_REQUEST_BYTES, priceIn, priceOut, outputBound);
  if (largest > dailyCapUsd) return bad(`The daily cap (${dailyCapUsd} USD) is below the reservation for the largest request (${largest.toFixed(6)} USD at these prices and ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS).`);
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return bad(`No credential directory: the ${OPENROUTER_CREDENTIAL} credential cannot be read.`);
  let key = "";
  try {
    key = readKey(dir).trim();
  } catch {
    // Absent or unreadable is the same to the caller.
  }
  if (!key) return bad(`The ${OPENROUTER_CREDENTIAL} credential is not installed.`);
  return { state: "ready", key, model, priceIn, priceOut, maxOutputTokens: maxOut, outputBoundTokens: outputBound, timeoutMs, sort, allowFallbacks, dailyCapUsd, monthlyCapUsd, totalCapUsd };
}

// The reservation for one call, in USD: every token in at the input price, the whole output bound at the output price. Tokens in are
// bounded by the request's bytes (no tokenizer emits more than one token per byte) plus 64 for the chat template. Tokens out are bounded
// by `outputBoundTokens`, NOT by max_tokens, because a provider may not count reasoning against max_tokens. USD per million tokens is
// micro-USD per token. tools/openrouter-price-check uses the same function, so the offline check and the client cannot drift apart.
export function reservationUsd(requestBytes: number, priceIn: number, priceOut: number, outputBoundTokens: number): number {
  return ((requestBytes + 64) * priceIn + outputBoundTokens * priceOut) / 1_000_000;
}

// Replaces the key and anything shaped like an OpenRouter key, and cuts the text. Provider error text reaches the page, the thread
// store and the log, so it is cleaned here, once.
export function sanitize(text: string, key: string, max = 200): string {
  let out = text.replace(/\s+/g, " ").trim();
  if (key) out = out.split(key).join("[key]");
  out = out.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "[key]").replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [token]");
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

// No answer (timeout or network), or a provider error (HTTP 408 or 5xx): worth one more try. `recorded`: the ledger recorded the
// failed call (charged at its bound or at the reported cost), so a retry leaves nothing uncertain.
export class OpenRouterTransient extends ProviderError {
  readonly status: number;
  readonly recorded: boolean;
  constructor(status: number, message: string, accounting: string[]) {
    super("failed", message, undefined, undefined, accounting);
    this.name = "OpenRouterTransient";
    this.status = status;
    this.recorded = accounting.length === 0;
  }
}

// A refusal from OpenRouter that says the route cannot answer for a while: a rate limit (HTTP 429) or an account or key without enough
// balance (HTTP 402, or a 429 whose code or message says so). `retryable`: the refusal was released in the ledger and its body was
// read, so one retry is safe and nothing is uncertain. `retried`: this is the second refusal, after ORBIT's one retry.
export class OpenRouterLimit extends ProviderError {
  readonly limit: "rate" | "balance";
  readonly status: number;
  readonly retryable: boolean;
  readonly retried: boolean;
  constructor(o: { limit: "rate" | "balance"; status: number; said: string; bodyProblem?: string; resetsAt?: string; retryable: boolean; retried?: boolean; waitedMs?: number; accounting?: string[] }) {
    const what =
      o.limit === "rate"
        ? `OpenRouter is rate limiting requests${o.retried ? `, also on ORBIT's one retry${o.waitedMs !== undefined ? ` ${Math.round(o.waitedMs / 100) / 10} s later` : ""}` : ""}`
        : "OpenRouter says the account or key does not have enough balance (credits) for this call";
    const when = o.resetsAt ? `it gave ${o.resetsAt} as the reset time` : "it gave no reset time";
    super(o.limit === "rate" ? "rate_limit" : "usage_limit", `OpenRouter: HTTP ${o.status}${o.said ? `: ${o.said}` : ""}${o.bodyProblem ? ` (${o.bodyProblem})` : ""}. ${what}; ${when}.`, o.resetsAt, o.limit === "rate" ? RATE_LIMITED : NO_BALANCE, o.accounting);
    this.name = "OpenRouterLimit";
    this.limit = o.limit;
    this.status = o.status;
    this.retryable = o.retryable;
    this.retried = o.retried === true;
  }
}

// Words and codes that mark a 429 as "no balance" rather than "too many requests". OpenRouter's own answer for no credits is HTTP 402;
// some upstream providers and key limits answer 429 with text like these instead.
const NO_BALANCE_TEXT = /insufficient[\s_-]*(credit|balance|fund|quota)|not enough (credit|balance|fund)|out of credits|more credits|negative balance|credit limit|key limit|payment required|top[\s-]?up|add credits/i;

// When an OpenRouter limit ends, from the response. Sources, first VALID one wins: the standard `Retry-After` header (integer seconds or
// an IMF-fixdate), an `X-RateLimit-Reset` response header, then `error.metadata.headers["X-RateLimit-Reset"]` in the body (OpenRouter
// puts the upstream rate-limit headers there). A reset value is epoch milliseconds (>= 1e12), epoch seconds (>= 1e9) or seconds from
// now (smaller). A value counts only if it is strictly in the future and within MAX_RESET_MS; anything else gives no reset time.
const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
export function openrouterReset(headers: Pick<Headers, "get"> | undefined, body: unknown, now: number): string | undefined {
  const valid = (ms: number | undefined) => ms !== undefined && Number.isFinite(ms) && ms > now && ms - now <= MAX_RESET_MS;
  const retryAfter = (headers?.get("retry-after") ?? "").trim();
  const reset = (v: unknown): number | undefined => {
    const t = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
    if (!/^\d{1,15}$/.test(t)) return undefined;
    const n = Number(t);
    return n >= 1e12 ? n : n >= 1e9 ? n * 1000 : now + n * 1000;
  };
  const meta = (body as { error?: { metadata?: { headers?: unknown } } } | undefined)?.error?.metadata?.headers;
  const metaReset = meta && typeof meta === "object" ? Object.entries(meta as Record<string, unknown>).find(([k]) => k.toLowerCase() === "x-ratelimit-reset")?.[1] : undefined;
  const candidates: Array<() => number | undefined> = [
    () => (/^\d{1,9}$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : IMF_FIXDATE.test(retryAfter) ? Date.parse(retryAfter) : undefined),
    () => reset(headers?.get("x-ratelimit-reset")),
    () => reset(metaReset),
  ];
  for (const candidate of candidates) {
    const ms = candidate();
    if (valid(ms)) return new Date(ms!).toISOString();
  }
  return undefined;
}

// Why a bounded read stopped before the whole body was in memory.
export class ReadLimit extends Error {
  readonly why: "size" | "time" | "stream";
  constructor(why: "size" | "time" | "stream") {
    super(`response read stopped: ${why}`);
    this.why = why;
  }
}

// Reads a response body into memory without ever holding more than `maxBytes` (+ one chunk) of it, and stops when `signal` aborts.
// Content-Length is only a shortcut to refuse early: it can be absent or wrong, so the bytes actually received are counted. On any stop
// the stream is cancelled, so the connection is released and nothing keeps downloading. Nothing from the body is put into the error.
export async function readBounded(res: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  const body = res.body;
  if (res.headers.get("content-length") !== null && Number.isFinite(declared) && declared > maxBytes) {
    void body?.cancel().catch(() => {});
    throw new ReadLimit("size");
  }
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new ReadLimit("time"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new ReadLimit("size");
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    if (err instanceof ReadLimit) throw err;
    // The deadline also errors the body stream itself, and that rejection can win the race against `aborted`: a read that fails after
    // the deadline passed is a timeout, not a generic read error.
    throw new ReadLimit(signal.aborted ? "time" : "stream");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// Finish reasons that mean the model ended normally. `length` (output limit), `content_filter` and `error` are known not to; any other
// value is reported to the owner as unrecognised, never as a clean stop.
const NORMAL_FINISH = new Set(["stop", "tool_calls", "function_call"]);
const CUT_FINISH = new Set(["length", "content_filter", "error"]);

type Fetch = typeof fetch;
type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: null; tool_calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

// Responses-style items to chat-completions messages. Consecutive function calls become one assistant message, as the API expects.
export function toMessages(system: string, input: Item[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const it of input) {
    if ("role" in it) {
      // The fallback is not given photos (src/fallback.ts removes or refuses them first). Should one arrive anyway, the request is refused
      // here rather than sent without it.
      if (it.images?.length) throw new Error("The OpenRouter fallback does not take photos in this build; the request was not sent.");
      out.push({ role: it.role, content: it.content });
    }
    else if (it.type === "function_call") {
      const call = { id: it.call_id, type: "function" as const, function: { name: it.name, arguments: it.arguments } };
      const last = out.at(-1);
      if (last && last.role === "assistant" && "tool_calls" in last) last.tool_calls.push(call);
      else out.push({ role: "assistant", content: null, tool_calls: [call] });
    } else out.push({ role: "tool", tool_call_id: it.call_id, content: it.output });
  }
  return out;
}

// `reservedMicro`: the spend bound this call reserved (micro-USD), so the caller knows the size of a request that was admitted.
export type PaidStep = Step & { costUsd: number | undefined; model: string; reservedMicro?: number; length?: boolean; usage?: TokenUsage };

export type OpenRouterClient = {
  readonly model: string;
  // `rounds`: the reply's tool-round position (src/model.ts ToolRounds), only for the instructions.
  step(input: Item[], limits: string[], notes: string | undefined, tools: ToolDef[], rounds?: ToolRounds): Promise<PaidStep>;
  // One bare completion for RE/BA (src/reba), under the same price ceiling, reservation, caps and retries. Absent on a test client.
  complete?(req: CompleteRequest): Promise<Completion & { accounting?: string[] }>;
  // The key's own limits and use as OpenRouter reports them. This is the account/key view, NOT the local allowance.
  balance(): Promise<{ limitUsd: number | null; remainingUsd: number | null; usedUsd: number | null }>;
};

// One OpenRouter limit event, for the log (src/fallback.ts logs the hold it starts). Never carries the key or provider text.
// limit "transient": no answer (status 0) or HTTP 408/5xx (OpenRouterTransient).
export type LimitEvent = { model: string; status: number; limit: "rate" | "balance" | "transient"; resetsAt: string | null; attempt: 1 | 2; action: "retry" | "no_retry" | "gave_up"; waitMs?: number; why?: string };
export type ClientOptions = { now?: () => number; sleep?: (ms: number) => Promise<void>; log?: (e: LimitEvent) => void };
const logLimit = (e: LimitEvent) => console.log(JSON.stringify({ at: new Date().toISOString(), event: "openrouter_limited", ...e }));

export function openrouterClient(cfg: Extract<OpenRouterConfig, { state: "ready" }>, ledger: SpendLedger, fetcher: Fetch = fetch, opts: ClientOptions = {}): OpenRouterClient {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? logLimit;
  // `accounting` is carried on the error as data; the owner-visible message also names it, built here once from that data.
  // ProviderError builds the owner-visible "Spend accounting" sentence itself, once, from this list.
  const fail = (message: string, kind: ConstructorParameters<typeof ProviderError>[0] = "failed", accounting: string[] = []) =>
    new ProviderError(kind, `OpenRouter: ${sanitize(message, cfg.key)}`, undefined, undefined, accounting);
  const headers = { authorization: `Bearer ${cfg.key}`, "content-type": "application/json", "x-title": "ORBIT" };

  // Ledger writes on an error path must never hide the original problem. A failed write is returned as a diagnostic, never thrown.
  const ACCOUNTING_FAILED = "the ledger could not record this call; it stays reserved until ORBIT restarts, then is charged at its upper bound";
  const safely = (fn: () => void): string[] => {
    try {
      fn();
      return [];
    } catch {
      return [ACCOUNTING_FAILED];
    }
  };

  const whyUnread = (err: unknown, what: string, ms: number): string => {
    const why = err instanceof ReadLimit ? err.why : "stream";
    return why === "size" ? `${what} was too large and was discarded` : why === "time" ? `${what} did not arrive within ${ms / 1000} s` : `${what} could not be read`;
  };

  // One request to OpenRouter with its own reservation and deadline. `retried`/`waitedMs` only describe a second 429 in its message,
  // `again` a second transient failure (TRANSIENT_RETRY_MS) in its message.
  const send = async (body: string, bound: number, retried: boolean, waitedMs?: number, again = false, caller?: AbortSignal): Promise<PaidStep> => {
    if (caller?.aborted) throw fail("the request was cancelled before it was sent", "cancelled");
    let reservation: { id: string; micro: number };
    try {
      reservation = ledger.reserve(bound);
    } catch (err) {
      // Any failure to reserve (cap, lock, disk) refuses the call before anything is sent. A non-SpendError is a ledger fault too, so
      // the caller can latch it; the raw error text (it may hold a path) is dropped.
      throw err instanceof SpendError ? err : new SpendError("ledger", "The spend ledger could not record this call, so no paid call is made.");
    }

    // One deadline covers the request and reading the whole body, so a provider that sends headers and then stalls cannot hold the turn.
    // A cancelled call may already have been billed, so it is charged at its bound like one that timed out.
    const signal = caller ? AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), caller]) : AbortSignal.timeout(cfg.timeoutMs);
    let res: Response;
    try {
      res = await fetcher(`${OPENROUTER_BASE}/chat/completions`, { method: "POST", headers, body, signal });
    } catch (err) {
      // The request may have reached OpenRouter and been billed: its bound stays charged.
      const note = safely(() => ledger.settle(reservation.id, undefined, "no answer (timeout or network): the request may have been billed"));
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new OpenRouterTransient(0, `OpenRouter: ${timedOut ? `no answer within ${cfg.timeoutMs / 1000} s` : "the request failed before an answer arrived"}${again ? " (also on ORBIT's one retry)" : ""}`, note);
    }

    // Bounded before anything is buffered or parsed. A refusal (non-2xx) body is small; a completion body has its own larger bound.
    let text = "";
    let bodyProblem: string | undefined;
    try {
      text = await readBounded(res, res.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BODY_BYTES, signal);
    } catch (err) {
      bodyProblem = whyUnread(err, res.ok ? "the response" : "the error body", cfg.timeoutMs);
      if (res.ok) {
        // A 2xx answer that cannot be read may have been billed: its bound stays charged and nothing is retried.
        const note = safely(() => ledger.settle(reservation.id, undefined, "response unreadable"));
        throw fail(bodyProblem, "failed", note);
      }
    }
    let json: { provider?: unknown; error?: { message?: string; code?: unknown; metadata?: unknown }; choices?: { finish_reason?: string; message?: { content?: unknown; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[]; usage?: { cost?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown } } | undefined;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const costOf = (): number | undefined => {
      const c = json?.usage?.cost;
      return typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : undefined;
    };

    if (!res.ok || json?.error) {
      const status = res.status;
      const said = sanitize(json?.error?.message ?? "", cfg.key);
      // A refusal before any work (auth, bad request, rate limit) is not billed; a server error is unknown.
      const note =
        status === 401 || status === 402 || status === 403 || status === 400 || status === 404 || status === 429
          ? safely(() => ledger.release(reservation.id))
          : safely(() => ledger.settle(reservation.id, costOf() === undefined ? undefined : toMicro(costOf()!), `HTTP ${status}, cost unknown`));
      // A rate limit or a missing balance is its own typed error, so one retry can be made here and src/fallback.ts can stop calling
      // OpenRouter until the reset. 402 is OpenRouter's "insufficient credits"; a 429 is a rate limit unless its code or text says balance.
      if (status === 429 || status === 402) {
        const tag = `${typeof json?.error?.code === "string" ? json.error.code : ""} ${said}`;
        throw new OpenRouterLimit({
          limit: status === 402 || NO_BALANCE_TEXT.test(tag) ? "balance" : "rate",
          status,
          said,
          ...(bodyProblem ? { bodyProblem } : {}),
          resetsAt: openrouterReset(res.headers, json, now()),
          retryable: !note.length && !bodyProblem,
          retried,
          ...(waitedMs !== undefined ? { waitedMs } : {}),
          accounting: note,
        });
      }
      if (status === 408 || status >= 500) throw new OpenRouterTransient(status, `OpenRouter: ${sanitize(`HTTP ${status}${said ? `: ${said}` : ""}${bodyProblem ? ` (${bodyProblem})` : ""}`, cfg.key)}${again ? " (also on ORBIT's one retry)" : ""}`, note);
      throw fail(`HTTP ${status}${said ? `: ${said}` : ""}${bodyProblem ? ` (${bodyProblem})` : ""}`, "failed", note);
    }

    // A good response: charge what the provider says it cost. No cost reported means the bound stays charged.
    const cost = costOf();
    // A billed answer is not thrown away because the ledger write failed: it is returned with the failure as structured `accounting`
    // (also when the answer is only tool calls), and the reservation stays outstanding (charged at its bound after a restart).
    const settleNote = safely(() => ledger.settle(reservation.id, cost === undefined ? undefined : toMicro(cost), "provider reported no cost"));
    const choice = json?.choices?.[0];
    const message = choice?.message;
    if (!message) throw fail("the response had no message", "failed", settleNote);
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const calls: ToolCall[] = rawCalls
      .filter((c) => c && c.id && c.function?.name)
      .map((c) => ({ call_id: String(c.id), name: String(c.function!.name), arguments: c.function!.arguments ?? "{}" }));
    if (calls.length > MAX_TOOL_CALLS) throw fail(`the model asked for ${calls.length} tool calls at once; the limit is ${MAX_TOOL_CALLS}`, "failed", settleNote);
    const finish = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
    // A tool call runs only after a finish reason that says the model ended normally. A reply cut off (output limit, content filter,
    // error), one with no finish reason (absent, null or not a string) and one with a reason ORBIT does not know may all carry half a
    // tool call: none of them is run, whatever its arguments look like.
    if (calls.length || rawCalls.length) {
      if (finish !== undefined && CUT_FINISH.has(finish)) {
        throw fail(`the reply ended early (finish: ${sanitize(finish, cfg.key, 40)}) in the middle of a tool call, so no tool was run`, "failed", settleNote);
      }
      if (finish === undefined || !NORMAL_FINISH.has(finish)) {
        throw fail(`the reply carried a tool call but ${finish === undefined ? "no finish reason" : `an unrecognised finish reason (${sanitize(finish, cfg.key, 40)})`}, so it cannot be shown complete and no tool was run`, "failed", settleNote);
      }
    }
    const full = typeof message.content === "string" ? message.content : "";
    const content = full.slice(0, MAX_REPLY_CHARS);
    if (!content && !calls.length) throw fail(`the response had no text and no tool call${finish ? ` (finish: ${sanitize(finish, cfg.key, 40)})` : ""}`, "failed", settleNote);
    // Completeness notes are their own structured list, apart from spend accounting and never part of the text or of a tool argument,
    // so they cannot reach a later model request or change what a tool runs. A normal stop adds nothing.
    const incomplete: string[] = [];
    if (finish !== undefined && CUT_FINISH.has(finish)) incomplete.push(finish === "length" ? "The reply was cut off at the output limit (finish: length); it may be incomplete." : `The provider ended the reply early (finish: ${sanitize(finish, cfg.key, 40)}); it may be incomplete.`);
    else if (finish === undefined) incomplete.push("The provider gave no finish reason, so ORBIT cannot tell whether the reply is complete.");
    else if (!NORMAL_FINISH.has(finish)) incomplete.push(`The provider gave an unrecognised finish reason (${sanitize(finish, cfg.key, 40)}), not a normal stop; the reply may be incomplete.`);
    if (full.length > content.length) incomplete.push(`ORBIT shortened the reply to ${MAX_REPLY_CHARS} characters.`);
    if (rawCalls.length > calls.length) incomplete.push(`${rawCalls.length - calls.length} tool call(s) from the model had no id or name and were dropped; nothing was run for them.`);
    // `cut`: every note above means the response did not arrive whole and normally ended; runChat never recovers calls from such text.
    // `provider`: which upstream provider OpenRouter says answered, as a short plain name only (it goes into a log line).
    const provider = typeof json?.provider === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._\/-]{0,39}$/.test(json.provider) ? json.provider : undefined;
    const u = json?.usage;
    const usage = typeof u?.prompt_tokens === "number" && typeof u.completion_tokens === "number" ? { inputTokens: u.prompt_tokens, cachedInputTokens: 0, outputTokens: u.completion_tokens, reasoningTokens: 0 } : undefined;
    return { text: content, calls, costUsd: cost, model: cfg.model, reservedMicro: bound, cut: incomplete.length > 0, ...(finish === "length" ? { length: true } : {}), ...(usage ? { usage } : {}), ...(provider ? { provider } : {}), ...(settleNote.length ? { accounting: settleNote } : {}), ...(incomplete.length ? { incomplete } : {}) };
  };

  // One request with its reservation, bounds and retries: the only way anything is sent to OpenRouter's completions.
  const post = async (messages: ChatMessage[], tools: ToolDef[], maxOutputTokens: number, caller?: AbortSignal): Promise<PaidStep> => {
    const body = JSON.stringify({
      model: cfg.model,
      messages,
      ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })), tool_choice: "auto" } : {}),
      // Every billable lever is pinned: output length, reasoning off, the provider's price ceiling, no web search or plugins, no
      // routing to another model, no provider that keeps or trains on the data. `require_parameters` routes only to providers that
      // support every parameter sent (max_tokens and reasoning included) instead of ones that would silently ignore them. Usage and
      // cost are always returned on Chat Completions (`usage: {include: true}` is documented as deprecated with no effect, so it is
      // not sent). None of this is trusted for the bound: the reservation covers `outputBoundTokens` regardless.
      max_tokens: maxOutputTokens,
      reasoning: REASONING,
      stream: false,
      temperature: 0.2,
      // `sort` orders the admitted endpoints and `allow_fallbacks` lets OpenRouter move to the next when one errors
      // (ORBIT_OPENROUTER_SORT, ORBIT_OPENROUTER_ALLOW_FALLBACKS); neither changes a bound.
      provider: { max_price: { prompt: cfg.priceIn, completion: cfg.priceOut }, data_collection: "deny", allow_fallbacks: cfg.allowFallbacks, require_parameters: true, ...(cfg.sort ? { sort: cfg.sort } : {}) },
    });
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_REQUEST_BYTES) throw fail(`the conversation is too long to send (${bytes} bytes; the limit is ${MAX_REQUEST_BYTES})`);
    // Upper bound on what this call can be billed: see reservationUsd. Out is the output bound, not max_tokens.
    const bound = toMicro(reservationUsd(bytes, cfg.priceIn, cfg.priceOut, cfg.outputBoundTokens));
    // A rate limit (HTTP 429) is retried once, with its own reservation and deadline, when the refusal was released and read and the
    // reset is close (see MAX_RETRY_WAIT_MS). A balance refusal, a far reset and a second 429 are returned as they are.
    // No answer or a provider error (OpenRouterTransient) is sent once more, TRANSIENT_RETRY_MS later, when the ledger recorded the
    // first call; at most once per step, whichever attempt it happens on. Each try has its own reservation and deadline.
    let transientLeft = true;
    const sendOrRetry = async (retried: boolean, waitedMs?: number): Promise<PaidStep> => {
      try {
        return await send(body, bound, retried, waitedMs, false, caller);
      } catch (err) {
        if (!(err instanceof OpenRouterTransient) || !transientLeft || caller?.aborted) throw err;
        transientLeft = false;
        if (!err.recorded) {
          log({ model: cfg.model, status: err.status, limit: "transient", resetsAt: null, attempt: 1, action: "no_retry", why: "the failed call could not be recorded in the ledger" });
          throw err;
        }
        log({ model: cfg.model, status: err.status, limit: "transient", resetsAt: null, attempt: 1, action: "retry", waitMs: TRANSIENT_RETRY_MS });
        await sleep(TRANSIENT_RETRY_MS);
        try {
          return await send(body, bound, retried, waitedMs, true, caller);
        } catch (again) {
          if (again instanceof OpenRouterTransient) log({ model: cfg.model, status: again.status, limit: "transient", resetsAt: null, attempt: 2, action: "gave_up" });
          throw again;
        }
      }
    };
    const event = (e: OpenRouterLimit, attempt: 1 | 2, action: LimitEvent["action"], extra: { waitMs?: number; why?: string } = {}) =>
      log({ model: cfg.model, status: e.status, limit: e.limit, resetsAt: e.resetsAt ?? null, attempt, action, ...extra });
    try {
      return await sendOrRetry(false);
    } catch (err) {
      if (!(err instanceof OpenRouterLimit) || caller?.aborted) throw err;
      const why = err.limit === "balance" ? "no balance: retrying cannot help" : !err.retryable ? "the refusal could not be released or read" : undefined;
      const waitMs = err.resetsAt ? Math.max(0, Date.parse(err.resetsAt) - now()) : RETRY_DEFAULT_MS;
      if (why || waitMs > MAX_RETRY_WAIT_MS) {
        event(err, 1, "no_retry", { why: why ?? `the reset is ${Math.round(waitMs / 1000)} s away, longer than ORBIT waits in a reply` });
        throw err;
      }
      event(err, 1, "retry", { waitMs });
      await sleep(waitMs);
      try {
        return await sendOrRetry(true, waitMs);
      } catch (again) {
        if (again instanceof OpenRouterLimit) event(again, 2, "gave_up");
        throw again;
      }
    }
  };

  return {
    model: cfg.model,

    step: async (input, limits, notes, tools, rounds) => post(toMessages(instructions(limits, notes, tools.map((t) => t.name), rounds), input), tools, cfg.maxOutputTokens),

    // Not streamed, so `onText` sees the text once.
    async complete(req) {
      const s = await post([{ role: "system", content: req.system }, { role: "user", content: req.prompt }], [], Math.min(req.maxOutputTokens, cfg.maxOutputTokens), req.signal);
      const stopReason = req.onText?.(s.text);
      return { text: s.text, model: s.model, finish: stopReason ? "stopped" : s.length ? "length" : "stop", ...(stopReason ? { stopReason } : {}), ...(s.usage ? { usage: s.usage } : {}), ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}), ...(s.accounting ? { accounting: s.accounting } : {}) };
    },

    async balance() {
      const timeoutMs = Math.min(cfg.timeoutMs, 15_000);
      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await fetcher(`${OPENROUTER_BASE}/key`, { headers, signal });
      } catch (err) {
        // Before any header arrived: a network error, a refused connection or the deadline. Normalised, nothing from the error is kept.
        const timedOut = signal.aborted || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
        throw fail(timedOut ? `balance lookup did not answer within ${timeoutMs / 1000} s` : "balance lookup failed before an answer arrived");
      }
      if (!res.ok) {
        // The error body is not read at all: only the status is reported. Cancel it so the connection is released.
        void res.body?.cancel().catch(() => {});
        throw fail(`balance lookup returned HTTP ${res.status}`);
      }
      let parsed: { data?: Record<string, unknown> } | null;
      try {
        parsed = JSON.parse(await readBounded(res, MAX_BALANCE_BODY_BYTES, signal));
      } catch (err) {
        throw fail(err instanceof ReadLimit ? whyUnread(err, "the balance body", timeoutMs) : "balance lookup returned an unreadable body");
      }
      const d = (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
      return { limitUsd: n(d.limit), remainingUsd: n(d.limit_remaining), usedUsd: n(d.usage) };
    },
  };
}
