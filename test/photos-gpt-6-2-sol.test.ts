import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachmentStore } from "../src/attachments.ts";
import { chatgptModel, tokenFile } from "../src/chatgpt.ts";
import type { Tokens } from "../src/chatgpt.ts";
import { bundledCapability } from "../src/model-capability.ts";
import type { CapabilityOptions, ModelPort } from "../src/model.ts";
import { oneWord, runPhotoRouteSmoke, SMOKE_PROMPT, smokeCases } from "../src/photo-route-smoke.ts";
import { encodeJpeg, smallJpeg } from "./jpeg-fixture.ts";
import { rig } from "./threads-fixture.ts";

// The reported ORBIT block (2026-11-29): a stored photo refused before any request because gpt-6.2-sol on ChatGPT token sharing had no
// capability metadata, operator declaration or registry entry. No live call could be made from the job that wrote this, so the pair is
// NOT enabled by default: these tests pin the gate for that exact pair, the payload once an operator has verified and declared it, and
// the operator's live smoke check (tools/photo-route-smoke), all with every provider HTTP call intercepted. Synthetic images only.

/* eslint-disable @typescript-eslint/no-explicit-any */

const MODEL = "gpt-6.2-sol";
const MIN = 60_000;
const event = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
const textStream = (text: string) => event({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text }] }] } });
type Call = { method: string; url: string; json?: any };

function chatgptAdapter(model: string, capabilities?: CapabilityOptions, answer: (body: any) => string = () => "I see the photo.") {
  const file = tokenFile(undefined);
  const tokens: Tokens = { access: "access-0", refresh: "refresh-0", expires: Date.now() + 600 * MIN, idToken: `h.${Buffer.from(JSON.stringify({ sub: "user-1" })).toString("base64url")}.s`, clientId: "oaiapp_x", subject: "user-1", scope: "openid resource.invoke chatgpt.tokens.use.direct offline_access" };
  file.write(tokens);
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const raw = init.body === undefined ? "" : String(init.body);
    const json = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: init.method ?? "GET", url: String(url), json });
    if (!String(url).endsWith("/responses")) return new Response("", { status: 404 });
    return new Response(textStream(answer(json)), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { model: chatgptModel(model, file, { fetcher, capabilities: { log: () => {}, probe: false, ...capabilities } }) as ModelPort, calls };
}

function operatorFile(declarations: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-capfile-"));
  const path = join(dir, "model-capabilities.json");
  writeFileSync(path, JSON.stringify({ version: 1, declarations }));
  chmodSync(path, 0o640);
  return path;
}
const declare = (backend: string, model: string, image: string) => ({ backend, model, image, evidence: "tools/photo-route-smoke passed on a non-production install", declaredAt: "2026-11-29" });

function photoRig(model: ModelPort) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-sol-"));
  const r = rig({ dir, model, extra: () => ({ assistantDir: join(dir, "assistant"), attachments: attachmentStore(join(dir, "attachments")) }) });
  const base = async () => {
    await r.api("/status");
    return `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`;
  };
  const upload = async (path: string, bytes: Buffer) => {
    const res = await fetch(`${await base()}${path}`, { method: "POST", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(bytes) });
    const data = (await res.json()) as any;
    assert.ok(res.status === 201 || res.status === 200, JSON.stringify(data));
    return data.attachment.id as string;
  };
  const stored = async (path: string) => Buffer.from(await (await fetch(`${await base()}${path}`)).arrayBuffer());
  return { ...r, upload, stored };
}
const imageParts = (body: any) => body.input.flatMap((i: any) => (Array.isArray(i.content) ? i.content.filter((p: any) => p.type === "input_image") : []));
const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST");

test("gpt-6.2-sol on ChatGPT token sharing is not in the bundled registry: unverified, so not enabled by default", () => {
  assert.equal(bundledCapability("chatgpt-token-sharing", MODEL), undefined);
  assert.equal(bundledCapability("openai-api", MODEL), undefined);
});

test("reported block, exact pair: a stored photo is refused locally with no request, and the diagnostics say how to verify and declare", async () => {
  const a = chatgptAdapter(MODEL);
  const r = photoRig(a.model);
  const t = await r.create();
  const id = await r.upload(`/threads/${t.id}/attachments`, smallJpeg(3, 40, 30));
  const res = await r.api(`/threads/${t.id}/messages`, "POST", { text: "What is in this photo?", attachments: [id] });
  assert.equal(res.status, 502);
  assert.match(res.data.error, /^This message has 1 photo, but they cannot be analyzed: ORBIT blocked the photos locally, before any request: it does not know that the configured model gpt-6\.2-sol takes image input on ChatGPT token sharing \(this route has no provider capability metadata, no operator declaration, not in ORBIT's bundled registry\)/);
  assert.equal(a.calls.length, 0, "no model request and no metadata probe");
  const s = a.model.images!();
  assert.equal(s.ok, false);
  assert.equal(s.resolution!.capability, "unknown");
  assert.equal(s.resolution!.source, "none");
  assert.equal(s.resolution!.backend, "chatgpt-token-sharing");
  assert.equal(s.resolution!.model, MODEL);
  // The next step names the exact pair and how to settle it; it never says the pair is supported. (The automatic check is off in this
  // file, so the step is to turn it on or to declare the model; test/capability-probe.test.ts covers the check itself.)
  assert.equal(s.resolution!.nextStep, s.resolution!.remedy);
  assert.match(s.resolution!.remedy!, /^To use photos: turn ORBIT's automatic check back on/);
  assert.match(s.resolution!.remedy!, /\{"backend": "chatgpt-token-sharing", "model": "gpt-6\.2-sol", "image": "supported", "evidence": "<what you checked>"/);
  assert.match(s.resolution!.remedy!, /an operator file \(set ORBIT_MODEL_CAPABILITIES/);
  assert.match(s.resolution!.remedy!, /tools\/photo-route-smoke/);
  // /status carries the next step in ORBIT's own words (nextStep), never evidence prose or the remedy field.
  const st = (await r.api("/status")).data.photos;
  assert.equal(st.configuredModel, MODEL);
  assert.equal(st.remedy, undefined);
  assert.match(st.nextStep, /^To use photos: /);
});

test("after an operator verifies and declares the exact pair, the stored photo goes to gpt-6.2-sol as a Responses input_image", async () => {
  const a = chatgptAdapter(MODEL, { operatorFile: operatorFile([declare("chatgpt-token-sharing", MODEL, "supported")]) });
  assert.equal(a.model.images!().ok, true);
  assert.equal(a.model.images!().resolution!.source, "operator");
  assert.equal(a.model.images!().resolution!.remedy, undefined);
  const r = photoRig(a.model);
  const t = await r.create();
  const id = await r.upload(`/threads/${t.id}/attachments`, smallJpeg(4, 40, 30));
  const res = await r.api(`/threads/${t.id}/messages`, "POST", { text: "What is in this photo?", attachments: [id] });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const sent = posts(a.calls);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /\/responses$/);
  assert.equal(sent[0]!.json.model, MODEL, "the configured id is sent unchanged; no reroute");
  const parts = imageParts(sent[0]!.json);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].detail, "auto");
  assert.match(parts[0].image_url, /^data:image\/jpeg;base64,/);
  assert.deepEqual(Buffer.from(parts[0].image_url.split(",")[1], "base64"), await r.stored(`/threads/${t.id}/attachments/${id}`));
});

test("the gate stays closed for near misses and explicit refusals of gpt-6.2-sol on ChatGPT token sharing", async () => {
  const cases: Array<[string, unknown[], "unknown" | "unsupported"]> = [
    ["declared for the OpenAI API only (another route)", [declare("openai-api", MODEL, "supported")], "unknown"],
    ["declared for another id (gpt-6.2)", [declare("chatgpt-token-sharing", "gpt-6.2", "supported")], "unknown"],
    ["declared for a case variant", [declare("chatgpt-token-sharing", "GPT-6.2-sol", "supported")], "unknown"],
    ["declared unsupported by the operator", [declare("chatgpt-token-sharing", MODEL, "unsupported")], "unsupported"],
  ];
  for (const [name, decls, capability] of cases) {
    const a = chatgptAdapter(MODEL, { operatorFile: operatorFile(decls) });
    const s = a.model.images!();
    assert.equal(s.ok, false, name);
    assert.equal(s.capability, capability, name);
    const r = photoRig(a.model);
    const t = await r.create();
    const id = await r.upload(`/threads/${t.id}/attachments`, smallJpeg(5, 40, 30));
    const res = await r.api(`/threads/${t.id}/messages`, "POST", { text: "What is this?", attachments: [id] });
    assert.equal(res.status, 502, name);
    assert.match(res.data.error, /ORBIT blocked the photos locally, before any request/, name);
    assert.equal(a.calls.length, 0, `${name}: nothing was sent`);
  }
});

test("text-only turns on gpt-6.2-sol are unchanged while photos are blocked", async () => {
  const a = chatgptAdapter(MODEL);
  const r = photoRig(a.model);
  const t = await r.create();
  const res = await r.api(`/threads/${t.id}/messages`, "POST", { text: "Hello, plain text." });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const sent = posts(a.calls);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.json.model, MODEL);
  assert.equal(imageParts(sent[0]!.json).length, 0);
});

// ---- The operator's live smoke check (logic only here; the live run is the operator's) ----

const solid = (rgb: [number, number, number]) => encodeJpeg(16, 16, () => rgb);
// A fake "model" that reads the colour of the first pixel of the image it got, as a model that really sees would.
const colourOf = (body: any): string => {
  const p = imageParts(body)[0];
  if (!p) return "none";
  const tag = String(p.image_url).slice(-40);
  return seen.get(tag) ?? "unreadable";
};
const seen = new Map<string, string>();

test("photo-route-smoke: refuses without --confirm-live-smoke and sends nothing", async () => {
  const a = chatgptAdapter(MODEL);
  const r = await runPhotoRouteSmoke({ args: [], model: a.model, cases: smokeCases(solid) });
  assert.ok(r.refused);
  assert.equal(r.ok, false);
  assert.equal(a.calls.length, 0);
});

test("photo-route-smoke: passes only when every colour is named and the no-image control says none; the gate is unchanged", async () => {
  const cases = smokeCases(solid, () => 0.3);
  for (const c of cases) if (c.kind === "image") seen.set(`data:image/jpeg;base64,${c.jpeg.toString("base64")}`.slice(-40), c.expected);
  const a = chatgptAdapter(MODEL, undefined, (body) => `It is ${colourOf(body)}.`);
  const r = await runPhotoRouteSmoke({ args: ["--confirm-live-smoke"], model: a.model, cases, today: "2026-11-29" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.backend, "chatgpt-token-sharing");
  assert.equal(r.model, MODEL);
  assert.equal(r.gate!.capability, "unknown", "the report shows the gate as it is; the smoke test does not open it");
  assert.equal(a.model.images!().ok, false, "still blocked afterwards");
  assert.deepEqual(r.suggestedDeclaration, { backend: "chatgpt-token-sharing", model: MODEL, image: "supported", evidence: "tools/photo-route-smoke passed on a non-production install, 2026-11-29: synthetic colours named, no-image control said none", declaredAt: "2026-11-29" });
  // Each image request carried exactly its synthetic JPEG, to the configured id, with the fixed prompt; the control carried none.
  const sent = posts(a.calls);
  assert.equal(sent.length, 3);
  for (const [i, c] of cases.entries()) {
    assert.equal(sent[i]!.json.model, MODEL);
    assert.ok(JSON.stringify(sent[i]!.json.input).includes(JSON.stringify(SMOKE_PROMPT).slice(1, -1)));
    const parts = imageParts(sent[i]!.json);
    if (c.kind === "image") assert.deepEqual(Buffer.from(parts[0].image_url.split(",")[1], "base64"), c.jpeg);
    else assert.equal(parts.length, 0);
  }
});

test("photo-route-smoke: a model that accepts the request but does not interpret the image fails", async () => {
  const answers: Array<[string, (body: any) => string]> = [
    ["always the same colour", () => "red"],
    ["ignores the image", () => "none"],
    ["describes without a colour", () => "A nice picture."],
  ];
  for (const [name, answer] of answers) {
    const a = chatgptAdapter(MODEL, undefined, answer);
    const r = await runPhotoRouteSmoke({ args: ["--confirm-live-smoke"], model: a.model, cases: smokeCases(solid, () => 0) });
    assert.equal(r.ok, false, name);
    assert.equal(r.suggestedDeclaration, undefined, name);
    assert.match(r.verdict, /did NOT pass/, name);
  }
});

test("photo-route-smoke: cases are two different colours plus one no-image control; answers are read as one word", () => {
  for (const x of [0, 0.25, 0.5, 0.99]) {
    const cs = smokeCases(solid, () => x);
    assert.equal(cs.length, 3);
    assert.equal(cs.filter((c) => c.kind === "no-image").length, 1);
    const colours = cs.flatMap((c) => (c.kind === "image" ? [c.expected] : []));
    assert.equal(new Set(colours).size, 2);
  }
  assert.equal(oneWord("Blue."), "blue");
  assert.equal(oneWord("The image is GREEN"), "green");
  assert.equal(oneWord("none"), "none");
});
