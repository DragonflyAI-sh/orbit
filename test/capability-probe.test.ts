import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify, isImageRefusal, PROBE_BACKOFF_MS, PROBE_FILE_INITIAL } from "../src/capability-probe.ts";
import type { ProbeFile } from "../src/capability-probe.ts";
import { chatgptModel, tokenFile } from "../src/chatgpt.ts";
import type { Tokens } from "../src/chatgpt.ts";
import type { CapabilityOptions, ModelPort } from "../src/model.ts";
import { openaiModel, PROBE_STORE_NAME, probeEnv } from "../src/model.ts";
import { PROBE_JPEG } from "../src/probe-images.ts";
import { photoStatus } from "../src/server.ts";
import { jsonStore } from "../src/store.ts";
import type { Store } from "../src/store.ts";

// Automatic photo-capability detection (src/capability-probe.ts, docs/photos.md "Automatic detection"), through the REAL ChatGPT and
// OpenAI API adapters with every provider HTTP call intercepted. Synthetic test images only; no network.

/* eslint-disable @typescript-eslint/no-explicit-any */

const MIN = 60_000;
const event = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
const textStream = (text: string) => event({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text }] }] } });
const apiText = (text: string) => JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text }] }] });
const clock = (start = Date.parse("2026-11-29T12:00:00Z")) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
};
const memStore = (): Store<ProbeFile> => {
  let v: ProbeFile = PROBE_FILE_INITIAL;
  return { read: () => v, write: (x) => void (v = x), persisted: false };
};

// The colour of the synthetic image in a Responses request body, or undefined when it carries none.
const colourOf = (body: any): string | undefined => {
  const parts = (body?.input ?? []).flatMap((i: any) => (Array.isArray(i.content) ? i.content : []));
  const img = parts.find((p: any) => p.type === "input_image");
  if (!img) return undefined;
  const b64 = String(img.image_url).replace(/^data:image\/jpeg;base64,/, "");
  return Object.entries(PROBE_JPEG).find(([, b]) => b.toString("base64") === b64)?.[0] ?? "unknown-image";
};
// A model that really looks: names the colour, or "none" with no image.
const seeing = (body: any) => ({ status: 200, text: colourOf(body) ?? "none" });

type Answer = (body: any) => { status: number; text: string };
type Call = { url: string; json?: any };

function tokensFor(subject: string): Tokens {
  return { access: "access-0", refresh: "refresh-0", expires: Date.now() + 600 * MIN, idToken: `h.${Buffer.from(JSON.stringify({ sub: subject })).toString("base64url")}.s`, clientId: "oaiapp_x", subject, scope: "openid resource.invoke chatgpt.tokens.use.direct offline_access" };
}

function chatgpt(model: string, answer: Answer, capabilities: CapabilityOptions = {}, subject: string | null = "user-1") {
  const file = tokenFile(undefined);
  if (subject) file.write(tokensFor(subject));
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const json = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), json });
    if (!String(url).endsWith("/responses")) return new Response("", { status: 404 });
    const a = answer(json);
    return a.status === 200
      ? new Response(textStream(a.text), { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ error: { code: "invalid_request_error", message: a.text } }), { status: a.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const port = chatgptModel(model, file, { fetcher, capabilities: { log: () => {}, probe: true, probeRandom: () => 0.3, ...capabilities } });
  return { model: port as ModelPort, file, calls, posts: () => calls.filter((c) => c.url.endsWith("/responses")) };
}

function api(model: string, answer: Answer, capabilities: CapabilityOptions = {}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const json = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), json });
    if (String(url).startsWith("https://api.openai.com/v1/models/")) return new Response(JSON.stringify({ id: model, object: "model", created: 1, owned_by: "openai" }), { status: 200 });
    const a = answer(json);
    return a.status === 200 ? new Response(apiText(a.text), { status: 200 }) : new Response(JSON.stringify({ error: { code: "invalid_request_error", message: a.text } }), { status: a.status });
  }) as unknown as typeof fetch;
  const port = openaiModel(model, "sk-test-key", fetcher, { capabilities: { log: () => {}, probe: true, probeRandom: () => 0.3, ...capabilities } });
  return { model: port, calls, posts: () => calls.filter((c) => c.url.endsWith("/responses")) };
}

function operatorFile(declarations: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-probe-op-"));
  const path = join(dir, "model-capabilities.json");
  writeFileSync(path, JSON.stringify({ version: 1, declarations }));
  chmodSync(path, 0o640);
  return path;
}

test("classify: only all-correct passes; an explicit image refusal is unsupported; everything else is inconclusive with a reason", () => {
  const ok = (kind: "image" | "no-image", expected: string) => ({ kind, expected, answered: expected, ok: true });
  assert.equal(classify([ok("image", "red"), ok("no-image", "none"), ok("image", "blue")]).outcome, "supported");
  const refused = classify([{ kind: "image", expected: "red", ok: false, error: "HTTP 400: OpenAI returned an error: invalid_request_error: This model does not support image input" }, ok("no-image", "none")]);
  assert.equal(refused.outcome, "unsupported");
  // The same refusal without a working control is not enough to say "unsupported".
  assert.equal(classify([{ kind: "image", expected: "red", ok: false, error: "HTTP 400: image input is not supported" }]).outcome, "inconclusive");
  const limit = classify([{ kind: "image", expected: "red", ok: false, error: "HTTP 429: ChatGPT usage limit reached for this plan" }]);
  assert.deepEqual([limit.outcome, limit.reason], ["inconclusive", "unreachable"]);
  const wrong = classify([{ kind: "image", expected: "red", answered: "blue", ok: false }, ok("no-image", "none"), ok("image", "green")]);
  assert.deepEqual([wrong.outcome, wrong.reason], ["inconclusive", "wrong-answer"]);
  assert.match(wrong.detail, /red → "blue"/);
  assert.equal(isImageRefusal("HTTP 401: unauthorized image request"), false);
  assert.equal(isImageRefusal("the request timed out"), false);
});

test("first use of an unknown model on ChatGPT: the background check runs with synthetic images only, then photos are allowed and say why", async () => {
  const a = chatgpt("gpt-6.2-sol", seeing);
  // Before the check: blocked, and the next step says ORBIT is checking now.
  const before = a.model.images!();
  assert.equal(before.ok, false);
  assert.match(before.detail, /ORBIT is checking gpt-6\.2-sol on ChatGPT token sharing automatically right now with synthetic test images \(none of yours\)\. Send the photo again in a minute$/);
  await a.model.maintain!();
  const after = a.model.images!();
  assert.equal(after.ok, true, after.detail);
  assert.equal(after.resolution!.source, "probe");
  assert.equal(after.resolution!.capability, "supported");
  assert.equal(after.resolution!.probe!.state, "done");
  // Exactly three requests: two images and one no-image control, each image one of the synthetic JPEGs, none of them anything else.
  const posts = a.posts();
  assert.equal(posts.length, 3);
  const colours = posts.map((p) => colourOf(p.json));
  assert.equal(colours.filter((c) => c === undefined).length, 1);
  assert.equal(new Set(colours.filter(Boolean)).size, 2);
  assert.ok(colours.every((c) => c === undefined || c in PROBE_JPEG));
  assert.ok(posts.every((p) => p.json.model === "gpt-6.2-sol"));
  // Asking again (and further upkeep) never re-checks a settled setup.
  a.model.images!();
  await a.model.maintain!();
  assert.equal(a.posts().length, 3);
  // The check is not the model's last answer: /status still reports what real replies did.
  assert.doesNotMatch(a.model.status().detail, /Answering through/);
  const st = photoStatus(a.model) as any;
  assert.deepEqual([st.ok, st.source, st.probe, st.blocking], [true, "probe", "done", undefined]);
});

test("the result is kept per setup: a restart does not re-check, another account or another model does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-probe-state-"));
  const first = chatgpt("gpt-6.2-sol", seeing, { probeDir: dir });
  await first.model.maintain!();
  assert.equal(first.posts().length, 3);
  const stored = jsonStore<ProbeFile>(dir, PROBE_STORE_NAME, PROBE_FILE_INITIAL).read();
  assert.equal(stored.records.length, 1);
  assert.equal(stored.records[0]!.outcome, "supported");
  // The account is kept only as a hash.
  assert.doesNotMatch(JSON.stringify(stored), /user-1/);

  const restarted = chatgpt("gpt-6.2-sol", seeing, { probeDir: dir });
  await restarted.model.maintain!();
  assert.equal(restarted.posts().length, 0);
  assert.equal(restarted.model.images!().ok, true);

  const otherAccount = chatgpt("gpt-6.2-sol", seeing, { probeDir: dir }, "user-2");
  assert.equal(otherAccount.model.images!().ok, false);
  await otherAccount.model.maintain!();
  assert.equal(otherAccount.posts().length, 3);

  const otherModel = chatgpt("gpt-6.3-terra", seeing, { probeDir: dir });
  await otherModel.model.maintain!();
  assert.equal(otherModel.posts().length, 3);
  assert.equal(jsonStore<ProbeFile>(dir, PROBE_STORE_NAME, PROBE_FILE_INITIAL).read().records.length, 3);
});

test("an explicit refusal of image input is unsupported, is not retried, and the next step is to pick a model that takes images", async () => {
  const a = chatgpt("text-only-1", (body) => (colourOf(body) ? { status: 400, text: "Invalid content type. image_url is only supported by certain models." } : { status: 200, text: "none" }));
  await a.model.maintain!();
  const s = a.model.images!();
  assert.equal(s.ok, false);
  assert.equal(s.resolution!.capability, "unsupported");
  assert.equal(s.resolution!.source, "probe");
  assert.match(s.detail, /text-only-1 refused image input on ChatGPT token sharing in ORBIT's automatic check\. To use photos: set ORBIT_MODEL in the instance's env file to a model that takes images and restart/);
  const n = a.posts().length;
  await a.model.maintain!();
  assert.equal(a.posts().length, n);
  // The probe's failed requests do not mark the model down.
  assert.notEqual(a.model.status().state, "down");
});

test("a model that cannot be reached stays unknown, retries with backoff, and says what to check", async () => {
  const c = clock();
  let limit = true;
  const a = chatgpt("gpt-6.2-sol", (body) => (limit ? { status: 500, text: "upstream unavailable" } : seeing(body)), { now: c.now });
  await a.model.maintain!();
  // One failed request, then it stopped: the other two would fail the same way.
  assert.equal(a.posts().length, 1);
  const s = a.model.images!();
  assert.equal(s.resolution!.capability, "unknown");
  assert.equal(s.resolution!.probe!.state, "retrying");
  assert.match(s.detail, /ORBIT's automatic check could not reach the model .*; it tries again at 2026-11-29T12:15:00\.000Z\. Check the model on \/status \(sign-in, usage limit, model name ORBIT_MODEL=gpt-6\.2-sol\)/);
  // Not due yet: nothing is sent.
  c.advance(10 * MIN);
  await a.model.maintain!();
  assert.equal(a.posts().length, 1);
  // Second failure: the wait grows to an hour.
  c.advance(5 * MIN);
  await a.model.maintain!();
  assert.equal(a.posts().length, 2);
  const second = a.model.images!().resolution!.probe as any;
  assert.equal(second.attempts, 2);
  assert.equal(Date.parse(second.retryAt) - c.now(), PROBE_BACKOFF_MS[1]);
  // Once the model answers, the next due check settles it.
  limit = false;
  c.advance(PROBE_BACKOFF_MS[1]!);
  await a.model.maintain!();
  assert.equal(a.model.images!().ok, true);
});

test("a model that answers with wrong colours stays unknown, and the next step gives the exact declaration to add", async () => {
  const a = chatgpt("gpt-6.2-sol", (body) => ({ status: 200, text: colourOf(body) ? "red" : "none" }), { probeRandom: () => 0.9 });
  await a.model.maintain!();
  const s = a.model.images!();
  assert.equal(s.ok, false);
  assert.equal(s.resolution!.probe!.state, "retrying");
  assert.match(s.detail, /gpt-6\.2-sol answered ORBIT's automatic check but named the wrong colour \(/);
  assert.match(s.detail, /add \{"backend": "chatgpt-token-sharing", "model": "gpt-6\.2-sol", "image": "supported", "evidence": "<what you checked>", "declaredAt": "<today>"\} to "declarations" in an operator file \(set ORBIT_MODEL_CAPABILITIES/);
});

test("an operator declaration wins: no check is run for a declared model, either way", async () => {
  for (const image of ["supported", "unsupported"]) {
    const path = operatorFile([{ backend: "chatgpt-token-sharing", model: "gpt-6.2-sol", image, evidence: "checked by hand on a test install", declaredAt: "2026-11-29" }]);
    const a = chatgpt("gpt-6.2-sol", seeing, { operatorFile: path });
    // Already "not-needed" on the very first ask, before any upkeep has run.
    assert.equal(a.model.images!().resolution!.probe!.state, "not-needed");
    await a.model.maintain!();
    assert.equal(a.posts().length, 0, image);
    const r = a.model.images!().resolution!;
    assert.deepEqual([r.source, r.capability, r.probe!.state], ["operator", image, "not-needed"]);
  }
});

test("a model in the bundled registry is checked too, and a live refusal outranks the registry (reported as a conflict)", async () => {
  const a = chatgpt("gpt-6-astra", (body) => (colourOf(body) ? { status: 400, text: "This model does not support image input." } : { status: 200, text: "none" }));
  // Until the check answers, the registry's answer stands.
  assert.equal(a.model.images!().resolution!.source, "bundled");
  await a.model.maintain!();
  const r = a.model.images!().resolution!;
  assert.deepEqual([r.source, r.capability], ["probe", "unsupported"]);
  assert.ok(r.conflicts.some((c) => /bundled registry says supported, ORBIT's automatic check found unsupported/.test(c)));
});

test("signed out: nothing is sent, and the next step is to sign in", async () => {
  const a = chatgpt("gpt-6.2-sol", seeing, {}, null);
  await a.model.maintain!();
  assert.equal(a.posts().length, 0);
  const s = a.model.images!();
  assert.equal(s.resolution!.probe!.state, "waiting");
  assert.match(s.detail, /Next step: sign in to ChatGPT from the web page; ORBIT then checks gpt-6\.2-sol automatically/);
});

test("turned off (ORBIT_CAPABILITY_PROBE=off): nothing is sent, and the next step says how to turn it on or declare the model", async () => {
  const a = chatgpt("gpt-6.2-sol", seeing, { probe: false });
  a.model.images!();
  await a.model.maintain!();
  assert.equal(a.posts().length, 0);
  const s = a.model.images!();
  assert.equal(s.resolution!.probe!.state, "off");
  assert.match(s.detail, /remove ORBIT_CAPABILITY_PROBE=off from the instance's env file and restart\), or if you know gpt-6\.2-sol takes images on ChatGPT token sharing, add \{"backend"/);
});

test("service wiring: probeEnv turns the check on by default and off only with ORBIT_CAPABILITY_PROBE=off", () => {
  assert.deepEqual(probeEnv({ STATE_DIRECTORY: "/var/lib/orbit" }), { probe: true, probeDir: "/var/lib/orbit" });
  assert.equal(probeEnv({ ORBIT_CAPABILITY_PROBE: "off" }).probe, false);
});

test("the OpenAI API route is checked the same way when its metadata says nothing about images, and the check is not a reply", async () => {
  const a = api("gpt-6.2-sol", seeing);
  await a.model.maintain!();
  const s = a.model.images!();
  assert.equal(s.ok, true, s.detail);
  assert.equal(s.resolution!.source, "probe");
  assert.equal(a.posts().length, 3);
  assert.equal(a.model.status().state, "degraded");
  assert.match(a.model.status().detail, /not exercised yet/);
});
