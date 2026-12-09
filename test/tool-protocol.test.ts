import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_ROUNDS, ModelProtocolError, PROTOCOL_RETRIES_MAX, proposals as newProposals, runChat } from "../src/agent.ts";
import type { ChatTool } from "../src/agent.ts";
import { chatgptModel, ProviderError, stepFromStream, tokenFile } from "../src/chatgpt.ts";
import { fallbackModel } from "../src/fallback.ts";
import { instructions } from "../src/model.ts";
import type { Item, ModelPort, Step } from "../src/model.ts";
import { openrouterConfig } from "../src/openrouter.ts";
import type { OpenRouterConfig } from "../src/openrouter.ts";
import { spendLedger, toMicro } from "../src/spend-ledger.ts";
import { buildItems, buildMessages } from "../src/thread-context.ts";
import { threadService } from "../src/thread-service.ts";
import type { TurnPrep } from "../src/thread-service.ts";
import { threadStore } from "../src/threads.ts";
import { detectProtocolText, readDsmlCalls, RECOVERED_CALLS_MAX, recoverDsmlCalls, REPLAY_PLACEHOLDER, withoutCode } from "../src/tool-protocol.ts";
import type { ProtocolDiagnostic } from "../src/tool-protocol.ts";
import { call, say, scripted } from "./threads-fixture.ts";

// Tool-call protocol markup written as answer text (docs/tool-protocol-leaks.md). Every "model" here is scripted or a fake fetch: nothing
// reaches a provider, and no markup in this file is ever executed. Markup strings are built at runtime from parts.

const BAR = "｜"; // the fullwidth vertical bar DeepSeek's DSML uses
const tag = (name: string, attrs = "", close = false) => `<${close ? "/" : ""}${BAR}DSML${BAR}${name}${attrs}>`;
// The reproduction sample from the report, rebuilt: a memory_search call in DSML.
const DSML =
  tag("tool_calls") +
  tag("invoke", ' name="memory_search"') +
  tag("parameter", ' name="query" string="true"') +
  "inbox acknowledge seen server side orbit web dismiss notification" +
  tag("parameter", "", true) +
  tag("invoke", "", true) +
  tag("tool_calls", "", true);

// The same leak naming a tool that is not offered: never recoverable (src/tool-protocol.ts recoverDsmlCalls), so it exercises the
// retry-then-refuse path.
const LEAK = DSML.replace('name="memory_search"', 'name="inbox_dismiss"');

// A tool that counts its runs, so any execution of markup would show.
function counter(name = "memory_search") {
  const runs: Record<string, unknown>[] = [];
  const tool: ChatTool = { name, description: "d", parameters: { type: "object", properties: {} }, run: async (args) => (runs.push(args), { value: { hits: [] }, provenance: "live", source: `test/${name}` }) };
  return { tool, runs };
}
const user: Item[] = [{ role: "user", content: "go" }];

// A scripted model that also records the instructions each step would have been sent (the rounds the step was given).
function recorded(script: (n: number, tools: string[]) => Step) {
  const seen: { input: Item[]; tools: string[]; text: string }[] = [];
  const model: ModelPort = {
    status: () => ({ port: "model", state: "live", impl: "fake/scripted", detail: "t", verifiedAt: new Date().toISOString() }),
    reply: async () => ({ value: "plain", provenance: "live", source: "model/fake" }),
    step: async (input, limits, notes, tools, opts) => {
      seen.push({ input: [...input], tools: tools.map((t) => t.name), text: instructions(limits, notes, tools.map((t) => t.name), opts?.rounds) });
      return script(seen.length - 1, tools.map((t) => t.name));
    },
  };
  return { model, seen };
}

// ---- detection ------------------------------------------------------------------------------------------------------

test("detection: the reported DSML sample, its ASCII-bar form, a truncated call and other vendor envelopes are recognised", () => {
  assert.equal(detectProtocolText(DSML)?.family, "dsml");
  assert.equal(detectProtocolText(DSML.replaceAll(BAR, "|"))?.family, "dsml");
  assert.equal(detectProtocolText(`I'll search.\n${DSML}`)?.family, "dsml", "prose before the markup does not hide it");
  assert.equal(detectProtocolText(DSML.slice(0, 40))?.family, "dsml", "a call cut off mid-way is still markup");
  assert.equal(detectProtocolText(`<${BAR}tool▁calls▁begin${BAR}><${BAR}tool▁call▁begin${BAR}>function<${BAR}tool▁sep${BAR}>x`)?.family, "deepseek-tokens");
  assert.equal(detectProtocolText('<tool_call>\n{"name": "memory_search", "arguments": {}}\n</tool_call>')?.family, "hermes");
  assert.equal(detectProtocolText("<|tool_calls_section_begin|><|tool_call_begin|>functions.x:0")?.family, "kimi");
  assert.equal(detectProtocolText('[TOOL_CALLS][{"name": "x", "arguments": {}}]')?.family, "mistral");
  assert.equal(detectProtocolText('<|python_tag|>{"name": "x"}')?.family, "llama");
});

test("detection: quotations in Markdown code, valid XML answers and ordinary prose are left alone", () => {
  const keep = [
    "```\n" + DSML + "\n```",
    "~~~xml\n" + DSML + "\n~~~",
    "You quoted `" + DSML + "`; that is DeepSeek's tool-call format.",
    "Here it is:\n````\n```\n" + DSML + "\n```\n````",
    // Unclosed fence: CommonMark runs it to the end, so it is code.
    "```\n" + DSML,
    // Generic XML that merely resembles a call envelope.
    '<function_calls><invoke name="search"><parameter name="q">x</parameter></invoke></function_calls>',
    '<?xml version="1.0"?><config><tool_call name="x"/></config>',
    "<div>Hello</div> and a <b>bold</b> word",
    "DSML is the markup DeepSeek uses for tool calls; ORBIT never runs it.",
    "Mistral emits [TOOL_CALLS] as a control token.",
    "",
  ];
  for (const k of keep) assert.equal(detectProtocolText(k), undefined, k);
  assert.equal(withoutCode("a `x` b").includes("x"), false);
  // Markup after a closed fence is prose again.
  assert.equal(detectProtocolText("```\ncode\n```\n" + DSML)?.family, "dsml");
});

// ---- the tool loop --------------------------------------------------------------------------------------------------

test("literal DSML leak naming a tool not offered: never run, never shown; ORBIT asks once more and the real answer is returned with a note", async () => {
  const { tool, runs } = counter();
  const { model, seen } = recorded((n) => (n === 0 ? say(LEAK) : say("Nothing in the inbox needs acknowledging.")));
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "Nothing in the inbox needs acknowledging.");
  assert.equal(runs.length, 0, "the markup named a tool that was not offered; nothing may run");
  assert.equal(out.calls.length, 0);
  assert.equal(seen.length, 2);
  // The retry is the same request: nothing from the rejected response was added to the input, and the tools are still offered.
  assert.deepEqual(seen[1].input, seen[0].input);
  assert.deepEqual(seen[1].tools, ["memory_search"]);
  assert.match(seen[1].text, /ORBIT REJECTED YOUR PREVIOUS RESPONSE/);
  assert.doesNotMatch(seen[0].text, /ORBIT REJECTED/);
  assert.match(out.incomplete!.join(" "), /discarded one model response that was raw tool-call markup \(dsml\)/);
  assert.equal(out.protocol?.length, 1);
  assert.equal(diags[0].action, "retried");
  // Privacy-safe evidence: no model text, only family, sizes and a digest.
  const logged = JSON.stringify(diags);
  assert.equal(logged.includes(BAR), false);
  assert.equal(logged.includes("inbox"), false);
  assert.equal(diags[0].chars, LEAK.length);
  assert.match(diags[0].sha256, /^[0-9a-f]{16}$/);
});

test("repeated leak: bounded to one retry and one request without tools, then ORBIT's own text with a note; no markup anywhere and no tool run", async () => {
  const { tool, runs } = counter();
  const model = scripted([say(LEAK)]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.match(out.text, /^I could not finish this: my tool calls kept arriving as text, which ORBIT does not run/);
  assert.match(out.incomplete!.join(" "), /final answer was raw tool-call markup \(dsml\) instead of prose, again after ORBIT asked once more[\s\S]*ran nothing from it, and wrote this reply's text itself/);
  assert.equal(JSON.stringify(out).includes(BAR), false);
  assert.deepEqual(out.protocol!.map((d) => [d.action, d.toolsOffered]), [["retried", true], ["withheld", true], ["refused", false]]);
  assert.equal(model.seen.length, 1 + PROTOCOL_RETRIES_MAX + 1, "the step, its one retry, and one request without tools: never more");
  assert.deepEqual(model.seen.map((x) => x.tools.length), [1, 1, 0]);
  assert.equal(runs.length, 0);
});

test("mixed prose and structured calls: the structured call runs exactly once, the markup text is dropped and never run", async () => {
  const { tool, runs } = counter();
  const model = scripted([{ text: `Searching.\n${DSML}`, calls: [call("memory_search", { query: "inbox" })] }, say("Found nothing.")]);
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "Found nothing.");
  assert.deepEqual(runs, [{ query: "inbox" }]);
  assert.equal(model.seen.length, 2, "no retry: the step had a valid call");
  assert.deepEqual(diags.map((d) => [d.action, d.structuredCalls]), [["dropped", 1]]);
  assert.equal(out.incomplete, undefined);
  // The markup did not reach the next request.
  assert.equal(JSON.stringify(model.seen[1].input).includes(BAR), false);
});

test("duplicate prevention: a leak after a real call retries without re-running or re-sending that call", async () => {
  const { tool, runs } = counter();
  const { model, seen } = recorded((n) => (n === 0 ? { text: "", calls: [call("memory_search", { query: "a" }, "c1")] } : n === 1 ? say(LEAK) : say("Done.")));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "Done.");
  assert.equal(runs.length, 1);
  assert.equal(out.calls.length, 1);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2].input, seen[1].input, "the retry repeats the same input: one call item, one output item");
  assert.equal(seen[2].input.filter((i) => "type" in i && i.type === "function_call").length, 1);
});

test("tool-loop limit: the forced final step's markup is retried once without tools, and the round budget is unchanged", async () => {
  const { tool, runs } = counter();
  let k = 0;
  const { model, seen } = recorded((_n, tools) => (tools.length ? { text: "", calls: [call("memory_search", { query: `q${k++}` }, `c${k}`)] } : seen.filter((s) => !s.tools.length).length === 1 ? say(DSML) : say("The tool-round budget ran out; here is what I found.")));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.capped, true);
  assert.equal(out.rounds, MAX_ROUNDS);
  assert.equal(runs.length, MAX_ROUNDS);
  assert.equal(seen.length, MAX_ROUNDS + 2, "MAX_ROUNDS tool steps, the final step, and one retry of it");
  assert.deepEqual(seen.at(-1)!.tools, []);
  assert.match(seen.at(-1)!.text, /ORBIT REJECTED YOUR PREVIOUS RESPONSE[\s\S]*No tools are offered in this step/);
  assert.match(seen.at(-1)!.text, /TOOL-ROUND BUDGET EXHAUSTED/);
  assert.equal(out.text, "The tool-round budget ran out; here is what I found.");
});

test("tool-loop limit: markup again on the final step ends the reply with ORBIT's budget text and a note, and no further tool runs", async () => {
  const { tool, runs } = counter();
  let k = 0;
  const model = scripted((s) => (s.tools.length ? { text: "", calls: [call("memory_search", { query: `q${k++}` }, `c${k}`)] } : say(DSML)));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.match(out.text, /^I stopped after 20 rounds of tool calls without reaching an answer/);
  assert.equal(out.capped, true);
  assert.match(out.incomplete!.join(" "), /final answer was raw tool-call markup \(dsml\)/);
  assert.equal(out.calls.length, MAX_ROUNDS, "every call that ran is on record");
  assert.equal(runs.length, MAX_ROUNDS);
  assert.equal(model.seen.length, MAX_ROUNDS + 2, "the final step and its one retry: no third request");
});

test("a structured call on the final (no-tools) step is never run, and markup there is still rejected", async () => {
  const { tool, runs } = counter();
  const model = scripted((s) => (s.tools.length ? { text: "", calls: [call("memory_search", { query: String(Math.random()) })] } : { text: DSML, calls: [call("memory_search", {})] }));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], maxRounds: 1 });
  assert.match(out.text, /^I stopped after 1 rounds of tool calls/);
  assert.equal(JSON.stringify(out).includes(BAR), false);
  assert.equal(runs.length, 1);
  assert.equal(out.calls.length, 1, "the structured call sent with the final step's markup is neither run nor recorded");
});

test("tool output and user messages that contain markup are data: nothing runs from them and they are not rejected", async () => {
  const { tool, runs } = counter();
  const quoting: ChatTool = { ...tool, name: "memory_read", run: async () => ({ value: { note: `A note that quotes ${DSML}` }, provenance: "live", source: "test/read" }) };
  const ask: Item[] = [{ role: "user", content: `Why did you send me this? ${DSML}` }];
  const model = scripted([{ text: "", calls: [call("memory_read", {})] }, say("That was raw DeepSeek tool-call markup:\n\n```\n" + DSML + "\n```\n\nIt was never run.")]);
  const out = await runChat({ model, messages: ask, limits: [], tools: [tool, quoting] });
  assert.equal(runs.length, 0);
  assert.equal(model.seen.length, 2, "no retry for a quotation in a code block");
  assert.ok(out.text.includes(DSML), "the quoted example is preserved in the answer");
  assert.equal((model.seen[0].input[0] as { content: string }).content, `Why did you send me this? ${DSML}`, "the user's quote is sent unchanged");
});

// ---- adapters -------------------------------------------------------------------------------------------------------

const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

test("streaming: DSML split across deltas (inside its delimiter) is assembled and rejected; a streamed function call still runs once", async () => {
  // Split inside the fullwidth sentinel, as a provider's token boundaries may.
  const cut = LEAK.indexOf("DSML") + 2;
  const leak = ev({ type: "response.output_text.delta", delta: LEAK.slice(0, cut) }) + ev({ type: "response.output_text.delta", delta: LEAK.slice(cut) });
  assert.equal(stepFromStream(leak).text, LEAK);
  const fnCall = ev({ type: "response.output_item.done", item: { type: "function_call", call_id: "fc1", name: "memory_search", arguments: '{"query":"x"}' } }) + ev({ type: "response.completed", response: { output: [{ type: "function_call", call_id: "fc1", name: "memory_search", arguments: '{"query":"x"}' }] } });
  const answer = ev({ type: "response.output_text.delta", delta: "All " }) + ev({ type: "response.output_text.delta", delta: "clear." });
  const bodies = [leak, fnCall, answer];
  const sent: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/v1/responses")) return new Response("", { status: 404 });
    sent.push(String(init?.body));
    return new Response(bodies[sent.length - 1] ?? answer);
  }) as unknown as typeof fetch;
  const file = tokenFile(undefined);
  file.write({ access: "access-0", refresh: "refresh-0", expires: Date.now() + 3_600_000, idToken: "x.y.z", clientId: "oaiapp_x", subject: "user-1", scope: "openid resource.invoke chatgpt.tokens.use.direct offline_access" });
  const model = chatgptModel("gpt-x", file, { fetcher });
  const { tool, runs } = counter();
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "All clear.");
  assert.deepEqual(runs, [{ query: "x" }]);
  assert.equal(sent.length, 3);
  assert.match(JSON.parse(sent[1]).instructions, /ORBIT REJECTED YOUR PREVIOUS RESPONSE/);
  assert.doesNotMatch(JSON.parse(sent[2]).instructions, /ORBIT REJECTED/);
});

const KEY = ["sk", "or", "v1", "0123456789abcdef0123456789abcdef"].join("-");
const orConfig = () => {
  const c = openrouterConfig(
    { ORBIT_OPENROUTER_ENABLED: "1", ORBIT_OPENROUTER_MODEL: "vendor/dsml-model", ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK: "0.2", ORBIT_OPENROUTER_PRICE_OUT_USD_PER_MTOK: "0.4", ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS: "2048", CREDENTIALS_DIRECTORY: "/creds" },
    () => KEY,
  );
  assert.equal(c.state, "ready");
  return c as Extract<OpenRouterConfig, { state: "ready" }>;
};
function fallbackWorld(contents: { content: string; finish?: string }[]) {
  const requests: any[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    const r = contents[Math.min(requests.length - 1, contents.length - 1)];
    return new Response(JSON.stringify({ choices: [{ finish_reason: r.finish ?? "stop", message: { content: r.content } }], usage: { cost: 0.0001 } }));
  }) as unknown as typeof fetch;
  const primary: ModelPort = {
    status: () => ({ port: "model", state: "live", impl: "chatgpt-token-sharing/gpt-x", detail: "", verifiedAt: new Date().toISOString() }),
    reply: async () => {
      throw new ProviderError("usage_limit", "ChatGPT usage limit reached for this plan.", new Date(Date.now() + 3_600_000).toISOString());
    },
    step: async () => {
      throw new ProviderError("usage_limit", "ChatGPT usage limit reached for this plan.", new Date(Date.now() + 3_600_000).toISOString());
    },
  };
  const ledger = spendLedger(undefined, { dailyMicro: toMicro(5), totalMicro: toMicro(150) });
  return { model: fallbackModel({ primary, config: orConfig(), ledger, fetcher }), requests };
}

test("fallback path: OpenRouter DSML content for a tool not offered (finish stop, no tool_calls) is retried once and never run", async () => {
  const { model, requests } = fallbackWorld([{ content: LEAK }, { content: "Answer from the fallback." }]);
  const { tool, runs } = counter();
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true, onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "Answer from the fallback.");
  assert.equal(out.fallback?.model, "vendor/dsml-model");
  assert.equal(runs.length, 0);
  assert.equal(requests.length, 2, "one paid retry, no more");
  assert.match(requests[1].messages[0].content, /ORBIT REJECTED YOUR PREVIOUS RESPONSE/);
  assert.equal(JSON.stringify(requests[1].messages).includes(BAR), false, "the rejected markup is not sent back");
  assert.equal(diags[0].model, "vendor/dsml-model");
});

test("fallback path: truncated DSML (finish length) every time ends with ORBIT's own text and a note naming the fallback model, after three paid requests", async () => {
  const { model, requests } = fallbackWorld([{ content: DSML.slice(0, 60), finish: "length" }]);
  const { tool, runs } = counter();
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true });
  assert.match(out.text, /^I could not finish this/);
  assert.match(out.incomplete!.join(" "), /OpenRouter fallback \(vendor\/dsml-model\)/);
  assert.doesNotMatch(out.incomplete!.join(" "), /cut off at the output limit/, "ORBIT's own text was not cut off; the rejected responses' notes are not attached to it");
  assert.deepEqual(out.protocol!.map((d) => [d.action, d.notRecovered, d.cut]), [["retried", "cut", true], ["withheld", "cut", true], ["refused", "no-tools", true]]);
  assert.equal(requests.length, 3, "the step, one retry, one request without tools");
  assert.equal(requests[1].tools.length, 1);
  assert.equal(requests[2].tools, undefined);
  assert.equal(runs.length, 0);
});

// ---- persistence, reload and replay ---------------------------------------------------------------------------------

const prep = (tools: ChatTool[]): TurnPrep => ({ memory: [], limits: [], tools, isOwner: true });

test("persisted thread: a reply whose answers were all markup is stored as ORBIT's own text without markup, survives reload, and the user's quote is kept verbatim", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "orbit-protocol-")), "threads");
  const threads = threadStore(dir);
  const logs: unknown[] = [];
  const { tool, runs } = counter();
  const model = scripted((_s, n) => (n < 3 ? say(LEAK) : say("Second try worked.")));
  const svc = threadService({ threads, model, proposals: newProposals(), onProtocol: (p) => logs.push(p) });
  const t = threads.create("Leak");
  const quote = `What is this? ${LEAK}`;
  const first = await svc.turn(t.id, quote, prep([tool]));
  assert.equal(first.error, undefined);
  const stored = threads.get(t.id)!;
  const [u, a] = stored.messages;
  assert.equal(u.text, quote, "the user's quotation is stored exactly");
  assert.notEqual(a.status, "error");
  assert.match(a.text, /^I could not finish this: my tool calls kept arriving as text/);
  assert.equal(JSON.stringify(a).includes(BAR), false);
  assert.equal(JSON.stringify(svc.view(t.id)).split(BAR).length - 1, quote.split(BAR).length - 1, "the only markup on the page is the user's own quote");
  // Reloaded from disk by a fresh store, as after a restart.
  const reloaded = threadStore(dir).get(t.id)!;
  assert.equal(reloaded.messages[0].text, quote);
  assert.equal(reloaded.messages[1].text, a.text);
  assert.equal(JSON.stringify(reloaded.messages[1]).includes(BAR), false);
  assert.equal(runs.length, 0);
  assert.equal(logs.length, 3);
  assert.equal(JSON.stringify(logs).includes(BAR), false);
  // Next turn: ORBIT's own text is what is replayed for that reply (never the markup), and the user's quote is.
  const second = await svc.turn(t.id, "try again", prep([tool]));
  assert.equal(second.error, undefined);
  const input = model.seen.at(-1)!.input;
  assert.deepEqual(input.filter((i) => "role" in i && i.role === "assistant").map((i) => (i as { content: string }).content), [a.text]);
  assert.equal((input[0] as { content: string }).content, quote);
});

test("replay: a leaked reply stored before this check is replaced by a placeholder for the model; user text and code answers are kept", () => {
  const threads = threadStore(undefined);
  const t = threads.create("Old");
  const add = (userText: string, answer: string) => {
    threads.appendUser(t.id, userText);
    const mid = threads.beginAssistant(t.id);
    threads.patchMessage(t.id, mid, { text: answer, status: "done" });
  };
  add("search my inbox", DSML);
  add(`quote: ${DSML}`, "```\n" + DSML + "\n```");
  add("an XML example please", '<invoke name="x"><parameter name="y">1</parameter></invoke>');
  const stored = threads.get(t.id)!;
  assert.equal(stored.messages[1].text, DSML, "the stored message itself is not rewritten");
  for (const items of [buildItems(stored), buildMessages(stored)]) {
    const contents = items.map((i) => ("role" in i ? i.content : ""));
    assert.equal(contents[1], REPLAY_PLACEHOLDER);
    assert.equal(contents[2], `quote: ${DSML}`);
    assert.equal(contents[3], "```\n" + DSML + "\n```");
    assert.equal(contents[5], '<invoke name="x"><parameter name="y">1</parameter></invoke>');
  }
});

test("plain reply path (no tools): a markup reply is refused, not stored as the answer", async () => {
  const threads = threadStore(undefined);
  const model: ModelPort = { status: () => ({ port: "model", state: "live", impl: "fake/plain", detail: "", verifiedAt: new Date().toISOString() }), reply: async () => ({ value: DSML, provenance: "live", source: "model/fake" }) };
  const svc = threadService({ threads, model, proposals: newProposals(), onProtocol: () => {} });
  const t = threads.create("Plain");
  const res = await svc.turn(t.id, "hi", prep([]));
  assert.match(res.error!, /raw tool-call markup/);
  assert.equal(threads.get(t.id)!.messages[1].text.includes(BAR), false);
});

test("normal answers and genuine tool calls are unchanged: one run per call, no retry, no notes", async () => {
  const { tool, runs } = counter();
  const model = scripted([{ text: "", calls: [call("memory_search", { query: "a" })] }, say("Result: `<tool_call>` tags are Hermes format; <b>bold</b> stays.")]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(runs.length, 1);
  assert.equal(model.seen.length, 2);
  assert.equal(out.protocol, undefined);
  assert.equal(out.incomplete, undefined);
  assert.match(out.text, /<b>bold<\/b> stays/);
});

test("a recovered reply does not inherit the rejected response's completeness notes", async () => {
  const { model } = fallbackWorld([{ content: DSML.slice(0, 60), finish: "length" }, { content: "Complete answer." }]);
  const { tool } = counter();
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true });
  assert.equal(out.text, "Complete answer.");
  assert.doesNotMatch(out.incomplete!.join(" "), /cut off at the output limit/);
  assert.match(out.incomplete!.join(" "), /asked the model once more/);
});

// ---- DSML recovery (src/tool-protocol.ts recoverDsmlCalls; Rai's decision of 2026-11-21) --------------------------------------------

const invoke = (name: string, params: [string, string, boolean?][]) =>
  tag("invoke", ` name="${name}"`) + params.map(([k, v, json]) => tag("parameter", ` name="${k}" string="${json ? "false" : "true"}"`) + v + tag("parameter", "", true)).join("\n") + tag("invoke", "", true);
const wrap = (body: string, w = "tool_calls") => tag(w) + "\n" + body + "\n" + tag(w, "", true);
const offered = [
  { name: "memory_search", parameters: { type: "object", properties: {} } },
  { name: "vault_append_section", parameters: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, n: { type: "integer" } }, required: ["path", "text"], additionalProperties: false } },
];

test("recovery: well-formed DSML (V4 tool_calls, V3.2 function_calls, ASCII bars, JSON values, several calls, prose before) is read exactly", () => {
  assert.deepEqual(recoverDsmlCalls(DSML, offered), [{ name: "memory_search", arguments: JSON.stringify({ query: "inbox acknowledge seen server side orbit web dismiss notification" }) }]);
  assert.deepEqual(recoverDsmlCalls(DSML.replaceAll(BAR, "|"), offered)?.length, 1);
  const two = wrap(invoke("memory_search", [["query", "a"]]) + "\n" + invoke("vault_append_section", [["path", "Inbox/x.md"], ["text", "line with `code` and <b>tags</b>\n- item"], ["n", "3", true]]), "function_calls");
  const got = recoverDsmlCalls(`I'll search and then note it.\n\n${two}\n`, offered)!;
  assert.deepEqual(got.map((c) => [c.name, JSON.parse(c.arguments)]), [
    ["memory_search", { query: "a" }],
    ["vault_append_section", { path: "Inbox/x.md", text: "line with `code` and <b>tags</b>\n- item", n: 3 }],
  ]);
});

test("recovery: anything not exactly well-formed and offered is refused (left to the retry path)", () => {
  const ok = invoke("memory_search", [["query", "a"]]);
  const refuse: [string, string][] = [
    ["a tool not offered", LEAK],
    ["truncated", DSML.slice(0, DSML.length - 10)],
    ["inside a fenced code block", "```\n" + DSML + "\n```"],
    ["inside an unclosed fence", "```\n" + DSML],
    ["two wrapper blocks", DSML + "\n" + DSML],
    ["stray DSML outside the wrapper", DSML + tag("invoke", ' name="memory_search"')],
    ["mismatched wrapper tags", tag("tool_calls") + ok + tag("function_calls", "", true)],
    ["text between tags", wrap("first: " + ok)],
    ["no string attribute", wrap(tag("invoke", ' name="memory_search"') + tag("parameter", ' name="q"') + "a" + tag("parameter", "", true) + tag("invoke", "", true))],
    ["invalid JSON", wrap(invoke("memory_search", [["q", "{nope", true]]))],
    ["duplicate parameter", wrap(invoke("memory_search", [["q", "a"], ["q", "b"]]))],
    ["DSML inside a value", wrap(invoke("memory_search", [["q", tag("invoke", ' name="x"')]]))],
    ["a parameter the schema forbids", wrap(invoke("vault_append_section", [["path", "p"], ["text", "t"], ["extra", "x"]]))],
    ["a required parameter missing", wrap(invoke("vault_append_section", [["path", "p"]]))],
    ["an empty wrapper", wrap("")],
    ["too many calls", wrap(Array.from({ length: RECOVERED_CALLS_MAX + 1 }, () => ok).join("\n"))],
    ["not DSML at all", '<function_calls><invoke name="memory_search"><parameter name="q">a</parameter></invoke></function_calls>'],
  ];
  for (const [why, text] of refuse) assert.equal(recoverDsmlCalls(text, offered), undefined, why);
  assert.equal(recoverDsmlCalls(DSML, []), undefined, "nothing offered, nothing recovered");
});

test("recovery in the tool loop: a DSML call runs once like a structured call, with a note, no retry, and is sent back structured", async () => {
  const { tool, runs } = counter();
  const { model, seen } = recorded((n) => (n === 0 ? say(`Let me look.\n${DSML}`) : say("Nothing needs acknowledging.")));
  const diags: ProtocolDiagnostic[] = [];
  const done: string[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], onProtocol: (d) => diags.push(d), onCall: (c) => void done.push(c.call_id) });
  assert.equal(out.text, "Nothing needs acknowledging.");
  assert.deepEqual(runs, [{ query: "inbox acknowledge seen server side orbit web dismiss notification" }]);
  assert.equal(out.calls.length, 1);
  assert.equal(seen.length, 2, "no retry: the recovered call is the step's result");
  assert.doesNotMatch(seen[1].text, /ORBIT REJECTED/);
  assert.deepEqual(diags.map((d) => [d.action, d.recoveredCalls]), [["recovered", 1]]);
  assert.match(out.incomplete!.join(" "), /recovered 1 tool call that the model wrote as DeepSeek DSML text/);
  assert.deepEqual(done, ["call_dsml_0_0_0"]);
  const next = JSON.stringify(seen[1].input);
  assert.equal(next.includes(BAR), false, "the markup itself is not sent on; the call goes back as a structured item");
  assert.equal(seen[1].input.filter((i) => "type" in i && i.type === "function_call").length, 1);
});

test("recovery keeps the policy gate: a recovered call the policy refuses does not run", async () => {
  const { tool, runs } = counter();
  const model = scripted([say(DSML), say("I was not allowed to search.")]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], allow: () => "refused by policy" });
  assert.equal(runs.length, 0);
  assert.equal(out.calls[0]?.ok, false);
  assert.equal(out.text, "I was not allowed to search.");
});

test("recovery: after a retry a well-formed DSML response is recovered; a leak on the no-tools final step never is", async () => {
  const { tool, runs } = counter();
  const model = scripted([say(LEAK), say(DSML), say("Done.")]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "Done.");
  assert.equal(runs.length, 1);
  assert.equal(out.protocol?.map((d) => d.action).join(), "retried,recovered");
  const { tool: t2, runs: r2 } = counter();
  const capped = scripted((s) => (s.tools.length ? { text: "", calls: [call("memory_search", { query: String(Math.random()) })] } : say(DSML)));
  const out2 = await runChat({ model: capped, messages: user, limits: [], tools: [t2], maxRounds: 1 });
  assert.match(out2.text, /^I stopped after 1 rounds/);
  assert.equal(r2.length, 1, "only the structured call of round 0 ran");
});

test("fallback path: OpenRouter DSML content (finish stop) is recovered and run once; a complete block cut at the limit is not", async () => {
  const { model, requests } = fallbackWorld([{ content: DSML }, { content: "Answer from the fallback." }]);
  const { tool, runs } = counter();
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true, onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "Answer from the fallback.");
  assert.equal(runs.length, 1);
  assert.equal(requests.length, 2, "the call's result went back in the second request; no retry");
  const sentBack = requests[1].messages.find((m: any) => m.role === "assistant" && m.tool_calls);
  assert.equal(sentBack.tool_calls[0].function.name, "memory_search");
  assert.equal(JSON.stringify(requests[1].messages).includes(BAR), false);
  assert.equal(diags[0].model, "vendor/dsml-model");
  const cut = fallbackWorld([{ content: DSML, finish: "length" }, { content: "Complete answer." }]);
  const { tool: t2, runs: r2 } = counter();
  const out2 = await runChat({ model: cut.model, messages: user, limits: [], tools: [t2], fallback: true });
  assert.equal(r2.length, 0, "a reply cut off at the output limit is never run, however complete it looks");
  assert.equal(out2.text, "Complete answer.");
});

// ---- the reported failure: the fallback leaks twice in a row (docs/tool-protocol-leaks.md, "The second leak") ------------------------

// One OpenRouter Chat Completions body as the API returns it for this route (docs: api-reference/overview): the gateway's own id,
// the upstream provider's name, the choice with both finish reasons, an assistant message whose `content` holds the text and which
// has no `tool_calls`, and usage with the cost. Only what the model wrote differs between responses.
const orBody = (content: string, o: { finish?: string; provider?: string; tool_calls?: unknown[] } = {}) => ({
  id: "gen-1765180000-fixture",
  provider: o.provider ?? "Parasail",
  model: "deepseek/deepseek-v4-flash",
  object: "chat.completion",
  created: 1765180000,
  choices: [
    {
      logprobs: null,
      finish_reason: o.finish ?? "stop",
      native_finish_reason: o.finish ?? "stop",
      index: 0,
      message: { role: "assistant", content, refusal: null, reasoning: null, ...(o.tool_calls ? { tool_calls: o.tool_calls } : {}) },
    },
  ],
  usage: { prompt_tokens: 9120, completion_tokens: 2048, total_tokens: 11168, cost: 0.00093 },
});
function orWorld(bodies: ReturnType<typeof orBody>[], env: Record<string, string> = {}) {
  const requests: any[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(bodies[Math.min(requests.length - 1, bodies.length - 1)]));
  }) as unknown as typeof fetch;
  const limited = async (): Promise<never> => {
    throw new ProviderError("usage_limit", "ChatGPT usage limit reached for this plan.", new Date(Date.now() + 3_600_000).toISOString());
  };
  const primary: ModelPort = { status: () => ({ port: "model", state: "live", impl: "chatgpt-token-sharing/gpt-x", detail: "", verifiedAt: new Date().toISOString() }), reply: limited, step: limited };
  const config = openrouterConfig(
    { ORBIT_OPENROUTER_ENABLED: "1", ORBIT_OPENROUTER_MODEL: "deepseek/deepseek-v4-flash", ORBIT_OPENROUTER_PRICE_IN_USD_PER_MTOK: "0.25", ORBIT_OPENROUTER_PRICE_OUT_USD_PER_MTOK: "0.6", ORBIT_OPENROUTER_OUTPUT_BOUND_TOKENS: "2048", CREDENTIALS_DIRECTORY: "/creds", ...env },
    () => KEY,
  ) as Extract<OpenRouterConfig, { state: "ready" }>;
  assert.equal(config.state, "ready");
  const ledger = spendLedger(undefined, { dailyMicro: toMicro(5), totalMicro: toMicro(150) });
  return { model: fallbackModel({ primary, config, ledger, fetcher }), requests };
}
// A vault write whose text is long enough to hit the output limit: the call is cut off inside a parameter value, so the provider's
// parser cannot read it and passes the model's raw DSML through as content with finish_reason "length".
const writer = () => {
  const runs: Record<string, unknown>[] = [];
  const tool: ChatTool = {
    name: "vault_append_section",
    description: "d",
    parameters: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"], additionalProperties: false },
    run: async (args) => (runs.push(args), { value: { ok: true }, provenance: "live", source: "test/vault" }),
  };
  return { tool, runs };
};
const CUT_WRITE = "I'll add that to the project note.\n\n" + tag("tool_calls") + "\n" + tag("invoke", ' name="vault_append_section"') + "\n" + tag("parameter", ' name="path" string="true"') + "Projects/agent-platform.md" + tag("parameter", "", true) + "\n" + tag("parameter", ' name="text" string="true"') + "## Session log\n" + "- a long line of notes\n".repeat(40);

test("reported failure: the fallback's tool call is cut off and leaks as DSML twice; the reply now ends with a plain answer, not an error", async () => {
  // Before 2026-12-08 the second leak threw ModelProtocolError with exactly the text Rai reported. Now the third request, without
  // tools, answers.
  const { model, requests } = orWorld([orBody(CUT_WRITE, { finish: "length" }), orBody(CUT_WRITE, { finish: "length" }), orBody("I could not write the note: my tool call did not go through. Nothing was changed in the vault.")]);
  const { tool, runs } = writer();
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true, onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "I could not write the note: my tool call did not go through. Nothing was changed in the vault.");
  assert.equal(runs.length, 0, "nothing from the markup ran");
  assert.equal(out.calls.length, 0);
  assert.equal(out.fallback?.model, "deepseek/deepseek-v4-flash");
  // Three paid requests: the step, the one retry (tools still offered), and one without tools. Never a fourth.
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map((r) => (r.tools ? r.tools.length : 0)), [1, 1, 0]);
  assert.equal("tool_choice" in requests[2], false);
  // The retry says what was wrong with the first response, including that it was cut off; the last request says tools are withheld.
  assert.match(requests[1].messages[0].content, /ORBIT REJECTED YOUR PREVIOUS RESPONSE[\s\S]*cut off at the output limit[\s\S]*one tool call with short arguments/);
  assert.match(requests[2].messages[0].content, /TOOL CALLS STOPPED: your last responses in this reply were tool calls written as text/);
  assert.match(requests[2].messages[0].content, /No tools are offered in this step: answer in plain prose/);
  // Nothing from a rejected response is sent back: every request carries the same conversation.
  for (const r of requests) assert.equal(JSON.stringify(r.messages).includes(BAR), false);
  assert.deepEqual(requests[2].messages.slice(1), requests[0].messages.slice(1));
  // The owner is told beside the text, never inside it; the log line says why nothing was recovered and which provider answered.
  assert.match(out.incomplete!.join(" "), /kept writing its tool call as raw markup \(dsml\)[\s\S]*withdrew the tools for the rest of this reply/);
  assert.doesNotMatch(out.incomplete!.join(" "), /cut off at the output limit/, "the final answer was not cut off; the rejected responses' notes are not attached to it");
  assert.deepEqual(diags.map((d) => [d.action, d.attempt, d.toolsOffered, d.notRecovered, d.cut, d.provider]), [
    ["retried", 0, true, "cut", true, "Parasail"],
    ["withheld", 1, true, "cut", true, "Parasail"],
  ]);
  assert.equal(JSON.stringify(diags).includes("Session log"), false);
});

test("reported failure: when the request without tools is markup too, the reply ends with ORBIT's own text after exactly three paid requests", async () => {
  const { model, requests } = orWorld([orBody(CUT_WRITE, { finish: "length" })]);
  const { tool, runs } = writer();
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true });
  assert.match(out.text, /^I could not finish this: my tool calls kept arriving as text/);
  assert.match(out.incomplete!.join(" "), /It came from the OpenRouter fallback \(deepseek\/deepseek-v4-flash\)\./);
  assert.equal(JSON.stringify(out).includes(BAR), false);
  assert.deepEqual(out.protocol!.map((d) => d.action), ["retried", "withheld", "refused"]);
  assert.equal(requests.length, 3);
  assert.equal(runs.length, 0);
});

// ---- the final-step leak (2026-12-09, from the host's model_protocol_text lines) ------------------------------------------------
//
// What the log showed, three times: step 12, toolsOffered false, notRecovered "no-tools", cut false, provider Relace, and the retry
// returning the same text (same digest). The reply had stopped offering tools before the round cap, and the model, still wanting a
// tool, wrote the next call as DSML on the forced final step.

test("final-step leak, as logged: tools withheld mid-task, the same DSML twice; the reply ends with ORBIT's stop text and a note, not an error", async () => {
  // Round 0 runs a real structured call; with maxRounds 1 the next step is the forced final one, sent without tools.
  const structured = [{ id: "call_1", type: "function", function: { name: "vault_append_section", arguments: JSON.stringify({ path: "Inbox/a.md", text: "x" }) } }];
  const leak = wrap(invoke("vault_append_section", [["path", "Inbox/b.md"], ["text", "y"]]));
  const { model, requests } = orWorld([orBody("", { finish: "tool_calls", tool_calls: structured, provider: "Relace" }), orBody(leak, { provider: "Relace" })]);
  const { tool, runs } = writer();
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true, maxRounds: 1, onProtocol: (d) => diags.push(d) });
  assert.match(out.text, /^I stopped after 1 rounds of tool calls without reaching an answer[\s\S]*Calls made are listed below; anything not listed was not done\.$/);
  assert.equal(out.capped, true);
  assert.match(out.incomplete!.join(" "), /final answer was raw tool-call markup \(dsml\) instead of prose, again after ORBIT asked once more: with no tools offered in that step, it wrote another tool call as text\. ORBIT did not show it and ran nothing from it, and wrote this reply's text itself\. Only the tool calls listed with this reply ran\.[\s\S]*It came from the OpenRouter fallback \(deepseek\/deepseek-v4-flash\)\./);
  assert.equal(JSON.stringify(out).includes(BAR), false);
  assert.deepEqual(diags.map((d) => [d.action, d.step, d.attempt, d.toolsOffered, d.notRecovered, d.cut, d.provider, d.sha256 === diags[0].sha256]), [
    ["retried", 1, 0, false, "no-tools", false, "Relace", true],
    ["refused", 1, 1, false, "no-tools", false, "Relace", true],
  ]);
  assert.equal(requests.length, 3, "the tool step, the final step, its one retry: no further paid request");
  assert.deepEqual(runs, [{ path: "Inbox/a.md", text: "x" }], "only the structured call ran; the well-formed DSML on the no-tools step never did");
  assert.equal(out.calls.length, 1);
});

test("final-step leak when the tool-result budget stopped the loop: the reply says the budget was reached", async () => {
  const big: ChatTool = { name: "email_list", description: "d", parameters: { type: "object", properties: {} }, run: async () => ({ value: { rows: "r".repeat(6000) }, provenance: "live", source: "test/email" }) };
  let k = 0;
  const model = scripted((seen) => (seen.tools.length ? { text: "", calls: [call("email_list", { page: k++ }, `c${k}`)] } : say(wrap(invoke("email_list", [["page", "9", true]])))));
  const out = await runChat({ model, messages: user, limits: [], tools: [big], resultBudgetBytes: 20_000 });
  assert.equal(out.resultBudget?.stopped, true);
  assert.equal(out.capped, false);
  assert.match(out.text, /^I stopped because this reply's tool results reached ORBIT's per-reply budget \(20000 bytes\)/);
  assert.match(out.incomplete!.join(" "), /final answer was raw tool-call markup \(dsml\)/);
  assert.equal(model.seen.filter((x) => !x.tools.length).length, 2, "the final step and one retry");
  assert.equal(JSON.stringify(out).includes(BAR), false);
});

test("leak after real tool rounds: the calls that ran stay on record, are not run again, and the plain answer reports them", async () => {
  const { tool, runs } = counter();
  const { model, seen } = recorded((n) => (n === 0 ? { text: "", calls: [call("memory_search", { query: "q" }, "c1")] } : n < 3 ? say(LEAK) : say("I found nothing, and could not dismiss the item.")));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "I found nothing, and could not dismiss the item.");
  assert.equal(runs.length, 1);
  assert.equal(out.calls.length, 1);
  assert.equal(out.rounds, 1);
  assert.equal(out.capped, false);
  assert.deepEqual(seen.map((x) => x.tools.length), [1, 1, 1, 0]);
  assert.deepEqual(seen[3].input, seen[1].input, "the last request has the call and its result, and nothing from the rejected responses");
  assert.match(seen[3].text, /TOOL CALLS STOPPED[\s\S]*This is not the tool-round budget \(1 of 20 steps were used\)[\s\S]*still exist and are only withheld for this step: memory_search/);
  assert.deepEqual(out.protocol!.map((d) => d.action), ["retried", "withheld"]);
});

test("the request without tools runs nothing: a structured call or recoverable DSML in its answer is never executed", async () => {
  const a = counter();
  const withCall = scripted((_s, n) => (n < 2 ? say(LEAK) : { text: "Done, I searched.", calls: [call("memory_search", { query: "late" })] }));
  const out = await runChat({ model: withCall, messages: user, limits: [], tools: [a.tool] });
  assert.equal(out.text, "Done, I searched.");
  assert.equal(a.runs.length, 0);
  const b = counter();
  const withDsml = scripted((_s, n) => (n < 2 ? say(LEAK) : say(DSML)));
  const refused = await runChat({ model: withDsml, messages: user, limits: [], tools: [b.tool] });
  assert.match(refused.text, /^I could not finish this/);
  assert.equal(b.runs.length, 0, "DSML that would be recoverable on a step with tools is not recovered once the tools are withdrawn");
  assert.equal(withDsml.seen.length, 3);
});

test("one retry per reply still holds: a later leak goes straight to the request without tools, and that happens at most once", async () => {
  const { tool, runs } = counter();
  // Leak, good retry with a call, then a leak on the next step: no second retry with tools.
  const { model, seen } = recorded((n) => (n === 0 ? say(LEAK) : n === 1 ? { text: "", calls: [call("memory_search", { query: "q" }, "c1")] } : n === 2 ? say(LEAK) : say("Here is what I found.")));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "Here is what I found.");
  assert.equal(runs.length, 1);
  assert.deepEqual(seen.map((x) => x.tools.length), [1, 1, 1, 0]);
  assert.deepEqual(out.protocol!.map((d) => [d.action, d.step, d.attempt]), [["retried", 0, 0], ["withheld", 1, 0]]);
});

test("an empty plain answer after the tools were withdrawn is replaced by ORBIT's own statement", async () => {
  const { tool } = counter();
  const model = scripted((_s, n) => (n < 2 ? say(LEAK) : say("")));
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.match(out.text, /my tool calls kept arriving as text, which ORBIT does not run/);
});

test("recovery is not switched off by the fallback's photo note: a complete DSML call in a conversation with an earlier photo runs once", async () => {
  // The fallback is not given photos; an earlier photo is replaced by a note and the reply carries "answered without seeing 1 earlier
  // photo(s)". That note used to count as "the response may be cut off", so no DSML call was ever recovered in such a conversation
  // and every leak went to the retry and then the error.
  const history: Item[] = [{ role: "user", content: "what is this?", images: [{ id: "p1", data: "AAAA" }] }, { role: "assistant", content: "A receipt." }, { role: "user", content: "search my notes for it" }];
  const { model, requests } = orWorld([orBody(DSML), orBody("Nothing in your notes.")]);
  const { tool, runs } = counter();
  const diags: ProtocolDiagnostic[] = [];
  const out = await runChat({ model, messages: history, limits: [], tools: [tool], fallback: true, onProtocol: (d) => diags.push(d) });
  assert.equal(out.text, "Nothing in your notes.");
  assert.equal(runs.length, 1);
  assert.equal(requests.length, 2, "recovered at once: no retry");
  assert.deepEqual(diags.map((d) => [d.action, d.cut]), [["recovered", false]]);
  assert.match(out.incomplete!.join(" "), /without seeing 1 earlier photo/);
  // A response that really was cut off is still never recovered, photo or not.
  const cut = orWorld([orBody(DSML, { finish: "length" }), orBody("Short answer.")]);
  const c2 = counter();
  await runChat({ model: cut.model, messages: history, limits: [], tools: [c2.tool], fallback: true });
  assert.equal(c2.runs.length, 0);
});

test("an adapter that does not report how the response ended keeps the old rule: any completeness note blocks recovery", async () => {
  const { tool, runs } = counter();
  const model = scripted([{ text: DSML, calls: [], incomplete: ["The reply may be incomplete."] }, say("Answer.")]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(runs.length, 0);
  assert.deepEqual(out.protocol!.map((d) => [d.action, d.notRecovered]), [["retried", "cut"]]);
});

test("recovery refusals name the first rule that refused, as a fixed word", () => {
  const ok = invoke("memory_search", [["query", "a"]]);
  const cases: [string, string][] = [
    ["wrapper", DSML.slice(0, DSML.length - 10)],
    ["wrapper", wrap(ok, " calls")],
    ["wrapper", tag("toolcalls") + ok + tag("tool_calls", "", true)],
    ["wrapper", tag("tool_calls") + ok + tag("function_calls", "", true)],
    ["wrapper", ok],
    ["blocks", DSML + "\n" + DSML],
    ["code", "```\n" + DSML + "\n```"],
    ["stray", DSML + tag("invoke", ' name="memory_search"')],
    ["syntax", wrap("first: " + ok)],
    ["syntax", wrap(tag("invoke", ' name="memory_search"') + tag("parameter", ' name="q"') + "a" + tag("parameter", "", true) + tag("invoke", "", true))],
    ["tool", LEAK],
    ["value", wrap(invoke("memory_search", [["q", "{nope", true]]))],
    ["value", wrap(invoke("memory_search", [["q", "a"], ["q", "b"]]))],
    ["schema", wrap(invoke("vault_append_section", [["path", "p"]]))],
    ["count", wrap("")],
    ["count", wrap(Array.from({ length: RECOVERED_CALLS_MAX + 1 }, () => ok).join("\n"))],
  ];
  for (const [why, text] of cases) assert.deepEqual(readDsmlCalls(text, offered), { refused: why }, why);
  assert.equal("calls" in readDsmlCalls(DSML, offered), true);
});

test("doubled-bar DSML is recognised (so it is never shown as an answer) and never read into a call", async () => {
  const doubled = DSML.replaceAll(BAR, BAR + BAR);
  assert.deepEqual(detectProtocolText(doubled), { family: "dsml" });
  assert.deepEqual(detectProtocolText(doubled.replaceAll(BAR, "|")), { family: "dsml" });
  assert.equal(detectProtocolText("```\n" + doubled + "\n```"), undefined);
  assert.deepEqual(readDsmlCalls(doubled, offered), { refused: "wrapper" });
  // A doubled-bar tag beside or inside an otherwise exact block refuses the block.
  assert.deepEqual(readDsmlCalls(DSML + tag("invoke", ' name="memory_search"').replaceAll(BAR, BAR + BAR), offered), { refused: "stray" });
  assert.deepEqual(readDsmlCalls(wrap(invoke("memory_search", [["q", `<${BAR}${BAR}DSML${BAR}${BAR}invoke name="x">`]])), offered), { refused: "value" });
  const { tool, runs } = counter();
  const model = scripted([say(doubled), say("Plain answer.")]);
  const out = await runChat({ model, messages: user, limits: [], tools: [tool] });
  assert.equal(out.text, "Plain answer.");
  assert.equal(runs.length, 0);
});

test("OpenRouter's provider name reaches the diagnostic only as a short plain name", async () => {
  for (const [given, logged] of [["DeepInfra", "DeepInfra"], ["Google Vertex", "Google Vertex"], ["x".repeat(60), undefined], ['evil"\n{"event":"x"}', undefined], [42, undefined]] as const) {
    const { model } = orWorld([orBody(LEAK, { provider: given as string }), orBody("Answer.")]);
    const { tool } = counter();
    const diags: ProtocolDiagnostic[] = [];
    await runChat({ model, messages: user, limits: [], tools: [tool], fallback: true, onProtocol: (d) => diags.push(d) });
    assert.equal(diags[0].provider, logged);
  }
});
