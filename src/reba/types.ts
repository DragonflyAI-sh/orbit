import type { Effort } from "../reasoning-effort.ts";

// RE/BA, the Reasoning Engine for Bot Architecture (docs/reba.md): contracts. RE/BA is ORBIT's own reasoning loop. A model is only a
// replaceable text processor behind it; generating, checking, repairing, branching and stopping are decided here, in code.

// The bounded operations the engine schedules. The ARR specification lists more; the ones left out are done in code (stop, compress,
// answer) or by the chat turn itself (recall: ORBIT's tools gather evidence before reba_solve is called).
export type Operation = "PROPOSE" | "SOLVE" | "CONTINUE" | "CHALLENGE" | "REFINE" | "SYNTHESIZE";
// Which configured model runs an operation. "decision" also classifies turns (src/reba/router.ts).
export type Role = "inference" | "decision";
export const ROLE_OF: Record<Operation, Role> = { PROPOSE: "inference", SOLVE: "inference", CONTINUE: "inference", REFINE: "inference", CHALLENGE: "decision", SYNTHESIZE: "decision" };

export type Difficulty = "trivial" | "moderate" | "hard";

// A deterministic check of the final answer. Closed list: nothing here runs code or a pattern supplied by a model.
export type CheckSpec =
  | { type: "contains" | "not_contains" | "equals"; value: string }
  | { type: "number"; value: number; tolerance?: number }
  | { type: "max_words" | "min_words"; value: number }
  | { type: "json" };
export type Criterion = { id: string; description: string; hard: boolean; check?: CheckSpec };

export type EvidenceInput = { source: "tool" | "conversation" | "notes" | "caller"; ref: string; text: string };
export type Problem = { objective: string; context: EvidenceInput[]; criteria: Criterion[]; difficulty: Exclude<Difficulty, "trivial"> };

// verified: every hard criterion has a deterministic check and all passed for exactly this candidate. A model's approval never verifies.
// provisional: a usable candidate, not proven. failed: every candidate breaks a hard check. exhausted: a limit ended the run first.
export type RunStatus = "verified" | "provisional" | "failed" | "exhausted" | "cancelled" | "error";

export type Issue = { severity: "blocking" | "major" | "minor"; text: string };
export type CheckResult = { criterionId: string; result: "pass" | "fail" | "unknown"; by: "deterministic" | "model"; detail: string; candidateHash: string };

export type UsageTotals = { calls: number; inputTokens: number; outputTokens: number; costUsd: number | null; estimated: boolean };
export type RunLimits = { maxCalls: number; maxWallMs: number; maxTokens: number; maxCostUsd: number; maxBranches: number; maxRepairs: number; maxOutputTokensPerCall: number };

export type RunResult = {
  runId: string;
  status: RunStatus;
  answer?: string;
  candidateHash?: string;
  checks: CheckResult[];
  // What is still open about the chosen candidate, from the last review of exactly that candidate.
  issues: Issue[];
  reviewed: boolean;
  agreement?: boolean;
  usage: UsageTotals;
  elapsedMs: number;
  stopReason: string;
  models: { inference: string; decision: string };
  stats: { branches: number; repairs: number; interruptions: number; schemaFailures: number };
};

// Append-only run events: ids, kinds and numbers only, never model or user text.
export type RunEvent = { type: string; seq: number; atMs: number; [k: string]: string | number | boolean | undefined };

// One model a role runs on. "account": the login ORBIT's chat model uses, any model id. "openrouter": the paid, ledger-guarded client.
export type ModelRef = { spec: string; route: "account" | "openrouter"; model: string };

export type ReasoningMode = "none" | "native" | "reba" | "both";
export type RouteDecision = {
  mode: ReasoningMode;
  effort: Effort;
  difficulty: Difficulty;
  // "after_evidence": the answer needs facts ORBIT's tools must fetch first, so RE/BA is not run up front; the chat model is told to call
  // reba_solve once it has them.
  when: "now" | "after_evidence";
  by: "owner" | "setting" | "rule" | "model" | "fallback";
  reason: string;
};
