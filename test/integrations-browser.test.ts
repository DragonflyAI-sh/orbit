import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { integrationStore, resolveCalendars, resolveEmail } from "../src/integrations.ts";
import { emailService } from "../src/email.ts";
import { connect } from "node:net";
import { OWNER, rig } from "./threads-fixture.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import { playwrightReady } from "./helpers/browser.ts";

// The Integrations page in a real browser (docs/integrations.md): the owner tests, connects and disconnects a calendar from a
// deep link; anyone else is told the page is the owner's. A fake calendar host; the secret never appears on the page afterwards.

let playwright: any;
try { playwright = playwrightReady(createRequire(import.meta.url)); } catch { /* skipped below */ }
const skip = playwright ? false : "Playwright is not installed here; integrations browser checks skipped";

// Synthetic and built at run time (low-entropy repeat), so the secret scanner never sees a key-shaped literal.
const SECRET = "beef".repeat(8);
const URL_OK = `https://calendar.google.com/calendar/ical/owner%40example.com/private-${SECRET}/basic.ics`;
const URL_FAMILY = URL_OK.replace("owner%40example.com", "family%40example.com");
const FEED = ["BEGIN:VCALENDAR", "X-WR-CALNAME:Studio", "BEGIN:VEVENT", "UID:a", "DTSTART:20261128T180000Z", "DTEND:20261128T190000Z", "SUMMARY:Family session", "LOCATION:Duvall Park", "END:VEVENT", "END:VCALENDAR"].join("\r\n");

// A fake Gmail for the email form. Synthetic password, built at run time.
const APP_PASSWORD = "qrst".repeat(4);
const MAIL_USER = "owner@example.com";
let imap: Awaited<ReturnType<typeof fakeImap>> | undefined;
const imapConnect = () => connect(imap!.port, "127.0.0.1");
let chromium: any;
let x: ReturnType<typeof rig>;
let base = "";
let store: ReturnType<typeof integrationStore>;
before(async () => {
  if (skip) return;
  imap = await fakeImap({ user: MAIL_USER, pass: APP_PASSWORD, messages: [{ uid: 1, raw: "From: a@example.com\r\nSubject: Hi\r\n\r\nHi\r\n" }] });
  const dir = mkdtempSync(join(tmpdir(), "int-browser-"));
  store = integrationStore(join(dir, "state"), {});
  const calendar = calendarReader(() => resolveCalendars(store, {}), { fetch: (async () => new Response(FEED)) as unknown as typeof fetch, now: () => new Date("2026-11-28T08:00:00Z") });
  x = rig({ dir, now: () => new Date("2026-11-28T08:00:00Z"), extra: () => ({ integrations: { store, calendar, email: emailService(() => resolveEmail(store), { connect: imapConnect }) } }) });
  await x.api("/status");
  base = `http://127.0.0.1:${(x.server.address() as { port: number }).port}`;
  chromium = await playwright.chromium.launch();
});
after(async () => {
  await chromium?.close();
  x?.close();
  await imap?.close();
});

test("owner: a deep link opens the calendar; Test shows the next event and saves nothing; Connect saves; Disconnect removes", { skip }, async () => {
  x.caller.who = OWNER;
  const page = await chromium.newPage();
  await page.goto(`${base}/integrations/calendar`);
  await page.waitForSelector("section#calendar");
  assert.equal(await page.textContent("h1"), "Calendars");
  assert.equal(await page.locator("section.card").count(), 1, "the deep link shows only that integration");
  assert.match(await page.textContent("section#calendar .pill"), /Not connected/);
  // The "Where do I find it?" help shows two pictures of Google Calendar's settings, served by the bot itself.
  await page.locator("section#calendar summary").click();
  await page.locator("img.helpshot").last().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>("img.helpshot")].every((i) => i.complete && i.naturalWidth > 0));
  assert.equal(await page.locator("img.helpshot").count(), 2);
  await page.screenshot({ path: process.env.HELP_SHOT ?? "/dev/null", fullPage: true }).catch(() => {});
  await page.locator("section#calendar summary").click();
  await page.fill("#calurl", URL_OK);
  await page.getByRole("button", { name: "Test", exact: true }).click();
  await page.waitForSelector(".result >> text=It works");
  assert.match(await page.textContent(".result"), /Sat, Nov 28, 10:00 AM - 11:00 AM: Family session \(Duvall Park\)/);
  assert.deepEqual(resolveCalendars(store, {}), [], "Test saved nothing");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForSelector(".result:has-text('as your default calendar')");
  assert.equal(await page.inputValue("#calurl"), "", "the field is cleared once saved");
  await page.locator("section#calendar .pill", { hasText: /^Connected$/ }).waitFor({ timeout: 5000 });
  const html = await page.content();
  assert.ok(!html.includes(SECRET), "the page never shows the secret again");
  assert.match(await page.textContent("#cal-c1"), /Studio\s*Default.*calendar\.google\.com …beef/s);
  // A second calendar, named here; then it becomes the default.
  await page.fill("#calurl", URL_FAMILY);
  await page.fill("#callabel", "Family");
  await page.getByRole("button", { name: "Add calendar", exact: true }).click();
  await page.locator("#cal-c2").waitFor({ timeout: 5000 });
  assert.doesNotMatch(await page.textContent("#cal-c2"), /Default/);
  await page.locator("#cal-c2").getByRole("button", { name: "Make default" }).click();
  await page.locator("#cal-c2 .badge", { hasText: "Default" }).waitFor({ timeout: 5000 });
  assert.deepEqual(resolveCalendars(store, {}).map((c) => [c.label, c.isDefault]), [["Studio", false], ["Family", true]]);
  await page.screenshot({ path: process.env.CALS_SHOT ?? "/dev/null", fullPage: true }).catch(() => {});
  page.once("dialog", (d: any) => d.accept());
  await page.locator("#cal-c2").getByRole("button", { name: "Remove" }).click();
  await page.locator("#cal-c2").waitFor({ state: "detached", timeout: 5000 });
  await page.locator("#cal-c1 .badge", { hasText: "Default" }).waitFor({ timeout: 5000 });
  page.once("dialog", (d: any) => d.accept());
  await page.locator("#cal-c1").getByRole("button", { name: "Remove" }).click();
  await page.locator("section#calendar .pill", { hasText: /^Not connected$/ }).waitFor({ timeout: 5000 });
  assert.deepEqual(resolveCalendars(store, {}), []);
  await page.goto(`${base}/integrations`);
  await page.waitForSelector("section#location");
  assert.ok((await page.locator("section.card").count()) >= 8, "the full list");
  assert.ok(await page.isVisible("section#email #mailaddr"), "the email form is on the list too");
  await page.close();
});

test("anyone else: the page says it is the owner's and shows nothing", { skip }, async () => {
  x.caller.who = "guest@example.com";
  const page = await chromium.newPage();
  await page.goto(`${base}/integrations/calendar`);
  await page.waitForSelector("p.err");
  assert.match(await page.textContent("p.err"), /Only ORBIT's owner can see and change integrations/);
  assert.equal(await page.locator("section.card").count(), 0);
  await page.close();
  x.caller.who = OWNER;
});

test("owner: the email deep link; Test signs in and saves nothing; Connect saves and clears the password field; it never shows again", { skip }, async () => {
  x.caller.who = OWNER;
  const page = await chromium.newPage();
  await page.goto(`${base}/integrations/email`);
  await page.waitForSelector("section#email #mailpass");
  assert.equal(await page.getAttribute("#mailpass", "type"), "password");
  await page.fill("#mailaddr", MAIL_USER);
  await page.fill("#mailpass", APP_PASSWORD.replace(/(.{4})(?=.)/g, "$1 "));
  await page.getByRole("button", { name: "Test", exact: true }).click();
  await page.waitForSelector(".result:has-text('It works')");
  assert.match(await page.textContent(".result"), /Inbox: 1 message, 1 unread\./);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForSelector(".result:has-text('Connected as')");
  assert.match(await page.textContent(".result"), /It does not send unless you switch sending on and confirm each email/);
  assert.equal(await page.inputValue("#mailpass"), "");
  await page.locator("section#email .pill", { hasText: /^Connected$/ }).waitFor({ timeout: 5000 });
  assert.ok(!(await page.content()).includes(APP_PASSWORD), "the page never shows the app password again");
  page.once("dialog", (d: any) => d.accept());
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.locator("section#email .pill", { hasText: /^Not connected$/ }).waitFor({ timeout: 5000 });
  await page.close();
});
