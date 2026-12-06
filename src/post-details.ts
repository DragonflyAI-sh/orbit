// Per-post diagnostics (docs/email-results.md, "Details"): what a conversation view may carry about how a reply was produced.
//
// A post's diagnostics are its tool calls (names, arguments, summaries, states), the vault notes its reply read, the round-limit flag
// and, in a task's session, the prompt ORBIT's task supervisor (or the wake) wrote to start a turn. The page shows them only inside the
// post's Details disclosure, closed when it is drawn. Who may receive them at all is decided here, on the server: an authenticated
// owner of the admin install (src/policy.ts InstanceRole "admin", the existing admin role). Everyone else gets views with those
// fields removed (not hidden by style): thread views, the Assistant's chunks, the legacy /chat answer and the AG-UI events built from
// a view. What stays for everyone: the reply's text, its photos, warnings and errors, typed email results, and every card that is
// not a privileged execution card (below). A task post's cards are drawn inside its Details, with a cue when one waits.
import { isAdminProposalKind, type InstanceRole } from "./policy.ts";

export const TASK_EXECUTION_AUTHORS: ReadonlySet<string> = new Set(["orbit-supervisor", "orbit-wake"]);
export const TASK_EXECUTION_NOTE = "ORBIT started a task turn here. Its instructions are task execution details.";

// The admin role: the request is the owner's (the server's identity check) and this is the admin install. Fails closed.
export const diagnosticsAllowed = (isOwner: boolean, role: InstanceRole | string | undefined): boolean => isOwner === true && role === "admin";

type Diagnosed = { calls?: unknown; memory?: unknown; capped?: unknown; author?: string; text?: string };
// A message view without its diagnostics. A task-execution post keeps its place, author and time, with no text.
export function withoutDiagnostics<M extends Diagnosed>(m: M): Omit<M, "calls" | "memory" | "capped"> & { redacted?: "task-execution" } {
  const { calls: _c, memory: _m, capped: _p, ...rest } = m;
  if (rest.author && TASK_EXECUTION_AUTHORS.has(rest.author)) return { ...rest, text: "", redacted: "task-execution" as const };
  return rest;
}

// ---- Task cards (docs/email-results.md, "Task cards") ---------------------------------------------------------------------------
//
// Task provenance of a post, from explicit stored fields only (never a title or the text): "session" for every post of a thread
// created as a supervised task's session (`Thread.taskSession`), "wake" for the posts of an Assistant turn ORBIT's supervisor wake
// started (its user message is authored "orbit-wake"; an Assistant chunk is one turn). The page puts the cards attached to such a
// post inside the post's Details disclosure (closed), with a compact cue in the normal flow when a card waits for a decision.
export type TaskProvenance = "session" | "wake";
export function taskProvenanceOf(o: { taskSession?: boolean; messages: readonly { role: string; author?: string }[] }): TaskProvenance | undefined {
  if (o.taskSession === true) return "session";
  return o.messages.some((m) => m.role === "user" && m.author === "orbit-wake") ? "wake" : undefined;
}

// Privileged execution cards: the proposal kinds that belong to an admin port (src/policy.ts adminPortOfProposal: jobs, server
// operations, workspace). Only the admin role receives them; everyone else gets views without them (the card and every reference to
// it removed on the server, so no response or AG-UI event carries one). Owner-facing decisions (vault edits, email labels, mark as
// read, email sends) stay for the owner, who must be able to act on them.
export const privilegedCard = (kind: string): boolean => isAdminProposalKind(kind);
export function withoutPrivilegedCards<C extends { id: string; kind: string }, M extends { cards?: string[] }>(cards: readonly C[], messages: readonly M[]): { cards: C[]; messages: M[] } {
  const hidden = new Set(cards.filter((c) => privilegedCard(c.kind)).map((c) => c.id));
  if (!hidden.size) return { cards: [...cards], messages: [...messages] };
  return {
    cards: cards.filter((c) => !hidden.has(c.id)),
    messages: messages.map((m) => (m.cards?.some((id) => hidden.has(id)) ? { ...m, cards: m.cards.filter((id) => !hidden.has(id)) } : m)),
  };
}
