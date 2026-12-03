import type { ChatTool, Proposal, Proposals, TurnIdentity } from "./agent.ts";
import type { ConfirmPolicy } from "./confirm-policy.ts";

// Automatic runs (docs/confirmations.md). A tool that used to end at "pending-confirmation" is wrapped here, the way
// withDuplicateWarning wraps job_launch, so the tools themselves stay as they are (chat-tools.ts is pinned). After the tool has made
// its proposal, the confirmation policy decides: ask (the result is passed on, with the reason a click is needed) or run. A run is
// carried out by `settle`, the server's own confirmation path, inside the tool call: the model's result then says what really
// happened, never "pending".
//
// Never automatic: a call outside a recorded turn (no turn identity means no conversation to hold the card), and anything the
// policy does not name.

export type AutoOutcome = { ran: false; why: string } | { ran: true; code: number; body: unknown };
export type AutoSettle = (p: Proposal, turn: TurnIdentity, why: string) => Promise<AutoOutcome>;

const POLICY_NOTE =
  " Confirmation policy: when ORBIT's policy allows it, this runs straight away with no click. The result says which happened: status `done` or `failed` with confirmation.needed false means it already ran (report that outcome; do not tell Rai to confirm anything), and status `pending-confirmation` means a card is waiting for him, with confirmation.why saying why. Go by the result, not by the wording above.";

export function withAutoRun(tools: ChatTool[], d: { proposals: Proposals; policy: ConfirmPolicy; settle: AutoSettle }): ChatTool[] {
  return tools.map((t) =>
    t.readOnly
      ? t
      : {
          ...t,
          ...(/confirm/i.test(t.description) ? { description: t.description + POLICY_NOTE } : {}),
          run: async (a, ctx) => {
            const result = await t.run(a, ctx);
            const v = result.value as Record<string, unknown> | null;
            if (!v || typeof v !== "object" || v.status !== "pending-confirmation" || typeof v.proposalId !== "string") return result;
            const p = d.proposals.peek(v.proposalId);
            if (!p) return result;
            const ask = (why: string) => ({ ...result, value: { ...v, confirmation: { needed: true, why } } });
            const decision = d.policy.decide(p);
            if (decision.mode !== "auto") return ask(decision.why);
            const turn = ctx?.evidence?.turn;
            if (!turn) return ask("this call is not part of a recorded conversation turn");
            const out = await d.settle(p, turn, decision.why);
            if (!out.ran) return ask(out.why);
            d.policy.record(p);
            const ok = out.code < 300;
            // The tool's own "nothing has been done" fields are dropped: they are no longer true.
            const { status: _s, note: _n, executed: _e, launched: _l, sent: _t, saved: _v, expiresAt: _x, ...kept } = v;
            return {
              ...result,
              value: {
                ...kept,
                status: ok ? "done" : "failed",
                executed: ok,
                confirmation: { needed: false, why: decision.why },
                outcome: out.body,
                note: ok
                  ? "This ran straight away under ORBIT's confirmation policy; no click was needed and none is waiting. Report the outcome as it is."
                  : "ORBIT ran this straight away under its confirmation policy and it did not succeed. Nothing is waiting for a click. Report the error in `outcome` as it is, and do not retry unless Rai asks.",
              },
            };
          },
        },
  );
}
