import type { Completion, CompleteRequest } from "../model.ts";
import { hiddenTokens } from "../reasoning-effort.ts";
import type { RebaBudget } from "./budget.ts";
import type { Price } from "./config.ts";
import { promptFor, systemFor } from "./prompts.ts";
import type { PromptInput } from "./prompts.ts";
import type { ModelRef, Operation, Problem } from "./types.ts";

// Runs one operation: reserve, stream, watch, checkpoint, and continue at most once. Never decides what is true or what comes next.

export type Complete = (req: CompleteRequest) => Promise<Completion>;
export type Refused = "calls" | "time" | "tokens" | "cost";
export class LimitReached extends Error {
  readonly limit: Refused;
  constructor(limit: Refused) {
    super(`the run's ${limit} limit was reached`);
    this.limit = limit;
  }
}

// The cheap monitor on a stream: the same passage coming back again and again. Looks at the tail only, every 200 characters or so.
export function loopMonitor(): (text: string) => string | undefined {
  let checked = 0;
  return (text) => {
    if (text.length < 600 || text.length - checked < 200) return undefined;
    checked = text.length;
    const probe = text.slice(-80);
    // Blank or one-character filler (table rules, code indentation) is not a loop by itself.
    if (new Set(probe.replace(/\s/g, "")).size < 6) return undefined;
    let seen = 0;
    for (let at = text.lastIndexOf(probe); at >= 0 && at > text.length - 6000; at = at ? text.lastIndexOf(probe, at - 1) : -1) seen++;
    return seen >= 4 ? "loop" : undefined;
  };
}

// The last place the text can be cut without leaving half a thought: after a paragraph, else a line, else a sentence. For a loop, before
// the repeated passage came round the second time.
export function checkpoint(text: string, loop: boolean): string {
  let t = text;
  if (loop) {
    const probe = text.slice(-80);
    const first = text.indexOf(probe);
    t = text.slice(0, first + probe.length);
  }
  const cut = Math.max(t.lastIndexOf("\n\n"), t.lastIndexOf("\n"), t.lastIndexOf(". ") + 1);
  return cut > t.length / 2 ? t.slice(0, cut) : t;
}

export type ExecutorDeps = {
  complete: Complete;
  budget: RebaBudget;
  price: (m: ModelRef) => Price | undefined;
  modelFor: (op: Operation) => ModelRef;
  maxOutputTokens: number;
  signal?: AbortSignal;
  emit: (type: string, data?: Record<string, string | number | boolean | undefined>) => void;
};

export function executor(d: ExecutorDeps) {
  const once = async (op: Operation, system: string, prompt: string, visible: number): Promise<Completion> => {
    d.signal?.throwIfAborted();
    const model = d.modelFor(op);
    const maxOut = visible + (model.route === "account" ? hiddenTokens(model.model) : 0);
    const price = d.price(model);
    const chars = system.length + prompt.length;
    const r = d.budget.reserve(chars, maxOut, price);
    if ("refused" in r) throw new LimitReached(r.refused);
    // The run's remaining time bounds this call too.
    const clock = new AbortController();
    const timer = setTimeout(() => clock.abort(), Math.max(1, d.budget.remainingMs()));
    const signal = d.signal ? AbortSignal.any([d.signal, clock.signal]) : clock.signal;
    const loop = loopMonitor();
    // A route without its own output limit is held to it here (characters, on the generous side).
    const onText = (t: string) => loop(t) ?? (t.length > maxOut * 6 ? "length" : undefined);
    d.emit("model_started", { op, model: model.model, route: model.route });
    const t0 = Date.now();
    let sofar = 0;
    try {
      const done = await d.complete({ route: model.route, model: model.model, system, prompt, effort: "none", maxOutputTokens: maxOut, signal, onText: (t) => ((sofar = t.length), onText(t)) });
      d.budget.settle(r, { usage: done.usage, costUsd: done.costUsd, price, promptChars: chars, outputChars: done.text.length });
      d.emit("model_finished", { op, model: model.model, finish: done.finish, ms: Date.now() - t0, ...(done.stopReason ? { stopped: done.stopReason } : {}), inputTokens: done.usage?.inputTokens, outputTokens: done.usage?.outputTokens });
      return done;
    } catch (err) {
      // It may have been processed before it failed, so it is charged: the input, and what had arrived.
      d.budget.settle(r, { price, promptChars: chars, outputChars: sofar });
      d.emit("model_failed", { op, model: model.model, ms: Date.now() - t0, error: err instanceof Error ? err.name : "error" });
      if (clock.signal.aborted && !d.signal?.aborted) throw new LimitReached("time");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    interruptions: 0,
    // The operation's text. A loop or an output limit keeps the text up to a checkpoint and asks once more from there: SEMANTIC
    // continuation (a new request that carries the accepted text), never claimed to be an exact resumption of the model's own state.
    async run(op: Operation, problem: Problem, input: PromptInput = {}): Promise<string> {
      const maxOut = op === "SOLVE" || op === "REFINE" ? d.maxOutputTokens : 1_500;
      const first = await once(op, systemFor(op), promptFor(op, problem, input), maxOut);
      if (first.finish === "stop" || (op !== "SOLVE" && op !== "REFINE")) return first.text;
      if (/<\/answer>/.test(first.text)) return first.text;
      const looping = first.stopReason === "loop";
      const kept = checkpoint(first.text, looping);
      this.interruptions++;
      d.emit("checkpoint_created", { op, mode: "semantic", keptChars: kept.length, droppedChars: first.text.length - kept.length, why: looping ? "loop" : "length" });
      const note = `${systemFor(op).slice(systemFor(op).indexOf("STEP:"))}\n\n${looping ? "The attempt was stopped because it repeated itself. Do not go on with that line of work: take a different direction or conclude." : "The attempt reached its length limit. Be brief: close the draft and give the answer."}`;
      const rest = await once("CONTINUE", systemFor("CONTINUE"), promptFor("CONTINUE", problem, { ...input, prefix: kept, note }), maxOut);
      // A model that starts over instead of continuing gives a complete text of its own.
      return /<answer>[\s\S]*<\/answer>/.test(rest.text) && !/<answer>/.test(kept) ? rest.text : kept + rest.text;
    },
  };
}
export type Executor = ReturnType<typeof executor>;
