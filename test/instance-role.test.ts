import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { proposals as newProposals } from "../src/agent.ts";
import type { ChatTool } from "../src/agent.ts";
import { chatTools } from "../src/chat-tools.ts";
import { HOST_INVENTORY_TOOL } from "../src/host-inventory.ts";
import { jobs as jobRegistry } from "../src/jobs.ts";
import type { ControlRepo, Routine } from "../src/launcher.ts";
import { vaultMemory } from "../src/memory.ts";
import { mockModel } from "../src/model.ts";
import type { ModelPort, Step } from "../src/model.ts";
import { nodes as devicePresence } from "../src/nodes.ts";
import { notifier } from "../src/notify.ts";
import { loadPersona } from "../src/persona.ts";
import { PHOTO_TOOL_NAMES } from "../src/photo-access.ts";
import { ADMIN_PORTS, adminPortOfProposal, adminPortOfTool, decide } from "../src/policy.ts";
import type { InstanceRole } from "../src/policy.ts";
import { MOCK_PORT_NAMES, mockPort } from "../src/ports.ts";
import { PR_INSPECT_TOOL_NAMES } from "../src/pr-inspect.ts";
import { memoryReport, runner } from "../src/runs.ts";
import { scheduler } from "../src/schedule.ts";
import { buildServer } from "../src/server.ts";
import { SESSION_TOOL_NAMES } from "../src/sessions.ts";
import { jsonStore } from "../src/store.ts";
import { TASK_ASSISTANT_TOOL_NAMES } from "../src/task-supervisor.ts";
import { toolbox } from "../src/tools.ts";
import { WORKSPACE_ADMIN_TOOL_NAMES } from "../src/workspace/admin.ts";
import { WORKSPACE_TOOL_NAMES } from "../src/workspace/service.ts";

// The admin/non-admin boundary (src/policy.ts InstanceRole). ORBIT is the admin install; Nova and later specializations are standard
// installs. The role is trusted startup configuration (persona.json), so these tests use synthetic owners and roles only: a standard
// install's owner cannot launch or steer jobs, approve privileged proposals or use operator tools, even when a client or the model names
// them; the admin install keeps its proposal path, still behind the owner's confirmation; ordinary tools keep working on both.

// ---- policy decisions -------------------------------------------------------------------------------------------------------------

test("a standard install refuses every admin port to its owner; the admin install allows them to the owner only", () => {
  for (const port of ADMIN_PORTS) {
    for (const action of ["launch", "steer", "register", "confirm", "list", "get"]) {
      const std = decide(port, action, true, "standard");
      assert.equal(std.allow, false, `${port}.${action} on a standard install`);
      assert.match(std.reason, /admin install/);
      assert.equal(decide(port, action, true, "admin").allow, true, `${port}.${action} for the admin owner`);
      assert.equal(decide(port, action, false, "admin").allow, false, `${port}.${action} for a non-owner on the admin install`);
    }
  }
});

test("a standard install still gives its owner the ordinary ports, and the agent port refuses only admin tools", () => {
  for (const port of ["memory", "vault", "notify", "threads", "assistant", "sessions", "attachments", "tasks", "integrations", "proposals"]) {
    assert.equal(decide(port, "read", true, "standard").allow, true, port);
    assert.equal(decide(port, "read", false, "standard").allow, false, `${port} stays owner-only`);
  }
  for (const tool of ["memory_search", "memory_read", "notify", "vault_propose_edit", "calendar_upcoming", "email_list", "task_respond"]) assert.equal(decide("agent", tool, true, "standard").allow, true, tool);
  for (const tool of ["job_launch", "job_steer", "jobs_list", "research_launch", "ops_admin_restart", "fs_write", "pr_diff", "orbit_config_view"]) {
    assert.equal(decide("agent", tool, true, "standard").allow, false, tool);
    assert.equal(decide("agent", tool, true, "admin").allow, true, tool);
  }
  assert.equal(decide("chat", "chat", false, "standard").allow, true, "open chat replies are unchanged");
});

test("anything that is not exactly the admin role is treated as standard (fails closed)", () => {
  for (const role of ["Admin", "root", "", "admin "]) assert.equal(decide("jobs", "launch", true, role as InstanceRole).allow, false, String(role));
});

test("the tool classification covers every operator tool family and leaves the ordinary ones alone", () => {
  const jobsDeps = { memory: vaultMemory(mkdtempSync(join(tmpdir(), "role-vault-"))), toolbox: toolbox([]), notify: notifier(jsonStore(undefined, "rn", [])), proposals: newProposals(), jobs: jobRegistry(jsonStore(undefined, "rj", []), Buffer.alloc(32, 2), notifier(jsonStore(undefined, "rn2", []))), launchable: () => ({ routines: ["orbit"] }) };
  const jobTools = chatTools(jobsDeps as Parameters<typeof chatTools>[0]).map((t) => t.name).filter((n) => n.startsWith("job"));
  assert.ok(jobTools.includes("job_launch") && jobTools.includes("job_steer"), "the job tools are built");
  const admin = [...jobTools, "research_launch", "research_result", "routines_list", "job_summary_read", HOST_INVENTORY_TOOL, "ops_orbit_logs", ...WORKSPACE_TOOL_NAMES, ...WORKSPACE_ADMIN_TOOL_NAMES, ...PR_INSPECT_TOOL_NAMES, "orbit_config_view"];
  for (const name of admin) assert.ok(adminPortOfTool(name), `${name} is an admin tool`);
  const ordinary = [...SESSION_TOOL_NAMES, ...PHOTO_TOOL_NAMES, ...TASK_ASSISTANT_TOOL_NAMES, "memory_search", "memory_read", "memory_read_page", "notify", "github_repo_status", "calendar_upcoming", "calendar_search", "email_list", "email_read", "email_draft", "vault_propose_edit"];
  for (const name of ordinary) assert.equal(adminPortOfTool(name), undefined, `${name} is an ordinary tool`);
  for (const kind of ["job_launch", "job_steer", "ops_admin", "ops_sys", "workspace_op"]) assert.ok(adminPortOfProposal(kind), kind);
  assert.equal(adminPortOfProposal("vault_edit"), undefined, "a vault edit is an ordinary owner approval");
});

test("persona role: only the literal admin makes the admin install, missing is standard, anything else stops startup", () => {
  const dir = (json: unknown) => {
    const d = mkdtempSync(join(tmpdir(), "role-persona-"));
    writeFileSync(join(d, "persona.json"), JSON.stringify(json));
    return d;
  };
  assert.equal(loadPersona(dir({ name: "Nova" })).role, "standard");
  assert.equal(loadPersona(dir({ name: "ORBIT", role: "admin" })).role, "admin");
  assert.equal(loadPersona(dir({ name: "Nova", role: "standard" })).role, "standard");
  for (const bad of ["Admin", "owner", true, 1]) assert.throws(() => loadPersona(dir({ role: bad })), /role is not valid/, String(bad));
});

// ---- through the server -----------------------------------------------------------------------------------------------------------

type Install = { base: string; fired: string[]; offered: string[][]; props: ReturnType<typeof newProposals>; setModel: (m: ModelPort) => void; setCaller: (c: string) => void; close: () => void };

const OWNER = "owner@example.test";
async function install(role: InstanceRole): Promise<Install> {
  const fired: string[] = [];
  const offered: string[][] = [];
  let model: ModelPort = mockModel("test");
  let caller = OWNER;
  const vault = mkdtempSync(join(tmpdir(), "role-vault-"));
  writeFileSync(join(vault, "now.md"), "Synthetic note for the role tests.\n");
  const memory = vaultMemory(vault);
  const notify = notifier(jsonStore(undefined, `n-${role}`, []));
  const control: ControlRepo = { pushBrief: async (job) => ({ branch: `orbit/${job}`, commit: "c0ffee" }) };
  const routine: Routine = { name: "orbit", fire: async (text) => (fired.push(text), { sessionId: "cse_role", sessionUrl: "https://claude.ai/code/cse_role" }) };
  const props = newProposals();
  const server = buildServer({
    ports: MOCK_PORT_NAMES.map((name) => mockPort(name)),
    model: {
      status: () => model.status(),
      reply: (...a) => model.reply(...a),
      step: (input, limits, notes, tools, o) => (offered.push((tools as ChatTool[]).map((t) => t.name)), model.step!(input, limits, notes, tools, o)),
    },
    memory,
    notify,
    schedule: scheduler(jsonStore(undefined, `s-${role}`, []), notify),
    runs: runner(jsonStore(undefined, `r-${role}`, []), [memoryReport(memory)], notify),
    tools: toolbox([]),
    nodes: devicePresence(async () => ({ Self: { HostName: "h", OS: "linux" }, User: {}, Peer: {} }), OWNER),
    jobs: jobRegistry(jsonStore(undefined, `j-${role}`, []), Buffer.alloc(32, 3), notify),
    publicJobUrl: "https://jobs.example.test",
    control,
    routines: new Map([["orbit", routine]]),
    commit: "9991f4adb81fc41b8fe2f55ff923484303f2bf6b",
    owner: OWNER,
    identify: async () => caller,
    proposals: props,
    role,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    fired,
    offered,
    props,
    setModel: (m) => (model = m),
    setCaller: (c) => (caller = c),
    close: () => server.close(),
  };
}

// `seen`: what each model step was sent, so a test can read the tool results the model got (the standard install's /chat answer
// carries no tool calls: they are diagnostics for the admin role only, src/post-details.ts).
let seen: string[] = [];
const scripted = (steps: Step[]): ModelPort => {
  let i = 0;
  seen = [];
  return { ...mockModel("test"), step: async (...a: unknown[]) => (seen.push(JSON.stringify(a)), steps[Math.min(i++, steps.length - 1)]) } as ModelPort;
};
const call = (name: string, args: unknown) => ({ call_id: `c_${name}`, name, arguments: JSON.stringify(args) });
const json = (input: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
const chat = (s: Install) => fetch(`${s.base}/chat`, json({ messages: [{ role: "user", content: "launch a build job" }] }));

let std: Install;
let adm: Install;
before(async () => {
  std = await install("standard");
  adm = await install("admin");
});
after(() => {
  std.close();
  adm.close();
});

test("standard install: the owner's model is never offered the admin tools, and still gets the ordinary ones", async () => {
  std.offered.length = 0;
  std.setModel(scripted([{ text: "Hello.", calls: [] }]));
  assert.equal((await chat(std)).status, 200);
  const names = std.offered.at(-1)!;
  assert.ok(names.includes("memory_search") && names.includes("notify"), names.join(","));
  for (const n of names) assert.equal(adminPortOfTool(n), undefined, `${n} must not be offered on a standard install`);
});

test("standard install: a job_launch or job_steer the model names anyway is refused at dispatch, and nothing is proposed or launched", async () => {
  std.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Do X." }), call("job_steer", { job: "x", text: "go" })] }, { text: "Could not.", calls: [] }]));
  const body = await (await chat(std)).json();
  assert.equal(body.calls, undefined, "a standard install's answer carries no tool calls");
  const results = seen.at(-1)!;
  for (const id of ["c_job_launch", "c_job_steer"]) assert.match(results, new RegExp(`${id}[^}]*?\\\\"ok\\\\":false`), `${id} must be refused at dispatch`);
  assert.deepEqual(body.proposals ?? [], []);
  assert.deepEqual(std.props.list(), []);
  assert.deepEqual(std.fired, []);
});

test("standard install: an ordinary tool call still runs", async () => {
  std.setModel(scripted([{ text: "", calls: [call("memory_search", { query: "synthetic" })] }, { text: "Found it.", calls: [] }]));
  const body = await (await chat(std)).json();
  assert.equal(body.reply.value, "Found it.");
  assert.equal(body.calls, undefined, "a standard install's answer carries no tool calls");
  assert.match(seen.at(-1)!, /c_memory_search[^}]*?\\"ok\\":true/);
});

test("standard install: the job and launch routes refuse the owner, whatever the client sends", async () => {
  const checks: [string, RequestInit | undefined][] = [
    ["/jobs/launch", json({ routine: "orbit", brief: "Do X.", role: "admin", admin: true })],
    ["/jobs", json({ id: "synthetic-job-1" })],
    ["/jobs/synthetic-job-1/steer", json({ text: "go" })],
    ["/jobs", undefined],
  ];
  for (const [path, init] of checks) {
    const res = await fetch(`${std.base}${path}`, { ...init, headers: { ...(init?.headers ?? {}), "x-orbit-role": "admin" } });
    assert.equal(res.status, 403, path);
    assert.match((await res.json()).error, /admin install/, path);
  }
  assert.deepEqual(std.fired, []);
});

test("standard install: a job launch or steer proposal surfaced to the owner cannot be confirmed; the proposal list hides it", async () => {
  const launch = std.props.propose({ kind: "job_launch", routine: "orbit", brief: "Do X." });
  const steer = std.props.propose({ kind: "job_steer", job: "synthetic-job-1", text: "go" } as Parameters<typeof std.props.propose>[0]);
  for (const p of [launch, steer]) {
    for (const action of ["confirm", "cancel"]) {
      const res = await fetch(`${std.base}/chat/proposals/${p.id}/${action}`, json({}));
      assert.equal(res.status, 403, `${p.kind} ${action}`);
    }
    assert.ok(std.props.peek(p.id), "the refused proposal was not spent");
  }
  const list = await fetch(`${std.base}/chat/proposals`);
  assert.equal(list.status, 200, "the owner can still list proposals");
  assert.deepEqual((await list.json()).proposals, []);
  assert.deepEqual(std.fired, []);
});

test("admin install: the owner is offered job_launch, it only proposes, and only the owner's confirmation launches", async () => {
  adm.offered.length = 0;
  adm.setCaller(OWNER);
  adm.setModel(scripted([{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Do X." })] }, { text: "Proposed.", calls: [] }]));
  const body = await (await chat(adm)).json();
  assert.ok(adm.offered[0].includes("job_launch") && adm.offered[0].includes("job_steer"));
  assert.equal(body.calls[0].ok, true, JSON.stringify(body.calls[0]));
  const id = body.proposals[0].id;
  assert.deepEqual(adm.fired, [], "a proposal launches nothing");
  adm.setCaller("someone-else@example.test");
  assert.equal((await fetch(`${adm.base}/chat/proposals/${id}/confirm`, json({}))).status, 403, "only the owner can confirm");
  assert.deepEqual(adm.fired, []);
  adm.setCaller(OWNER);
  const res = await fetch(`${adm.base}/chat/proposals/${id}/confirm`, json({}));
  assert.equal(res.status, 202);
  assert.equal(adm.fired.length, 1, "the confirmation launched it once");
});

test("admin install: a non-owner gets no tools and the job routes stay owner-only", async () => {
  adm.offered.length = 0;
  adm.setCaller("someone-else@example.test");
  adm.setModel(scripted([{ text: "Hi.", calls: [] }]));
  await chat(adm);
  assert.deepEqual(adm.offered, [], "no tool step for a non-owner");
  assert.equal((await fetch(`${adm.base}/jobs/launch`, json({ routine: "orbit", brief: "Do X." }))).status, 403);
  adm.setCaller(OWNER);
});
