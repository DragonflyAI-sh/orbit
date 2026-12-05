import { surfaceIdOf, type A2uiMessage, jobWordsOf } from "./a2ui.ts";
import type { Card } from "./threads.ts";

// AG-UI (docs/confirmations.md, "AG-UI"): the Agent-User Interaction protocol, spec 1.0 (https://github.com/ag-ui-protocol/ag-ui,
// docs/spec/1.0), written by hand like every other protocol here (no runtime dependencies). One run is one POST with a RunAgentInput
// body and a text/event-stream answer; each `data:` line is exactly one event object with its `type` inside.
//
// What ORBIT maps onto it:
// - a user message starts a turn in a chat thread; the reply, its tool calls and its cards come back as events;
// - a card is an A2UI surface, carried the way the AG-UI A2UI middleware carries one: ACTIVITY_SNAPSHOT, activityType "a2ui-surface",
//   the A2UI messages under content.a2ui_operations;
// - a card that is still waiting for the owner ends the run with outcome "interrupt" (interrupt id = the proposal id), and the owner's
//   answer comes back in the next run's `resume` (status resolved = confirm, cancelled = cancel; payload carries the digest).
//
// This file is pure: parsing and event building only. The route (src/server.ts) does the owner checks and runs the same turn and
// confirmation code as the page.

export const AGUI_PROTOCOL_VERSION = "1.0";
export const A2UI_ACTIVITY = "a2ui-surface";
export const CONFIRMATION_REASON = "confirmation";
export const PROPOSAL_RESULT_EVENT = "orbit.proposal_result";

export type AguiEvent = { type: string; [field: string]: unknown };
export const sse = (e: AguiEvent): string => `data: ${JSON.stringify(e)}\n\n`;
// A comment line: consumers tolerate it, and it keeps a quiet connection open while a turn runs.
export const SSE_KEEPALIVE = ": keep-alive\n\n";

export type ResumeEntry = { interruptId: string; status: "resolved" | "cancelled"; payload: Record<string, unknown> };
export type RunInput = { threadId: string; runId: string; text?: string; resume: ResumeEntry[]; action?: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Text of a message's content: a string, or the text parts of a content-part list. Anything else (images, files) is not accepted here.
function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const p of content) {
    if (!isObj(p) || p.type !== "text" || typeof p.text !== "string") return undefined;
    parts.push(p.text);
  }
  return parts.join("\n");
}

// Reads a RunAgentInput. ORBIT keeps the conversation itself, so of `messages` only the last one matters, and only when it is the
// user's and the run answers no interrupt: a run that carries `resume` (or an A2UI action) decides cards and sends no new message.
export function parseRunInput(body: unknown): { ok: true; input: RunInput } | { ok: false; why: string } {
  if (!isObj(body)) return { ok: false, why: "Send a RunAgentInput object." };
  const { threadId, runId, messages, resume, forwardedProps } = body;
  if (typeof threadId !== "string" || !UUID.test(threadId)) return { ok: false, why: "threadId must be the id of a session (a UUID)." };
  if (typeof runId !== "string" || !runId || runId.length > 128 || /[^\x21-\x7e]/.test(runId)) return { ok: false, why: "runId must be 1-128 printable characters without spaces." };
  if (!Array.isArray(messages)) return { ok: false, why: "messages must be a list." };
  const entries: ResumeEntry[] = [];
  if (resume !== undefined) {
    if (!Array.isArray(resume) || resume.length > 20) return { ok: false, why: "resume must be a list of at most 20 entries." };
    for (const r of resume) {
      if (!isObj(r) || typeof r.interruptId !== "string" || !UUID.test(r.interruptId)) return { ok: false, why: "Every resume entry needs the interruptId it answers." };
      if (r.status !== "resolved" && r.status !== "cancelled") return { ok: false, why: "A resume entry's status is resolved or cancelled." };
      if (r.payload !== undefined && !isObj(r.payload)) return { ok: false, why: "A resume entry's payload must be an object." };
      if (entries.some((e) => e.interruptId === r.interruptId)) return { ok: false, why: "An interrupt can be answered once per run." };
      entries.push({ interruptId: r.interruptId, status: r.status, payload: (r.payload as Record<string, unknown> | undefined) ?? {} });
    }
  }
  // A button pressed on an A2UI surface, as the AG-UI A2UI middleware forwards it.
  const pressed = isObj(forwardedProps) && isObj(forwardedProps.a2uiAction) ? forwardedProps.a2uiAction.userAction : undefined;
  const action = isObj(pressed) ? { version: "1.0", action: pressed } : undefined;
  const deciding = entries.length > 0 || action !== undefined;
  const last = messages.at(-1);
  let text: string | undefined;
  if (!deciding && isObj(last) && last.role === "user") {
    const t = textOf(last.content)?.trim();
    if (t === undefined) return { ok: false, why: "The last message must be text." };
    text = t;
  }
  if (!deciding && !text) return { ok: false, why: "Nothing to do: send a user message as the last message, or a resume entry." };
  return { ok: true, input: { threadId, runId, ...(text ? { text } : {}), resume: entries, ...(action ? { action } : {}) } };
}

// The slice of a thread view these builders read (src/thread-service.ts ThreadView).
export type ViewMessage = { id: string; role: string; text?: string; status?: string; error?: string; cards?: string[]; calls?: { callId: string; name: string; arguments: string; ok: boolean; summary?: string }[] };
export type ViewCard = Card & { a2ui?: A2uiMessage };

export const runStarted = (threadId: string, runId: string): AguiEvent => ({ type: "RUN_STARTED", threadId, runId, protocolVersion: AGUI_PROTOCOL_VERSION });
export const runError = (message: string, code?: string): AguiEvent => ({ type: "RUN_ERROR", message, ...(code ? { code } : {}) });

// A card as an activity: self-contained (it always carries createSurface), and replaced whole whenever the card changes.
export function cardActivity(c: ViewCard): AguiEvent | undefined {
  if (!c.a2ui) return undefined;
  return { type: "ACTIVITY_SNAPSHOT", messageId: `${A2UI_ACTIVITY}-${surfaceIdOf(c.id)}`, activityType: A2UI_ACTIVITY, content: { a2ui_operations: [c.a2ui] }, replace: true };
}

// The events of the messages a run added: each assistant message's tool calls, then its cards, then its text.
export function messageEvents(messages: ViewMessage[], cards: ViewCard[]): AguiEvent[] {
  const out: AguiEvent[] = [];
  const byId = new Map(cards.map((c) => [c.id, c]));
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.calls ?? []) {
      out.push(
        { type: "TOOL_CALL_START", toolCallId: c.callId, toolCallName: c.name, parentMessageId: m.id },
        { type: "TOOL_CALL_ARGS", toolCallId: c.callId, delta: c.arguments },
        { type: "TOOL_CALL_END", toolCallId: c.callId },
        // The thread view carries a call's summary, not its full output: that is what a consumer is shown.
        { type: "TOOL_CALL_RESULT", messageId: `${c.callId}-result`, toolCallId: c.callId, content: c.summary ?? (c.ok ? "ok" : "failed"), role: "tool" },
      );
    }
    for (const id of m.cards ?? []) {
      const a = byId.has(id) ? cardActivity(byId.get(id)!) : undefined;
      if (a) out.push(a);
    }
    const text = m.status === "error" ? (m.error ?? "The reply did not complete.") : (m.text ?? "");
    if (text) out.push({ type: "TEXT_MESSAGE_START", messageId: m.id, role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: m.id, delta: text }, { type: "TEXT_MESSAGE_END", messageId: m.id });
  }
  return out;
}

// Every card of the thread that still waits for the owner, as an interrupt. The id is the proposal id; the digest the confirmation
// must carry (when the kind has one) is named by the response schema and travels in the card's own surface.
export function interruptsOf(cards: ViewCard[]): Record<string, unknown>[] {
  return cards
    .filter((c) => c.state === "open")
    .map((c) => ({
      id: c.id,
      reason: CONFIRMATION_REASON,
      // A job card's question and sentence, in the same words as its card (src/a2ui.ts jobWordsOf).
      message: c.summary ?? ((j) => (j ? `${j.question} ${j.what}` : "Go ahead?"))(jobWordsOf(c)),
      expiresAt: c.expiresAt,
      responseSchema: { type: "object", properties: { digest: { type: "string", description: "The digest shown on the card; required for every kind that has one." } }, additionalProperties: true },
      metadata: { kind: c.kind, surfaceId: surfaceIdOf(c.id), ...(c.digest ? { digest: c.digest } : {}) },
    }));
}

export function runFinished(threadId: string, runId: string, cards: ViewCard[]): AguiEvent {
  const interrupts = interruptsOf(cards);
  return { type: "RUN_FINISHED", threadId, runId, outcome: interrupts.length ? { type: "interrupt", interrupts } : { type: "success" } };
}

// What became of one answered interrupt (or pressed button): the confirmation route's own status and body.
export const proposalResult = (interruptId: string, confirmed: boolean, code: number, body: unknown): AguiEvent => ({ type: "CUSTOM", name: PROPOSAL_RESULT_EVENT, value: { interruptId, asked: confirmed ? "confirm" : "cancel", httpStatus: code, ok: code < 300, result: body } });
