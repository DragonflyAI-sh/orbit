import { randomUUID } from "node:crypto";
import type { RebaBudget } from "./budget.ts";
import type { Price, RoleModels } from "./config.ts";
import { executor, LimitReached } from "./executor.ts";
import type { Complete } from "./executor.ts";
import { hashOf, reasoningGraph } from "./graph.ts";
import type { Branch } from "./graph.ts";
import { heuristicPolicy } from "./policy.ts";
import type { Action, BranchView, DecisionPolicy } from "./policy.ts";
import { PROMPT_VERSION, readIssues, readJson, readSolution } from "./prompts.ts";
import type { Issue, ModelRef, Problem, RunEvent, RunLimits, RunResult, RunStatus } from "./types.ts";
import { ROLE_OF } from "./types.ts";
import { hardFailures, isVerified, verifyCandidate } from "./verify.ts";

// The engine: one adaptive run over one problem. The loop asks the policy, checks what it asked for, runs it, records what came of it.
// It returns the strongest candidate exactly as it was checked, with an honest status; it never rewrites an answer at the end.

export type SolveOptions = {
  problem: Problem;
  models: RoleModels;
  complete: Complete;
  budget: RebaBudget;
  limits: RunLimits;
  price?: (m: ModelRef) => Price | undefined;
  policy?: DecisionPolicy;
  signal?: AbortSignal;
  onEvent?: (e: RunEvent) => void;
  random?: () => number;
  now?: () => number;
};

const material = (issues: Issue[] | undefined) => (issues ?? []).filter((i) => i.severity !== "minor");
const keyOf = (i: Issue) => i.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);

export async function solve(o: SolveOptions): Promise<RunResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const runId = randomUUID();
  let seq = 0;
  const emit = (type: string, data: Record<string, string | number | boolean | undefined> = {}) => {
    try {
      o.onEvent?.({ ...data, type, seq: ++seq, atMs: now() - t0 });
    } catch {
      // Telemetry never breaks a run.
    }
  };
  const { problem, limits, budget } = o;
  const policy = o.policy ?? heuristicPolicy;
  const graph = reasoningGraph();
  const shared = [...problem.criteria.map((c) => graph.add("constraint", "shared", c.description)), ...problem.context.map((e) => graph.add("evidence", "shared", e.text))].map((n) => n.id);
  const exec = executor({ complete: o.complete, budget, price: o.price ?? (() => undefined), modelFor: (op) => o.models[ROLE_OF[op]], maxOutputTokens: limits.maxOutputTokensPerCall, signal: o.signal, emit });
  const stuck = new Set<string>();
  const opens = new Map<string, string[]>();
  let untried: string[] = [];
  let proposed = false;
  let compared: { agree: boolean; winner?: string } | undefined;
  let schemaFailures = 0;
  let repairs = 0;
  let failures = 0;
  let lastError: unknown;
  let limit: string | undefined;
  let stopReason = "";
  emit("run_started", { runId, difficulty: problem.difficulty, prompts: PROMPT_VERSION, policy: `${policy.id}/${policy.version}`, inference: o.models.inference.model, decision: o.models.decision.model });

  // A moderate problem has one branch from the start; a hard one gets its branches from PROPOSE.
  if (problem.difficulty !== "hard" || budget.callsLeft() < 6) graph.fork();

  const checksOf = (b: Branch) => graph.checksOf(b);
  const viewOf = (b: Branch): BranchView => {
    const c = graph.candidateOf(b);
    const review = c && graph.reviewOf(c.hash);
    return { branch: b, hasCandidate: Boolean(c), hardFailures: c ? hardFailures(problem.criteria, checksOf(b), c.hash).length : 0, reviewed: Boolean(review), material: material(review).length, stuck: stuck.has(b.id) };
  };
  const verified = (b: Branch) => {
    const c = graph.candidateOf(b);
    return Boolean(c && isVerified(problem.criteria, checksOf(b), c.hash));
  };

  const take = (b: Branch, text: string) => {
    const s = readSolution(text);
    if (!s?.wellFormed) {
      schemaFailures++;
      emit("schema_failure", { branch: b.id, usable: Boolean(s) });
    }
    if (!s) {
      // Nothing usable came back. A branch that already has a candidate keeps it.
      if (graph.candidateOf(b)) stuck.add(b.id);
      else b.status = "deferred";
      return;
    }
    const before = graph.candidateOf(b);
    const same = before?.hash === hashOf(s.answer);
    const c = same ? before! : graph.candidate(b, s.answer, shared);
    opens.set(c.hash, s.open);
    // The free checks run at once, on exactly this text.
    const wasWrong = same && hardFailures(problem.criteria, checksOf(b), c.hash).length > 0;
    const results = verifyCandidate(s.answer, c.hash, problem.criteria, s.calcs);
    graph.setEvidence(b, c, results);
    const failed = hardFailures(problem.criteria, results, c.hash);
    if (failed.length) graph.contradict(c.id);
    // The same answer again is no progress, unless what was wrong was a calculation given with it, and that is now right.
    if (same && !(wasWrong && !failed.length)) stuck.add(b.id);
    emit("candidate_committed", { branch: b.id, hash: c.hash, unchanged: same, checksPassed: results.filter((r) => r.result === "pass").length, checksFailed: failed.length });
  };

  const run = async (a: Action): Promise<void> => {
    if (a.kind === "propose") {
      proposed = true;
      const list = readJson(await exec.run("PROPOSE", problem))?.approaches;
      const seen = new Set<string>();
      const methods: string[] = (Array.isArray(list) ? list : [])
        .filter((x) => typeof x?.method === "string" && x.method.trim())
        .map((x) => `${x.method.trim()}${typeof x.risk === "string" ? ` (watch for: ${x.risk.trim()})` : ""}`.slice(0, 600))
        .filter((m) => !seen.has(keyOf({ severity: "minor", text: m })) && seen.add(keyOf({ severity: "minor", text: m })))
        .slice(0, limits.maxBranches);
      if (!methods.length) schemaFailures++;
      if (graph.branches().length) untried = methods;
      else {
        // Two independent attempts first; the rest wait until they are needed. With no usable proposal, one plain attempt.
        for (const m of methods.length ? methods.slice(0, 2) : [undefined]) emit("branch_forked", { branch: graph.fork(m).id });
        untried = methods.slice(2);
      }
      return;
    }
    if (a.kind === "compare") {
      const [x, y] = [a.a, a.b].map((id) => graph.branches().find((b) => b.id === id)!);
      // Random order, so a preference for the first answer cannot decide it.
      const flip = (o.random ?? Math.random)() < 0.5;
      const [first, second] = flip ? [y!, x!] : [x!, y!];
      compared = { agree: false };
      const v = readJson(await exec.run("SYNTHESIZE", problem, { pair: [graph.candidateOf(first)!.content, graph.candidateOf(second)!.content] }));
      if (typeof v?.agree !== "boolean") {
        schemaFailures++;
        return;
      }
      compared = { agree: v.agree, ...(v.better === "A" ? { winner: first.id } : v.better === "B" ? { winner: second.id } : {}) };
      emit("compared", { agree: v.agree, winner: compared.winner });
      return;
    }
    const b = a.branch === "new" ? graph.fork(untried.shift()) : graph.branches().find((x) => x.id === a.branch)!;
    if (a.branch === "new") emit("branch_forked", { branch: b.id });
    if (a.kind === "solve") return take(b, await exec.run("SOLVE", problem, { approach: b.approach }));
    const c = graph.candidateOf(b)!;
    if (a.kind === "challenge") {
      const issues = readIssues(await exec.run("CHALLENGE", problem, { candidate: c.content }));
      if (!issues) schemaFailures++;
      // An unreadable review is not a clean one: it counts as done (so it is not asked for ever) and is reported as not reviewed.
      graph.review(c.hash, issues ?? []);
      if (!issues) unread.add(c.hash);
      const keys = material(issues).map(keyOf);
      // The same material problem again after a repair: repairing is not working.
      if (b.repairs && keys.some((k) => b.issueKeys.includes(k))) stuck.add(b.id);
      b.issueKeys = keys;
      emit("verification_completed", { branch: b.id, by: "model", material: keys.length, readable: Boolean(issues) });
      return;
    }
    b.repairs++;
    repairs++;
    take(b, await exec.run("REFINE", problem, { approach: b.approach, candidate: c.content, failed: hardFailures(problem.criteria, checksOf(b), c.hash), issues: material(graph.reviewOf(c.hash)) }));
  };
  const unread = new Set<string>();

  // Legal: names a real branch in a state the action applies to. Anything else a policy returns is dropped.
  const legal = (a: Action): boolean => {
    if (a.kind === "propose") return !proposed;
    if (a.kind === "compare") return !compared && a.a !== a.b && [a.a, a.b].every((id) => graph.branches().some((b) => b.id === id && graph.candidateOf(b)));
    if (a.kind === "solve" && a.branch === "new") return untried.length > 0 && graph.branches().length < limits.maxBranches;
    const b = graph.branches().find((x) => x.id === a.branch);
    const c = b && graph.candidateOf(b);
    if (!b) return false;
    return a.kind === "solve" ? !c : a.kind === "challenge" ? Boolean(c && !graph.reviewOf(c.hash)) : Boolean(c && b.repairs < limits.maxRepairs);
  };

  try {
    // The bound is a backstop: every action also spends a call.
    for (let step = 0; step <= limits.maxCalls; step++) {
      o.signal?.throwIfAborted();
      const views = graph.branches().map(viewOf);
      const d = policy.decide({ difficulty: problem.difficulty, verified: graph.branches().some(verified), branches: views, proposed, untried: untried.length, compared: Boolean(compared), callsLeft: budget.callsLeft(), maxBranches: limits.maxBranches, maxRepairs: limits.maxRepairs });
      emit("decision_made", { kind: d.kind, reason: d.reason, actions: d.kind === "act" ? d.actions.map((a) => a.kind).join(",") : undefined });
      if (d.kind === "stop") {
        stopReason = d.reason;
        break;
      }
      const actions = d.actions.filter(legal);
      if (!actions.length) {
        stopReason = "the policy had no legal action";
        break;
      }
      // Independent branches run together; each reserves its own worst case first. All are waited for, so every call is accounted for.
      const settled = await Promise.allSettled(actions.map(run));
      const errors = settled.flatMap((s) => (s.status === "rejected" ? [s.reason] : []));
      o.signal?.throwIfAborted();
      const reached = errors.find((e) => e instanceof LimitReached) as LimitReached | undefined;
      if (reached) {
        limit = reached.limit;
        stopReason = `${reached.limit} limit reached`;
        break;
      }
      if (errors.length) {
        lastError = errors[0];
        // One failed round may be a hiccup; a second in a row is not worth more calls.
        if (++failures >= 2 || errors.length === actions.length) {
          stopReason = "a model call failed";
          break;
        }
        for (const [i, s] of settled.entries()) {
          const a = actions[i]!;
          if (s.status === "rejected" && a.kind === "solve") graph.branches().find((b) => b.id === a.branch)!.status = "deferred";
          else if (s.status === "rejected" && a.kind === "refine") stuck.add(a.branch);
        }
      } else failures = 0;
    }
  } catch (err) {
    lastError = err;
    stopReason = o.signal?.aborted ? "cancelled" : "a run error";
  }

  // The strongest candidate: verified, then not known wrong, then fewest material issues, then the comparison's pick, then the earliest.
  const ranked = graph
    .branches()
    .filter((b) => graph.candidateOf(b))
    .map((b, i) => ({ b, i, v: viewOf(b), ok: verified(b) }))
    .sort((x, y) => Number(y.ok) - Number(x.ok) || x.v.hardFailures - y.v.hardFailures || Number(y.v.reviewed) - Number(x.v.reviewed) || x.v.material - y.v.material || Number(y.b.id === compared?.winner) - Number(x.b.id === compared?.winner) || x.i - y.i);
  const best = ranked[0];
  const c = best && graph.candidateOf(best.b);
  const reviewed = Boolean(c && graph.reviewOf(c.hash) && !unread.has(c.hash));
  const status: RunStatus = o.signal?.aborted ? "cancelled" : !best ? (limit ? "exhausted" : "error") : best.ok ? "verified" : best.v.hardFailures ? "failed" : limit && !reviewed ? "exhausted" : "provisional";
  const issues: Issue[] = c ? [...(graph.reviewOf(c.hash) ?? []), ...(opens.get(c.hash) ?? []).map((text) => ({ severity: "minor" as const, text }))] : [];
  if (compared && !compared.agree && c) issues.push({ severity: "major", text: "An independent second attempt reached a different conclusion." });
  const result: RunResult = {
    runId,
    status,
    ...(c ? { answer: c.content, candidateHash: c.hash } : {}),
    checks: best ? [...checksOf(best.b)] : [],
    issues,
    reviewed,
    ...(compared ? { agreement: compared.agree } : {}),
    usage: budget.totals(),
    elapsedMs: now() - t0,
    stopReason: status === "error" && lastError instanceof Error ? `${stopReason}: ${lastError.message}`.slice(0, 300) : stopReason,
    models: { inference: o.models.inference.model, decision: o.models.decision.model },
    stats: { branches: graph.branches().length, repairs, interruptions: exec.interruptions, schemaFailures },
  };
  emit("run_finished", { status, calls: result.usage.calls, reason: stopReason });
  return result;
}
