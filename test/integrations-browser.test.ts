import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { integrationStore } from "../src/integrations.ts";
import { OWNER, rig } from "./threads-fixture.ts";

// The Integrations page in a real browser (docs/integrations.md): the owner tests, connects and disconnects a calendar from a
// deep link; anyone else is told the page is the owner's. A fake calendar host; the secret never appears on the page afterwards.

let playwright: any;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* skipped below */ }
const skip = playwright ? false : "Playwright is not installed here; integrations browser checks skipped";

// Synthetic and built at run time (low-entropy repeat), so the secret scanner never sees a key-shaped literal.
const SECRET = "beef".repeat(8);
const URL_OK = `https://calendar.google.com/calendar/ical/owner%40example.com/private-${SECRET}/basic.ics`;
const FEED = ["BEGIN:VCALENDAR", "X-WR-CALNAME:Studio", "BEGIN:VEVENT", "UID:a", "DTSTART:20261128T180000Z", "DTEND:20261128T190000Z", "SUMMARY:Family session", "LOCATION:Duvall Park", "END:VEVENT", "END:VCALENDAR"].join("\r\n");

let chromium: any;
let x: ReturnType<typeof rig>;
let base = "";
let store: ReturnType<typeof integrationStore>;
before(async () => {
  if (skip) return;
  const dir = mkdtempSync(join(tmpdir(), "int-browser-"));
  store = integrationStore(join(dir, "state"), {});
  const calendar = calendarReader(() => {
    const r = store.resolve("calendar", "calendar-ics", "url");
    return r ? { url: r.value, managed: r.managed } : undefined;
  }, { fetch: (async () => new Response(FEED)) as unknown as typeof fetch, now: () => new Date("2026-11-28T08:00:00Z") });
  x = rig({ dir, now: () => new Date("2026-11-28T08:00:00Z"), extra: () => ({ integrations: { store, calendar } }) });
  await x.api("/status");
  base = `http://127.0.0.1:${(x.server.address() as { port: number }).port}`;
  chromium = await playwright.chromium.launch();
});
after(async () => {
  await chromium?.close();
  x?.close();
});

test("owner: a deep link opens the calendar; Test shows the next event and saves nothing; Connect saves; Disconnect removes", { skip }, async () => {
  x.caller.who = OWNER;
  const page = await chromium.newPage();
  await page.goto(`${base}/integrations/calendar`);
  await page.waitForSelector("section#calendar");
  assert.equal(await page.textContent("h1"), "Calendar");
  assert.equal(await page.locator("section.card").count(), 1, "the deep link shows only that integration");
  assert.match(await page.textContent("section#calendar .pill"), /Not connected/);
  await page.fill("#calurl", URL_OK);
  await page.getByRole("button", { name: "Test", exact: true }).click();
  await page.waitForSelector(".result >> text=It works");
  assert.match(await page.textContent(".result"), /Sat, Nov 28, 10:00 AM - 11:00 AM: Family session \(Duvall Park\)/);
  assert.equal(store.resolve("calendar", "calendar-ics", "url"), undefined, "Test saved nothing");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForSelector(".result:has-text('Connected to')");
  assert.equal(await page.inputValue("#calurl"), "", "the field is cleared once saved");
  await page.locator("section#calendar .pill", { hasText: /^Connected$/ }).waitFor({ timeout: 5000 });
  const html = await page.content();
  assert.ok(!html.includes(SECRET), "the page never shows the secret again");
  assert.match(await page.textContent("section#calendar"), /calendar\.google\.com …beef/);
  page.once("dialog", (d: any) => d.accept());
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.locator("section#calendar .pill", { hasText: /^Not connected$/ }).waitFor({ timeout: 5000 });
  assert.equal(store.resolve("calendar", "calendar-ics", "url"), undefined);
  await page.goto(`${base}/integrations`);
  await page.waitForSelector("section#location");
  assert.ok((await page.locator("section.card").count()) >= 8, "the full list");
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
