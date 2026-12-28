import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatgptModel, ProviderError, tokenFile } from "../src/chatgpt.ts";
import { fallbackModel } from "../src/fallback.ts";
import { openaiModel } from "../src/model.ts";
import type { Completion, CompleteRequest, ModelPort, ReplyOptions, Step } from "../src/model.ts";
import { modelHealthTracker, observeModel } from "../src/model-health.ts";
import { openrouterConfig } from "../src/openrouter.ts";
import { toMicro } from "../src/spend-ledger.ts";
import { effective, rebaConfig } from "../src/reba/config.ts";
import type { Overrides } from "../src/reba/config.ts";
import { byRule, ownerDirective } from "../src/reba/router.ts";
import { criteriaOf, rebaService } from "../src/reba/service.ts";
import type { BenchState, RunLog, TurnInput } from "../src/reba/service.ts";
import { jsonStore } from "../src/store.ts";
import { provisioned } from "./helpers/ledger.ts";
import { answer, fake, issues } from "./reba-fixture.ts";
import type { Answer, Ask } from "./reba-fixture.ts";
import { call, OWNER, rig, say, scripted } from "./threads-fixture.ts";

const routed = (mode: string, difficulty = "moderate", needs_tools = false) => JSON.stringify({ mode, difficulty, needs_tools, reason: "because" });
const solving = (a: Ask): Answer => (a.op === "SOLVE" ? answer("42") : a.op === "PROPOSE" ? "{}" : issues());

function service(script: (a: Ask, n: number) => Answer | Promise<Answer>, env: NodeJS.ProcessEnv = {}, over: { model?: Partial<ModelPort>; openrouter?: boolean; now?: () => Date } = {}) {
  const f = fake(script);
  const model: ModelPort = { status: () => ({ port: "model", state: "live", impl: "chatgpt-token-sharing/gpt-6.2-sol", detail: "", verifiedAt: "" }), reply: async () => ({ value: "", provenance: "live", source: "" }), complete: f.complete, ...over.model };
  const settings = jsonStore<Overrides>(undefined, "s", {});
  const runs = jsonStore<RunLog[]>(undefined, "r", []);
  const bench = jsonStore<BenchState>(undefined, "b", {});
  const logs: Record<string, unknown>[] = [];
  const s = rebaService({ model, config: rebaConfig(env), settings, runs, bench, log: (l) => logs.push(l), ...(over.now ? { now: over.now } : {}), ...(over.openrouter ? { openrouter: { model: "vendor/cheap", price: { in: 0.2, cached: 0.2, out: 0.4 } } } : {}) });
  const turn = (text: string, o: Partial<TurnInput> = {}) => s.plan({ text, items: [{ role: "user", content: text }], hasTools: true, hasImages: false, paid: true, interactive: true, ...o });
  return { ...f, s, turn, settings, runs, bench, logs };
}
const Q = "Work out the cheapest way to split 42 crates over 3 vans.";
const tool = (p: { tools: { name: string }[] }, name: string) => p.tools.find((t) => t.name === name) as import("../src/agent.ts").ChatTool;

test("the four outcomes: neither, the model's own reasoning, RE/BA, or both", async () => {
  for (const [mode, effort, runs] of [["none", "none", 0], ["native", "high", 0], ["reba", "none", 1], ["both", "high", 1]] as const) {
    const x = service((a) => (a.op === "ROUTE" ? routed(mode, "hard") : solving(a)));
    const p = await x.turn(Q);
    const r = p.record();
    assert.deepEqual([r.mode, p.effort, r.runs.length, r.by], [mode, effort, runs, "model"]);
    assert.equal(Boolean(p.note), runs === 1);
    if (p.note) assert.match(p.note, /<orbit-data name="reba">[\s\S]*PROVISIONAL[\s\S]*42/);
  }
});

test("small talk costs no model call; Rai's own words decide before any model does", async () => {
  const x = service(() => new Error("not called"));
  for (const t of ["hi", "Thanks!", "good morning orbit", "perfect"]) assert.equal((await x.turn(t)).record().mode, "none");
  assert.equal(x.asks.length, 0);
  assert.equal(ownerDirective("Use RE/BA on this plan")!.mode, "reba");
  assert.equal(ownerDirective("run it through reba and native reasoning")!.mode, "both");
  assert.equal(ownerDirective("answer without reba please")!.mode, "native");
  assert.equal(ownerDirective("think hard about the schema")!.mode, "both");
  assert.equal(ownerDirective("just answer: is it Tuesday?")!.mode, "none");
  assert.equal(ownerDirective("How does REBA work?"), undefined, "asking about it is not asking for it");
  for (const t of ["Run the RE/BA benchmark.", "Use the RE/BA settings tool", "launch a job to improve reba", "set RE/BA back to default"]) assert.equal(ownerDirective(t), undefined, t);
  for (const t of ["don't run reba on this", "stop using RE/BA for emails", "never use reba", "do not use RE/BA"]) assert.equal(ownerDirective(t)!.mode, "native", t);
  for (const t of ["go ahead", "yes", "do it", "continue"]) assert.equal(byRule(t).sure, false, `${t} may start the real work`);
  assert.equal(byRule("ok so compare the two designs and debug why it fails").sure, false);
});

test("facts first: when the answer needs tools, RE/BA waits, is asked for in its tool, and works from the tools' real results", async () => {
  const x = service((a) => (a.op === "ROUTE" ? routed("both", "hard", true) : solving(a)));
  const p = await x.turn("Which job should I fix first?");
  assert.deepEqual(x.ops(), ["ROUTE"], "no run on facts nobody has yet");
  assert.match(tool(p, "reba_solve").description, /THIS message needs it: first gather the facts/);
  p.observe({ name: "jobs_list", output: "JOB-7 is red", ok: true });
  p.observe({ name: "mail_search", output: "FAILED-CALL", ok: false });
  const r = (await tool(p, "reba_solve").run({ problem: "Pick a job", requirements: [{ text: "says 42", check: "number", value: "42" }] })) as { value: { status: string } };
  assert.equal(r.value.status, "verified");
  assert.match(x.asks.at(-1)!.prompt, /<data name="tool: jobs_list">\nJOB-7 is red/);
  assert.doesNotMatch(x.asks.at(-1)!.prompt, /FAILED-CALL/);
  assert.equal(x.runs.read()[0]!.trigger, "tool");
  await tool(p, "reba_solve").run({ problem: "again" });
  await assert.rejects(tool(p, "reba_solve").run({ problem: "and again" }), /At most 2/);
});

test("RE/BA failing never fails the turn: the model reasons itself, the record says why, and a broken model is left alone", async () => {
  let t = Date.parse("2026-12-27T10:00:00Z");
  let up = false;
  const x = service((a) => (up ? (a.op === "ROUTE" ? routed("reba") : solving(a)) : a.op === "ROUTE" ? routed("reba") : new Error("HTTP 404: model not found")), {}, { now: () => new Date(t) });
  for (let i = 0; i < 3; i++) {
    const p = await x.turn(Q);
    assert.deepEqual([p.record().mode, p.effort, p.note], ["native", "medium", undefined]);
    assert.match(p.record().problem!, /404/);
    // Both roles default to the same model: a routing answer in between shows it is not down altogether.
  }
  const y = service(() => new Error("HTTP 404: model not found"), {}, { now: () => new Date(t) });
  for (let i = 0; i < 3; i++) assert.equal((await y.turn(Q)).record().by, "fallback");
  const n = y.asks.length;
  const p = await y.turn(Q);
  assert.equal(y.asks.length, n, "nothing is sent while it rests");
  assert.equal(p.record().mode, "native");
  assert.equal(p.tools.some((z) => z.name === "reba_solve"), false);
  assert.equal(y.s.status().state, "degraded");
  assert.match(y.s.status().detail, /404.*tried again after/);
  t += 11 * 60_000;
  up = true;
  await y.turn(Q);
  assert.ok(y.asks.length > n, "tried again after the rest");
});

test("a run that ends without an answer, or with a wrong one, leaves the thinking to the model", async () => {
  const x = service((a) => (a.op === "ROUTE" ? routed("reba") : answer("x")), { ORBIT_REBA_MAX_CALLS: "1" });
  const p = await x.turn(Q);
  assert.deepEqual([p.record().mode, p.effort, p.note, p.record().runs[0]!.status], ["native", "medium", undefined, "exhausted"]);
  assert.match(p.record().problem!, /calls limit/);
  const y = service((a) => (a.op === "ROUTE" ? routed("reba") : a.op === "CHALLENGE" ? issues(["blocking", "the result is wrong"]) : a.op === "PROPOSE" ? "{}" : answer("42")));
  assert.match((await y.turn(Q)).note!, /NOT resolved[\s\S]*blocking: the result is wrong/);
  assert.doesNotMatch((await y.turn(Q)).note!, /found nothing material/);
});

test("a benchmark whose progress cannot be saved ends cleanly, and nothing is sent after it stops", async () => {
  const x = service((a) => (a.op === "CHALLENGE" ? issues() : a.op === "PROPOSE" ? "{}" : answer("42")));
  x.bench.write = () => { throw new Error("ENOSPC"); };
  const b = tool(await x.turn("hi"), "reba_benchmark");
  await b.run({ action: "start", configurations: ["cheap"] });
  while (((await b.run({ action: "report" })) as { value: { running: unknown } }).value.running !== false) await new Promise((r) => setTimeout(r, 5));
  assert.ok(x.logs.some((l) => l.event === "reba_benchmark_not_saved"));
  const n = x.asks.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(x.asks.length, n);
});

test("a provider limit rests the model until its reset time at once", async () => {
  const y = service(() => new ProviderError("usage_limit", "limit", "2026-12-27T12:00:00.000Z"), {}, { now: () => new Date("2026-12-27T10:00:00Z") });
  await y.turn(Q);
  assert.match(y.s.status().detail, /tried again after 2026-12-27T12:00:00/);
});

test("photos and turns RE/BA cannot serve go to the model's own reasoning", async () => {
  const x = service((a) => (a.op === "ROUTE" ? routed("both", "hard") : solving(a)));
  const p = await x.turn(Q, { hasImages: true });
  assert.deepEqual([p.record().mode, x.ops()], ["native", ["ROUTE"]]);
  assert.match(p.record().reason, /photos/);
  const bg = await x.turn(Q, { interactive: false });
  assert.deepEqual(bg.tools, [], "background turns get no reasoning tools");
});

test("configuration: cheap by default, operator defaults, ORBIT's overrides within the pool, and an off switch chat cannot lift", async () => {
  const d = rebaConfig({});
  assert.deepEqual([d.enabled, d.mode, d.inference, d.decision, d.paid], [true, "auto", "gpt-6-luna", "gpt-6-luna", false]);
  const c = rebaConfig({ ORBIT_REBA_INFERENCE_MODEL: "gpt-6.1-terra", ORBIT_REBA_MODELS: "gpt-6-sol, bad id!", ORBIT_REBA_DECISION_MODEL: "openrouter", ORBIT_REBA_MAX_CALLS: "0", ORBIT_REBA: "sometimes" });
  assert.deepEqual([c.inference, c.decision, c.pool, c.limits.maxCalls, c.mode], ["gpt-6.1-terra", "gpt-6-luna", ["gpt-6-luna", "gpt-6.1-terra", "gpt-6-sol", "main"], 12, "auto"]);
  assert.equal(c.problems.length, 4, "each bad value is reported and its default used");
  const s = jsonStore<Overrides>(undefined, "s", { inference: "gpt-9-huge", mode: "both" });
  assert.deepEqual(effective(d, s), { mode: "both", inference: "gpt-6-luna", decision: "gpt-6-luna", overridden: ["mode"] }, "a stored model outside the pool is ignored");

  const x = service((a) => (a.op === "ROUTE" ? routed("reba") : solving(a)), { ORBIT_REBA_MODELS: "gpt-6.1-terra" });
  const set = tool(await x.turn("hi"), "reba_settings");
  await assert.rejects(set.run({ inference_model: "gpt-6-astra" }), /must be one of/);
  await set.run({ inference_model: "gpt-6.1-terra", decision_model: "main" });
  await x.turn(Q);
  assert.deepEqual(x.asks.map((a) => a.maxOutputTokens), [4_200, 6_000, 5_500], "room for the reasoning gpt-6.2-sol cannot turn off");
  assert.deepEqual(x.asks.map((a) => a.model), ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-sol"], "from the next message; main is ORBIT's chat model");
  await set.run({ inference_model: "default" });
  const v = (await set.run({})) as { value: { changed: boolean; settings: ReturnType<typeof x.s.view>; runs: { kept: number } } };
  assert.equal(v.value.changed, false);
  assert.deepEqual([v.value.settings.inferenceModel.runsOn, v.value.settings.changedFromDefault, v.value.runs.kept], ["gpt-6-luna", ["decision"], 1]);
  await set.run({ mode: "native" });
  x.asks.length = 0;
  assert.equal((await x.turn(Q)).record().by, "setting");
  assert.equal(x.asks.length, 0, "a fixed mode needs no routing call");

  const off = service(() => new Error("never"), { ORBIT_REBA: "off" });
  const p = await off.turn(Q);
  assert.deepEqual([p.effort, p.tools, off.asks.length], [undefined, [], 0]);
});

test("requirements from a tool call: an unsound check can never pass by itself", () => {
  assert.deepEqual(criteriaOf([{ text: "a", check: "number", value: "1,200" }, { text: "b", check: "number", value: "many" }, { text: "c", check: "shell", value: "rm" }, { text: "" }, 7]).map((c) => c.check), [{ type: "number", value: 1200 }, undefined, undefined]);
  assert.deepEqual(criteriaOf("x"), []);
});

test("the benchmark runs in the background from chat, once at a time, and its report survives in the store", async () => {
  const x = service((a) => (a.op === "CHALLENGE" ? issues() : a.op === "PROPOSE" ? "{}" : answer("42")));
  const b = tool(await x.turn("hi"), "reba_benchmark");
  await b.run({ action: "start", configurations: ["cheap", "reba"] });
  await assert.rejects(b.run({ action: "start" }), /already running/);
  while (!x.bench.read().last) await new Promise((r) => setTimeout(r, 5));
  const r = (await b.run({ action: "report" })) as { value: { last: { rows: { config: string; attempted: number }[] } } };
  assert.deepEqual(r.value.last.rows.map((z) => [z.config, z.attempted]), [["cheap", 12], ["reba", 12]]);
});

// ---- the provider adapters ----

const saved = () => ({ access: "a", refresh: "r", expires: Date.now() + 3_600_000, idToken: "x.y.z", clientId: "c", subject: "s", scope: "openid" });
const sse = (...events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const delta = (t: string) => ({ type: "response.output_text.delta", delta: t });
const done = (text: string) => ({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 2 } } } });
const refuse = (message: string, code = "invalid_request_error") => new Response(JSON.stringify({ error: { message, code } }), { status: 400 });
function chatgpt(name: string, respond: (body: any, n: number) => Response) {
  const file = tokenFile(undefined);
  file.write(saved());
  const bodies: any[] = [];
  const model = chatgptModel(name, file, { fetcher: (async (_u: string, i?: RequestInit) => (bodies.push(JSON.parse(String(i?.body))), respond(bodies.at(-1), bodies.length))) as unknown as typeof fetch });
  return { model, bodies };
}
const req = (o: Partial<CompleteRequest> = {}): CompleteRequest => ({ route: "account", model: "gpt-6-luna", system: "SYS", prompt: "P", effort: "none", maxOutputTokens: 50, ...o });

test("ChatGPT: a bare completion has only RE/BA's text, on its own model, and reports usage", async () => {
  const x = chatgpt("gpt-6.2-sol", () => new Response(sse(delta("he"), delta("llo"), done("hello"))));
  const r = await x.model.complete!(req());
  assert.deepEqual(x.bodies[0], { model: "gpt-6-luna", instructions: "SYS", input: [{ role: "user", content: "P" }], stream: true, store: false, max_output_tokens: 50, reasoning: { effort: "none" } });
  assert.deepEqual(r, { text: "hello", model: "gpt-6-luna", finish: "stop", usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 6, reasoningTokens: 2 } });
});

test("ChatGPT: native effort on a chat step; a refused value is asked lower or left out, and remembered", async () => {
  const x = chatgpt("gpt-6.2-sol", () => new Response(sse(done("ok"))));
  await x.model.step!([{ role: "user", content: "hi" }], [], undefined, [], { effort: "none" });
  assert.deepEqual(x.bodies[0].reasoning, { effort: "low" }, "gpt-6.2-sol is documented to refuse none, so it is not even tried");
  await x.model.step!([{ role: "user", content: "hi" }], [], undefined, []);
  assert.equal("reasoning" in x.bodies[1], false, "without an effort the request is what it always was");

  const y = chatgpt("gpt-new", (b) => (b.reasoning ? refuse(`Unsupported value: '${b.reasoning.effort}' is not supported with this model.`, "unsupported_value") : new Response(sse(done("ok")))));
  assert.equal((await y.model.step!([{ role: "user", content: "hi" }], [], undefined, [], { effort: "none" })).text, "ok");
  await y.model.reply([{ role: "user", content: "hi" }], [], undefined, { effort: "none" });
  assert.deepEqual(y.bodies.map((b) => b.reasoning?.effort), ["none", "low", undefined, undefined]);
  assert.equal(y.model.status().state, "live");
});

test("ChatGPT: a refused tool never costs the effort, and a refused effort never costs web search", async () => {
  const lookup = { name: "memory_search", description: "s", parameters: { type: "object", properties: {}, additionalProperties: false } };
  const searching = (b: any) => b.tools?.some((t: any) => t.type === "web_search");
  const x = chatgpt("gpt-new", (b) => (searching(b) ? refuse("Unsupported parameter: 'tools[1].type'", "unsupported_parameter") : new Response(sse(done("ok")))));
  await x.model.step!([{ role: "user", content: "x" }], [], undefined, [lookup], { effort: "high" });
  assert.deepEqual(x.bodies.map((b) => [searching(b), b.reasoning?.effort]), [[true, "high"], [false, "high"]]);
  const y = chatgpt("gpt-new", (b) => (searching(b) && b.reasoning?.effort === "none" ? refuse("The web_search tool cannot be used with reasoning.effort 'none'.") : new Response(sse(done("ok")))));
  await y.model.step!([{ role: "user", content: "x" }], [], undefined, [lookup], { effort: "none" });
  assert.deepEqual(y.bodies.map((b) => [searching(b), b.reasoning?.effort]), [[true, "none"], [true, "low"]]);
});

test("ChatGPT: an output limit the route refuses is dropped once; a limit reached returns what there is", async () => {
  const x = chatgpt("m", (b) => ("max_output_tokens" in b ? refuse("Unsupported parameter: max_output_tokens", "unsupported_parameter") : new Response(sse(done("ok")))));
  await x.model.complete!(req());
  await x.model.complete!(req());
  assert.deepEqual(x.bodies.map((b) => "max_output_tokens" in b), [true, false, false]);
  const y = chatgpt("m", () => new Response(sse(delta("part"), { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } })));
  assert.deepEqual(await y.model.complete!(req()), { text: "part", model: "gpt-6-luna", finish: "length" });
  await assert.rejects(y.model.reply([{ role: "user", content: "x" }], []), /incomplete/, "a chat reply cut off is still an error");
});

test("ChatGPT: RE/BA's monitor stops the stream while it is still being written, and the connection is released", async () => {
  let cancelled = false;
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      await new Promise((r) => setTimeout(r, 1));
      c.enqueue(new TextEncoder().encode(sse(delta(`é${++sent} `))));
    },
    cancel: () => void (cancelled = true),
  });
  const x = chatgpt("m", () => new Response(body));
  const r = await x.model.complete!(req({ onText: (t) => (t.includes("é5 ") ? "enough" : undefined) }));
  assert.deepEqual([r.finish, r.stopReason, r.usage], ["stopped", "enough", undefined]);
  assert.match(r.text, /^é1 é2 é3 é4 é5 $/);
  assert.equal(cancelled, true);
  assert.ok(sent < 10);
});

test("ChatGPT: another model's failure never marks the chat model down or pauses it", async () => {
  const x = chatgpt("gpt-6.2-sol", (b) => (b.model === "gpt-6-luna" ? new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }), { status: 429 }) : new Response(sse(done("hello")))));
  await x.model.reply([{ role: "user", content: "a" }], []);
  await assert.rejects(x.model.complete!(req()), /rate limit/i);
  assert.equal(x.model.status().state, "live");
  assert.equal((await x.model.reply([{ role: "user", content: "b" }], [])).value, "hello");
});

test("OpenAI API key: the same bare completion", async () => {
  const bodies: any[] = [];
  const m = openaiModel("gpt-6.2-sol", "k", (async (_u: string, i: RequestInit) => (bodies.push(JSON.parse(String(i.body))), new Response(JSON.stringify({ ...done("hi").response, incomplete_details: { reason: "max_output_tokens" } })))) as unknown as typeof fetch);
  const r = await m.complete!(req());
  assert.deepEqual([r.text, r.finish, r.usage?.outputTokens, bodies[0].model, bodies[0].reasoning.effort, m.status().state], ["hi", "length", 6, "gpt-6-luna", "none", "degraded"]);
  await m.step!([{ role: "user", content: "x" }], [], undefined, [], { effort: "high" });
  assert.deepEqual(bodies[1].reasoning, { effort: "high" });
});

test("OpenRouter: RE/BA's paid calls are reserved, capped and recorded in the same ledger; the account route obeys the primary's limit", async () => {
  const cfg = openrouterConfig({ ORBIT_OPENROUTER_ENABLED: "1", ORBIT_OPENROUTER_MODEL: "vendor/cheap", ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK: "0.2", ORBIT_OPENROUTER_PRICE_OUT_USD_PER_MTOK: "0.4", ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS: "2048", CREDENTIALS_DIRECTORY: "/c" }, () => ["sk", "or", "v1", "0".repeat(32)].join("-"));
  assert.equal(cfg.state, "ready");
  const ledger = provisioned(mkdtempSync(join(tmpdir(), "reba-ledger-")), { dailyMicro: toMicro(1), totalMicro: toMicro(5) });
  const bodies: any[] = [];
  const fetcher = (async (_u: string, i: RequestInit) => (bodies.push(JSON.parse(String(i.body))), new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "paid" } }], usage: { cost: 0.01, prompt_tokens: 5, completion_tokens: 2 } })))) as unknown as typeof fetch;
  let limited = false;
  const primary: ModelPort = {
    status: () => ({ port: "model", state: "live", impl: "chatgpt/x", detail: "", verifiedAt: "" }),
    reply: async () => {
      if (limited) throw new ProviderError("usage_limit", "limit", new Date(Date.now() + 60_000).toISOString());
      return { value: "p", provenance: "live", source: "" };
    },
    complete: async (r): Promise<Completion> => ({ text: "account", model: r.model, finish: "stop" }),
  };
  const m = observeModel(fallbackModel({ primary, config: cfg, ledger, fetcher }), modelHealthTracker(jsonStore(undefined, "h", null), { log: () => {} }));
  const r = await m.complete!(req({ route: "openrouter", maxOutputTokens: 9999 }));
  assert.deepEqual([r.text, r.costUsd, r.model], ["paid", 0.01, "vendor/cheap"]);
  assert.deepEqual([bodies[0].messages, bodies[0].max_tokens, bodies[0].provider.data_collection], [[{ role: "system", content: "SYS" }, { role: "user", content: "P" }], 2048, "deny"]);
  assert.equal(ledger.view().spentTodayUsd, 0.01);
  assert.equal((await m.complete!(req())).text, "account");
  // Cancelled in flight: ended at once, not retried, and charged at its bound because it may have been billed.
  const ctl = new AbortController();
  let sent = 0;
  const hanging = fallbackModel({ primary, config: cfg, ledger, fetcher: ((_u: string, i: RequestInit) => (sent++, setTimeout(() => ctl.abort(), 5), new Promise((_, no) => i.signal!.addEventListener("abort", () => no(new Error("aborted")))))) as unknown as typeof fetch });
  await assert.rejects(hanging.complete!(req({ route: "openrouter", signal: ctl.signal })));
  assert.equal(sent, 1);
  assert.equal(ledger.view().reservedUsd, 0);
  assert.ok(ledger.view().spentTodayUsd > 0.01);
  limited = true;
  await m.reply([{ role: "user", content: "x" }], [], undefined, { fallback: false }).catch(() => {});
  await assert.rejects(m.complete!(req()), /usage limit/);
});

test("a paid model is used only when the operator allows it and the turn may spend", async () => {
  const env = { ORBIT_REBA_PAID: "on", ORBIT_REBA_INFERENCE_MODEL: "openrouter" };
  const x = service((a) => (a.op === "ROUTE" ? routed("reba") : solving(a)), env, { openrouter: true });
  assert.equal((await x.turn(Q)).record().mode, "reba");
  assert.deepEqual(x.asks.map((a) => a.route), ["account", "openrouter", "account"]);
  x.asks.length = 0;
  assert.equal((await x.turn(Q, { paid: false })).record().mode, "native");
  assert.equal(x.asks.length, 0);
});

// ---- whole turns through ORBIT's real server ----

test("a real Assistant turn: RE/BA's result reaches the model as reference data, the effort is asked for, the reply records it, and a restart keeps it", async () => {
  const x = service((a) => (a.op === "ROUTE" ? routed("both", "hard") : a.op === "SOLVE" ? answer("DRAFT-42") : solving(a)));
  const model = scripted([say("It is 42, Rai.")]);
  const opts: (ReplyOptions | undefined)[] = [];
  const step = model.step!;
  model.step = (i, l, n, t, o): Promise<Step> => (opts.push(o), step(i, l, n, t, o));
  const dir = mkdtempSync(join(tmpdir(), "orbit-reba-"));
  const r = rig({ dir, model, extra: () => ({ assistantDir: join(dir, "assistant"), reasoning: x.s }) });
  const out = await r.api("/assistant/messages", "POST", { text: Q });
  assert.equal(out.status, 200);
  assert.match(model.seen[0]!.notes!, /<orbit-data name="reba">[\s\S]*DRAFT-42/);
  assert.equal(opts[0]!.effort, "high");
  assert.ok(["reba_solve", "reba_settings", "reba_benchmark"].every((n) => model.seen[0]!.tools.includes(n)));
  const again = rig({ dir, model, extra: () => ({ assistantDir: join(dir, "assistant") }) });
  const reply = (await again.api("/assistant")).data.assistant.chunks.at(-1).messages.at(-1);
  assert.equal(reply.text, "It is 42, Rai.");
  assert.equal(reply.reasoning.mode, "both");
  assert.equal(reply.reasoning.runs[0].status, "provisional");
  assert.doesNotMatch(JSON.stringify(reply), /DRAFT-42/, "RE/BA's working is not stored in the conversation");
});

test("a real chat turn: the model gathers facts, calls reba_solve, and answers; anyone but the owner gets none of it", async () => {
  const x = service((a) => (a.op === "ROUTE" ? routed("reba", "hard", true) : a.op === "SOLVE" ? answer("Start with the blue report") : solving(a)));
  const model = scripted([{ text: "", calls: [call("memory_search", { query: "priority" })] }, { text: "", calls: [call("reba_solve", { problem: "What first?", requirements: [{ text: "names the report", check: "contains", value: "blue report" }] })] }, say("The blue report.")]);
  const r = rig({ model, vault: { "now.md": "Top priority: the blue report.\n" }, extra: () => ({ reasoning: x.s }) });
  const t = await r.create();
  await r.send(t.id, "What should I do first today?");
  const last = JSON.stringify(model.seen.at(-1)!.input.at(-1));
  assert.match(last, /VERIFIED/);
  assert.ok(x.asks.filter((a) => a.op === "SOLVE").every((a) => /tool: memory_search/.test(a.prompt)));
  const msg = (await r.api(`/threads/${t.id}`)).data.thread.messages.at(-1);
  assert.deepEqual([msg.text, msg.reasoning.runs.map((z: any) => z.status)], ["The blue report.", ["verified"]]);
  const n = x.asks.length;
  r.caller.who = "someone@example.com";
  await r.api("/chat", "POST", { messages: [{ role: "user", content: Q }] });
  assert.equal(x.asks.length, n);
  r.caller.who = OWNER;
});

test("a reasoning service that throws costs the turn nothing", async () => {
  const model = scripted([say("fine")]);
  const r = rig({ model, extra: () => ({ reasoning: { plan: async () => { throw new Error("boom"); } } }) });
  const t = await r.create();
  await r.send(t.id, "hello there, plan my day");
  assert.equal((await r.api(`/threads/${t.id}`)).data.thread.messages.at(-1).text, "fine");
});
