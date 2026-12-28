import { createHash } from "node:crypto";
import type { CheckResult, Issue } from "./types.ts";

// The run's canonical state: what was asked (immutable), what each branch claims, and what evidence says about an EXACT candidate. A
// model's text never marks itself supported: only addEvidence does, and evidence is bound to a candidate's hash.

export type NodeKind = "constraint" | "evidence" | "approach" | "candidate" | "issue";
export type NodeStatus = "unverified" | "supported" | "contradicted" | "stale";
export type GraphNode = { id: string; kind: NodeKind; status: NodeStatus; branchId: string | "shared"; content: string; dependsOn: readonly string[]; hash: string };
export type Branch = { id: string; approach?: string; candidateId?: string; repairs: number; status: "open" | "deferred"; issueKeys: string[] };

export const hashOf = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 24);

export function reasoningGraph() {
  const nodes = new Map<string, GraphNode>();
  const branches = new Map<string, Branch>();
  // What the program found on each branch's current candidate. Replaced as a whole with every attempt: a calculation the model has since
  // corrected, or one another branch got wrong, says nothing about this one.
  const checks = new Map<string, CheckResult[]>();
  // Reviews by candidate hash: the same text is never reviewed twice.
  const reviews = new Map<string, Issue[]>();
  let n = 0;

  const dependsOnAny = (id: string, target: string, seen = new Set<string>()): boolean => {
    if (id === target) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (nodes.get(id)?.dependsOn ?? []).some((d) => dependsOnAny(d, target, seen));
  };
  const add = (kind: NodeKind, branchId: string, content: string, dependsOn: string[] = []): GraphNode => {
    for (const d of dependsOn) {
      const dep = nodes.get(d);
      if (!dep) throw new Error(`Unknown dependency ${d}.`);
      // Branches are isolated: a node may rest on its own branch or on what is shared, never on a sibling.
      if (dep.branchId !== "shared" && dep.branchId !== branchId) throw new Error(`Branch ${branchId} cannot depend on ${d} of branch ${dep.branchId}.`);
    }
    const node: GraphNode = Object.freeze({ id: `${kind[0]}${++n}`, kind, status: "unverified" as const, branchId, content, dependsOn: Object.freeze([...dependsOn]), hash: hashOf(content) });
    nodes.set(node.id, node);
    return node;
  };
  const set = (id: string, status: NodeStatus) => {
    const x = nodes.get(id);
    if (x) nodes.set(id, Object.freeze({ ...x, status }));
  };

  return {
    add,
    get: (id: string) => nodes.get(id),
    // Adds an edge after the fact; one that would close a loop is refused.
    link(from: string, to: string): boolean {
      const f = nodes.get(from);
      if (!f || !nodes.has(to) || dependsOnAny(to, from)) return false;
      nodes.set(from, Object.freeze({ ...f, dependsOn: Object.freeze([...f.dependsOn, to]) }));
      return true;
    },
    // Marks a node contradicted and everything that rests on it (and nothing else) stale.
    contradict(id: string): string[] {
      set(id, "contradicted");
      const stale = [...nodes.values()].filter((x) => x.id !== id && x.status !== "contradicted" && dependsOnAny(x.id, id)).map((x) => x.id);
      for (const s of stale) set(s, "stale");
      return stale;
    },
    fork(approach?: string): Branch {
      const b: Branch = { id: `b${branches.size + 1}`, ...(approach ? { approach } : {}), repairs: 0, status: "open", issueKeys: [] };
      branches.set(b.id, b);
      return b;
    },
    branches: () => [...branches.values()],
    // A branch's new candidate. The one it replaces goes stale, and so does whatever was said about it (its evidence is bound to its hash).
    candidate(branch: Branch, content: string, dependsOn: string[] = []): GraphNode {
      if (branch.candidateId) set(branch.candidateId, "stale");
      const c = add("candidate", branch.id, content, dependsOn);
      branch.candidateId = c.id;
      return c;
    },
    candidateOf: (b: Branch) => (b.candidateId ? nodes.get(b.candidateId) : undefined),
    setEvidence(branch: Branch, c: GraphNode, results: CheckResult[]): void {
      for (const r of results) if (r.candidateHash !== c.hash) throw new Error("Evidence for another candidate.");
      if (branch.candidateId !== c.id) throw new Error("Evidence for a candidate this branch has replaced.");
      checks.set(branch.id, [...results]);
      set(c.id, "unverified");
    },
    checksOf: (branch: Branch): readonly CheckResult[] => checks.get(branch.id) ?? [],
    review: (hash: string, issues: Issue[]) => void reviews.set(hash, issues),
    reviewOf: (hash: string) => reviews.get(hash),
  };
}
export type ReasoningGraph = ReturnType<typeof reasoningGraph>;
