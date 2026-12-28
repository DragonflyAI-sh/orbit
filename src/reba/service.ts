import type { ChatTool } from "../agent.ts";
import type { Item, ModelPort } from "../model.ts";
import { primaryModelName } from "../model.ts";
import { redact } from "../ops/protocol.ts";
import type { Port, PortStatus } from "../ports.ts";
import type { Effort } from "../reasoning-effort.ts";
import type { Store } from "../store.ts";
import { dataBlock } from "../thread-context.ts";
import { rebaBudget } from "./budget.ts";
import { effective, LIST_PRICES, refOf, SETTING_MODES } from "./config.ts";
import type { Overrides, Price, RebaConfig, RoleModels } from "./config.ts";
import { benchmark, DEV_SET } from "./bench.ts";
import type { BenchReport, ConfigId } from "./bench.ts";
import { solve } from "./engine.ts";
import { PROMPT_VERSION } from "./prompts.ts";
import { route } from "./router.ts";
import type { CheckSpec, Criterion, EvidenceInput, ModelRef, Problem, RouteDecision, RunResult } from "./types.ts";

// RE/BA inside ORBIT: one plan per owner turn, the tools ORBIT uses to reason, tune and measure it, and what /status says about it.
// Nothing here can fail a chat turn: any problem means the reply is written without RE/BA, and the reply's record says so.

export const REBA_TOOL_NAMES = ["reba_solve", "reba_settings", "reba_benchmark"] as const;
const RUNS_KEPT = 200;
const FAILS_MAX = 3;
const COOLDOWN_MS = 10 * 60_000;
const SOLVES_PER_TURN = 2;
const CONTEXT_CHARS = 24_000;

// What a reply stores about its reasoning (ThreadMessage.reasoning): settings and outcomes, never drafts or answers.
export type ReasoningRecord = {
  mode: RouteDecision["mode"];
  effort: Effort;
  by: RouteDecision["by"];
  reason: string;
  runs: { status: RunResult["status"]; models: string[]; calls: number; ms: number }[];
  problem?: string;
};
// One finished run, for reba_settings and tuning: numbers and kinds only.
export type RunLog = { at: string; trigger: "turn" | "tool"; status: RunResult["status"]; stop: string; difficulty: string; inference: string; decision: string; prompts: string; calls: number; tokens: number; costUsd: number | null; ms: number; repairs: number; branches: number; interruptions: number; schemaFailures: number };
export type BenchState = { running?: { startedAt: string; configs: string[]; done: number; total: number }; last?: BenchReport & { at: string }; error?: string };

export type TurnPlan = {
  effort?: Effort;
  // Added to the turn's reference material: RE/BA's result, when it ran before the reply.
  note?: string;
  tools: ChatTool[];
  // Tool results of this turn, as they arrive: real evidence for a later reba_solve, taken from ORBIT's records and not retyped by a model.
  observe(call: { name: string; output: string; ok: boolean }): void;
  record(): ReasoningRecord;
};
export type TurnInput = { text: string; items: Item[]; notes?: string; hasTools: boolean; hasImages: boolean; paid: boolean; interactive: boolean; signal?: AbortSignal };
export type RebaDeps = {
  model: ModelPort;
  config: RebaConfig;
  settings: Store<Overrides>;
  runs: Store<RunLog[]>;
  bench: Store<BenchState>;
  openrouter?: { model: string; price: Price };
  now?: () => Date;
  log?: (line: Record<string, unknown>) => void;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[cut: ${s.length - n} more characters]` : s);
const oneLine = (s: string, n = 200) => redact(s).replace(/\s+/g, " ").trim().slice(0, n);
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

export function rebaService(d: RebaDeps) {
  const cfg = d.config;
  const now = d.now ?? (() => new Date());
  const log = d.log ?? ((line) => console.log(JSON.stringify(line)));
  const mainModel = () => primaryModelName(d.model.status().impl);
  const price = (m: ModelRef): Price | undefined => (m.route === "openrouter" ? d.openrouter?.price : Object.hasOwn(LIST_PRICES, m.model) ? LIST_PRICES[m.model] : undefined);
  const models = (): RoleModels => {
    const e = effective(cfg, d.settings);
    return { inference: refOf(e.inference, mainModel(), d.openrouter?.model), decision: refOf(e.decision, mainModel(), d.openrouter?.model) };
  };

  // A model that keeps failing is left alone for a while, so an outage costs a few failed calls and not one per message.
  const health = new Map<string, { fails: number; until: number; why: string }>();
  const key = (m: ModelRef) => `${m.route}/${m.model}`;
  const failed = (m: ModelRef, err: unknown) => {
    const h = health.get(key(m)) ?? { fails: 0, until: 0, why: "" };
    h.fails++;
    h.why = oneLine(err instanceof Error ? err.message : String(err));
    // A limit says when it ends; anything else gets a few tries first.
    const e = err as { kind?: unknown; resetsAt?: unknown };
    if (e?.kind === "usage_limit" || e?.kind === "rate_limit") h.until = (typeof e.resetsAt === "string" && Date.parse(e.resetsAt)) || now().getTime() + 60_000;
    else if (h.fails >= FAILS_MAX) h.until = now().getTime() + COOLDOWN_MS;
    health.set(key(m), h);
  };
  const resting = (m: ModelRef) => {
    const h = health.get(key(m));
    return h && h.until > now().getTime() ? h : undefined;
  };
  const complete: NonNullable<ModelPort["complete"]> = async (req) => {
    const m = { spec: "", route: req.route, model: req.model };
    try {
      const r = await d.model.complete!(req);
      health.delete(key(m));
      return r;
    } catch (err) {
      // Ended by ORBIT's own clock or a cancellation: not the model's failure (the router reports a decision model that is too slow).
      if (!req.signal?.aborted) failed(m, err);
      throw err;
    }
  };
  let lastRun: { at: string; status: string } | undefined;

  // Why RE/BA cannot run now, or undefined.
  const unavailable = (paid: boolean): string | undefined => {
    if (!cfg.enabled) return "RE/BA is off (ORBIT_REBA=off)";
    if (!d.model.complete || d.model.status().state === "mock") return "the connected model cannot run RE/BA";
    const m = models();
    for (const r of [m.inference, m.decision]) {
      if (r.route === "openrouter" && !paid) return "its model is paid and this turn may not spend";
      if (r.route === "openrouter" && !d.openrouter) return "its model is the OpenRouter route, which is not configured";
      const h = resting(r);
      if (h) return `${r.model} failed (${h.why}); it is tried again after ${new Date(h.until).toISOString()}`;
    }
    return undefined;
  };

  const save = (r: RunResult, trigger: RunLog["trigger"], p: Problem) => {
    const line: RunLog = { at: now().toISOString(), trigger, status: r.status, stop: r.stopReason.slice(0, 120), difficulty: p.difficulty, inference: r.models.inference, decision: r.models.decision, prompts: PROMPT_VERSION, calls: r.usage.calls, tokens: r.usage.inputTokens + r.usage.outputTokens, costUsd: r.usage.costUsd, ms: r.elapsedMs, repairs: r.stats.repairs, branches: r.stats.branches, interruptions: r.stats.interruptions, schemaFailures: r.stats.schemaFailures };
    lastRun = { at: line.at, status: line.status };
    log({ event: "reba_run", runId: r.runId, ...line });
    try {
      d.runs.write([...d.runs.read(), line].slice(-RUNS_KEPT));
    } catch {
      // The log line above still records it.
    }
  };

  const describe = (r: RunResult): string => {
    const open = r.issues.some((i) => i.severity !== "minor");
    const says: Record<RunResult["status"], string> = {
      verified: "VERIFIED: every hard requirement passed a deterministic check on exactly this text. Changing it undoes that.",
      provisional: `PROVISIONAL: ${!r.reviewed ? "it was not reviewed" : open ? "a review found problems that are NOT resolved (listed below); do not present it as settled" : "a second model pass looked for errors and found nothing material"}. No program could prove it. Check it against what you know before relying on it.`,
      failed: "FAILED: the best attempt still breaks a check. Do not present it as correct.",
      exhausted: "UNFINISHED: a limit ended the run before this was reviewed. Treat it as a draft.",
      cancelled: "CANCELLED.",
      error: "RE/BA could not produce a candidate. Work the problem out yourself.",
    };
    const checks = r.checks.filter((c) => c.result !== "unknown").map((c) => `- ${c.result}: ${c.detail}`);
    return [says[r.status], r.answer !== undefined ? `Candidate answer:\n${clip(r.answer, 12_000)}` : "", checks.length ? `Checked by program:\n${checks.slice(0, 12).join("\n")}` : "", r.issues.length ? `Still open:\n${r.issues.slice(0, 8).map((i) => `- ${i.severity}: ${i.text}`).join("\n")}` : "", r.agreement === true ? "A second, independent attempt reached the same conclusion." : ""].filter(Boolean).join("\n\n");
  };

  async function plan(t: TurnInput): Promise<TurnPlan> {
    const budget = rebaBudget(cfg.limits, () => now().getTime());
    const evidence: EvidenceInput[] = [];
    const runs: ReasoningRecord["runs"] = [];
    let problemNote = unavailable(t.paid);
    const recent = t.items
      .slice(0, -1)
      .flatMap((i) => ("role" in i ? [`${i.role}: ${i.content}`] : []))
      .slice(-6)
      .map((s) => clip(s, 1_500))
      .join("\n");
    const roles = models();
    let decision: RouteDecision;
    if (!cfg.enabled) return { tools: [], observe: () => {}, record: () => ({ mode: "native", effort: "medium", by: "setting", reason: "RE/BA is off", runs: [] }) };
    decision = await route(
      { text: t.text, recent: recent.slice(-3_000), hasTools: t.hasTools, hasImages: t.hasImages, setting: effective(cfg, d.settings).mode, rebaReady: !problemNote },
      { complete, model: roles.decision, price: price(roles.decision), budget, signal: t.signal, onFailure: (e) => failed(roles.decision, e) },
    );

    const runOn = async (problem: Problem, m: RoleModels, trigger: RunLog["trigger"], signal?: AbortSignal): Promise<RunResult> => {
      budget.restartClock();
      const r = await solve({ problem, models: m, complete, budget, limits: cfg.limits, price, signal, now: () => now().getTime() });
      if (r.status === "error") problemNote = oneLine(r.stopReason);
      runs.push({ status: r.status, models: [...new Set([r.models.inference, r.models.decision])], calls: r.usage.calls, ms: r.elapsedMs });
      save(r, trigger, problem);
      return r;
    };
    const difficulty = decision.difficulty === "hard" ? "hard" : "moderate";
    const base: EvidenceInput[] = [...(recent ? [{ source: "conversation" as const, ref: "recent messages", text: clip(recent, 6_000) }] : []), ...(t.notes ? [{ source: "notes" as const, ref: "reference material", text: clip(t.notes, 10_000) }] : [])];

    let note: string | undefined;
    if ((decision.mode === "reba" || decision.mode === "both") && decision.when === "now") {
      const r = await runOn({ objective: t.text, context: base, criteria: [], difficulty }, roles, "turn", t.signal);
      // Only a run that has an answer is worth showing; one that is wrong or was never reviewed leaves the thinking to the chat model.
      if (r.answer !== undefined && r.status !== "error" && r.status !== "cancelled") note = dataBlock("reba", `RE/BA, ORBIT's own reasoning engine, worked on Rai's latest message before this reply. Use what is right in it, in your own words, and correct what is not.\n\n${describe(r)}`);
      if (decision.mode === "reba" && (!note || r.status === "failed" || r.status === "exhausted")) {
        decision = { ...decision, mode: note ? "both" : "native", effort: difficulty === "hard" ? "high" : "medium", reason: `${decision.reason}; RE/BA ended ${r.status}, so the model reasons itself`.slice(0, 200) };
        problemNote ??= oneLine(r.stopReason);
      }
    }

    let solves = 0;
    const tools: ChatTool[] = !t.interactive ? [] : [...(unavailable(t.paid) ? [] : [solveTool()]), settingsTool(), benchTool()];
    function solveTool(): ChatTool {
      return {
        name: "reba_solve",
        readOnly: true,
        deadlineMs: cfg.limits.maxWallMs + 20_000,
        maxOutputChars: 16_000,
        description: `Work a hard problem through RE/BA, ORBIT's own reasoning engine: it proposes answers on ${roles.inference.model}, challenges and repairs them, recomputes the arithmetic, and says how far the result is proven. Use it for calculations, logic, constraints, diagnosis, or a comparison to settle; not for lookups, writing or chat.${decision.when === "after_evidence" ? " ORBIT judged that THIS message needs it: first gather the facts with your other tools, then call this once before you answer." : ""} It sees the results of the tools you already called in this reply, plus what you put in the problem; it cannot call tools itself. State requirements separately, with a check where one applies: only checked requirements can make a result verified. At most ${SOLVES_PER_TURN} calls per reply.`,
        parameters: obj(
          {
            problem: { type: "string", description: "The whole problem, usable on its own, with every fact it needs that is not in this reply's tool results." },
            requirements: {
              type: "array",
              maxItems: 12,
              description: "What the answer must satisfy.",
              items: obj({ text: { type: "string" }, check: { type: "string", enum: ["none", "contains", "not_contains", "number", "max_words", "min_words", "json"], description: "A program checks this on the answer. Never put your own guess of the result here." }, value: { type: "string", description: "The check's text or number" } }, ["text"]),
            },
            inference_model: { type: "string", enum: cfg.pool, description: "Only when the default is not strong enough for this problem. main is ORBIT's own chat model (dearer)." },
          },
          ["problem"],
        ),
        run: async (a, ctx) => {
          const objective = typeof a.problem === "string" ? a.problem.trim() : "";
          if (!objective) throw new Error("Needs {problem: string}.");
          const why = unavailable(t.paid);
          if (why) throw new Error(`RE/BA cannot run now: ${why}. Work it out yourself.`);
          if (++solves > SOLVES_PER_TURN) throw new Error(`At most ${SOLVES_PER_TURN} RE/BA runs per reply. Answer with what you have.`);
          const pick = typeof a.inference_model === "string" && a.inference_model ? a.inference_model : undefined;
          if (pick && !cfg.pool.includes(pick)) throw new Error(`Allowed models: ${cfg.pool.join(", ")}.`);
          if (pick === "openrouter" && (!t.paid || !d.openrouter)) throw new Error("The OpenRouter route may not be used in this reply.");
          const m = pick ? { ...roles, inference: refOf(pick, mainModel(), d.openrouter?.model) } : roles;
          const signal = ctx?.signal && t.signal ? AbortSignal.any([ctx.signal, t.signal]) : (ctx?.signal ?? t.signal);
          const r = await runOn({ objective: clip(objective, 16_000), context: evidence.slice(-8), criteria: criteriaOf(a.requirements), difficulty: "hard" }, m, "tool", signal);
          if (r.status === "error" || r.status === "cancelled") throw new Error(`RE/BA did not finish (${r.stopReason}). Work it out yourself.`);
          return { value: { status: r.status, result: describe(r), models: r.models, calls: r.usage.calls, seconds: Math.round(r.elapsedMs / 100) / 10 }, provenance: "live", source: `reba/${r.models.inference}` };
        },
      };
    }

    return {
      effort: decision.effort,
      ...(note ? { note } : {}),
      tools,
      observe: (c) => {
        if (!c.ok || (REBA_TOOL_NAMES as readonly string[]).includes(c.name)) return;
        evidence.push({ source: "tool", ref: c.name, text: clip(c.output, CONTEXT_CHARS / 4) });
      },
      record: () => ({ mode: decision.mode, effort: decision.effort, by: decision.by, reason: oneLine(decision.reason), runs, ...(problemNote ? { problem: oneLine(problemNote) } : {}) }),
    };
  }

  const summary = () => {
    const all = d.runs.read();
    const by = new Map<string, { runs: number; verified: number; failed: number; calls: number; ms: number; schemaFailures: number }>();
    for (const r of all) {
      const k = `${r.inference} + ${r.decision} (${r.prompts})`;
      const x = by.get(k) ?? { runs: 0, verified: 0, failed: 0, calls: 0, ms: 0, schemaFailures: 0 };
      by.set(k, { runs: x.runs + 1, verified: x.verified + Number(r.status === "verified"), failed: x.failed + Number(r.status === "failed" || r.status === "error" || r.status === "exhausted"), calls: x.calls + r.calls, ms: x.ms + r.ms, schemaFailures: x.schemaFailures + r.schemaFailures });
    }
    return { kept: all.length, perConfiguration: Object.fromEntries([...by].map(([k, x]) => [k, { runs: x.runs, verified: x.verified, failedOrUnfinished: x.failed, meanCalls: Math.round((x.calls / x.runs) * 10) / 10, meanSeconds: Math.round(x.ms / x.runs / 100) / 10, schemaFailures: x.schemaFailures }])), latest: all.slice(-5) };
  };
  const view = () => {
    const e = effective(cfg, d.settings);
    const m = models();
    return { enabled: cfg.enabled, mode: e.mode, inferenceModel: { set: e.inference, runsOn: m.inference.model }, decisionModel: { set: e.decision, runsOn: m.decision.model }, changedFromDefault: e.overridden, defaults: { mode: cfg.mode, inference: cfg.inference, decision: cfg.decision }, allowedModels: cfg.pool, limitsPerReply: { calls: cfg.limits.maxCalls, seconds: cfg.limits.maxWallMs / 1000, tokens: cfg.limits.maxTokens, usdAtListPrices: cfg.limits.maxCostUsd }, prompts: PROMPT_VERSION, unavailable: unavailable(true) ?? null, configProblems: cfg.problems };
  };

  const settingsTool = (): ChatTool => ({
    name: "reba_settings",
    description: `Read or change how ORBIT reasons (RE/BA and the model's own reasoning). With no arguments: the current settings, the models allowed, and how past runs did. To change: mode (auto lets ORBIT decide per message; native, reba or both force one), inference_model (does the reasoning) and decision_model (routes messages and challenges answers). "default" returns a setting to the operator's default. Changes apply from the next message. Cheap models are the default on purpose: move to a dearer one only when Rai asks, or when reba_benchmark shows it earns its cost, and tell him what you changed.`,
    parameters: obj({ mode: { type: "string", enum: [...SETTING_MODES, "default"] }, inference_model: { type: "string", enum: [...cfg.pool, "default"] }, decision_model: { type: "string", enum: [...cfg.pool, "default"] } }, []),
    run: async (a) => {
      const next: Overrides = { ...d.settings.read() };
      let changed = false;
      for (const [arg, field, allowed] of [["mode", "mode", SETTING_MODES], ["inference_model", "inference", cfg.pool], ["decision_model", "decision", cfg.pool]] as const) {
        const v = a[arg];
        if (v === undefined || v === null || v === "") continue;
        if (v !== "default" && !(allowed as readonly unknown[]).includes(v)) throw new Error(`${arg} must be one of ${allowed.join(", ")} or default.`);
        if (v === "default") delete next[field];
        else (next as Record<string, unknown>)[field] = v;
        changed = true;
      }
      if (changed) {
        if (!cfg.enabled) throw new Error("RE/BA is off by the operator (ORBIT_REBA=off), which chat cannot change.");
        d.settings.write({ ...next, by: "orbit", at: now().toISOString() });
        health.clear();
        log({ event: "reba_settings", at: now().toISOString(), ...next });
      }
      return { value: { changed, settings: view(), runs: summary() }, provenance: "live", source: "reba/settings" };
    },
  });

  // A failed write (a full disk) loses the progress line, never the process: these run outside any turn.
  const keep = (b: BenchState) => {
    try {
      d.bench.write(b);
    } catch (err) {
      log({ event: "reba_benchmark_not_saved", error: oneLine(err instanceof Error ? err.message : String(err)) });
    }
  };
  let running = false;
  const benchTool = (): ChatTool => ({
    name: "reba_benchmark",
    description: `Measure RE/BA on ${DEV_SET.length} small problems with known answers, on the live models. action "start" runs it in the background (a few minutes, up to a few hundred model calls on the current plan, so only when Rai asks); action "report" gives progress or the last result: solved, cost and time per configuration, compared problem by problem. It is a small development set: it shows large differences and regressions, not fine ones. To improve RE/BA's code, launch a job on the platform repository with the report in the brief (docs/reba.md, "Improving RE/BA").`,
    parameters: obj({ action: { type: "string", enum: ["start", "report"] }, configurations: { type: "array", items: { type: "string", enum: ["cheap", "prompted", "main", "native", "reba", "reba+main", "both"] }, description: "Default: cheap, prompted, native, reba." } }, ["action"]),
    run: async (a) => {
      const st = d.bench.read();
      if (a.action === "report") return { value: running ? { running: st.running } : { running: false, last: st.last ?? null, error: st.error ?? null }, provenance: "live", source: "reba/benchmark" };
      if (a.action !== "start") throw new Error('Needs {action: "start" | "report"}.');
      if (running) throw new Error("A benchmark is already running. Ask for the report.");
      const why = unavailable(false);
      if (why) throw new Error(`The benchmark cannot run now: ${why}.`);
      const all: ConfigId[] = ["cheap", "prompted", "main", "native", "reba", "reba+main", "both"];
      const configs = Array.isArray(a.configurations) && a.configurations.length ? all.filter((c) => (a.configurations as unknown[]).includes(c)) : (["cheap", "prompted", "native", "reba"] as ConfigId[]);
      if (!configs.length) throw new Error(`configurations: ${all.join(", ")}.`);
      running = true;
      const startedAt = now().toISOString();
      const total = configs.length * DEV_SET.length;
      keep({ ...st, error: undefined, running: { startedAt, configs, done: 0, total } });
      void benchmark({ complete, cases: DEV_SET, configs, models: models(), main: refOf("main", mainModel()), limits: cfg.limits, price, onProgress: (done) => keep({ ...st, error: undefined, running: { startedAt, configs, done, total } }) })
        .then((r) => keep({ last: { ...r, at: now().toISOString() } }))
        .catch((e) => keep({ last: st.last, error: oneLine(e instanceof Error ? e.message : String(e)) }))
        .finally(() => (running = false));
      return { value: { started: true, configurations: configs, problems: DEV_SET.length, note: "Running in the background. Ask for the report in a few minutes. A restart of ORBIT stops it." }, provenance: "live", source: "reba/benchmark" };
    },
  });

  const status = (): PortStatus => {
    const at = now().toISOString();
    const m = models();
    const why = unavailable(true);
    const what = `Inference on ${m.inference.model}, decisions on ${m.decision.model}, mode ${effective(cfg, d.settings).mode}.`;
    const bad = cfg.problems.length ? ` Configuration: ${cfg.problems.join("; ")}.` : "";
    return { port: "reasoning", impl: `reba/${PROMPT_VERSION}`, state: why || bad ? "degraded" : "live", detail: `${why ? `RE/BA is not running: ${why}. Replies use the model's own reasoning. ` : ""}${what}${lastRun ? ` Last run ${lastRun.at}: ${lastRun.status}.` : " No run yet since ORBIT started."}${bad}`, verifiedAt: at };
  };
  // /status only shows the port when RE/BA is on and a real model is connected: a mock instance has nothing to report.
  const port: Port = { name: "reasoning", status, call: () => ({ value: null, provenance: "live", source: "reba" }) };
  return { plan, view, status, port, enabled: cfg.enabled };
}
export type Reba = ReturnType<typeof rebaService>;

// Requirements from a tool call: anything that does not make a sound check stays a requirement with no check, so it can never pass by itself.
export function criteriaOf(raw: unknown): Criterion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => typeof r?.text === "string" && r.text.trim())
    .slice(0, 12)
    .map((r, i): Criterion => {
      const value = typeof r.value === "string" ? r.value.trim() : typeof r.value === "number" ? String(r.value) : "";
      const n = Number(value.replace(/,/g, ""));
      const check: CheckSpec | undefined =
        r.check === "json" ? { type: "json" } : !value ? undefined : r.check === "contains" || r.check === "not_contains" ? { type: r.check, value } : (r.check === "number" || r.check === "max_words" || r.check === "min_words") && Number.isFinite(n) ? { type: r.check, value: n } : undefined;
      return { id: `r${i + 1}`, description: r.text.trim().slice(0, 500), hard: true, ...(check ? { check } : {}) };
    });
}
