import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const html = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");
const grab = (name: string) => html.match(new RegExp(`// <${name}>([\\s\\S]*?)// </${name}>`))?.[1] ?? "";

// A tiny DOM: text can only arrive as a string child or textContent, and any attempt to parse HTML throws.
class Fake {
  tag: string;
  kids: (Fake | string)[] = [];
  props: Record<string, unknown> = {};
  constructor(tag: string, props: Record<string, unknown> = {}) {
    this.tag = tag;
    for (const [k, v] of Object.entries(props)) {
      if (/^(innerHTML|outerHTML)$/.test(k)) throw new Error(`${k} must never be set`);
      if (k === "textContent") this.kids.push(String(v));
      else this.props[k] = v;
    }
  }
  append(...k: (Fake | string)[]) {
    this.kids.push(...k);
  }
  text(): string {
    return this.kids.map((k) => (typeof k === "string" ? k : k.text())).join("");
  }
  all(): Fake[] {
    return [this, ...this.kids.flatMap((k) => (typeof k === "string" ? [] : k.all()))];
  }
}
const mk = (tag: string, props?: Record<string, unknown>, ...kids: (Fake | string)[]) => {
  const f = new Fake(tag, props);
  f.append(...kids);
  return f;
};

type Mk = (tag: string, props?: Record<string, unknown>, ...kids: (Fake | string)[]) => Fake;
const lib = new Function(`${grab("notes")}; ${grab("markdown")}; ${grab("threads")}; return { linkify, threadOption, cardTitle, cardStateNodes, compactionNode, renderStoredMessage, jobCardCopy, jobCardDetails, briefGist };`)() as {
  linkify: (t: string, m: Mk) => (Fake | string)[];
  threadOption: (t: unknown) => string;
  cardTitle: (c: unknown) => string[];
  cardStateNodes: (c: unknown, m: Mk) => Fake[];
  compactionNode: (v: unknown, m: Mk) => Fake;
  renderStoredMessage: (m: unknown, mk: Mk, card?: (id: string) => Fake | null) => Fake;
  jobCardCopy: (c: unknown) => JobCopy | null;
  jobCardDetails: (c: JobCopy, m: Mk) => Fake;
  briefGist: (t: unknown, n?: number) => string;
};
type JobCopy = { question: string; label: string; what: string; primary: string; failed: string; cancelled: string; warnings: string[]; details: [string, string][]; full: { label: string; text: string } | null };

test("stored text is rendered as text: markup stays literal, only https links become anchors", () => {
  const hostile = `<img src=x onerror=alert(1)> <script>boom()</script> see https://claude.ai/code/x and javascript:alert(1) and http://plain.example`;
  const node = lib.renderStoredMessage({ id: "1", role: "assistant", at: "t", text: hostile, status: "done", provenance: "live", source: "model/x", memory: ["<b>note</b>.md"] }, mk);
  assert.equal(node.text().includes("<img src=x onerror=alert(1)>"), true, "markup is shown literally");
  assert.equal(node.all().filter((n) => ["img", "script", "b"].includes(n.tag) && n.props.className !== "mavatar").length, 0, "no element is ever created from stored text");
  assert.deepEqual(node.all().filter((n) => n.tag === "img").map((n) => [n.props.src, n.props.alt]), [["/avatar.png", ""]], "the only image is ORBIT's own fixed icon");
  const anchors = node.all().filter((n) => n.tag === "a");
  assert.deepEqual(anchors.map((a) => a.props.href), ["https://claude.ai/code/x"]);
  assert.equal(anchors[0]!.props.rel, "noopener noreferrer");
  assert.ok(node.text().includes("<b>note</b>.md"));
});

test("tool calls, errors and pending replies render through text only", () => {
  const calls = [{ name: "jobs_list", arguments: "{\"q\":\"<i>\"}", ok: true, provenance: "live", source: "jobs", summary: "<u>total</u> 3" }];
  const done = lib.renderStoredMessage({ id: "1", role: "assistant", at: "t", text: "ok", status: "done", provenance: "live", source: "s", calls }, mk);
  assert.match(done.text(), /✓ jobs_list\(\{"q":"<i>"\}\) \[live · jobs\] <u>total<\/u> 3/);
  assert.equal(done.all().filter((n) => ["i", "u"].includes(n.tag)).length, 0);
  assert.match(lib.renderStoredMessage({ id: "2", role: "assistant", at: "t", text: "", status: "pending" }, mk).text(), /Working/);
  const failed = lib.renderStoredMessage({ id: "3", role: "assistant", at: "t", text: "", status: "error", error: "The model call failed: HTTP 500" }, mk);
  assert.match(failed.text(), /error: The model call failed: HTTP 500/);
  const user = lib.renderStoredMessage({ id: "4", role: "user", at: "t", text: "hi" }, mk);
  assert.match(String(user.props.className), /user/);
});

test("a confirmed card shows the job id and the record's state, never a bare success; a confirmed card with no id says so", () => {
  const card = { id: "c", kind: "job_launch", state: "confirmed", outcome: { jobId: "orbit-2026-abcd" }, live: { source: "jobs", found: true, state: "running", health: "ok" } };
  const text = lib.cardStateNodes(card, mk).map((n) => n.text()).join("\n");
  assert.match(text, /Job orbit-2026-abcd/);
  assert.match(text, /Record now \(jobs\): running · ok/);
  assert.doesNotMatch(text, /\bdone\b|succeeded|completed/i);
  const lost = lib.cardStateNodes({ id: "c", kind: "job_launch", state: "confirmed" }, mk).map((n) => n.text()).join("\n");
  assert.match(lost, /no job or operation id was recorded/);
  assert.match(lost, /do not assume it ran/);
  const missing = lib.cardStateNodes({ id: "c", kind: "job_launch", state: "confirmed", outcome: { jobId: "x" }, live: { source: "jobs", found: false, detail: "ORBIT's jobs record has no job with this id." } }, mk).map((n) => n.text()).join("\n");
  assert.match(missing, /no job with this id/);
});

test("closed cards say how they ended and open cards are not shown as decided", () => {
  for (const [state, word] of [["cancelled", "Cancelled"], ["expired", "Expired"], ["refused", "Refused"]] as const) {
    assert.match(lib.cardTitle({ kind: "job_launch", routine: "orbit", state })[0]!, new RegExp(word));
    assert.match(lib.cardStateNodes({ id: "c", kind: "job_launch", state }, mk).map((n) => n.text()).join(" "), new RegExp(word));
  }
  assert.match(lib.cardTitle({ kind: "job_launch", routine: "orbit", state: "open" })[0]!, /Waiting for your click/);
  const dup = lib.cardStateNodes({ id: "c", kind: "job_launch", state: "cancelled", duplicates: [{ job: "j1", similarity: 0.91, state: "running/ok" }] }, mk).map((n) => n.text()).join(" ");
  assert.match(dup, /Possible duplicate: 91% similar to job j1/);
});

test("the page says where messages were compacted, that all are kept, and when the summary was degraded", () => {
  const node = lib.compactionNode({ summary: { covers: 12, method: "extractive", text: "- user: <b>x</b>", degraded: "The model could not summarize: HTTP 503" } }, mk);
  assert.match(node.text(), /12 earlier message\(s\) are summarized for the model \(mechanical digest\)\. All of them are kept/);
  assert.match(node.text(), /could not summarize: HTTP 503/);
  assert.equal(node.all().filter((n) => n.tag === "b").length, 0);
});

test("a stored empty summary is shown as a warning that it is not used, not as an empty 'Summary the model sees' block", () => {
  const node = lib.compactionNode({ summaryUnusable: true, summary: { covers: 40, method: "model", text: "" } }, mk);
  assert.match(node.text(), /summary of 40 earlier message\(s\) is empty, so it is NOT used and nothing was hidden: the model is sent the full thread/);
  assert.ok(!/Summary the model sees/.test(node.text()));
});

test("thread options show title, archived state, waiting cards and a reply in progress", () => {
  assert.equal(lib.threadOption({ title: "Plan", archived: false, openCards: 0, busy: false }), "Plan");
  assert.equal(lib.threadOption({ title: "Old", archived: true, openCards: 2, busy: true }), "Old (archived) · 2 waiting · replying…");
});

test("the thread code never parses HTML and keeps per-device state in a guarded localStorage", () => {
  const start = html.indexOf("// ---- Threads (owner)");
  const end = html.indexOf("// ChatGPT sign-in, owner only");
  const code = html.slice(start, end) + grab("threads");
  assert.ok(code.length > 3000, "found the thread code");
  assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/);
  assert.match(code, /try \{ return localStorage\.getItem\(THREAD_KEY\)/);
  assert.match(code, /catch \{ return null; \}/);
  // The history is the server's: the thread submit path sends only the new text (and the ids of photos sent with it, docs/photos.md).
  assert.match(code, /\/messages`, "POST", photoIds\.length \? \{ text: content, attachments: photoIds \} : \{ text: content \}\)/);
  const threaded = html.slice(start, html.indexOf('if (threadMode === "server") { await sendThreaded'));
  assert.doesNotMatch(threaded, /history\.(push|slice)|JSON\.stringify\(\{ messages/);
});

test("the page restores the selection and history after a refresh, from the server, and lists, opens, creates, renames and archives threads", () => {
  assert.match(html, /async function initThreads\(\)/);
  assert.match(html, /const wanted = readSel\(\);/);
  assert.match(html, /openThread\(first\.id, "default"\)/);
  for (const route of ['"/threads?archived=1"', "`/threads/${encodeURIComponent(id)}`", '"/threads", "POST"', "/rename", "/archive", "/messages", "/threads/notice/ack"]) assert.ok(html.includes(route), route);
  assert.match(html, /makePoller\(pollThreads, /, "shared threads refresh on a guarded poller");
});

test("the one-time migration notice is shown from the server's notice and acknowledged on the server", () => {
  assert.match(html, /pendingNotice = r\.data\.notice/);
  assert.match(html, /noticeBanner\(pendingNotice\)/);
  assert.match(html, /tapi\("\/threads\/notice\/ack", "POST"\)/);
  assert.match(html, /el\("div", \{ className: "banner", role: "note" \}, n\.text/, "the notice text goes in as a text node");
});

test("phone width and both colour schemes are handled by the session control, its picker and the banners", () => {
  // The session title shares the header bar and is cut with an ellipsis rather than widening the page.
  assert.match(html, /#sesswrap \{ flex: 1 1 0; min-width: 5em;/);
  assert.match(html, /#sesstitle \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/);
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  for (const sel of [".banner", ".compact", ".cardstate", "#sessbtn", "#sesspicker"]) {
    const rule = css.slice(css.indexOf(sel), css.indexOf("}", css.indexOf(sel)));
    assert.doesNotMatch(rule, /#[0-9a-fA-F]{3,6}\b/, `${sel} uses theme variables, not fixed colours`);
  }
  assert.match(css, /prefers-color-scheme: dark/);
});

// Job confirmation cards: a question, one bounded sentence and a clear main action up front; the full brief and ids under Details.
const LONG_BRIEF = `Simplify the job and task confirmation UI in agent-platform. Start from current main; inspect src/web.\n\n${"Keep every detail. ".repeat(200)}`;

test("a build card asks a short question, says in one bounded sentence what will happen, and keeps the full brief under Details", () => {
  const c = lib.jobCardCopy({ id: "p-1", kind: "job_launch", routine: "agent-platform", brief: LONG_BRIEF, state: "open", expiresAt: "2026-12-01T07:00:00Z" })!;
  assert.equal(c.question, "Start this build?");
  assert.equal(c.primary, "Start build");
  assert.equal(c.what, "Run a build in agent-platform: Simplify the job and task confirmation UI in agent-platform.");
  assert.ok(c.what.length < 200 && !c.what.includes("Keep every detail"), "the brief is never the card's primary copy");
  assert.doesNotMatch(`${c.question} ${c.what} ${c.primary}`, /propos|approv/i, "no proposal or approval jargon up front");
  const d = lib.jobCardDetails(c, mk);
  assert.equal(d.tag, "details");
  assert.notEqual(d.props.open, true, "Details starts closed");
  assert.equal((d.kids[0] as Fake).tag, "summary");
  assert.equal((d.kids[0] as Fake).text(), "Details");
  assert.match(d.text(), /Routine: agent-platform/);
  assert.match(d.text(), /Reference: p-1/);
  assert.match(d.text(), /Expires: /);
  const pre = d.all().find((n) => n.tag === "pre")!;
  assert.equal(pre.text(), LONG_BRIEF, "the whole brief, unclipped, in Details");
  assert.equal(pre.props.tabIndex, 0, "the brief block is keyboard-scrollable");
});

test("a very long first sentence is clipped at a word with an ellipsis; Markdown marks are dropped", () => {
  const g = lib.briefGist(`## ${"word ".repeat(80)}end.`);
  assert.ok(g.length <= 160 && g.endsWith("…") && !g.startsWith("#"), g);
  assert.equal(lib.briefGist("\n\n- **Fix the login bug.** Then more."), "Fix the login bug.");
});

test("research, fix and update cards use their own plain wording and main action", () => {
  const r = lib.jobCardCopy({ id: "p-2", kind: "job_launch", lane: "research", routine: "research", brief: "Research question: which CDN is cheapest?\n\nLong body." })!;
  assert.deepEqual([r.question, r.primary], ["Start this research?", "Start research"]);
  assert.match(r.what, /^Research on the internet, with no repository access: Research question: which CDN is cheapest\?$/);
  const f = lib.jobCardCopy({ id: "p-3", kind: "job_launch", routine: "orbit", brief: "b", autoFix: { prUrl: "https://github.com/o/r/pull/7", reason: "checks", attempt: 1, maxRetries: 3 } })!;
  assert.deepEqual([f.question, f.primary], ["Start this fix?", "Start fix"]);
  assert.equal(f.what, "Run a build in orbit to fix failed CI checks on https://github.com/o/r/pull/7 (attempt 1 of 3).", "the target and the attempt stay visible");
  const s = lib.jobCardCopy({ id: "p-4", kind: "job_steer", job: "orbit-2026-ab", text: `Please also add a test.\n${"x ".repeat(300)}` })!;
  assert.deepEqual([s.question, s.primary, s.cancelled], ["Send this update?", "Send update", "Cancelled. Nothing was sent."]);
  assert.match(s.what, /^Send job orbit-2026-ab this message: “Please also add a test\. x x .*…”\. It reads it at its next check-in\.$/);
  assert.ok(s.what.length < 260);
  assert.match(lib.jobCardDetails(s, mk).text(), /Job: orbit-2026-ab[\s\S]*Full message/);
});


// One set of words for job cards: the server's description (src/a2ui.ts jobWordsOf, read by the A2UI cards, a channel and an app)
// says exactly what the page's own card (jobCardCopy) says, for every kind of job card.
test("job cards: the A2UI description uses the page's own words (question, sentence, main action) for every kind", async () => {
  const { jobWordsOf, cardSurface } = await import("../src/a2ui.ts");
  const base = { state: "open", createdAt: "2026-12-01T06:50:00Z", expiresAt: "2026-12-01T07:00:00Z" } as const;
  const cards = [
    { id: "p-1", kind: "job_launch", routine: "agent-platform", brief: LONG_BRIEF },
    { id: "p-2", kind: "job_launch", routine: "", brief: "" },
    { id: "p-3", kind: "job_launch", lane: "research", routine: "research", brief: "Research question: which CDN is cheapest?\n\nLong body." },
    { id: "p-4", kind: "job_launch", routine: "orbit", brief: "b", autoFix: { prUrl: "https://github.com/o/r/pull/7", reason: "checks", attempt: 1, maxRetries: 3 } },
    { id: "p-5", kind: "job_launch", routine: "orbit", brief: "b", autoFix: { prUrl: "https://github.com/o/r/pull/7", reason: "conflict" } },
    { id: "p-6", kind: "job_launch", routine: "orbit", brief: "## Title\n- do the thing. Then more.", context: ["now.md"] },
    { id: "p-7", kind: "job_steer", job: "orbit-1", text: `Please also add tests. ${"More words. ".repeat(40)}` },
    { id: "p-8", kind: "job_steer", job: "", text: "" },
  ];
  for (const c of cards) {
    const page = lib.jobCardCopy({ ...base, ...c })!;
    const mine = jobWordsOf({ ...base, ...c } as never)!;
    assert.deepEqual([mine.question, mine.label, mine.what, mine.yes], [page.question, page.label, page.what, page.primary], c.id);
    assert.equal(mine.warnings.length, page.warnings.length, `${c.id}: the same warnings`);
    // On the surface: the question is the title while it waits, the sentence is the summary, the buttons are the page's.
    const by = new Map(cardSurface({ ...base, ...c } as never).createSurface.components.map((x) => [x.id, x]));
    assert.equal(by.get("title")!.text, `### ${page.question}`, c.id);
    assert.equal(by.get("yes_label")!.text, page.primary);
    assert.equal(by.get("no_label")!.text, "Cancel");
    assert.ok(!by.has("ask"), "the title is the question: no second question line");
    // Once answered the title is the card's name, as on the page.
    assert.equal(new Map(cardSurface({ ...base, ...c, state: "cancelled" } as never).createSurface.components.map((x) => [x.id, x])).get("title")!.text, `### ${page.label}`);
  }
  assert.equal(jobWordsOf({ ...base, id: "x", kind: "email_send" } as never), undefined, "only job cards");
});
test("older cards fall back to readable wording, and a card that will be refused says so up front", () => {
  const bare = lib.jobCardCopy({ id: "old-1", kind: "job_launch", state: "open" })!;
  assert.equal(bare.question, "Start this build?");
  assert.equal(bare.what, "Run a build.");
  assert.match(lib.jobCardDetails(bare, mk).text(), /Routine: not recorded[\s\S]*No brief was stored with this card\./);
  const legacy = lib.jobCardCopy({ id: "old-2", kind: "job_launch", routine: "orbit", brief: "Do X.", context: ["Projects/a.md"] })!;
  assert.equal(legacy.warnings.length, 1);
  assert.match(legacy.warnings[0]!, /will be refused/);
  assert.match(lib.jobCardDetails(legacy, mk).text(), /Projects\/a\.md/);
  const steer = lib.jobCardCopy({ id: "old-3", kind: "job_steer" })!;
  assert.equal(steer.what, "Send the job a message. It reads it at its next check-in.");
});

test("job card copy stays text: hostile briefs and messages never become markup", () => {
  const c = lib.jobCardCopy({ id: "p-5", kind: "job_launch", routine: "<b>r</b>", brief: "<img src=x onerror=alert(1)> do it." })!;
  const d = lib.jobCardDetails(c, mk);
  assert.equal(d.all().filter((n) => ["img", "b", "script"].includes(n.tag)).length, 0);
  assert.match(c.what, /<img src=x onerror=alert\(1\)> do it\./);
});

test("closed job cards get a plain title with their state; other confirmation kinds keep their wording", () => {
  assert.equal(lib.cardTitle({ kind: "job_launch", routine: "orbit", state: "confirmed" })[0], "Build in orbit · Confirmed.");
  assert.equal(lib.cardTitle({ kind: "job_launch", lane: "research", routine: "research", state: "expired" })[0], "Research · Expired: nothing was done.");
  assert.equal(lib.cardTitle({ kind: "job_steer", job: "j1", state: "cancelled" })[0], "Update for job j1 · Cancelled.");
  assert.equal(lib.cardTitle({ kind: "ops_admin", action: "restart", summary: "Restart ORBIT", state: "cancelled" })[0], "Proposed server action: Restart ORBIT. Cancelled.");
  for (const kind of ["email_send", "email_labels", "email_mark_read", "ops_admin", "ops_sys", "vault_edit", "workspace_op"]) assert.equal(lib.jobCardCopy({ kind }), null, `${kind} keeps its own card`);
  const steer = lib.cardStateNodes({ id: "c", kind: "job_steer", job: "j1", state: "confirmed", outcome: { steerN: 2 } }, mk).map((n) => n.text()).join(" ");
  assert.match(steer, /Update queued for j1 \(steer 2\)/);
});
