import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { integrationStore, resolveCalendars, resolveEmail, storedCalendars } from "../src/integrations.ts";
import { emailService } from "../src/email.ts";
import { connect } from "node:net";
import { after } from "node:test";
import { OWNER, rig } from "./threads-fixture.ts";
import { fakeImap } from "./helpers/fake-imap.ts";

// Synthetic and built at run time, so no key-shaped literal is committed.
const APP_PASSWORD = "wxyz".repeat(4);
const MAIL_USER = "owner@example.com";
const imap = await fakeImap({ user: MAIL_USER, pass: APP_PASSWORD, messages: [{ uid: 5, raw: "From: a@example.com\r\nSubject: Hello\r\nDate: Fri, 27 Nov 2026 10:00:00 -0800\r\n\r\nHi\r\n" }] });
after(() => imap.close());
const imapConnect = () => connect(imap.port, "127.0.0.1");

// The Integrations page and its routes (docs/integrations.md), against a real server and a fake calendar host. The secret is a
// synthetic private address; every test checks it never comes back out.

// Synthetic and built at run time (low-entropy repeat), so the secret scanner never sees a key-shaped literal.
const SECRET = "c0de".repeat(8);
const URL_OK = `https://calendar.google.com/calendar/ical/owner%40example.com/private-${SECRET}/basic.ics`;
const URL_FAMILY = URL_OK.replace("owner%40example.com", "family%40example.com");
const feedFor = (url: string) => (url === URL_FAMILY ? FEED.replace("X-WR-CALNAME:Studio", "X-WR-CALNAME:Family").replace("Family session", "Soccer") : FEED);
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
  // The server reads the credential through process.env; point it at this test's directory.
  process.env.CREDENTIALS_DIRECTORY = creds;
  const fetched: string[] = [];
  const fakeFetch = (async (url: string) => (fetched.push(url), new Response(feedFor(url)))) as typeof fetch;
  const calendar = calendarReader(() => resolveCalendars(store, { CREDENTIALS_DIRECTORY: creds }), { fetch: fakeFetch, now: () => new Date("2026-11-28T08:00:00Z") });
  const x = rig({ dir, now: () => new Date("2026-11-28T08:00:00Z"), extra: () => ({ integrations: { store, calendar, email: emailService(() => resolveEmail(store), { connect: imapConnect }) } }) });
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
  assert.equal(listed.data.integrations[1].state, "not-connected");
  assert.equal(listed.data.integrations[1].configurable, true);
  assert.equal(listed.data.integrations[0].state, "not-connected");
  assert.equal(listed.data.integrations[0].configurable, true);
  const bad = await x.api("/integrations/calendar/test", "POST", { url: "https://evil.example/x.ics" });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /Only Google Calendar/);
  const tested = await x.api("/integrations/calendar/test", "POST", { url: URL_OK });
  assert.equal(tested.status, 200);
  assert.deepEqual(tested.data.next, ["Sat, Nov 28, 10:00 AM - 11:00 AM: Family session"]);
  assert.equal(tested.data.saved, false);
  assert.deepEqual(storedCalendars(store).list, [], "test saves nothing");
  const saved = await x.api("/integrations/calendar/connect", "POST", { url: URL_OK.replace("https://", "webcal://") });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.saved, true);
  assert.equal(saved.data.label, "Studio", "named after the calendar itself");
  assert.equal(saved.data.default, true, "the first calendar is the default");
  assert.deepEqual(resolveCalendars(store, {}).map((c) => [c.label, c.url, c.isDefault]), [["Studio", URL_OK, true]]);
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_OK })).status, 409, "the same calendar twice is refused");
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_FAMILY, label: "studio" })).status, 409, "names are unique, any case");
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_FAMILY, label: "default" })).status, 400, "reserved name");
  const fam = await x.api("/integrations/calendar/connect", "POST", { url: URL_FAMILY, label: "Kids" });
  assert.equal(fam.status, 200);
  assert.deepEqual([fam.data.label, fam.data.default], ["Kids", false], "a second calendar does not take the default");
  const after = await x.api("/integrations.json");
  const cal = after.data.integrations[0];
  assert.equal(cal.state, "connected");
  assert.equal(cal.managed, "self");
  assert.deepEqual(cal.calendars.map((c: any) => [c.label, c.isDefault, c.hint]), [["Studio", true, "calendar.google.com …c0de"], ["Kids", false, "calendar.google.com …c0de"]]);
  const made = await x.api("/integrations/calendar/default", "POST", { id: fam.data.id });
  assert.equal(made.status, 200);
  assert.deepEqual(resolveCalendars(store, {}).filter((c) => c.isDefault).map((c) => c.label), ["Kids"]);
  assert.equal((await x.api("/integrations/calendar/default", "POST", { id: "nope" })).status, 404);
  for (const r of [listed, tested, saved, fam, after, await x.api("/status")]) assert.doesNotMatch(JSON.stringify(r.data), new RegExp(SECRET), "no route returns the secret");
  const notes = x.notify.recent().map((n: any) => n.text);
  assert.ok(notes.some((t: string) => /the calendar “Studio” was connected .* as the default/.test(t)));
  assert.ok(notes.every((t: string) => !t.includes(SECRET)));
  const off = await x.api("/integrations/calendar/disconnect", "POST", { id: fam.data.id });
  assert.equal(off.status, 200);
  assert.deepEqual(resolveCalendars(store, {}).map((c) => [c.label, c.isDefault]), [["Studio", true]], "removing the default moves it to what is left");
  assert.equal((await x.api("/integrations/calendar/disconnect", "POST", { id: saved.data.id })).status, 200);
  assert.deepEqual(resolveCalendars(store, {}), []);
  assert.equal(store.stored("calendar"), undefined, "nothing left on disk");
  x.close();
});

test("store: the earlier single-calendar form is read as one default calendar", () => {
  const store = integrationStore(mkdtempSync(join(tmpdir(), "integrations-")), {});
  store.set("calendar", { url: URL_OK }, "x");
  assert.deepEqual(resolveCalendars(store, {}).map((c) => [c.id, c.label, c.url, c.isDefault, c.managed]), [["c1", "Calendar", URL_OK, true, "self"]]);
});

test("routes: a calendar set up on the server is listed but only removable there; the owner can still add their own and pick the default", async () => {
  const { x, store } = setup({ managed: true });
  const cal = (await x.api("/integrations.json")).data.integrations[0];
  assert.equal(cal.managed, "server");
  assert.equal(cal.configurable, true);
  assert.deepEqual(cal.calendars.map((c: any) => [c.id, c.managed, c.isDefault]), [["server-1", "server", true]]);
  assert.equal((await x.api("/integrations/calendar/connect", "POST", { url: URL_OK })).status, 409, "already connected on the server");
  assert.equal((await x.api("/integrations/calendar/disconnect", "POST", { id: "server-1" })).status, 409);
  const own = await x.api("/integrations/calendar/connect", "POST", { url: URL_FAMILY });
  assert.deepEqual([own.status, own.data.label, own.data.default], [200, "Family", false]);
  assert.equal((await x.api("/integrations/calendar/default", "POST", { id: own.data.id })).status, 200);
  assert.deepEqual(resolveCalendars(store).map((c) => [c.label, c.isDefault]), [["Calendar", false], ["Family", true]]);
  assert.equal((await x.api("/integrations/calendar/connect")).status, 405);
  assert.equal((await x.api("/integrations/clients/connect", "POST", {})).status, 404);
  assert.equal((await x.api("/integrations/email/default", "POST", {})).status, 404);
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
  assert.match(main, /<a id="integrationsbtn" class="hbtn" href="\/integrations" aria-label="Integrations" [^>]*hidden>/, "and from the header, hidden until the owner's read succeeds");
  store.set("calendar", { url: URL_OK }, "x");
  const status = (await x.api("/status")).data.ports.find((p: any) => p.port === "calendar");
  assert.equal(status.state, "live");
  x.close();
});

test("email routes: owner only; a 16-letter app password; Test signs in without saving; Connect saves; the password never comes back", async () => {
  const { x, store } = setup();
  x.caller.who = "someone-else@example.com";
  assert.equal((await x.api("/integrations/email/connect", "POST", { address: MAIL_USER, password: APP_PASSWORD })).status, 403);
  x.caller.who = OWNER;
  const normal = await x.api("/integrations/email/test", "POST", { address: MAIL_USER, password: "my-google-password" });
  assert.equal(normal.status, 400);
  assert.match(normal.data.error, /16 letters/);
  const wrong = await x.api("/integrations/email/test", "POST", { address: MAIL_USER, password: "abcd".repeat(4) });
  assert.equal(wrong.status, 422);
  assert.match(wrong.data.error, /sign-in refused/);
  const spaced = APP_PASSWORD.replace(/(.{4})(?=.)/g, "$1 ");
  const tested = await x.api("/integrations/email/test", "POST", { address: MAIL_USER, password: spaced });
  assert.deepEqual(tested.data, { ok: true, saved: false, address: "ow…@example.com", inbox: 1, unread: 1 });
  assert.equal(resolveEmail(store), undefined, "Test saves nothing");
  const saved = await x.api("/integrations/email/connect", "POST", { address: MAIL_USER, password: spaced });
  assert.equal(saved.data.saved, true);
  assert.deepEqual(resolveEmail(store), { address: MAIL_USER, password: APP_PASSWORD, managed: "self" });
  const list = await x.api("/integrations.json");
  const mail = list.data.integrations[1];
  assert.equal(mail.state, "connected");
  assert.equal(mail.hint, "ow…@example.com");
  for (const r of [tested, saved, list, await x.api("/status")]) assert.doesNotMatch(JSON.stringify(r.data), new RegExp(APP_PASSWORD), "no route returns the app password");
  assert.ok(x.notify.recent().some((n: any) => /Gmail ow…@example\.com was connected .*sending stays off unless you switch it on/.test(n.text)));
  assert.deepEqual((await x.api("/integrations/email/disconnect", "POST", {})).data, { ok: true, removed: true });
  assert.equal(resolveEmail(store), undefined);
  x.close();
});
