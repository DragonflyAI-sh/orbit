import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { cardSurface } from "../src/a2ui.ts";
import type { Card } from "../src/threads.ts";
import { serveWebAsset } from "./helpers/web-assets.ts";
import { playwrightReady } from "./helpers/browser.ts";

// The page's A2UI card path in a real browser (docs/confirmations.md, "The page"), turned on with ?cards=a2ui: a card drawn from
// the server's description shows everything it asks about whole, and after a press says the same words as the page's own cards.
// A scripted fake of the routes the Sessions page reads; the description is the real one (src/a2ui.ts). Synthetic data only.
// Skipped, saying so, without Playwright.

/* eslint-disable @typescript-eslint/no-explicit-any */
let playwright: any;
try { playwright = playwrightReady(createRequire(import.meta.url)); } catch { /* skipped below */ }
const skip = playwright ? false : "Playwright is not installed here; A2UI card browser checks skipped";

const web = (f: string) => readFileSync(new URL(`../src/web/${f}`, import.meta.url));
const T = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const AT = "2026-12-05T10:00:00.000Z";
const BODY = `Hello,\n${"A long paragraph of the message. ".repeat(160)}\nTHE-LAST-LINE`;
const DIGEST = `sha256:${"ab".repeat(32)}`;
let card: Card = { id: ID, kind: "email_send", state: "open", createdAt: AT, expiresAt: "2026-12-05T10:10:00.000Z", action: "new", summary: "Email to a@example.test", digest: DIGEST,
  display: { From: "me@example.test", To: "a@example.test", Subject: "Hi", Body: BODY } };
let confirms: { digest?: string }[] = [];
let answer: { code: number; body: unknown } = { code: 200, body: { opId: "0123456789abcdef", recipients: 1 } };
let rev = 1;

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  const p = url.pathname;
  const json = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const read = () => new Promise<any>((r) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d ? JSON.parse(d) : {})); });
  if (p === "/" || p === "/sessions" || p.startsWith("/sessions/")) { res.writeHead(200, { "content-type": "text/html" }); return res.end(web("index.html")); }
  if (serveWebAsset(p, res)) return;
  for (const f of ["a2ui.js", "gallery.js", "photos.js", "files.js"]) if (p === `/${f}`) { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(web(f)); }
  if (p === "/avatar.png") { res.writeHead(200, { "content-type": "image/png" }); return res.end(web("avatar.png")); }
  if (p === "/status") return json(200, { ports: [{ port: "model", state: "live" }] });
  if (p === "/notifications") return json(200, { inbox: [] });
  if (p === "/threads") return json(200, { threads: [{ id: T, title: "Synthetic session", archived: false, rev, busy: false, openCards: 1, messageCount: 2 }], notice: null });
  if (p === `/threads/${T}`) return json(200, { thread: { id: T, title: "Synthetic session", rev, busy: false, archived: false, cards: [{ ...card, a2ui: cardSurface(card) }],
    messages: [{ id: "u1", role: "user", at: AT, text: "Send it" }, { id: "a1", role: "assistant", at: AT, text: "Here is the email to confirm.", status: "done", provenance: "live", source: "model/fake", cards: [ID] }] } });
  if (p === `/chat/proposals/${ID}/confirm` && req.method === "POST") {
    confirms.push(await read());
    if (answer.code === 200) { card = { ...card, state: "confirmed", outcome: { opId: "0123456789abcdef", httpStatus: 200 } }; rev++; }
    return json(answer.code, answer.body);
  }
  if (p === "/chat/proposals") return json(200, { proposals: [] });
  json(p.startsWith("/assistant") || p === "/sidebar" || p === "/jobs" || p === "/model/login" ? 403 : 404, { error: "no" });
});

let browser: any, base = "";
before(async () => {
  if (skip) return;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await playwright.chromium.launch();
});
after(async () => { await browser?.close(); server.close(); });

test("browser (?cards=a2ui): an email card shows its whole body, the notice and the digest's start; a refused and an accepted press read as on the page's own cards", { skip }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  await page.goto(`${base}/sessions/${T}?cards=a2ui`);
  await page.waitForSelector("#log .a2ui-card");
  const open = await page.evaluate(() => {
    const c = document.querySelector("#log .a2ui-card") as HTMLElement;
    return { text: c.innerText, buttons: [...c.querySelectorAll("button")].map((b) => b.textContent), details: (c.querySelector("details") as HTMLDetailsElement).open, classic: document.querySelectorAll("#log .proposal:not(.a2ui-card)").length,
      wide: c.scrollWidth > c.clientWidth + 1 };
  });
  assert.ok(open.text.includes("THE-LAST-LINE"), "the last line of a long body is on the card");
  assert.ok(open.text.replace(/\s+/g, " ").includes(BODY.replace(/\s+/g, " ")), "the whole body, uncut");
  assert.match(open.text, /It will be SENT from me@example\.test to everyone listed below when you confirm\. Check every line\. Nothing has been sent yet\./);
  assert.match(open.text, /Reference abababababababab/);
  assert.deepEqual(open.buttons, ["Send email", "Don't send"]);
  assert.equal(open.details, true, "a waiting card shows what it asks about, opened");
  assert.equal(open.classic, 0, "drawn once, by the A2UI path");
  assert.equal(open.wide, false, "nothing wider than the card");
  if (process.env.ORBIT_SCREENSHOTS) await page.screenshot({ path: `${process.env.ORBIT_SCREENSHOTS}/a2ui-email-card-open.png` });

  // Refused: the server's reason, as the page's own email card shows it; the answer replaces the buttons and takes the focus.
  answer = { code: 409, body: { error: "The email account changed since this was proposed. Nothing was sent." } };
  await page.click("#log .a2ui-card button >> nth=0");
  await page.waitForFunction(() => /Nothing was sent/.test(document.querySelector("#log .a2ui-card .cardstate")?.textContent ?? ""));
  assert.equal(await page.textContent("#log .a2ui-card .cardstate.bad"), "The email account changed since this was proposed. Nothing was sent.");
  assert.deepEqual(confirms[0], { digest: DIGEST }, "the press carries the card's digest");
  assert.equal(await page.locator("#log .a2ui-card button").count(), 0, "the answer replaces the buttons");
  assert.equal(await page.evaluate(() => document.activeElement?.className), "cardstate bad", "focus lands on the answer");

  // Accepted: Gmail's acceptance in the page's words, then the settled card with its record line and no buttons.
  answer = { code: 200, body: { opId: "0123456789abcdef", recipients: 1 } };
  // The card is still waiting on the server: a fresh load draws it again with its buttons.
  await page.reload();
  await page.waitForSelector("#log .a2ui-card button");
  await page.click("#log .a2ui-card button >> nth=0");
  await page.waitForFunction(() => /Gmail accepted the email for delivery/.test(document.querySelector("#log .a2ui-card")?.textContent ?? ""));
  await page.waitForFunction(() => !document.querySelector("#log .a2ui-card button"));
  const settled = await page.evaluate(() => (document.querySelector("#log .a2ui-card") as HTMLElement).innerText);
  assert.match(settled, /Gmail accepted the email for delivery \(that is not proof of delivery\)\. You confirmed this\./);
  assert.match(settled, /Send 01234567 \(see the record line for Gmail's answer\)\./, "the page's own record line is on the settled card");
  assert.doesNotMatch(settled, /Email sent\./);
  if (process.env.ORBIT_SCREENSHOTS) await page.screenshot({ path: `${process.env.ORBIT_SCREENSHOTS}/a2ui-email-card-settled.png` });
  assert.equal(confirms.length, 2);
  assert.deepEqual(problems, []);
  await page.close();
});

test("browser: the description-drawn card is the default; ?cards=classic goes back to the page's own card in that browser, and ?cards=a2ui returns", { skip }, async () => {
  card = { ...card, state: "open", outcome: undefined };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${base}/sessions/${T}`);
  await page.waitForSelector("#log .proposal");
  assert.equal(await page.locator("#log .a2ui-card").count(), 1, "the default, with nothing stored");
  const look = await page.evaluate(() => {
    const [yes, no] = [...document.querySelectorAll("#log .a2ui-card .pactions button")] as HTMLElement[];
    const cs = (e: Element) => getComputedStyle(e);
    return { texts: [yes!.textContent, no!.textContent], yesBg: cs(yes!).backgroundColor, noBg: cs(no!).backgroundColor, cardBg: cs(document.querySelector("#log .a2ui-card")!).backgroundColor, noBorder: cs(no!).borderTopWidth };
  });
  assert.deepEqual(look.texts, ["Send email", "Don't send"]);
  assert.notEqual(look.yesBg, look.noBg, "one main action: the other button is the quiet one");
  assert.equal(look.noBg, look.cardBg);
  assert.equal(look.noBorder, "1px");
  await page.goto(`${base}/sessions/${T}?cards=classic`);
  await page.waitForSelector("#log .proposal");
  assert.equal(await page.locator("#log .a2ui-card").count(), 0);
  assert.deepEqual(await page.$$eval("#log .proposal .pactions button", (bs: HTMLElement[]) => bs.map((b) => b.textContent)), ["Confirm and send", "Cancel"]);
  await page.goto(`${base}/sessions/${T}`);
  await page.waitForSelector("#log .proposal");
  assert.equal(await page.locator("#log .a2ui-card").count(), 0, "the choice is kept in this browser");
  await page.goto(`${base}/sessions/${T}?cards=a2ui`);
  await page.waitForSelector("#log .a2ui-card");
  await ctx.close();
});
