import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { proposals as newProposals } from "../src/agent.ts";
import { identifyChain, identityMethods } from "../src/identity.ts";
import type { Identify } from "../src/identity.ts";
import { jobs as jobRegistry } from "../src/jobs.ts";
import { vaultMemory } from "../src/memory.ts";
import { mockModel } from "../src/model.ts";
import { nodes as devicePresence } from "../src/nodes.ts";
import { notifier } from "../src/notify.ts";
import { readFileSync } from "node:fs";
import { BASE_LOOK, PERSONA, personaLook } from "../src/persona.ts";
import type { InstanceRole } from "../src/policy.ts";
import { MOCK_PORT_NAMES, mockPort } from "../src/ports.ts";
import { memoryReport, runner } from "../src/runs.ts";
import { scheduler } from "../src/schedule.ts";
import { APP_API_VERSION, buildServer } from "../src/server.ts";
import { jsonStore } from "../src/store.ts";
import { toolbox } from "../src/tools.ts";

// App access (docs/app-access.md). The owner check is the gate in front of every privileged action and every confirmation, so these
// tests pin two things with synthetic logins only: the identity chain can never say more than its methods do (it fails closed on
// everything that is not a clear answer), and GET /app/hello tells a client which agent this is and whether it is recognised without
// naming anyone or opening anything.

const OWNER = "owner@example.test";
const OTHER = "someone-else@example.test";
const req = {} as IncomingMessage;
const says = (login: string | undefined): Identify => async () => login;

// ---- the chain --------------------------------------------------------------------------------------------------------------------

test("an empty chain identifies nobody", async () => {
  const chain = identifyChain([]);
  assert.equal(await chain(req), undefined);
  assert.deepEqual(chain.methods, []);
});

test("the first method that names a login answers, and later methods are not asked", async () => {
  let asked = 0;
  const chain = identifyChain([
    { name: "first", identify: says(undefined) },
    { name: "second", identify: says(OTHER) },
    { name: "third", identify: async () => (asked++, OWNER) },
  ]);
  assert.equal(await chain(req), OTHER);
  assert.equal(asked, 0, "a later method must not turn someone else into the owner");
  assert.deepEqual(chain.methods, ["first", "second", "third"]);
});

test("a method that throws, rejects or answers with anything but a non-empty string is unknown", async () => {
  const bad: Identify[] = [
    () => {
      throw new Error("sync failure");
    },
    async () => {
      throw new Error("async failure");
    },
    says(""),
    (async () => null) as unknown as Identify,
    (async () => true) as unknown as Identify,
    (async () => ({ login: OWNER })) as unknown as Identify,
    (async () => [OWNER]) as unknown as Identify,
  ];
  for (const [i, identify] of bad.entries()) {
    assert.equal(await identifyChain([{ name: "bad", identify }])(req), undefined, `case ${i} must be unknown`);
    // The failure of one method is not an answer: the next one is still asked.
    assert.equal(await identifyChain([{ name: "bad", identify }, { name: "good", identify: says(OTHER) }])(req), OTHER, `case ${i} must fall through`);
  }
});

test("a method that never settles is unknown after its deadline", async () => {
  const hung: Identify = () => new Promise(() => {});
  const started = Date.now();
  assert.equal(await identifyChain([{ name: "hung", identify: hung }], 30)(req), undefined);
  assert.ok(Date.now() - started < 2000);
  // An answer that arrives after the deadline is not used.
  const late: Identify = () => new Promise((r) => setTimeout(() => r(OWNER), 120));
  assert.equal(await identifyChain([{ name: "late", identify: late }], 30)(req), undefined);
});

test("method names are unique lowercase slugs, or startup stops", () => {
  for (const name of ["", "Tailnet", "tail net", "1st", "a".repeat(40), "tailnet\n"]) assert.throws(() => identifyChain([{ name, identify: says(OWNER) }]), /lowercase slug/, JSON.stringify(name));
  assert.throws(() => identifyChain([{ name: "tailnet", identify: says(OWNER) }, { name: "tailnet", identify: says(OWNER) }]), /unique/);
});

test("the method list cannot be changed after the chain is built, and a bare Identify offers none", () => {
  const chain = identifyChain([{ name: "tailnet", identify: says(OWNER) }]);
  assert.throws(() => (chain.methods as string[]).push("extra"));
  assert.deepEqual(identityMethods(chain), ["tailnet"]);
  assert.deepEqual(identityMethods(says(OWNER)), []);
});

// ---- the server -------------------------------------------------------------------------------------------------------------------

type Rig = { base: string; setCaller: (login: string | undefined) => void; setBroken: (b: boolean) => void; close: () => void };

async function rig(role: InstanceRole): Promise<Rig> {
  let caller: string | undefined = OWNER;
  let broken = false;
  const vault = mkdtempSync(join(tmpdir(), "app-access-vault-"));
  writeFileSync(join(vault, "now.md"), "Synthetic note for the app access tests.\n");
  const memory = vaultMemory(vault);
  const notify = notifier(jsonStore(undefined, `n-app-${role}`, []));
  const model = mockModel("test");
  const server = buildServer({
    ports: MOCK_PORT_NAMES.map((name) => mockPort(name)),
    model,
    memory,
    notify,
    schedule: scheduler(jsonStore(undefined, `s-app-${role}`, []), notify),
    runs: runner(jsonStore(undefined, `r-app-${role}`, []), [memoryReport(memory)], notify),
    tools: toolbox([]),
    nodes: devicePresence(async () => ({ Self: { HostName: "h", OS: "linux" }, User: {}, Peer: {} }), OWNER),
    jobs: jobRegistry(jsonStore(undefined, `j-app-${role}`, []), Buffer.alloc(32, 3), notify),
    commit: "9991f4adb81fc41b8fe2f55ff923484303f2bf6b",
    owner: OWNER,
    identify: identifyChain([
      {
        name: "tailnet",
        identify: async () => {
          if (broken) throw new Error("tailscaled is not answering");
          return caller;
        },
      },
    ]),
    proposals: newProposals(),
    role,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, setCaller: (l) => (caller = l), setBroken: (b) => (broken = b), close: () => server.close() };
}

let admin: Rig;
let standard: Rig;
before(async () => {
  admin = await rig("admin");
  standard = await rig("standard");
});
after(() => {
  admin.close();
  standard.close();
});

const hello = async (r: Rig) => {
  const res = await fetch(`${r.base}/app/hello`);
  return { res, text: await res.text() };
};

test("GET /app/hello tells the owner which agent this is and that it recognises them", async () => {
  admin.setCaller(OWNER);
  const { res, text } = await hello(admin);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(JSON.parse(text), { api: APP_API_VERSION, id: PERSONA.id, name: PERSONA.name, role: "admin", auth: ["tailnet"], owner: true, look: personaLook(readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8")) });
  const std = await hello(standard);
  assert.equal(JSON.parse(std.text).role, "standard");
});

test("GET /app/hello answers owner:false for anyone else, an unknown caller and a failing lookup, and never names a person", async () => {
  for (const set of [() => admin.setCaller(OTHER), () => admin.setCaller(undefined), () => admin.setCaller(""), () => admin.setBroken(true)]) {
    admin.setCaller(OWNER);
    admin.setBroken(false);
    set();
    const { res, text } = await hello(admin);
    assert.equal(res.status, 200);
    const body = JSON.parse(text);
    assert.equal(body.owner, false);
    assert.deepEqual(Object.keys(body).sort(), ["api", "auth", "id", "look", "name", "owner", "role"]);
    assert.ok(!text.includes(OWNER) && !text.includes(OTHER), "no login is ever sent");
  }
  admin.setBroken(false);
  admin.setCaller(OWNER);
});

test("GET /app/hello is read-only: other methods are refused", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await fetch(`${admin.base}/app/hello`, { method });
    assert.equal(res.status, 405, method);
  }
});

test("the chain in front of the server changes nothing about who gets in", async () => {
  const routes: [string, string, unknown?][] = [
    ["GET", "/threads"],
    ["POST", "/threads", {}],
    ["GET", "/assistant"],
    ["GET", "/notifications"],
    ["GET", "/schedule"],
    ["GET", "/chat/proposals"],
  ];
  const call = (r: Rig, [method, path, body]: [string, string, unknown?]) =>
    fetch(`${r.base}${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  // Not the owner, not identified, and a lookup that fails: all refused on every owner route.
  for (const set of [() => admin.setCaller(OTHER), () => admin.setCaller(undefined), () => admin.setBroken(true)]) {
    admin.setCaller(OWNER);
    admin.setBroken(false);
    set();
    for (const route of routes) assert.equal((await call(admin, route)).status, 403, `${route[0]} ${route[1]}`);
  }
  admin.setBroken(false);
  admin.setCaller(OWNER);
  for (const route of routes) assert.notEqual((await call(admin, route)).status, 403, `${route[0]} ${route[1]} for the owner`);
});

test("a standard install's owner is still refused the admin ports, whatever a client sends", async () => {
  standard.setCaller(OWNER);
  const res = await fetch(`${standard.base}/jobs/launch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ routine: "orbit", brief: "x", role: "admin" }) });
  assert.equal(res.status, 403);
  assert.equal(JSON.parse((await hello(standard)).text).role, "standard");
});

test("the cross-site guard still refuses a state-changing request from another origin, owner or not", async () => {
  admin.setCaller(OWNER);
  for (const origin of ["tauri://localhost", "http://tauri.localhost", "https://evil.example.test"]) {
    const res = await fetch(`${admin.base}/threads`, { method: "POST", headers: { "content-type": "application/json", origin }, body: "{}" });
    assert.equal(res.status, 403, origin);
  }
});

// ---- the look ---------------------------------------------------------------------------------------------------------------------

const HEX = /^#[0-9a-f]{6}$/;
const pageCss = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");

test("the look read from the page with no persona theme is the base palette, and BASE_LOOK matches the page", () => {
  assert.deepEqual(personaLook(pageCss, { themeCss: "" }), BASE_LOOK);
  for (const scheme of [BASE_LOOK.light, BASE_LOOK.dark]) for (const v of Object.values(scheme)) assert.match(v, HEX);
});

test("a persona's theme.css overrides the colours it states, per scheme, and leaves the rest", () => {
  const themeCss = `
    :root { --bg: #E8F7F8; --fg: #1f2a30; --accent: #087481; --header-shadow: rgba(11, 61, 145, .18); }
    @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #000000; } }
    :root[data-theme="dark"] { --bg: #04111f; --accent: #66cccc; --on-accent: #04212a; }`;
  const look = personaLook(pageCss, { themeCss });
  assert.equal(look.light.bg, "#e8f7f8");
  assert.equal(look.light.accent, "#087481");
  assert.equal(look.light.card, BASE_LOOK.light.card, "a colour the theme does not state keeps the base value");
  assert.equal(look.dark.bg, "#04111f", "dark comes from the explicit dark rule, not the media-query copy");
  assert.equal(look.dark.onAccent, "#04212a");
  assert.equal(look.dark.muted, BASE_LOOK.dark.muted);
});

test("only six-digit hex colours are taken from a theme: expressions, names and broken rules are ignored", () => {
  const hostile = `
    :root { --bg: url(https://evil.example.test/x); --fg: red; --accent: #fff; --line: #12345g; --card: #ffffff00; --muted: expression(alert(1)); --on-accent: #abcdef }
    :root[data-theme="dark"] { --bg: #111111; } </style><script>alert(1)</script> { --fg: #222222; }
    :root[data-theme="dark"] { --accent: var(--bg); --accent-2: #333333 !important; }`;
  const look = personaLook(pageCss, { themeCss: hostile });
  assert.deepEqual({ ...look.light, onAccent: BASE_LOOK.light.onAccent }, BASE_LOOK.light, "nothing but the one valid colour changed");
  assert.equal(look.light.onAccent, "#abcdef");
  assert.equal(look.dark.bg, "#111111");
  assert.equal(look.dark.accent, BASE_LOOK.dark.accent);
  assert.equal(look.dark.accent2, BASE_LOOK.dark.accent2);
  for (const scheme of [look.light, look.dark]) for (const v of Object.values(scheme)) assert.match(v, HEX);
  assert.ok(!JSON.stringify(look).includes("script") && !JSON.stringify(look).includes("url("));
});
