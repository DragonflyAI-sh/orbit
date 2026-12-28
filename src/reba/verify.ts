import type { CheckResult, CheckSpec, Criterion } from "./types.ts";

// Deterministic verification: checks ORBIT computes itself, with no model. They are the only thing that can make a result "verified".

// Arithmetic only: numbers, + - * / % ^, parentheses and a few functions. A hand-written parser, so nothing is ever evaluated as code.
const FUNCS: Record<string, (...a: number[]) => number> = { min: Math.min, max: Math.max, round: Math.round, floor: Math.floor, ceil: Math.ceil, abs: Math.abs, sqrt: Math.sqrt };
export function evaluate(expr: string): number | undefined {
  if (expr.length > 500) return undefined;
  const tokens = expr.replace(/[×·]/g, "*").replace(/÷/g, "/").replace(/−/g, "-").replace(/(\d),(?=\d{3}(\D|$))/g, "$1").match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+|[a-z]+|\*\*|[-+*/%^(),]|\S/gi);
  if (!tokens) return undefined;
  let i = 0;
  const bad = (): never => {
    throw new Error("not arithmetic");
  };
  const sum = (): number => {
    let v = product();
    while (tokens[i] === "+" || tokens[i] === "-") v = tokens[i++] === "+" ? v + product() : v - product();
    return v;
  };
  const product = (): number => {
    let v = unary();
    while (tokens[i] === "*" || tokens[i] === "/" || tokens[i] === "%") {
      const op = tokens[i++];
      const r = unary();
      v = op === "*" ? v * r : op === "/" ? v / r : v % r;
    }
    return v;
  };
  const unary = (): number => (tokens[i] === "-" ? (i++, -unary()) : tokens[i] === "+" ? (i++, unary()) : power());
  const power = (): number => {
    const base = atom();
    if (tokens[i] === "^" || tokens[i] === "**") return i++, base ** unary();
    return base;
  };
  const atom = (): number => {
    const t = tokens[i++] ?? bad();
    if (t === "(") {
      const v = sum();
      if (tokens[i++] !== ")") bad();
      return v;
    }
    if (/^[a-z]+$/i.test(t)) {
      const name = t.toLowerCase();
      if (!Object.hasOwn(FUNCS, name) || tokens[i++] !== "(") return bad();
      const args = [sum()];
      while (tokens[i] === ",") i++, args.push(sum());
      if (tokens[i++] !== ")") bad();
      return FUNCS[name]!(...args);
    }
    return /^[\d.]/.test(t) ? Number(t) : bad();
  };
  try {
    const v = sum();
    return i === tokens.length && Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// Right to the digits the claim gives. A whole number near a fraction is "unknown": JSON drops the ".0" of 74.0, so whether it was rounded
// on purpose cannot be told.
export function compare(actual: number, claimed: number): "pass" | "fail" | "unknown" {
  const decimals = (String(claimed).split(".")[1] ?? "").length;
  const off = Math.abs(actual - claimed);
  if (off <= 1e-9 * Math.max(1, Math.abs(claimed))) return "pass";
  return off > 0.5 * 10 ** -decimals * 1.0001 ? "fail" : decimals ? "pass" : "unknown";
}

const numbersIn = (s: string) => [...s.replace(/(\d),(?=\d{3}(\D|$))/g, "$1").matchAll(/(?<![\w.])-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

export function runCheck(spec: CheckSpec, answer: string): { ok: boolean; detail: string } {
  switch (spec.type) {
    case "contains":
      return { ok: norm(answer).includes(norm(spec.value)), detail: `must contain "${spec.value.slice(0, 80)}"` };
    case "not_contains":
      return { ok: !norm(answer).includes(norm(spec.value)), detail: `must not contain "${spec.value.slice(0, 80)}"` };
    case "equals":
      return { ok: norm(answer).replace(/[.!]+$/, "") === norm(spec.value).replace(/[.!]+$/, ""), detail: `must equal "${spec.value.slice(0, 80)}"` };
    // The last number is where an answer states its result; a figure mentioned on the way does not count.
    case "number": {
      const last = numbersIn(answer).at(-1);
      return { ok: last !== undefined && Math.abs(last - spec.value) <= (spec.tolerance ?? 1e-9 * Math.max(1, Math.abs(spec.value))), detail: `the last number must be ${spec.value}${spec.tolerance ? ` ± ${spec.tolerance}` : ""}; found ${last ?? "none"}` };
    }
    case "max_words":
      return { ok: words(answer) <= spec.value, detail: `at most ${spec.value} words; has ${words(answer)}` };
    case "min_words":
      return { ok: words(answer) >= spec.value, detail: `at least ${spec.value} words; has ${words(answer)}` };
    case "json":
      try {
        JSON.parse(answer.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""));
        return { ok: true, detail: "is valid JSON" };
      } catch {
        return { ok: false, detail: "must be valid JSON" };
      }
  }
}

// A calculation the model says its answer rests on. A wrong one contradicts the candidate; a right one proves only that arithmetic.
export type Calc = { expr: string; equals: number };

export function verifyCandidate(answer: string, hash: string, criteria: Criterion[], calcs: Calc[]): CheckResult[] {
  const out: CheckResult[] = criteria.map((c) => {
    if (!c.check) return { criterionId: c.id, result: "unknown", by: "deterministic", detail: "no deterministic check exists for this requirement", candidateHash: hash };
    const r = runCheck(c.check, answer);
    return { criterionId: c.id, result: r.ok ? "pass" : "fail", by: "deterministic", detail: r.detail, candidateHash: hash };
  });
  for (const [i, c] of calcs.slice(0, 20).entries()) {
    const v = evaluate(c.expr);
    if (v === undefined) continue;
    const result = compare(v, c.equals);
    out.push({ criterionId: `calc${i + 1}`, result, by: "deterministic", detail: result === "pass" ? `${c.expr} = ${c.equals}` : `${c.expr} is ${Number(v.toPrecision(12))}, not ${c.equals}`, candidateHash: hash });
  }
  return out;
}

// Checks that say something about the result itself. Length, valid JSON or an absent word are about its form.
const ABOUT_CONTENT: readonly string[] = ["contains", "equals", "number"];
// Verified: every hard requirement passed a deterministic check on this exact text, and at least one of them is about its content.
export const isVerified = (criteria: Criterion[], checks: readonly CheckResult[], hash: string): boolean => {
  const mine = checks.filter((c) => c.candidateHash === hash && c.by === "deterministic");
  const hard = criteria.filter((c) => c.hard);
  return hard.some((h) => h.check && ABOUT_CONTENT.includes(h.check.type)) && !hardFailures(criteria, checks, hash).length && hard.every((h) => mine.some((c) => c.criterionId === h.id && c.result === "pass"));
};
// Tried and wrong: a hard requirement or a stated calculation failed.
export const hardFailures = (criteria: Criterion[], checks: readonly CheckResult[], hash: string): CheckResult[] =>
  checks.filter((c) => c.candidateHash === hash && c.by === "deterministic" && c.result === "fail" && (criteria.find((k) => k.id === c.criterionId)?.hard ?? true));
