import assert from "node:assert/strict";
import { test } from "node:test";
import { benchmark, DEV_SET, report } from "../src/reba/bench.ts";
import type { CaseOutcome } from "../src/reba/bench.ts";
import { answer, fake, issues, LIMITS, MODELS } from "./reba-fixture.ts";

const main = { spec: "main", route: "account" as const, model: "gpt-6.2-sol" };
const expected = (id: string) => {
  const e = DEV_SET.find((c) => c.id === id)!.expect;
  return "value" in e ? e.value : undefined;
};
const permutations = <T>(xs: T[]): T[][] => (xs.length ? xs.flatMap((x, i) => permutations(xs.filter((_, j) => j !== i)).map((p) => [x, ...p])) : [[]]);

test("every benchmark answer is recomputed here, by brute force where it can be", () => {
  const want: Record<string, unknown> = {
    "discount-chain": Math.round(240 * 0.85 * 0.8 * 1.085 * 100) / 100,
    "average-speed": Math.round((240 / (90 / 60 + 0.25 + 150 / 100)) * 10) / 10,
    "three-taps": Math.round((0.75 / (1 / 6 + 1 / 4 - 1 / 12)) * 60),
    "digits-count": Array.from({ length: 1000 }, (_, i) => i + 1).filter((i) => String(i).includes("7") && i % 7).length,
    calendar: new Date(Date.UTC(2023, 9, 1)).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }),
    "expected-rolls": 0.7,
  };
  assert.equal(new Date(Date.UTC(2023, 2, 1)).getUTCDay(), 3, "2023 is such a year: March 1 was a Wednesday");
  let committees = 0;
  for (let m = 0; m < 1 << 12; m++) {
    const who = Array.from({ length: 12 }, (_, i) => i).filter((i) => (m >> i) & 1);
    const engineers = who.filter((i) => i < 7).length;
    if (who.length === 5 && engineers >= 2 && who.length - engineers >= 2 && !(who.includes(0) && who.includes(7))) committees++;
  }
  want.committee = committees;
  let coins = 0;
  for (let p = 0; p <= 10; p++) for (let n = 0; n <= 10; n++) for (let d = 0; d <= 5; d++) for (let q = 0; q <= 2; q++) if (p + 5 * n + 10 * d + 25 * q === 50) coins++;
  want["coin-ways"] = coins;
  want["meeting-slots"] = permutations(["A", "B", "C", "D"]).filter((p) => p.indexOf("B") !== 0 && p.indexOf("A") < p.indexOf("C") && p.indexOf("D") === p.indexOf("B") + 1).length;
  const hours: Record<string, number> = { P: 3, Q: 2, R: 4, S: 1, T: 2 };
  const needs: Record<string, string[]> = { R: ["P"], T: ["Q", "S"] };
  let best = Infinity;
  for (const order of permutations(Object.keys(hours)))
    for (let mask = 0; mask < 32; mask++) {
      const free = [0, 0];
      const end: Record<string, number> = {};
      if (!order.every((t, i) => (needs[t] ?? []).every((x) => end[x] !== undefined) && (free[(mask >> i) & 1] = end[t] = Math.max(free[(mask >> i) & 1]!, ...(needs[t] ?? []).map((x) => end[x]!)) + hours[t]!))) continue;
      best = Math.min(best, Math.max(...free));
    }
  want["round-table"] = best;
  const truth = ["Uma", "Vik", "Wes"].filter((t) => (t === "Uma") === (t !== "Vik") && (t === "Vik") === (t !== "Wes") && (t === "Wes") === (t !== "Uma" && t !== "Vik"));
  assert.equal(truth.length, 1);
  want.liar = truth[0];
  const a = [3, 1, 2];
  let s = 0;
  for (let i = 0; i < 6; i++) {
    a.push(a.shift()! + i);
    s += a[0]! * (i % 2 ? -1 : 1);
  }
  want["code-trace"] = s;
  assert.deepEqual(Object.keys(want).sort(), DEV_SET.map((c) => c.id).sort(), "every case is covered");
  for (const [id, v] of Object.entries(want)) assert.equal(expected(id), v, id);
});

test("a benchmark run: same problems for every configuration, answers never in a prompt, failures count", async () => {
  const cases = DEV_SET.filter((c) => ["committee", "calendar"].includes(c.id));
  const f = fake((a) => {
    if (a.op === "PROPOSE") return "{}";
    if (a.op === "CHALLENGE") return issues();
    const right = a.prompt.includes("committee") ? "464" : "Sunday";
    if (a.op !== "SYNTHESIZE") return answer(right);
    // The direct configurations (stepOf has no name for their prompt): the cheap model is wrong, the chat model fails once.
    return a.model === "gpt-6-luna" ? "Monday 7" : a.prompt.includes("committee") ? new Error("HTTP 500") : `Working.\n${right}`;
  });
  const seen: number[] = [];
  const r = await benchmark({ complete: f.complete, cases, configs: ["cheap", "native", "reba"], models: MODELS, main, limits: LIMITS, price: () => ({ in: 1, cached: 1, out: 1 }), onProgress: (n) => seen.push(n), random: () => 0.5 });
  const row = (c: string) => r.rows.find((x) => x.config === c)!;
  assert.deepEqual([row("cheap").solved, row("native").solved, row("reba").solved], [0, 1, 2]);
  assert.equal(row("cheap").costPerSolved, null, "nothing solved has no cost per solved problem");
  assert.equal(row("native").errors, 1);
  assert.equal(row("native").attempted, 2);
  assert.ok(f.asks.some((a) => a.model === "gpt-6.2-sol" && a.effort === "high"));
  assert.ok(f.asks.filter((a) => a.op === "SOLVE").every((a) => !/464|Sunday/.test(a.prompt)), "the run never sees the expected answer");
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(r.paired.map((p) => [p.a, p.b, p.onlyA, p.onlyB]), [["reba", "cheap", 2, 0], ["reba", "native", 1, 0]]);
});

test("the prompted control is one call; hidden provider reasoning is labelled; the whole benchmark has a spending limit", async () => {
  const cases = DEV_SET.slice(0, 2);
  const f = fake((a) => ({ text: "1", usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: a.model === "gpt-6.2-sol" ? 5 : 0 } }));
  const o = { complete: f.complete, cases, models: MODELS, main, limits: LIMITS, price: () => ({ in: 1, cached: 1, out: 1 }) };
  const r = await benchmark({ ...o, configs: ["prompted", "main"] });
  assert.deepEqual(r.rows.map((x) => [x.config, x.providerReasoning, x.calls]), [["prompted", "off", 2], ["main", "active", 2]], "asked for none, the chat model still reasoned");
  assert.match(f.asks[0]!.system, /working draft/);
  await assert.rejects(benchmark({ ...o, cases: DEV_SET, configs: ["cheap"], maxUsd: 0.00005 }), /limit of \$0.00005 was passed after [34] of 12/);
});

test("a dead model ends the benchmark early", async () => {
  await assert.rejects(benchmark({ complete: fake(() => new Error("HTTP 401")).complete, cases: DEV_SET, configs: ["cheap", "main"], models: MODELS, main, limits: LIMITS, price: () => undefined }), /all failed: HTTP 401/);
});

test("the paired statistics: McNemar's exact test and an interval around the difference", () => {
  const outcomes: CaseOutcome[] = DEV_SET.flatMap((c, i) => [
    { id: c.id, config: "reba" as const, ok: i < 9, calls: 1, tokens: 1, costUsd: 0.01, ms: 1 },
    { id: c.id, config: "cheap" as const, ok: i >= 8, calls: 1, tokens: 1, costUsd: 0.001, ms: 1 },
  ]);
  let x = 1;
  const p = report(outcomes, { cases: DEV_SET, configs: ["cheap", "reba"], models: MODELS, main, random: () => (x = (x * 16807) % 2147483647) / 2147483647 }).paired[0]!;
  assert.deepEqual([p.onlyA, p.onlyB, p.diff], [8, 3, 0.417]);
  assert.equal(p.mcnemarP, 0.227);
  assert.ok(p.ci95[0] <= p.diff && p.diff <= p.ci95[1]);
});
