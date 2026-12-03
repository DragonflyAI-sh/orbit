import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { emailService } from "../src/email.ts";
import type { EmailAccount } from "../src/email.ts";
import { accountFingerprint, emailSender } from "../src/email-send.ts";
import { integrationStore } from "../src/integrations.ts";
import { jsonStore } from "../src/store.ts";
import { fakeSmtp } from "./helpers/fake-smtp.ts";
import { stack } from "./tasks-fixture.ts";
import { call, OWNER } from "./threads-fixture.ts";

// Confirmed email sending (docs/email-sending.md) never starts from autonomous activity: a supervised or automatic task turn (the task
// runner, which a schedule can start) is not offered email_propose_send, and a call to it there is refused before any proposal exists.
// Only an owner turn can prepare a send, and only the owner's Confirm on the card can send it. Offline: a fake SMTP server, a fake
// mailbox that never connects, synthetic credentials built at run time.
const USER = "owner@example.com";
const APP_PASSWORD = "wxyz".repeat(4);
const MSG = { to: "alex@example.com", subject: "Saturday", body: "See you at 10." };
const CREATE = { title: "Weekly family update", goal: "A short weekly update is drafted for the family from synthetic notes.", acceptance: ["The update is drafted"], project: "example/family" };

const closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const c of closers) await c();
});

async function sendingStack() {
  const s = await fakeSmtp({ user: USER, pass: APP_PASSWORD });
  closers.push(s.close);
  const dir = mkdtempSync(join(tmpdir(), "email-send-scope-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "ow…@example.com");
  const account = (): EmailAccount | undefined => {
    const v = store.stored("email");
    return v ? { address: v.address!, password: v.password!, managed: "self" } : undefined;
  };
  // Sending is switched on for this account, so the only thing keeping the tool away from a task turn is the turn's scope.
  store.set("email-send", { enabled: "on", account: accountFingerprint(account()!), by: OWNER }, "on");
  const mail = emailService(account, { connect: () => connect(1, "127.0.0.1"), deadlineMs: 500 });
  const x = stack({
    extra: ({ proposals }) => {
      const send = emailSender({ account, store, mail, proposals, ledger: jsonStore(dir, "email-send", []), instance: "orbit", owner: OWNER, connect: s.connect, deadlineMs: 1500, log: () => {} });
      return { integrations: { store, calendar: { status: () => ({ port: "calendar", state: "mock", impl: "none", detail: "", verifiedAt: "" }), problems: () => new Map() } as never, email: mail, send } };
    },
  });
  return { x, s };
}

test("the propose tool is offered to the owner's own turn, never to a supervised task turn; a task's call to it makes no proposal and sends nothing", async () => {
  const { x, s } = await sendingStack();

  // The owner's Assistant turn: sending is on, so the tool is offered (it still only proposes; a card waits for the owner's Confirm).
  const created = await x.assistantTool("task_create", CREATE);
  assert.equal(created.ok, true, JSON.stringify(created));
  const ownerTurn = x.d.seen.find((v) => !v.taskTurn)!;
  assert.ok(ownerTurn.tools.includes("email_propose_send"), "offered in an owner turn while sending is on");
  const task = created.result.task;

  // A supervised task turn (the runner; the follow-up scheduler starts the same kind of turn) tries to propose a send.
  x.d.ctl.taskSteps.push({ calls: [call("email_propose_send", MSG, "e1")], reply: "Tried to email Alex." });
  const started = await x.assistantTool("task_run_turn", { id: task.id, rev: task.rev });
  assert.equal(started.ok, true, JSON.stringify(started));
  const settled = await x.settled(task.id);
  assert.equal(settled.lastTurn.state, "done");

  const taskSteps = x.d.seen.filter((v) => v.taskTurn);
  assert.ok(taskSteps.length >= 1);
  for (const step of taskSteps) assert.ok(!step.tools.includes("email_propose_send"), "never offered to a task turn");
  assert.ok(taskSteps[0]!.limits.some((l) => /withheld: [^)]*email_propose_send/.test(l)), "the turn is told it is withheld");

  // The call was refused: no proposal, no card, no connection to the sending server.
  const out = x.d.outputs.filter((o) => o.name === "email_propose_send");
  assert.equal(out.length, 1);
  assert.notEqual(out[0]!.out.ok, true, JSON.stringify(out[0]!.out));
  assert.equal(x.proposals.list().filter((p) => p.kind === "email_send").length, 0);
  const thread = task.session.link.slice("/sessions/".length);
  const cards = (await x.api(`/threads/${thread}`)).data.thread.cards ?? [];
  assert.equal(cards.filter((c: { kind: string }) => c.kind === "email_send").length, 0);
  assert.equal(s.connections, 0);
  assert.equal(s.transactions.length, 0);
});

test("the propose tool is not read-only, so every read-only-only turn (supervised, automatic, supervisor wake) withholds it", () => {
  const store = integrationStore(join(mkdtempSync(join(tmpdir(), "email-send-scope-ro-")), "state"), {});
  const sender = emailSender({ account: () => undefined, store, mail: { read: async () => ({}) as never }, proposals: { list: () => [] } as never, ledger: jsonStore(mkdtempSync(join(tmpdir(), "email-send-scope-l-")), "email-send", []), instance: "orbit", owner: OWNER });
  const tool = sender.tools.find((t) => t.name === "email_propose_send");
  assert.ok(tool);
  assert.notEqual(tool.readOnly, true);
});
