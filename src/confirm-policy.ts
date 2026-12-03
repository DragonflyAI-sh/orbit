import type { ProposalAction } from "./agent.ts";
import type { Store } from "./store.ts";

// The confirmation policy (docs/confirmations.md): which proposals run straight away and which wait for the owner's click.
//
// Until this existed every action with an effect outside the conversation waited for Confirm. Most of those clicks told the owner
// nothing new: he had just asked for the thing, in his own conversation. The policy keeps the click where a mistake is costly or
// cannot be taken back, and drops it where the action is the owner's own, reversible and already bounded by other checks.
//
// What it never changes: who may ask (the owner port and, for admin kinds, the admin install, src/policy.ts), the proposal's own
// validation, the digest that binds a card to the exact action, single use, the work link, the audit line and the records. An
// automatic run goes through the same execution path as a click (src/server.ts settleAuto); only the click is gone.

export type ConfirmMode = "auto" | "ask";
export type ProposalKind = ProposalAction["kind"];

// Kinds that may run without a click, and the plain reason shown on the card.
export const AUTO_CAPABLE: Readonly<Record<string, string>> = {
  job_launch: "you asked for this job in this conversation",
  job_steer: "you asked to steer this job in this conversation",
  vault_edit: "an edit to your own vault, kept in its git history",
  email_labels: "a label change in your own mailbox, which can be undone",
  email_mark_read: "marking your own messages as read, which can be undone",
};
// The default: every capable kind. ORBIT_AUTO_CONFIRM narrows it (a list of kinds) or turns it off ("off").
export const AUTO_DEFAULT: readonly string[] = Object.keys(AUTO_CAPABLE);
// Kinds that always ask, whatever the configuration says: an email cannot be unsent, and a server or workspace operation changes the
// host. Naming one of these in ORBIT_AUTO_CONFIRM is reported as a problem and ignored.
export const ALWAYS_ASK: readonly string[] = ["email_send", "ops_admin", "ops_sys", "workspace_op"];

// Automatic job launches in any 24 hours (docs/confirmations.md, "Launch limit"). Past it a launch asks again.
export const AUTO_LAUNCHES_PER_DAY_DEFAULT = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AutoConfirmConfig = { kinds: string[]; launchesPerDay: number; problems: string[] };

// Trusted server-side configuration only (the instance's environment), never a request, a prompt or model output.
export function parseAutoConfirm(env: { ORBIT_AUTO_CONFIRM?: string; ORBIT_AUTO_LAUNCHES_PER_DAY?: string }): AutoConfirmConfig {
  const problems: string[] = [];
  const raw = env.ORBIT_AUTO_CONFIRM?.trim();
  let kinds = [...AUTO_DEFAULT];
  if (raw !== undefined && raw !== "") {
    if (/^(off|none|0|false)$/i.test(raw)) kinds = [];
    else {
      kinds = [];
      for (const k of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (ALWAYS_ASK.includes(k)) problems.push(`${k} always asks and cannot be made automatic`);
        else if (!(k in AUTO_CAPABLE)) problems.push(`${k} is not a kind that can be automatic`);
        else if (!kinds.includes(k)) kinds.push(k);
      }
    }
  }
  let launchesPerDay = AUTO_LAUNCHES_PER_DAY_DEFAULT;
  const cap = env.ORBIT_AUTO_LAUNCHES_PER_DAY?.trim();
  if (cap) {
    const n = Number(cap);
    if (Number.isInteger(n) && n >= 0 && n <= 200) launchesPerDay = n;
    else problems.push("ORBIT_AUTO_LAUNCHES_PER_DAY must be a whole number from 0 to 200; the default is used");
  }
  return { kinds, launchesPerDay, problems };
}

export type ConfirmDecision = { mode: ConfirmMode; why: string };
type Ledger = { launches: string[] };

export function confirmPolicy(d: { config: AutoConfirmConfig; store: Store<Ledger>; now?: () => Date }) {
  const now = d.now ?? (() => new Date());
  const kinds = new Set(d.config.kinds.filter((k) => k in AUTO_CAPABLE && !ALWAYS_ASK.includes(k)));
  const recent = (): string[] => {
    const since = now().getTime() - DAY_MS;
    const raw = d.store.read();
    return (Array.isArray(raw?.launches) ? raw.launches : []).filter((at) => typeof at === "string" && new Date(at).getTime() > since);
  };
  return {
    // Fails closed: anything not named as automatic asks.
    decide(p: ProposalAction): ConfirmDecision {
      if (!kinds.has(p.kind)) return { mode: "ask", why: ALWAYS_ASK.includes(p.kind) ? "this kind of action always asks first" : "automatic runs are off for this kind of action" };
      if (p.kind === "job_launch") {
        if (p.autoFix) return { mode: "ask", why: "ORBIT proposed this fix itself, so it asks first" };
        if (p.duplicates?.length) return { mode: "ask", why: `it looks like a job that is already running or just ran (${p.duplicates.map((x) => x.job).join(", ")})` };
        const used = recent().length;
        if (used >= d.config.launchesPerDay) return { mode: "ask", why: `${used} jobs were started automatically in the last 24 hours, which is today's limit` };
      }
      return { mode: "auto", why: AUTO_CAPABLE[p.kind]! };
    },
    // Counts an automatic launch that was handed to the launcher (whatever it then answered: an unknown outcome still counts).
    record(p: ProposalAction): void {
      if (p.kind !== "job_launch") return;
      d.store.write({ launches: [...recent(), now().toISOString()].slice(-500) });
    },
    view: () => ({ automatic: [...kinds], alwaysAsk: [...ALWAYS_ASK], launches: { last24h: recent().length, perDay: d.config.launchesPerDay }, persisted: d.store.persisted, problems: d.config.problems }),
  };
}
export type ConfirmPolicy = ReturnType<typeof confirmPolicy>;
