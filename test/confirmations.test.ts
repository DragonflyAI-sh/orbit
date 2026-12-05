import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { A2UI_BASIC_CATALOG, A2UI_CANCEL, A2UI_CONFIRM, cardSurface, proposalActionOf, surfaceIdOf } from "../src/a2ui.ts";
import { proposals as newProposals } from "../src/agent.ts";
import { parseRunInput } from "../src/agui.ts";
import type { ProposalAction } from "../src/agent.ts";
import { ALWAYS_ASK, AUTO_DEFAULT, confirmPolicy, parseAutoConfirm } from "../src/confirm-policy.ts";
import type { ConfirmPolicy } from "../src/confirm-policy.ts";
import { jobs as jobRegistry } from "../src/jobs.ts";
import type { ControlRepo, Routine } from "../src/launcher.ts";
import { vaultMemory } from "../src/memory.ts";
import { mockModel } from "../src/model.ts";
import type { ModelPort, Step } from "../src/model.ts";
import { nodes as devicePresence } from "../src/nodes.ts";
import { notifier } from "../src/notify.ts";
import { MOCK_PORT_NAMES, mockPort } from "../src/ports.ts";
import { memoryReport, runner } from "../src/runs.ts";
import { scheduler } from "../src/schedule.ts";
import { buildServer } from "../src/server.ts";
import { jsonStore } from "../src/store.ts";
import type { Card } from "../src/threads.ts";
import { toolbox } from "../src/tools.ts";
import { stack } from "./tasks-fixture.ts";
import { call as fixtureCall } from "./threads-fixture.ts";

// The confirmation policy (docs/confirmations.md): which proposals run without a click, the limits on that, and the A2UI description
// of a card. Synthetic owner, routine and briefs only.

const OWNER = "owner@example.test";
const policyOf = (env: Record<string, string> = {}, now?: () => Date) => confirmPolicy({ config: parseAutoConfirm(env), store: jsonStore(undefined, "auto", { launches: [] as string[] }), now });
const launch = (extra: object = {}): ProposalAction => ({ kind: "job_launch", routine: "orbit", brief: "Do X.", ...extra }) as ProposalAction;

// ---- the policy ---------------------------------------------------------------------------------------------------------------------

test("by default the reversible, owner-requested kinds are automatic and the costly ones always ask", () => {
  const p = policyOf();
  for (const kind of AUTO_DEFAULT) assert.ok(p.view().automatic.includes(kind), kind);
  assert.equal(p.decide(launch()).mode, "auto");
  assert.equal(p.decide({ kind: "job_steer", job: "j", text: "go" }).mode, "auto");
  for (const kind of ALWAYS_ASK) assert.equal(p.decide({ kind, action: "x", summary: "", display: {}, warnings: [], digest: "d" } as unknown as ProposalAction).mode, "ask", kind);
});

test("configuration can narrow or turn off automatic runs, and can never make an always-ask kind automatic", () => {
  assert.deepEqual(parseAutoConfirm({ ORBIT_AUTO_CONFIRM: "off" }).kinds, []);
  assert.equal(policyOf({ ORBIT_AUTO_CONFIRM: "off" }).decide(launch()).mode, "ask");
  const narrow = parseAutoConfirm({ ORBIT_AUTO_CONFIRM: "job_steer, email_send, ops_sys, nonsense" });
  assert.deepEqual(narrow.kinds, ["job_steer"]);
  assert.equal(narrow.problems.length, 3);
  const p = confirmPolicy({ config: { kinds: ["email_send", "ops_sys", "job_steer"], launchesPerDay: 5, problems: [] }, store: jsonStore(undefined, "x", { launches: [] as string[] }) });
  assert.equal(p.decide({ kind: "email_send", action: "new", summary: "", display: {}, digest: "d" }).mode, "ask", "even a hand-built config cannot");
  assert.equal(p.decide(launch()).mode, "ask", "a kind left out asks");
});

test("a launch asks again when it looks like a duplicate, when ORBIT proposed it itself, and past the daily limit", () => {
  let t = Date.parse("2026-12-02T10:00:00Z");
  const p = policyOf({ ORBIT_AUTO_LAUNCHES_PER_DAY: "2" }, () => new Date(t));
  assert.match(p.decide(launch({ duplicates: [{ job: "orbit-1", similarity: 0.9, state: "running/ok" }] })).why, /already running/);
  assert.equal(p.decide(launch({ autoFix: { of: "j", prUrl: "u", attempt: 1, maxRetries: 2, reason: "checks" } })).mode, "ask");
  p.record(launch());
  p.record(launch());
  const third = p.decide(launch());
  assert.equal(third.mode, "ask");
  assert.match(third.why, /limit/);
  assert.equal(p.decide({ kind: "job_steer", job: "j", text: "go" }).mode, "auto", "the limit is on launches only");
  t += 25 * 60 * 60 * 1000;
  assert.equal(p.decide(launch()).mode, "auto", "the window is the last 24 hours");
});

// ---- A2UI ---------------------------------------------------------------------------------------------------------------------------

const ID = "11111111-2222-4333-8444-555555555555";
const card = (extra: Partial<Card>): Card => ({ id: ID, kind: "email_send", state: "open", createdAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-02T10:30:00.000Z", action: "new", summary: "Email to a@example.test", display: { to: "a@example.test", subject: "Hi *there*" }, digest: "sha256:abc", ...extra });

test("an open card is one A2UI v1.0 surface with a root, plain-language buttons and the digest in the confirm action", () => {
  const m = cardSurface(card({}));
  assert.equal(m.version, "1.0");
  assert.equal(m.createSurface.catalogId, A2UI_BASIC_CATALOG);
  assert.equal(m.createSurface.surfaceId, surfaceIdOf(ID));
  const by = new Map(m.createSurface.components.map((c) => [c.id, c]));
  assert.equal(by.size, m.createSurface.components.length, "ids are unique");
  for (const c of m.createSurface.components) assert.match(c.id, /^[A-Za-z_][A-Za-z0-9_]*$/, "ids are identifiers");
  assert.equal(by.get("root")!.component, "Card");
  // Every referenced child exists.
  for (const c of m.createSurface.components) for (const k of [...(Array.isArray(c.children) ? (c.children as string[]) : []), ...(typeof c.child === "string" ? [c.child] : [])]) assert.ok(by.has(k), `${c.id} -> ${k}`);
  assert.equal(by.get("yes_label")!.text, "Send email");
  assert.deepEqual(by.get("yes")!.action, { event: { name: A2UI_CONFIRM, context: { proposalId: ID, digest: "sha256:abc" } } });
  assert.deepEqual(by.get("no")!.action, { event: { name: A2UI_CANCEL, context: { proposalId: ID } } });
  assert.equal(by.get("detail_1_value")!.text, "Hi \\*there\\*", "record text is shown literally, never as markup");
});

test("a settled card has no buttons and says who decided; an automatic one gives the reason", () => {
  const auto = cardSurface(card({ kind: "job_launch", state: "confirmed", decidedBy: "auto", autoWhy: "you asked for this job in this conversation", routine: "orbit", brief: "Do X.", display: undefined, outcome: { jobId: "orbit-1" } }), { found: true, state: "running", health: "ok" });
  const ids = auto.createSurface.components.map((c) => c.id);
  assert.ok(!ids.includes("yes") && !ids.includes("no"));
  const status = String(auto.createSurface.components.find((c) => c.id === "status")!.text);
  assert.match(status, /Job started\. Done for you, no click needed: you asked for this job/);
  assert.match(status, /Now: running/);
  assert.match(String(cardSurface(card({ state: "cancelled" })).createSurface.components.find((c) => c.id === "status")!.text), /Nothing was done/);
});

test("a card is never cut: a long email body, every detail row and every warning are on the surface whole", () => {
  const body = `${"x".repeat(4990)} THE END`;
  const display: Record<string, string> = { From: "me@example.test", To: "a@example.test", Subject: "Hi", Body: body };
  for (let i = 0; i < 30; i++) display[`Extra${i}`] = `value ${i}`;
  const warnings = Array.from({ length: 12 }, (_, i) => `warning ${i} ${"w".repeat(500)} END${i}`);
  const texts = cardSurface(card({ display, warnings, summary: `${"s".repeat(400)} SUMMARY-END` })).createSurface.components.filter((c) => c.component === "Text").map((c) => String(c.text));
  assert.ok(texts.includes(body), "the whole body, not its first 2,000 characters");
  for (let i = 0; i < 30; i++) assert.ok(texts.includes(`value ${i}`), `detail row ${i}`);
  for (let i = 0; i < 12; i++) assert.ok(texts.some((t) => t.endsWith(`END${i}`)), `warning ${i}, whole`);
  assert.ok(texts.some((t) => t.endsWith("SUMMARY-END")), "the card's own summary sentence is whole");
  assert.ok(!texts.some((t) => t.endsWith("…")), "nothing ends in an ellipsis");
});

test("an open email card says what a confirmation does and that nothing is sent yet, and shows the digest's start", () => {
  const by = new Map(cardSurface(card({ display: { From: "me@example.test", To: "a@example.test", Body: "Hi" }, digest: `sha256:${"ab".repeat(32)}` })).createSurface.components.map((c) => [c.id, c]));
  assert.equal(by.get("note")!.text, "It will be SENT from me@example.test to everyone listed below when you confirm. Check every line. Nothing has been sent yet.");
  assert.equal(by.get("digest")!.text, `Reference ${"ab".repeat(8)}`);
  assert.equal(by.get("digest")!.variant, "caption");
  // A settled card has neither.
  const settled = new Map(cardSurface(card({ state: "cancelled" })).createSurface.components.map((c) => [c.id, c]));
  assert.ok(!settled.has("note") && !settled.has("digest"));
});

test("every waiting card that changes something says nothing has happened yet, in the page's own closing words", () => {
  const note = (extra: Partial<Card>) => new Map(cardSurface(card(extra)).createSurface.components.map((c) => [c.id, c])).get("note")?.text;
  assert.equal(note({ kind: "vault_edit" }), "Nothing has been written yet.");
  assert.equal(note({ kind: "email_labels", action: "add" }), "Nothing has been changed yet.");
  assert.equal(note({ kind: "email_labels", action: "add", display: { namespace: "ORBIT/" } }), "Nothing has been changed and no label has been created yet.");
  assert.equal(note({ kind: "email_mark_read" }), "Nothing has been marked yet. Sender names and subjects below are other people's text.");
  for (const kind of ["ops_admin", "ops_sys", "workspace_op"] as const) assert.equal(note({ kind, action: "x" }), "Nothing has been done yet.", kind);
  assert.equal(note({ kind: "workspace_op", action: "exec" }), "Nothing has been done yet.");
  // A settled card never carries it.
  for (const kind of ["vault_edit", "ops_admin", "workspace_op", "email_labels"] as const) assert.equal(note({ kind, state: "cancelled" }), undefined, kind);
});

test("done words claim only what a confirmation establishes: a command is accepted, a server change is sent, a label change has a read-back", () => {
  const status = (extra: Partial<Card>) => String(cardSurface(card({ state: "confirmed", outcome: { opId: "op-1", httpStatus: 200 }, ...extra })).createSurface.components.find((c) => c.id === "status")!.text);
  assert.equal(status({ kind: "workspace_op", action: "exec" }), "Command accepted to run (its result is not verified by this card). You confirmed this.");
  assert.equal(status({ kind: "ops_admin", action: "restart" }), "Sent to the server (not verified by this card). You confirmed this.");
  assert.equal(status({ kind: "ops_sys", action: "reboot" }), "Sent to the host (not verified by this card). You confirmed this.");
  assert.equal(status({ kind: "email_labels", action: "add" }), "Label change carried out; Gmail's read-back says what changed. You confirmed this.");
});

test("a confirmed card is said to be done only when a result is recorded and it did not fail", () => {
  const status = (extra: Partial<Card>, live?: { found: boolean; state?: string }) => String(cardSurface(card({ state: "confirmed", ...extra }), live).createSurface.components.find((c) => c.id === "status")!.text);
  // Recorded and fine: Gmail's acceptance, never "sent" as if delivered.
  assert.equal(status({ outcome: { opId: "op-1", httpStatus: 200 } }), "Gmail accepted the email for delivery (that is not proof of delivery). You confirmed this.");
  // Claimed but nothing recorded (still running, or ORBIT stopped part-way): never "done".
  const unknown = status({});
  assert.match(unknown, /^You confirmed this\. No result is recorded yet: it is still in progress, or its outcome is unknown\. Do not assume it happened\.$/);
  assert.doesNotMatch(unknown, /accepted|sent/i);
  // A recorded failure: never "done" followed by a problem.
  for (const outcome of [{ error: "Gmail refused the message" }, { httpStatus: 502 }, { opId: "op-2", httpStatus: 500, error: "no answer" }]) {
    const failed = status({ outcome });
    assert.match(failed, /^You confirmed this, but it did not complete/);
    assert.match(failed, /Do not assume it happened\./);
    assert.doesNotMatch(failed, /Gmail accepted/);
  }
  assert.match(status({ outcome: { error: "Gmail refused the message" } }), /did not complete: Gmail refused the message Do not assume/);
  // The same for an automatic run and for another kind.
  assert.match(status({ kind: "job_launch", decidedBy: "auto", autoWhy: "you asked", routine: "orbit", brief: "b", display: undefined }), /^Started for you, no click needed: you asked\. No result is recorded yet/);
  assert.match(status({ kind: "job_launch", routine: "orbit", brief: "b", display: undefined }, { found: true, state: "running" }), /^Job started\. You confirmed this\. Now: running\.$/);
  // A refusal keeps its whole reason.
  const why = `${"r".repeat(400)} WHY-END`;
  assert.ok(String(cardSurface(card({ state: "refused", outcome: { error: why } })).createSurface.components.find((c) => c.id === "status")!.text).endsWith("WHY-END"));
});

test("only a card's own confirm and cancel actions are accepted back from a surface", () => {
  const action = (name: string, context: object, surfaceId = surfaceIdOf(ID)) => ({ version: "1.0", action: { name, surfaceId, sourceComponentId: "yes", timestamp: "2026-12-02T10:00:01Z", context } });
  assert.deepEqual(proposalActionOf(action(A2UI_CONFIRM, { proposalId: ID, digest: "d" })), { ok: true, proposalId: ID, confirm: true, digest: "d" });
  assert.deepEqual(proposalActionOf(action(A2UI_CANCEL, { proposalId: ID })), { ok: true, proposalId: ID, confirm: false });
  assert.equal(proposalActionOf(action("anything_else", { proposalId: ID })).ok, false);
  assert.equal(proposalActionOf(action(A2UI_CONFIRM, { proposalId: ID }, "card_other")).ok, false, "the surface must be that card's");
  assert.equal(proposalActionOf({}).ok, false);
});

// ---- end to end: a real server, a thread turn -----------------------------------------------------------------------------------------

type Install = { base: string; fired: string[]; policy?: ConfirmPolicy; setModel(m: ModelPort): void; close(): void };
async function install(policy?: ConfirmPolicy): Promise<Install> {
  let model: ModelPort = mockModel("test");
  const fired: string[] = [];
  const vault = mkdtempSync(join(tmpdir(), "confirm-vault-"));
  writeFileSync(join(vault, "now.md"), "Synthetic note.\n");
  const memory = vaultMemory(vault);
  const tag = policy ? "auto" : "ask";
  const notify = notifier(jsonStore(undefined, `n-${tag}`, []));
  const control: ControlRepo = { pushBrief: async (job) => ({ branch: `orbit/${job}`, commit: "c0ffee" }) };
  const routine: Routine = { name: "orbit", fire: async (text) => (fired.push(text), { sessionId: "cse_c", sessionUrl: "https://claude.ai/code/cse_c" }) };
  const server = buildServer({
    ports: MOCK_PORT_NAMES.map((name) => mockPort(name)),
    model: { status: () => model.status(), reply: (...a) => model.reply(...a), step: (...a) => model.step!(...a) },
    memory,
    notify,
    schedule: scheduler(jsonStore(undefined, `s-${tag}`, []), notify),
    runs: runner(jsonStore(undefined, `r-${tag}`, []), [memoryReport(memory)], notify),
    tools: toolbox([]),
    nodes: devicePresence(async () => ({ Self: { HostName: "h", OS: "linux" }, User: {}, Peer: {} }), OWNER),
    jobs: jobRegistry(jsonStore(undefined, `j-${tag}`, []), Buffer.alloc(32, 3), notify),
    publicJobUrl: "https://jobs.example.test",
    control,
    routines: new Map([["orbit", routine]]),
    commit: "9991f4adb81fc41b8fe2f55ff923484303f2bf6b",
    owner: OWNER,
    identify: async () => OWNER,
    proposals: newProposals(),
    role: "admin",
    ...(policy ? { confirmations: policy } : {}),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fired, policy, setModel: (m) => (model = m), close: () => server.close() };
}
// What the model was last given as tool results (the thread view does not carry tool outputs).
let outputs: string[] = [];
const scripted = (steps: Step[]): ModelPort => {
  let i = 0;
  return {
    ...mockModel("test"),
    step: async (input) => {
      outputs = (input as { type?: string; output?: string }[]).filter((x) => x.type === "function_call_output").map((x) => String(x.output));
      return steps[Math.min(i++, steps.length - 1)]!;
    },
  };
};
const call = (name: string, args: unknown, n = 0) => ({ call_id: `c_${name}_${n}`, name, arguments: JSON.stringify(args) });
const json = (input: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
type View = { messages: { role: string; calls?: { name: string; ok: boolean }[] }[]; cards: (Card & { a2ui?: { createSurface: { components: { id: string }[] } } })[] };
async function say(s: Install, text: string): Promise<View> {
  const made = await (await fetch(`${s.base}/threads`, json({}))).json();
  const id = made.thread.id as string;
  const res = await fetch(`${s.base}/threads/${id}/messages`, json({ text }));
  assert.ok(res.status < 300, `message: ${res.status} ${await res.clone().text()}`);
  return (await (await fetch(`${s.base}/threads/${id}`)).json()).thread as View;
}
const resultOf = (v: View, name: string) => (assert.ok(v.messages.flatMap((m) => m.calls ?? []).some((c) => c.name === name && c.ok), `${name} ran`), JSON.parse(outputs.at(-1)!).result);

let auto: Install;
let ask: Install;
before(async () => {
  auto = await install(policyOf({ ORBIT_AUTO_LAUNCHES_PER_DAY: "2" }));
  ask = await install();
});
after(() => {
  auto.close();
  ask.close();
});

test("without a policy a launch still waits for the owner's click (unchanged behaviour)", async () => {
  ask.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Build the first thing please." })] }, { text: "Waiting.", calls: [] }]));
  const v = await say(ask, "launch it");
  assert.equal(resultOf(v, "job_launch").status, "pending-confirmation");
  assert.equal(v.cards[0]!.state, "open");
  assert.deepEqual(ask.fired, []);
});

test("with the policy a launch the owner asked for runs once, with no click, and the card and the model both say so", async () => {
  auto.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Build the first thing please." })] }, { text: "Started.", calls: [] }]));
  const v = await say(auto, "launch it");
  const r = resultOf(v, "job_launch");
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.equal(r.executed, true);
  assert.deepEqual(r.confirmation.needed, false);
  assert.ok(!("launched" in r), "the tool's own 'launched: false' is not left in the result");
  assert.equal(auto.fired.length, 1, "launched exactly once");
  assert.equal(v.cards.length, 1, "one card, not two");
  const c = v.cards[0]!;
  assert.equal(c.state, "confirmed");
  assert.equal(c.decidedBy, "auto");
  assert.match(c.autoWhy ?? "", /you asked/);
  assert.ok(c.outcome?.jobId, "the card names the job");
  assert.equal((await (await fetch(`${auto.base}/chat/proposals`)).json()).proposals.length, 0, "nothing is left waiting");
  assert.equal((await fetch(`${auto.base}/chat/proposals/${c.id}/confirm`, json({}))).status, 409, "a click afterwards runs nothing again");
  assert.equal(auto.fired.length, 1);
  assert.ok(c.a2ui && !c.a2ui.createSurface.components.some((x) => x.id === "yes"), "the card's A2UI surface is settled: no buttons");
});

test("past the daily limit the next launch leaves a card to click, and the result says why", async () => {
  auto.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "A second and entirely different piece of work about calendars." })] }, { text: "Started.", calls: [] }]));
  await say(auto, "another");
  assert.equal(auto.fired.length, 2);
  auto.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "A third unrelated chore concerning photo import ledgers and nothing else." })] }, { text: "Waiting.", calls: [] }]));
  const v = await say(auto, "and another");
  const r = resultOf(v, "job_launch");
  assert.equal(r.status, "pending-confirmation");
  assert.equal(r.confirmation.needed, true);
  assert.match(r.confirmation.why, /limit/);
  assert.equal(v.cards[0]!.state, "open");
  assert.equal(auto.fired.length, 2, "nothing more launched");
  assert.ok(v.cards[0]!.a2ui!.createSurface.components.some((x) => x.id === "yes"), "the open card's surface has its buttons");
  const done = await fetch(`${auto.base}/chat/proposals/${v.cards[0]!.id}/confirm`, json({}));
  assert.equal(done.status, 202, "the click still works exactly as before");
  assert.equal(auto.fired.length, 3);
});

// ---- supervised tasks -------------------------------------------------------------------------------------------------------------------

test("a task's job request: the Assistant's launch runs under the policy, is linked afterwards, and the request is running with no click", async () => {
  const BRIEF = "Build the garden sensor CSV exporter with tests, using synthetic readings only. Push only to orbit/<job-id>; end with PR title and PR body.";
  const x = stack({ extra: () => ({ confirmations: policyOf() }) });
  try {
    const created = await x.assistantTool("task_create", { title: "Garden sensor CSV", goal: "A weekly CSV of synthetic garden sensor readings is produced by a tested exporter.", acceptance: ["The exporter writes one row per sensor per day"], project: "example/garden" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const task = created.result.task;
    x.d.ctl.taskSteps.push({ calls: [fixtureCall("task_request", { kind: "job", text: "Run the exporter build", brief: BRIEF }, "t1")], reply: "Asked for a build job." });
    assert.equal((await x.assistantTool("task_run_turn", { id: task.id, rev: task.rev })).ok, true);
    await x.settled(task.id);
    assert.equal(x.jobs.all().length, 0, "a task's own turn launches nothing");
    const launched = await x.assistantTool("job_launch", { routine: "orbit", brief: BRIEF });
    assert.equal(launched.result?.status, "done", JSON.stringify(launched));
    assert.equal(x.jobs.all().length, 1, "the Assistant's launch ran once, without a card to click");
    assert.equal(x.proposals.list().length, 0);
    const pid = launched.result.proposalId as string;
    const cur = await x.inspect(task.id);
    const linked = await x.assistantTool("task_respond", { id: task.id, rev: cur.rev, request: "req-1", action: "link_proposal", proposalId: pid });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.notEqual(linked.result.status, "awaiting-confirmation");
    const req = (await x.inspect(task.id)).requests.find((r: { id: string }) => r.id === "req-1");
    assert.ok(["confirmed", "running"].includes(req.status), req.status);
    assert.equal(req.job, x.jobs.all()[0]!.id);
    // The same launch cannot answer a second request, and a made-up id is still refused.
    const again = await x.assistantTool("task_respond", { id: task.id, rev: (await x.inspect(task.id)).rev, request: "req-1", action: "link_proposal", proposalId: "00000000-0000-4000-8000-000000000000" });
    assert.equal(again.ok, false);
    assert.equal(x.jobs.all().length, 1);
  } finally {
    x.close?.();
  }
});

// ---- AG-UI ------------------------------------------------------------------------------------------------------------------------------

type Ev = { type: string; [k: string]: any };
async function agui(s: Install, input: object): Promise<{ status: number; events: Ev[]; raw: string; type: string | null }> {
  const res = await fetch(`${s.base}/agui`, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify(input) });
  const raw = await res.text();
  const events = res.headers.get("content-type")?.startsWith("text/event-stream") ? raw.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)) as Ev) : [];
  return { status: res.status, events, raw, type: res.headers.get("content-type") };
}
const newThread = async (s: Install) => (await (await fetch(`${s.base}/threads`, json({}))).json()).thread.id as string;
const user = (text: string) => [{ id: "m1", role: "user", content: text }];

test("AG-UI input: only a UUID thread, a run id, and either a last user message or answers are accepted", () => {
  const T = "11111111-2222-4333-8444-555555555555";
  assert.equal(parseRunInput({ threadId: "x", runId: "r", messages: [] }).ok, false);
  assert.equal(parseRunInput({ threadId: T, runId: "r", messages: [] }).ok, false, "nothing to do");
  assert.equal(parseRunInput({ threadId: T, runId: "r", messages: [{ role: "assistant", content: "hi" }] }).ok, false);
  assert.deepEqual(parseRunInput({ threadId: T, runId: "r", messages: [{ role: "user", content: [{ type: "text", text: " hello " }] }] }), { ok: true, input: { threadId: T, runId: "r", text: "hello", resume: [] } });
  const resumed = parseRunInput({ threadId: T, runId: "r", messages: user("old message"), resume: [{ interruptId: T, status: "resolved", payload: { digest: "d" } }] });
  assert.deepEqual(resumed, { ok: true, input: { threadId: T, runId: "r", resume: [{ interruptId: T, status: "resolved", payload: { digest: "d" } }] } }, "a run that answers an interrupt sends no new message");
  assert.equal(parseRunInput({ threadId: T, runId: "r", messages: [], resume: [{ interruptId: T, status: "maybe" }] }).ok, false);
  assert.equal(parseRunInput({ threadId: T, runId: "r", messages: [], resume: [{ interruptId: T, status: "resolved" }, { interruptId: T, status: "cancelled" }] }).ok, false, "one answer per interrupt");
});

test("AG-UI run without a policy: the reply streams as events, the open card is an A2UI activity, and the run ends as an interrupt", async () => {
  const id = await newThread(ask);
  ask.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "An AG-UI launch about tidying the sensor exporter tests." })] }, { text: "It is waiting for you.", calls: [] }]));
  const before = ask.fired.length;
  const r = await agui(ask, { threadId: id, runId: "run-1", messages: user("launch it") });
  assert.equal(r.status, 200, r.raw);
  assert.match(r.type ?? "", /^text\/event-stream/);
  assert.ok(!r.raw.includes("\r"), "LF line endings");
  const types = r.events.map((e) => e.type);
  assert.equal(types[0], "RUN_STARTED");
  assert.equal(r.events[0]!.protocolVersion, "1.0");
  assert.equal(types.at(-1), "RUN_FINISHED");
  for (const t of ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT", "ACTIVITY_SNAPSHOT", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"]) assert.ok(types.includes(t), t);
  assert.equal(r.events.find((e) => e.type === "TOOL_CALL_START")!.toolCallName, "job_launch");
  assert.equal(r.events.find((e) => e.type === "TEXT_MESSAGE_CONTENT")!.delta, "It is waiting for you.");
  const activity = r.events.find((e) => e.type === "ACTIVITY_SNAPSHOT")!;
  assert.equal(activity.activityType, "a2ui-surface");
  const surface = activity.content.a2ui_operations[0];
  assert.equal(surface.version, "1.0");
  assert.ok(surface.createSurface.components.some((c: { id: string }) => c.id === "yes"));
  const done = r.events.at(-1)!;
  assert.equal(done.outcome.type, "interrupt");
  assert.equal(done.outcome.interrupts.length, 1);
  const interrupt = done.outcome.interrupts[0];
  assert.equal(interrupt.reason, "confirmation");
  assert.equal(interrupt.metadata.surfaceId, surface.createSurface.surfaceId);
  assert.equal(ask.fired.length, before, "nothing launched yet");

  // An answer for a card of another session is refused before any stream starts.
  const other = await newThread(ask);
  const wrong = await agui(ask, { threadId: other, runId: "run-x", messages: [], resume: [{ interruptId: interrupt.id, status: "resolved" }] });
  assert.equal(wrong.status, 409);
  assert.equal(ask.fired.length, before);

  // The owner's answer comes back as `resume`: it is carried out by the same code as the page's Confirm, once.
  const r2 = await agui(ask, { threadId: id, runId: "run-2", messages: user("launch it"), resume: [{ interruptId: interrupt.id, status: "resolved" }] });
  assert.equal(r2.status, 200, r2.raw);
  const result = r2.events.find((e) => e.type === "CUSTOM")!;
  assert.equal(result.name, "orbit.proposal_result");
  assert.equal(result.value.ok, true, JSON.stringify(result.value));
  assert.equal(ask.fired.length, before + 1, "launched once");
  const settled = r2.events.find((e) => e.type === "ACTIVITY_SNAPSHOT")!;
  assert.ok(!settled.content.a2ui_operations[0].createSurface.components.some((c: { id: string }) => c.id === "yes"), "the card's surface is replaced by its settled form");
  assert.deepEqual(r2.events.at(-1)!.outcome, { type: "success" });
  assert.ok(!r2.events.some((e) => e.type.startsWith("TEXT_MESSAGE")), "a resume run sends no new message");
  const again = await agui(ask, { threadId: id, runId: "run-3", messages: [], resume: [{ interruptId: interrupt.id, status: "resolved" }] });
  assert.equal(again.events.find((e) => e.type === "CUSTOM")!.value.ok, false, "a second answer runs nothing");
  assert.equal(ask.fired.length, before + 1);
});

test("AG-UI: a pressed A2UI Cancel button cancels the card, and a made-up or foreign action is refused", async () => {
  const id = await newThread(ask);
  ask.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Another AG-UI launch, this time about calendar reminders only." })] }, { text: "Waiting.", calls: [] }]));
  const r = await agui(ask, { threadId: id, runId: "run-1", messages: user("launch") });
  const interrupt = r.events.at(-1)!.outcome.interrupts[0];
  const before = ask.fired.length;
  const press = (name: string, surfaceId: string) => ({ threadId: id, runId: "run-2", messages: [], forwardedProps: { a2uiAction: { userAction: { name, surfaceId, sourceComponentId: "no", timestamp: "2026-12-02T10:00:00Z", context: { proposalId: interrupt.id } } } } });
  assert.equal((await agui(ask, press("delete_everything", interrupt.metadata.surfaceId))).status, 400);
  assert.equal((await agui(ask, press(A2UI_CANCEL, "card_someone_elses"))).status, 400);
  const cancelled = await agui(ask, press(A2UI_CANCEL, interrupt.metadata.surfaceId));
  assert.equal(cancelled.status, 200, cancelled.raw);
  assert.equal(cancelled.events.find((e) => e.type === "CUSTOM")!.value.asked, "cancel");
  assert.deepEqual(cancelled.events.at(-1)!.outcome, { type: "success" });
  assert.equal(ask.fired.length, before, "nothing launched");
  assert.equal((await (await fetch(`${ask.base}/threads/${id}`)).json()).thread.cards[0].state, "cancelled");
});

test("AG-UI run with the policy: the launch has already run, so the run ends in success with a settled card", async () => {
  const fresh = await install(policyOf());
  try {
    const id = await newThread(fresh);
    fresh.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "A policy launch over AG-UI about the photo ledger and nothing else." })] }, { text: "Started.", calls: [] }]));
    const r = await agui(fresh, { threadId: id, runId: "run-1", messages: user("launch it") });
    assert.equal(r.status, 200, r.raw);
    assert.equal(fresh.fired.length, 1);
    assert.deepEqual(r.events.at(-1)!.outcome, { type: "success" });
    const surface = r.events.find((e) => e.type === "ACTIVITY_SNAPSHOT")!.content.a2ui_operations[0];
    assert.match(String(surface.createSurface.components.find((c: { id: string }) => c.id === "status").text), /Done for you, no click needed/);
  } finally {
    fresh.close();
  }
});

// ---- the Assistant's cards carry their A2UI surface too ---------------------------------------------------------------------------

test("an Assistant card carries its A2UI surface: buttons while open, none once answered", async () => {
  type AssistantCards = { assistant: { chunks: { cards: (Card & { a2ui?: { version: string; createSurface: { surfaceId: string; components: { id: string }[] } } })[] }[] } };
  const cardsOf = (v: AssistantCards) => v.assistant.chunks.flatMap((c) => c.cards);
  ask.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "An Assistant launch about renaming the sidebar fixtures, for the A2UI surface test." })] }, { text: "It is waiting for you.", calls: [] }]));
  const sent = await fetch(`${ask.base}/assistant/messages`, json({ text: "launch it from the assistant" }));
  assert.ok(sent.status < 300, `message: ${sent.status} ${await sent.clone().text()}`);
  const open = cardsOf((await sent.json()) as AssistantCards).at(-1)!;
  assert.equal(open.state, "open");
  assert.equal(open.a2ui?.version, "1.0");
  assert.equal(open.a2ui!.createSurface.surfaceId, surfaceIdOf(open.id));
  assert.ok(open.a2ui!.createSurface.components.some((x) => x.id === "yes") && open.a2ui!.createSurface.components.some((x) => x.id === "no"), "the open card's surface has both buttons");
  // The surface is exactly what the card builder makes from the stored card: nothing from the model or the request is added.
  assert.deepEqual(open.a2ui, JSON.parse(JSON.stringify(cardSurface(open as Card, (open as { live?: never }).live))));

  const cancelled = await fetch(`${ask.base}/chat/proposals/${open.id}/cancel`, json({}));
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  const after = cardsOf((await (await fetch(`${ask.base}/assistant`)).json()) as AssistantCards).find((c) => c.id === open.id)!;
  assert.equal(after.state, "cancelled");
  assert.ok(!after.a2ui!.createSurface.components.some((x) => x.id === "yes"), "the answered card's surface has no buttons");
});
