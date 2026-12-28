import type { TokenUsage } from "../model.ts";
import type { Price } from "./config.ts";
import type { RunLimits, UsageTotals } from "./types.ts";

// One budget for everything RE/BA does in one chat turn: the routing call, the run before the reply and any reba_solve call. Each call
// reserves its worst case before it is sent and is settled with what it really used; reserve() is synchronous, so parallel calls can
// never pass the limits together. An unknown price is never treated as free: calls, tokens and time still bound the run.

// Characters per token, on the low side so an estimate errs high.
export const estimateTokens = (chars: number): number => Math.ceil(chars / 3);
export type Reservation = { id: number; tokens: number; cost: number };

export function rebaBudget(limits: RunLimits, now: () => number = Date.now) {
  let startedAt = now();
  let seq = 0;
  const open = new Map<number, Reservation>();
  const used = { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, unpriced: false, estimated: false };
  const held = () => [...open.values()].reduce((a, r) => ({ tokens: a.tokens + r.tokens, cost: a.cost + r.cost }), { tokens: 0, cost: 0 });
  const usd = (p: Price | undefined, input: number, output: number, cached = 0) => (p ? ((input - cached) * p.in + cached * p.cached + output * p.out) / 1e6 : 0);
  return {
    // A chat turn can spend minutes in tools between runs, so the clock restarts at each run while calls, tokens and cost add up.
    restartClock: () => void (startedAt = now()),
    remainingMs: () => Math.max(0, startedAt + limits.maxWallMs - now()),
    callsLeft: () => Math.max(0, limits.maxCalls - used.calls - open.size),
    // Why a call may not be sent, or the reservation for it.
    reserve(promptChars: number, maxOutputTokens: number, price: Price | undefined): Reservation | { refused: "calls" | "time" | "tokens" | "cost" } {
      if (used.calls + open.size >= limits.maxCalls) return { refused: "calls" };
      if (startedAt + limits.maxWallMs - now() <= 0) return { refused: "time" };
      const input = estimateTokens(promptChars);
      const h = held();
      const r = { id: ++seq, tokens: input + maxOutputTokens, cost: usd(price, input, maxOutputTokens) };
      if (used.inputTokens + used.outputTokens + h.tokens + r.tokens > limits.maxTokens) return { refused: "tokens" };
      if (used.cost + h.cost + r.cost > limits.maxCostUsd) return { refused: "cost" };
      open.set(r.id, r);
      return r;
    },
    // `usage` missing (an early stop, a failure after sending): charged from the text sizes, or the whole reservation when unknown.
    settle(r: Reservation, o: { usage?: TokenUsage; costUsd?: number; price?: Price; promptChars: number; outputChars?: number }): void {
      if (!open.delete(r.id)) return;
      const input = o.usage?.inputTokens ?? estimateTokens(o.promptChars);
      const output = o.usage?.outputTokens ?? (o.outputChars === undefined ? r.tokens - estimateTokens(o.promptChars) : estimateTokens(o.outputChars));
      used.calls++;
      used.inputTokens += input;
      used.outputTokens += output;
      used.cost += o.costUsd ?? usd(o.price, input, output, o.usage?.cachedInputTokens ?? 0);
      if (o.costUsd === undefined && !o.price) used.unpriced = true;
      if (!o.usage) used.estimated = true;
    },
    // Never sent: nothing was used.
    release: (r: Reservation) => void open.delete(r.id),
    totals: (): UsageTotals => ({ calls: used.calls, inputTokens: used.inputTokens, outputTokens: used.outputTokens, costUsd: used.unpriced ? null : Math.round(used.cost * 1e6) / 1e6, estimated: used.estimated }),
  };
}
export type RebaBudget = ReturnType<typeof rebaBudget>;
