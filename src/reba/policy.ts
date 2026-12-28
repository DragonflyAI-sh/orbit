import type { Branch } from "./graph.ts";
import type { Difficulty } from "./types.ts";

// The controller's rules: what to do next, given what is known. Deterministic and readable on purpose. No probabilities are made up here:
// until measured data exist, actions are ranked by plain order. A learned policy can replace this one behind the same interface; the
// engine checks every action it returns against what is legal and affordable.

export type Action = { kind: "propose" } | { kind: "solve"; branch: string } | { kind: "refine"; branch: string } | { kind: "challenge"; branch: string } | { kind: "compare"; a: string; b: string };
export type BranchView = {
  branch: Branch;
  hasCandidate: boolean;
  hardFailures: number;
  reviewed: boolean;
  // Blocking or major issues the last review of this exact candidate reported.
  material: number;
  // The last repair left the same problems, or the same text.
  stuck: boolean;
};
export type PolicyView = { difficulty: Difficulty; verified: boolean; branches: BranchView[]; proposed: boolean; untried: number; compared: boolean; callsLeft: number; maxBranches: number; maxRepairs: number };
export type PolicyDecision = { kind: "act"; actions: Action[]; reason: string } | { kind: "stop"; reason: string };
export type DecisionPolicy = { id: string; version: string; decide(v: PolicyView): PolicyDecision };

export const heuristicPolicy: DecisionPolicy = {
  id: "heuristic",
  version: "1",
  decide(v) {
    const act = (reason: string, ...actions: Action[]): PolicyDecision => ({ kind: "act", actions, reason });
    // 1. Every hard requirement is proven: nothing left to buy.
    if (v.verified) return { kind: "stop", reason: "verified" };
    const live = v.branches.filter((b) => b.branch.status === "open");
    const hard = v.difficulty === "hard";
    // 2. A hard problem with room for it starts from different approaches; otherwise go straight to a candidate.
    if (!v.branches.length) return hard && !v.proposed && v.callsLeft >= 6 ? act("hard problem: look for different approaches first", { kind: "propose" }) : { kind: "stop", reason: "nothing to try" };
    const empty = live.filter((b) => !b.hasCandidate);
    if (empty.length) return act("a branch has no candidate yet", ...empty.map((b) => ({ kind: "solve" as const, branch: b.branch.id })));
    // 3. A program found it wrong: repair that branch before spending anything on opinions about it.
    const repairable = (b: BranchView) => b.branch.repairs < v.maxRepairs && !b.stuck;
    const wrong = live.filter((b) => b.hardFailures && repairable(b));
    if (wrong.length) return act("a deterministic check failed", ...wrong.map((b) => ({ kind: "refine" as const, branch: b.branch.id })));
    // 4. Have every candidate that is not already known to be wrong challenged once.
    const unread = live.filter((b) => !b.hardFailures && !b.reviewed);
    if (unread.length) return act("a candidate has not been challenged", ...unread.map((b) => ({ kind: "challenge" as const, branch: b.branch.id })));
    const clean = live.filter((b) => !b.hardFailures && !b.material);
    // 5. Two independent candidates that may both stand: see whether they agree, once.
    const standing = live.filter((b) => !b.hardFailures);
    if (hard && !v.compared && clean.length >= 1 && standing.length >= 2) {
      const [a, b] = [...clean, ...standing.filter((s) => !clean.includes(s))];
      return act("independent candidates can be compared", { kind: "compare", a: a!.branch.id, b: b!.branch.id });
    }
    if (clean.length) return { kind: "stop", reason: "no material issue left" };
    // 6. Material issues: repair while repairing helps.
    const flawed = live.filter((b) => b.material && repairable(b));
    if (flawed.length) return act("a review found material issues", ...flawed.map((b) => ({ kind: "refine" as const, branch: b.branch.id })));
    // 7. Repairs stopped helping: a different approach, if one is left.
    if (v.untried && v.branches.length < v.maxBranches) return act("repairs stopped helping; try another approach", { kind: "solve", branch: "new" });
    if (!v.proposed && v.branches.length < v.maxBranches && v.callsLeft >= 4) return act("repairs stopped helping; look for another approach", { kind: "propose" });
    return { kind: "stop", reason: "no further progress" };
  },
};
