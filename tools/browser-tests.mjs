#!/usr/bin/env node
// Runs every test file that has browser tests, in a real browser, and holds the line on what passes (docs/browser-tests.md).
//
// The browser tests skip themselves where Playwright's Chromium is missing, so the ordinary `pnpm test` never fails for lack of a
// browser. This script is the opposite: it refuses to run without the browser, and it fails when
//   - a test fails that is not listed in test/browser-known-failures.txt (something broke), or
//   - a listed test passes (it was fixed: take it off the list, so it cannot break again unnoticed).
// A test listed as unstable ("~ name") may fail or pass; it is printed when it fails.
// The list exists because these tests ran nowhere for a long time; it should only ever get shorter.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";

const root = new URL("..", import.meta.url).pathname;
const require = createRequire(import.meta.url);
let chromium;
try {
  chromium = require("playwright").chromium.executablePath();
} catch {
  chromium = "";
}
if (!chromium || !existsSync(chromium)) {
  console.error("Playwright's Chromium is not installed. Run: pnpm exec playwright install chromium");
  process.exit(2);
}

const files = readdirSync(`${root}test`)
  .filter((f) => f.endsWith(".test.ts") && readFileSync(`${root}test/${f}`, "utf8").includes("playwrightReady("))
  .map((f) => `test/${f}`);
// A line is a test name that fails every time. A line starting with "~ " is a test that fails only some of the time: it may fail
// without failing the run, and it is not reported when it passes (it would flip the run at random otherwise).
const listed = readFileSync(`${root}test/browser-known-failures.txt`, "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"));
const unstable = new Set(listed.filter((l) => l.startsWith("~ ")).map((l) => l.slice(2).trim()));
const known = new Set(listed.filter((l) => !l.startsWith("~ ")));

const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], { cwd: root, env: { ...process.env, PERSONA_DIR: process.env.PERSONA_DIR || "test/fixtures/persona" }, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
const out = run.stdout ?? "";
// A test file's own line ("not ok 3 - test/x.test.ts") only repeats that something in it failed.
const names = (re) => [...out.matchAll(re)].map((m) => m[1].trim()).filter((n) => !/^test\/.*\.test\.ts$/.test(n));
const failed = new Set(names(/^not ok \d+ - (.*)$/gm));
const passed = new Set(names(/^ok \d+ - (.*?)(?: # SKIP.*)?$/gm));
const skipped = names(/^ok \d+ - (.*?) # SKIP/gm);
const count = (label) => Number(new RegExp(`^# ${label} (\\d+)`, "m").exec(out)?.[1] ?? NaN);

const broke = [...failed].filter((n) => !known.has(n) && !unstable.has(n)).sort();
const fixed = [...known].filter((n) => passed.has(n) && !failed.has(n) && !skipped.includes(n)).sort();
const gone = [...known, ...unstable].filter((n) => !passed.has(n) && !failed.has(n)).sort();

console.log(`${files.length} files with browser tests: ${count("tests")} tests, ${count("pass")} passed, ${count("fail")} failed (${[...failed].filter((n) => known.has(n)).length} of them known), ${count("skipped")} skipped.`);
for (const n of [...failed].filter((x) => unstable.has(x))) console.log(`failed this time (listed as unstable): ${n}`);
for (const n of broke) console.log(`FAILED (new): ${n}`);
for (const n of fixed) console.log(`NOW PASSES, remove it from test/browser-known-failures.txt: ${n}`);
for (const n of gone) console.log(`NOT FOUND (renamed or removed?), remove it from test/browser-known-failures.txt: ${n}`);
if (!Number.isFinite(count("tests")) || count("tests") === 0) {
  console.error("No test results were read; the run itself failed.");
  console.error((run.stderr ?? "").slice(-2000));
  process.exit(2);
}
if (broke.length || fixed.length || gone.length) {
  if (broke.length) console.log("\nThe failing tests' output:\n" + out.split("\n").filter((l, i, all) => broke.some((n) => all.slice(Math.max(0, i - 40), i + 1).some((x) => x.startsWith("not ok") && x.includes(n)))).slice(0, 400).join("\n"));
  process.exit(1);
}
console.log("Browser tests hold: nothing new fails, and nothing on the known list has started passing.");
