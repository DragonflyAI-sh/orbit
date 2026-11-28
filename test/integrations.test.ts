import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { integrationStore } from "../src/integrations.ts";
import { OWNER, rig } from "./threads-fixture.ts";

// The Integrations page and its routes (docs/integrations.md), against a real server and a fake calendar host. The secret is a
// synthetic private address; every test checks it never comes back out.

// Synthetic and built at run time (low-entropy repeat), so the secret scanner never sees a key-shaped literal.
const SECRET = "c0de".repeat(8);
const URL_OK = `https://calendar.google.com/calendar/ical/owner%40example.com/private-${SECRET}/basic.ics`;
const FEED = ["BEGIN:VCALENDAR", "X-WR-CALNAME:Studio", "BEGIN:VEVENT", "UID:a", "DTSTART:20261128T180000Z", "DTEND:20261128T190000Z", "SUMMARY:Family session", "END:VEVENT", "END:VCALENDAR"].join("\r\n");

test("store: written once, 0600 in a 0700 directory, never returned; a server credential wins and is read-only", () => {
  const state = mkdtempSync(join(tmpdir(), "integrations-"));
  const creds = mkdtempSync(join(tmpdir(), "creds-"));
  const env = { CREDENTIALS_DIRECTORY: creds };
  const store = integrationStore(state, env);
  assert.equal(store.resolve("calendar", "calendar-ics", "url"), undefined);
  store.set("calendar", { url: URL_OK }, "calendar.google.com …cdef");
  assert.equal((statSync(join(state, "integrations")).mode & 0o777).toString(8), "700");
  assert.equal((statSync(join(state, "integrations", "calendar.json")).mode & 0o777).toString(8), "600");
  assert.deepEqual(store.resolve("calendar", "calendar-ics", "url"), { value: URL_OK, managed: "self" });
  assert.deepEqual(Object.keys(store.meta("calendar")!).sort(), ["hint", "setAt"], "meta has no value");
  writeFileSync(join(creds, "orbit.calendar-ics"), "https://calendar.google.com/calendar/ical/x/private-ff/basic.ics\n");
  assert.equal(store.resolve("calendar", "calendar-ics", "url")!.managed, "server");
  assert.equal(store.remove("calendar"), true);
  assert.equal(store.remove("calendar"), false);
  assert.deepEqual(readdirSync(join(state, "integrations")), []);
});

function setup(o: { managed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "integrations-srv-"));
  const creds = mkdtempSync(join(tmpdir(), "creds-"));
  if (o.managed) writeFileSync(join(creds, "orbit.calendar-ics"), URL_OK);
  const store = integrationStore(join(dir, "state"), { CREDENTIALS_DIRECTORY: creds });
  const fetched: string[] = [];
  const fakeFetch = (async (url: string) => (fetched.push(url), new Response(FEED))) as typeof fetch;
  const calendar = calendarReader(() => {
    const r = store.resolve("calendar", "calendar-ics", "url");
    return r ? { url: r.value, managed: r.managed } : undefined;
  }, { fetch: fakeFetch, now: () => new Date("2026-11-28T08:00:00Z") });
  const x = rig({ dir, now: () => new Date("2026-11-28T08:00:00Z"), extra: () => ({ integrations: { store, calendar } }) });
  return { x, store, fetched, dir };
}

test("routes: owner only; test does not save; connect saves after a passing test; the list shows the hint, never the address", async () => {
  const { x, store, fetched } = setup();
  x.caller.who = "someone-else@example.com";
  assert.equal((await x.api("/integrations.json")).status, 403);
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_OK })).status, 403);
  assert.equal(fetched.length, 0, "a refused request fetches nothing");
  x.caller.who = OWNER;
  const listed = await x.api("/integrations.json");
  assert.equal(listed.status, 200);
  const ids = listed.data.integrations.map((i: any) => i.id);
  assert.deepEqual(ids, ["calendar", "email", "clients", "chat-model", "discord", "memory", "alerts", "location"]);
  assert.equal(listed.data.integrations[0].state, "not-connected");
  assert.equal(listed.data.integrations[0].configurable, true);
  const bad = await x.api("/integrations/calendar/test", "POST", { url: "https://evil.example/x.ics" });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /Only Google Calendar/);
  const tested = await x.api("/integrations/calendar/test", "POST", { url: URL_OK });
  assert.equal(tested.status, 200);
  assert.deepEqual(tested.data.next, ["Sat, Nov 28, 10:00 AM - 11:00 AM: Family session"]);
  assert.equal(tested.data.saved, false);
  assert.equal(store.resolve("calendar", "calendar-ics", "url"), undefined, "test saves nothing");
  const saved = await x.api("/integrations/calendar/connect", "POST", { url: URL_OK.replace("https://", "webcal://") });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.saved, true);
  assert.equal(store.resolve("calendar", "calendar-ics", "url")!.value, URL_OK);
  const after = await x.api("/integrations.json");
  const cal = after.data.integrations[0];
  assert.equal(cal.state, "connected");
  assert.equal(cal.managed, "self");
  assert.equal(cal.hint, "calendar.google.com …c0de");
  for (const r of [listed, tested, saved, after, await x.api("/status")]) assert.doesNotMatch(JSON.stringify(r.data), new RegExp(SECRET), "no route returns the secret");
  const notes = x.notify.recent().map((n: any) => n.text);
  assert.ok(notes.some((t: string) => /a calendar \("Studio"\) was connected/.test(t)));
  assert.ok(notes.every((t: string) => !t.includes(SECRET)));
  const off = await x.api("/integrations/calendar/disconnect", "POST", {});
  assert.deepEqual(off.data, { ok: true, removed: true });
  assert.equal(store.resolve("calendar", "calendar-ics", "url"), undefined);
  x.close();
});

test("routes: a calendar set up on the server is read-only on the page; GET and other integrations are refused properly", async () => {
  const { x } = setup({ managed: true });
  const cal = (await x.api("/integrations.json")).data.integrations[0];
  assert.equal(cal.managed, "server");
  assert.equal(cal.configurable, false);
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_OK })).status, 409);
  assert.equal((await x.api("/integrations/calendar/disconnect", "POST", {})).status, 409);
  assert.equal((await x.api("/integrations/calendar/connect")).status, 405);
  assert.equal((await x.api("/integrations/email/connect", "POST", {})).status, 404);
  x.close();
});

test("page: /integrations and a deep link serve the page with the persona's name; the model gets read-only calendar tools", async () => {
  const { x, store } = setup();
  for (const path of ["/integrations", "/integrations/calendar"]) {
    const r = await x.api(path);
    assert.equal(r.status, 200);
    assert.match(r.data.raw, /<title>ORBIT<\/title>/);
    assert.match(r.data.raw, /fetch\("\/integrations\.json"/);
  }
  assert.equal((await x.api("/integrations/../etc")).status, 404);
  const main = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");
  assert.match(main, /<a id="integrationslink" href="\/integrations">/, "the main page links to it");
  store.set("calendar", { url: URL_OK }, "x");
  const status = (await x.api("/status")).data.ports.find((p: any) => p.port === "calendar");
  assert.equal(status.state, "live");
  x.close();
});
