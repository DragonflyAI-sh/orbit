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
  return withoutCards(cards, messages, (c) => privilegedCard(c.kind));
}

// ---- Settled Gmail label-change cards (docs/email-results.md, "Settled label changes") -------------------------------------------
//
// A Gmail label-change card (kind "email_labels", e.g. "Add Gmail labels") that is no longer waiting (confirmed by a click or run
// automatically by the confirmation policy, cancelled, expired or refused) is execution detail: in any post (a task's, the
// Assistant's or an ordinary chat's) it goes only into that post's Details disclosure, and only for the admin role (the same
// authority as diagnostics, above). The reply's text and its typed email results stay in view for everyone.
// - admin: the card stays in the view, marked `details: true`; the page draws it inside the post's Details (closed), never inline.
// - everyone else: the card and every reference to it are removed on the server, so no response or event carries one.
// A card that still waits (state "open") is an owner decision: it is untouched and stays inline, with its own confirmation gates.
// Surfaces with no admin-only disclosure (AG-UI, chat channels) never receive a settled one, whatever the role.
export const settledDetailCard = (c: { kind: string; state: string }): boolean => c.kind === "email_labels" && c.state !== "open";
export function withoutCards<C extends { id: string }, M extends { cards?: string[] }>(cards: readonly C[], messages: readonly M[], drop: (c: C) => boolean): { cards: C[]; messages: M[] } {
  const hidden = new Set(cards.filter(drop).map((c) => c.id));
  if (!hidden.size) return { cards: [...cards], messages: [...messages] };
  return {
    cards: cards.filter((c) => !hidden.has(c.id)),
    messages: messages.map((m) => (m.cards?.some((id) => hidden.has(id)) ? { ...m, cards: m.cards.filter((id) => !hidden.has(id)) } : m)),
  };
}
export function placeSettledCards<C extends { id: string; kind: string; state: string }, M extends { cards?: string[] }>(cards: readonly C[], messages: readonly M[], admin: boolean): { cards: (C & { details?: true })[]; messages: M[] } {
  if (!admin) return withoutCards(cards, messages, settledDetailCard);
  return { cards: cards.map((c) => (settledDetailCard(c) ? { ...c, details: true as const } : c)), messages: [...messages] };
}
