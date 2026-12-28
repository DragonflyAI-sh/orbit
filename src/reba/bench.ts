import { rebaBudget } from "./budget.ts";
import type { Price, RoleModels } from "./config.ts";
import { solve } from "./engine.ts";
import type { Complete } from "./executor.ts";
import { PROMPT_VERSION } from "./prompts.ts";
import type { CheckSpec, ModelRef, Problem, RunLimits } from "./types.ts";
import { runCheck } from "./verify.ts";

// The benchmark: the same problems through different configurations, graded by a program the run never sees. RE/BA gets the problem text
// only; the expected answer stays here. All spend counts, failures included, and a configuration that solves nothing has no cost per
// solved problem rather than a cost of zero.
//   cheap      the inference model answers directly          main       ORBIT's chat model answers directly, least reasoning
//   prompted   the inference model, one call, told to draft, check and then answer: what the prompt alone buys, without the engine
//   native     the chat model with high native reasoning     reba       RE/BA on the configured (cheap) models, its answer as it is
//   reba+main  RE/BA first, then the chat model writes       both       the same with high native reasoning
export type ConfigId = "cheap" | "prompted" | "main" | "native" | "reba" | "reba+main" | "both";
export type BenchCase = { id: string; group: string; difficulty: Problem["difficulty"]; prompt: string; expect: CheckSpec };
export type CaseOutcome = { id: string; config: ConfigId; ok: boolean; status?: string; calls: number; tokens: number; costUsd: number | null; ms: number; hidden?: number; error?: string };
// `providerReasoning`: what the provider reported, not what was asked for. "off": no reasoning tokens in any call. "active": some, so the
// row is not evidence about a model with its reasoning off. "unknown": a call without a usage report.
export type BenchRow = { config: ConfigId; providerReasoning: "off" | "active" | "unknown"; attempted: number; solved: number; solvedRate: number; errors: number; claimedVerifiedButWrong: number; calls: number; tokens: number; costUsd: number | null; costPerSolved: number | null; meanSeconds: number };
export type Paired = { a: ConfigId; b: ConfigId; onlyA: number; onlyB: number; diff: number; ci95: [number, number]; mcnemarP: number };
export type BenchReport = { prompts: string; models: { inference: string; decision: string; main: string }; cases: number; rows: BenchRow[]; paired: Paired[]; outcomes: CaseOutcome[]; caveat: string };

const n = (value: number, tolerance?: number): CheckSpec => ({ type: "number", value, ...(tolerance ? { tolerance } : {}) });
const END = " End with a line that has only the final answer.";
// Written for this file, answers computed in test/reba-bench.test.ts. A DEVELOPMENT set: prompts and policy may be tuned against it, so a
// score here is never evidence for a claim; that needs a separate set nobody tuned on (docs/reba.md, "Improving RE/BA").
export const DEV_SET: readonly BenchCase[] = [
  { id: "discount-chain", group: "arithmetic", difficulty: "moderate", prompt: `A jacket costs $240. It is marked down 15%, then a further 20% off the reduced price, then 8.5% sales tax is added. What is the final price in dollars, to the cent?${END}`, expect: n(177.07, 0.005) },
  { id: "average-speed", group: "arithmetic", difficulty: "moderate", prompt: `A van drives 90 km at 60 km/h, waits 15 minutes, then drives 150 km at 100 km/h. What is its average speed for the whole trip, stop included, in km/h, to one decimal?${END}`, expect: n(73.8, 0.05) },
  { id: "three-taps", group: "arithmetic", difficulty: "moderate", prompt: `Tap A fills a tank in 6 hours and tap B in 4 hours. An open drain empties the full tank in 12 hours. The tank starts one quarter full, with both taps and the drain open. How many minutes until it is full?${END}`, expect: n(135) },
  { id: "digits-count", group: "counting", difficulty: "hard", prompt: `How many integers from 1 to 1000 inclusive contain the digit 7 at least once and are not divisible by 7?${END}`, expect: n(232) },
  { id: "committee", group: "counting", difficulty: "hard", prompt: `From 7 engineers and 5 designers, a committee of 5 is chosen with at least 2 of each. Ana (an engineer) and Ben (a designer) refuse to serve together. How many committees are possible?${END}`, expect: n(464) },
  { id: "coin-ways", group: "counting", difficulty: "hard", prompt: `In how many different ways can 50 cents be made from pennies (1), nickels (5), dimes (10) and quarters (25), if at most 10 pennies may be used?${END}`, expect: n(25) },
  { id: "meeting-slots", group: "constraints", difficulty: "hard", prompt: `Four talks A, B, C, D go in slots 1 to 4, one each. B is not in slot 1. A is earlier than C. D is immediately after B. How many schedules are possible?${END}`, expect: n(2) },
  { id: "round-table", group: "constraints", difficulty: "hard", prompt: `Five tasks P, Q, R, S, T run one at a time. P takes 3 h, Q 2 h, R 4 h, S 1 h, T 2 h. Two workers share the tasks. R needs P finished. T needs Q and S finished. What is the least number of hours until all are done?${END}`, expect: n(7) },
  { id: "liar", group: "logic", difficulty: "moderate", prompt: `Exactly one of three people tells the truth. Uma says "Vik is lying." Vik says "Wes is lying." Wes says "Uma and Vik are both lying." Who tells the truth?${END.replace("final answer", "name")}`, expect: { type: "contains", value: "Vik" } },
  { id: "calendar", group: "logic", difficulty: "moderate", prompt: `March 1 of a certain non-leap year is a Wednesday. What weekday is October 1 of the same year?${END}`, expect: { type: "contains", value: "Sunday" } },
  { id: "expected-rolls", group: "probability", difficulty: "hard", prompt: `Two fair dice are rolled. Given that the sum is at least 9, what is the probability that at least one die shows a 6? Give a decimal to two places.${END}`, expect: n(0.7, 0.005) },
  { id: "code-trace", group: "code", difficulty: "hard", prompt: `What does this JavaScript print?\nlet a = [3, 1, 2]; let s = 0;\nfor (let i = 0; i < 6; i++) { a.push(a.shift() + i); s += a[0] * (i % 2 ? -1 : 1); }\nconsole.log(s);${END}`, expect: n(-2) },
];

// The whole benchmark stops here, at list prices, whatever each problem was allowed.
export const BENCH_MAX_USD = 5;
const PROMPTED = "Solve the problem. First write a short working draft: explore only as much as needed, derive the intermediate results, check every condition, and change direction if an approach fails. Then give the final answer in the form asked for.";
const DIRECT = "Solve the problem. Work it out as far as needed, then give the final answer in the form asked for.";

export type BenchOptions = { complete: Complete; cases: readonly BenchCase[]; configs: ConfigId[]; models: RoleModels; main: ModelRef; limits: RunLimits; price: (m: ModelRef) => Price | undefined; signal?: AbortSignal; onProgress?: (done: number) => void; maxUsd?: number; random?: () => number };

export async function benchmark(o: BenchOptions): Promise<BenchReport> {
  const outcomes: CaseOutcome[] = [];
  // When one worker gives up the other stops too, so nothing is spent after the benchmark has ended.
  const halt = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, halt.signal]) : halt.signal;
  const direct = async (m: ModelRef, effort: "none" | "high", prompt: string, budget: ReturnType<typeof rebaBudget>, complete: Complete, system = DIRECT): Promise<string> => {
    const max = effort === "high" ? 25_000 : o.limits.maxOutputTokensPerCall;
    const chars = system.length + prompt.length;
    const r = budget.reserve(chars, max, o.price(m));
    if ("refused" in r) throw new Error(`the ${r.refused} limit was reached`);
    try {
      const done = await complete({ route: m.route, model: m.model, system, prompt, effort, maxOutputTokens: max, signal });
      budget.settle(r, { usage: done.usage, costUsd: done.costUsd, price: o.price(m), promptChars: chars, outputChars: done.text.length });
      return done.text;
    } catch (err) {
      budget.settle(r, { price: o.price(m), promptChars: chars, outputChars: 0 });
      throw err;
    }
  };
  const one = async (c: BenchCase, config: ConfigId): Promise<CaseOutcome> => {
    // The direct configurations need room for one long native answer; every configuration gets the same limits.
    const budget = rebaBudget({ ...o.limits, maxCostUsd: Math.max(o.limits.maxCostUsd, 1) });
    const t0 = Date.now();
    let hidden: number | undefined = 0;
    const complete: Complete = async (req) => {
      const done = await o.complete(req);
      hidden = done.usage && hidden !== undefined ? hidden + done.usage.reasoningTokens : undefined;
      return done;
    };
    let text = "";
    let status: string | undefined;
    let error: string | undefined;
    try {
      if (config === "cheap") text = await direct(o.models.inference, "none", c.prompt, budget, complete);
      else if (config === "prompted") text = await direct(o.models.inference, "none", c.prompt, budget, complete, PROMPTED);
      else if (config === "main" || config === "native") text = await direct(o.main, config === "native" ? "high" : "none", c.prompt, budget, complete);
      else {
        const r = await solve({ problem: { objective: c.prompt, context: [], criteria: [], difficulty: c.difficulty }, models: o.models, complete, budget, limits: o.limits, price: o.price, signal, ...(o.random ? { random: o.random } : {}) });
        status = r.status;
        if (r.status === "error") throw new Error(r.stopReason);
        text = r.answer ?? "";
        if (config !== "reba") text = await direct(o.main, config === "both" ? "high" : "none", `${c.prompt}\n\nA separate attempt gave this answer. It may be wrong; use what is right in it.\n<data name="attempt">\n${text}\n</data>`, budget, complete);
      }
    } catch (err) {
      if (signal.aborted) throw err;
      error = err instanceof Error ? err.message.replace(/\s+/g, " ").slice(0, 160) : "error";
    }
    const u = budget.totals();
    // Graded on the end of the answer: an example or a figure on the way does not count.
    const tail = c.expect.type === "contains" ? (text.trim().split("\n").at(-1) ?? "") : text;
    return { id: c.id, config, ok: !error && Boolean(text) && runCheck(c.expect, tail).ok, ...(status ? { status } : {}), calls: u.calls, tokens: u.inputTokens + u.outputTokens, costUsd: u.costUsd, ms: Date.now() - t0, ...(hidden !== undefined ? { hidden } : {}), ...(error ? { error } : {}) };
  };

  // Problem by problem, two configurations at a time, so a slow or dearer minute of the provider falls on all of them alike.
  const jobs = o.cases.flatMap((c) => o.configs.map((k) => () => one(c, k)));
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      signal.throwIfAborted();
      const r = await jobs[next++]!();
      outcomes.push(r);
      o.onProgress?.(outcomes.length);
      const spent = outcomes.reduce((a, x) => a + (x.costUsd ?? 0), 0);
      if (spent > (o.maxUsd ?? BENCH_MAX_USD)) throw new Error(`the benchmark's limit of $${o.maxUsd ?? BENCH_MAX_USD} was passed after ${outcomes.length} of ${jobs.length} runs`);
      // The model is not answering at all: stop, instead of failing every case.
      if (outcomes.length >= 6 && outcomes.every((x) => x.error)) throw new Error(`the first ${outcomes.length} cases all failed: ${r.error}`);
    }
  };
  const guarded = () => worker().catch((err) => {
    halt.abort(err);
    throw err;
  });
  const ended = await Promise.allSettled([guarded(), guarded()]);
  if (halt.signal.aborted) throw halt.signal.reason;
  for (const e of ended) if (e.status === "rejected") throw e.reason;
  return report(outcomes, o);
}

export function report(outcomes: CaseOutcome[], o: Pick<BenchOptions, "cases" | "configs" | "models" | "main" | "random">): BenchReport {
  const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
  const rows = o.configs.map((config): BenchRow => {
    const mine = outcomes.filter((x) => x.config === config);
    const solved = mine.filter((x) => x.ok).length;
    const cost = mine.some((x) => x.costUsd === null) ? null : round(mine.reduce((a, x) => a + x.costUsd!, 0), 6);
    const providerReasoning = mine.some((x) => (x.hidden ?? 0) > 0) ? "active" : mine.some((x) => x.hidden === undefined) ? "unknown" : "off";
    return { config, providerReasoning, attempted: mine.length, solved, solvedRate: round(solved / Math.max(1, mine.length)), errors: mine.filter((x) => x.error).length, claimedVerifiedButWrong: mine.filter((x) => x.status === "verified" && !x.ok).length, calls: mine.reduce((a, x) => a + x.calls, 0), tokens: mine.reduce((a, x) => a + x.tokens, 0), costUsd: cost, costPerSolved: solved && cost !== null ? round(cost / solved, 6) : null, meanSeconds: round(mine.reduce((a, x) => a + x.ms, 0) / Math.max(1, mine.length) / 1000, 1) };
  });
  const paired: Paired[] = [];
  const main = o.configs.filter((c) => c.startsWith("reba") || c === "both");
  for (const a of main) for (const b of o.configs) if (!main.includes(b)) paired.push(pair(a, b, outcomes, o));
  return { prompts: PROMPT_VERSION, models: { inference: o.models.inference.model, decision: o.models.decision.model, main: o.main.model }, cases: o.cases.length, rows, paired, outcomes, caveat: `${o.cases.length} development problems, one attempt each. Costs are list-price estimates; on the ChatGPT sign-in nothing is billed per call. Not evidence about other kinds of work.` };
}

// The same problems under two configurations: who solved what the other did not, a bootstrap interval for the difference in solve rate
// (resampling whole groups of related problems), and McNemar's exact test.
function pair(a: ConfigId, b: ConfigId, outcomes: CaseOutcome[], o: Pick<BenchOptions, "cases" | "random">): Paired {
  const ok = (id: string, c: ConfigId) => outcomes.find((x) => x.id === id && x.config === c)?.ok === true;
  const d = o.cases.map((c) => ({ group: c.group, v: Number(ok(c.id, a)) - Number(ok(c.id, b)) }));
  const onlyA = d.filter((x) => x.v > 0).length;
  const onlyB = d.filter((x) => x.v < 0).length;
  const groups = [...new Set(d.map((x) => x.group))].map((g) => d.filter((x) => x.group === g).map((x) => x.v));
  const rnd = o.random ?? Math.random;
  const means = Array.from({ length: 2000 }, () => {
    const s = groups.flatMap(() => groups[Math.floor(rnd() * groups.length)]!);
    return s.reduce((x, y) => x + y, 0) / s.length;
  }).sort((x, y) => x - y);
  const m = onlyA + onlyB;
  let tail = 0;
  let term = 0.5 ** m;
  for (let k = 0; k <= Math.min(onlyA, onlyB); k++) {
    tail += term;
    term = (term * (m - k)) / (k + 1);
  }
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return { a, b, onlyA, onlyB, diff: r3((onlyA - onlyB) / d.length), ci95: [r3(means[50]!), r3(means[1949]!)], mcnemarP: r3(m ? Math.min(1, 2 * tail) : 1) };
}
