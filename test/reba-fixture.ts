import type { Completion, CompleteRequest } from "../src/model.ts";
import { rebaBudget } from "../src/reba/budget.ts";
import { LIST_PRICES, rebaConfig } from "../src/reba/config.ts";
import type { RoleModels } from "../src/reba/config.ts";
import { solve } from "../src/reba/engine.ts";
import type { SolveOptions } from "../src/reba/engine.ts";
import type { Operation, Problem, RunEvent, RunLimits } from "../src/reba/types.ts";

// A scripted RE/BA model: every request is recorded with the operation it is for, and answered by the test. Offline.

export const stepOf = (system: string): Operation | "ROUTE" =>
  system.startsWith("You route") ? "ROUTE" : system.includes("STEP: propose") ? "PROPOSE" : system.includes("STEP: solve") ? "SOLVE" : system.includes("previous attempt at this step") ? "CONTINUE" : system.includes("STEP: try to prove") ? "CHALLENGE" : system.includes("STEP: repair") ? "REFINE" : "SYNTHESIZE";
export type Ask = CompleteRequest & { op: ReturnType<typeof stepOf> };
export type Answer = string | Partial<Completion> | Error;

export function fake(script: (a: Ask, n: number) => Answer | Promise<Answer>) {
  const asks: Ask[] = [];
  const complete = async (req: CompleteRequest): Promise<Completion> => {
    const a = { ...req, op: stepOf(req.system) };
    asks.push(a);
    const out = await script(a, asks.filter((x) => x.op === a.op).length);
    if (out instanceof Error) throw out;
    const text = typeof out === "string" ? out : (out.text ?? "");
    const stopReason = req.onText?.(text);
    return { model: req.model, finish: stopReason ? "stopped" : "stop", ...(stopReason ? { stopReason } : {}), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, reasoningTokens: 0 }, ...(typeof out === "string" ? {} : out), text };
  };
  return { complete, asks, ops: () => asks.map((a) => a.op) };
}
export const answer = (text: string, calcs: unknown[] = [], open = "") => `<draft>w</draft>\n<answer>${text}</answer>\n<calcs>${JSON.stringify(calcs)}</calcs>\n<open>${open}</open>`;
export const issues = (...xs: [string, string][]) => JSON.stringify({ issues: xs.map(([severity, issue]) => ({ severity, issue })) });

export const LIMITS: RunLimits = rebaConfig({}).limits;
export const MODELS: RoleModels = { inference: { spec: "a", route: "account", model: "gpt-6-luna" }, decision: { spec: "b", route: "account", model: "gpt-5.6-luna" } };
export async function runProblem(f: ReturnType<typeof fake>, p: Partial<Problem> = {}, o: Partial<SolveOptions> = {}) {
  const events: RunEvent[] = [];
  const limits = o.limits ?? LIMITS;
  const budget = o.budget ?? rebaBudget(limits);
  const result = await solve({ problem: { objective: "What is 6 x 7?", context: [], criteria: [], difficulty: "moderate", ...p }, models: MODELS, complete: f.complete, budget, limits, price: (m) => LIST_PRICES[m.model], onEvent: (e) => events.push(e), random: () => 0.9, ...o });
  return { result, events, budget };
}
