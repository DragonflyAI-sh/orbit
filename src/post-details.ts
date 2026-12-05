// Per-post diagnostics (docs/email-results.md, "Details"): what a conversation view may carry about how a reply was produced.
//
// A post's diagnostics are its tool calls (names, arguments, summaries, states), the vault notes its reply read, the round-limit flag
// and, in a task's session, the prompt ORBIT's task supervisor (or the wake) wrote to start a turn. The page shows them only inside the
// post's Details disclosure, closed when it is drawn. Who may receive them at all is decided here, on the server: an authenticated
// owner of the admin install (src/policy.ts InstanceRole "admin", the existing admin role). Everyone else gets views with those
// fields removed (not hidden by style): thread views, the Assistant's chunks, the legacy /chat answer and the AG-UI events built from
// a view. What stays for everyone: the reply's text, its photos, warnings and errors, typed email results, and every card, so a
// required confirmation or clarification is never behind the disclosure.
import type { InstanceRole } from "./policy.ts";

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
