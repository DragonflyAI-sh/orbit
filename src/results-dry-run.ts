import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { dailyPlan, weeklyReview } from "./results.ts";
import type { Notes, RoutineResult } from "./results.ts";
import { planEdits } from "./results-run.ts";

// A dry run of the results layer against a local vault checkout (docs/results-layer.md):
//
//   node src/results-dry-run.ts --vault ~/orbit-vault [--date 2026-12-14] [--keep]
//
// The checkout is only read. Its files (without .git) are copied to a temporary directory; the weekly review and the daily plan run on
// that copy with the same pure functions and the same write policy (applyEdit + classify) the live pipeline uses; the vault's own
// scripts/check.sh runs before and after. Nothing is committed, pushed, or written back. Exit code 0 means: every routine edit was a
// direct write, every start/park decision edit came out as a proposal, and check.sh passed with no more warnings than before.

export function loadNotes(dir: string): Map<string, string> {
  const notes = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === ".git" || name === "node_modules") continue;
      const abs = join(d, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (name.endsWith(".md")) notes.set(relative(dir, abs).split("\\").join("/"), readFileSync(abs, "utf8"));
    }
  };
  walk(dir);
  return notes;
}

export type DryRun = { routine: string; skipped?: string; direct: string[]; proposals: string[]; refused: string[]; decisions: RoutineResult["decisions"]; decisionVerdicts: string[]; message: string };

// Runs one routine on `notes` and applies its direct edits to them (in memory). Protected or refused routine edits are reported, not applied.
export function dryRunRoutine(notes: Map<string, string>, which: "weekly" | "daily", at: Date, zone?: string): DryRun {
  const r = which === "weekly" ? weeklyReview(notes as Notes, at, zone) : dailyPlan(notes as Notes, at, zone);
  const out: DryRun = { routine: r.routine, ...(r.skipped ? { skipped: r.skipped } : {}), direct: [], proposals: [], refused: [], decisions: r.decisions, decisionVerdicts: [], message: r.message };
  for (const edit of r.edits) {
    const { planned, files } = planEdits([edit], (p) => notes.get(p));
    const p = planned[0]!;
    if (p.secret) out.refused.push(`${edit.path}: the text looks like it holds a secret`);
    else if (p.verdict.kind === "direct") {
      out.direct.push(p.applied.describe);
      for (const [path, text] of files) if (text === null) notes.delete(path); else notes.set(path, text);
    } else if (p.verdict.kind === "protected") out.proposals.push(`${p.applied.describe}: ${p.verdict.reasons.join("; ")}`);
    else out.refused.push(`${edit.path}: ${p.verdict.reason}`);
  }
  // What the policy says about each decision's edit: it must be a proposal, never a direct write.
  for (const d of r.decisions) {
    if (!d.edit) continue;
    const v = planEdits([d.edit], (p) => notes.get(p)).planned[0]!.verdict;
    out.decisionVerdicts.push(`${d.kind} ${d.edit.path}: ${v.kind}${v.kind === "protected" ? ` (${v.reasons.join("; ")})` : ""}`);
  }
  return out;
}

function check(dir: string): { code: number; warnings: number; output: string } {
  const r = spawnSync("bash", ["scripts/check.sh"], { cwd: dir, encoding: "utf8" });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  return { code: r.status ?? 1, warnings: (output.match(/^check: warn:/gm) ?? []).length, output };
}

function main(argv: string[]): number {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const vault = arg("--vault");
  if (!vault || !existsSync(join(vault, "AGENTS.md"))) {
    console.error("usage: node src/results-dry-run.ts --vault <path to a vault checkout> [--date YYYY-MM-DD] [--keep]");
    return 2;
  }
  const date = arg("--date");
  // Noon UTC-8 on the given date is the same local date in every US zone; with no date, now.
  const at = date ? new Date(`${date}T20:00:00Z`) : new Date();
  const copy = mkdtempSync(join(tmpdir(), "orbit-results-dry-run-"));
  cpSync(vault, copy, { recursive: true, filter: (src) => !/(^|\/)\.git(\/|$)/.test(relative(vault, src)) });
  execFileSync("git", ["init", "--quiet"], { cwd: copy });
  const before = check(copy);
  const notes = loadNotes(copy);
  const original = new Map(notes);
  const runs = [dryRunRoutine(notes, "weekly", at), dryRunRoutine(notes, "daily", at)];
  const changed: string[] = [];
  for (const [path, text] of notes) {
    if (original.get(path) === text) continue;
    changed.push(path);
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    writeFileSync(join(copy, path), text);
  }
  const after = check(copy);

  let ok = after.code === 0 && after.warnings <= before.warnings;
  for (const r of runs) {
    console.log(`\n== ${r.routine} ==`);
    if (r.skipped) console.log(`skipped: ${r.skipped}`);
    for (const d of r.direct) console.log(`direct write: ${d}`);
    for (const p of r.proposals) console.log(`UNEXPECTED proposal from a routine edit: ${p}`);
    for (const x of r.refused) console.log(`REFUSED: ${x}`);
    if (r.decisions.length) console.log(`decisions for Rai (${r.decisions.length}):`);
    r.decisions.forEach((d, i) => console.log(`  ${i + 1}. [${d.kind}] ${d.text}`));
    for (const v of r.decisionVerdicts) console.log(`  policy on the decision's edit: ${v}`);
    if (r.proposals.length || r.refused.length || r.decisionVerdicts.some((v) => !/: protected/.test(v))) ok = false;
    if (r.routine === "weekly-review" && r.message) console.log(`\nmessage to Rai:\n${r.message}`);
  }
  console.log(`\nfiles changed in the copy: ${changed.join(", ") || "none"}`);
  console.log(`\nscripts/check.sh before: exit ${before.code}, ${before.warnings} warning(s)`);
  console.log(`scripts/check.sh after:  exit ${after.code}, ${after.warnings} warning(s)`);
  const gone = before.output.split("\n").filter((l) => l.startsWith("check: warn:") && !after.output.includes(l));
  const added = after.output.split("\n").filter((l) => l.startsWith("check: warn:") && !before.output.includes(l));
  for (const l of gone) console.log(`  no longer warned: ${l.slice(13)}`);
  for (const l of added) console.log(`  NEW warning: ${l.slice(13)}`);
  if (argv.includes("--keep")) console.log(`\nthe copy is kept at ${copy}`);
  else rmSync(copy, { recursive: true, force: true });
  console.log(`\n${ok ? "DRY RUN OK" : "DRY RUN FAILED"}: nothing was written to ${vault}`);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exit(main(process.argv.slice(2)));
