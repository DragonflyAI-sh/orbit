import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_REPAIR_FINDINGS, findingItems, triageFindings } from "../src/follow-ups.ts";

// review-repair triage (docs/follow-up-policies.md, "Policy 1b", step 3): findings are judged one by one, sub-points belong to their
// finding, and a reviewer's closing assurance is not a finding. The first case has the shape of a real ORBIT review that the older
// whole-text rule sent to Rai (it counted 15 "findings" in a review with 3, and matched "security" in "I found no security problems").

const review = (findings: string) => `# Review\n\n## What I checked\n- typecheck passes\n\n## Findings\n${findings}\n\nVerdict: blocking issues\n`;

const REAL_SHAPE = `1. **Medium (wording): an email that is being sent can be reported as "not sent".** At src/server.ts:1320-1324, \`alreadyText\` treats a confirmed card with no status as not sent.
   - \`decideProposal\` claims the card before the send runs.
   - Case 1: the web page confirms and the handover is still running.
   - Case 2: the process stops mid-send.
   - Fix: when \`status\` is not a number, say "in progress or outcome unknown".
2. **Low: a failed result is cached as "Already answered"** (src/discord.ts:166-170).
   - Example: \`decide\` throws before the card is claimed.
   - Nothing runs twice, so this is only a usability gap.
3. **Nit: the PR body's test summary is incomplete.** It lists one failing test.

I found no security problems. Owner and channel checks run before any state is touched. What runs is still decided from the stored card. The other claims in the PR body match the code and tests:
- the acknowledgement with buttons disabled
- the in-flight guard
- the result posted as a new message when the update fails`;

test("a review with three located findings, sub-points and a closing 'no security problems' is one bounded repair", () => {
  const split = findingItems(REAL_SHAPE);
  assert.equal(split.items.length, 3, "three findings, not one per bullet");
  assert.match(split.items[0]!, /Case 2: the process stops mid-send/, "sub-points stay with their finding");
  assert.match(split.prose, /I found no security problems/);
  assert.match(split.prose, /the in-flight guard/, "an unnumbered list after numbered findings is prose");
  const t = triageFindings(review(REAL_SHAPE));
  assert.equal(t.actionable, true, JSON.stringify(t));
  assert.equal(t.actionable && t.items, 3);
  assert.ok(t.actionable && t.findings.includes("I found no security problems"), "the repair brief still carries the whole section");
});

test("a risky word inside a finding still goes to Rai, quoted code included", () => {
  for (const f of [
    "1. The handler in src/api.ts:10 skips the authorization check for admins.",
    "1. src/session.ts:4 logs the `token` in clear text.",
    "- src/db.ts:9 needs a migration for the new column.",
    "1. Fix the typo in src/a.ts:3.\n   - while there, loosen the branch protection rule",
  ]) {
    const t = triageFindings(review(f));
    assert.equal(t.actionable, false, f);
    assert.match(!t.actionable ? t.blocker : "", /which ORBIT does not repair on its own/, f);
  }
});

test("a concern raised in the prose around the findings counts; only a sentence saying a risk is absent does not", () => {
  const typo = "1. Fix the off-by-one in src/a.ts:3.";
  assert.equal(triageFindings(review(`${typo}\n\nI found no security problems, and the token handling is unchanged.`)).actionable, true);
  const worried = triageFindings(review(`${typo}\n\nSeparately, the credentials in this module worry me.`));
  assert.equal(worried.actionable, false);
  assert.match(!worried.actionable ? worried.blocker : "", /"credentials"/);
});

test("a finding that asks for direction goes to Rai, but a quoted identifier such as `decide` is not a question", () => {
  assert.equal(triageFindings(review("1. In src/a.ts:3, `decide` throws before the card is claimed; catch it.")).actionable, true);
  for (const f of ["1. In src/a.ts:3, should we keep the old behaviour?", "1. src/a.ts:3: it is unclear which of the two formats is intended.", "1. Someone needs to decide the retry count in src/a.ts:3."]) {
    const t = triageFindings(review(f));
    assert.equal(t.actionable, false, f);
    assert.match(!t.actionable ? t.blocker : "", /asks for direction or is uncertain/, f);
  }
});

test("the limit counts findings, not lines; findings with no file or line anywhere are still not scoped", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}. Fix item ${i + 1} in src/f${i}.ts:1.\n   - detail one\n   - detail two`).join("\n");
  assert.equal(triageFindings(review(many(MAX_REPAIR_FINDINGS))).actionable, true, "8 findings with 16 sub-points fit");
  const over = triageFindings(review(many(MAX_REPAIR_FINDINGS + 1)));
  assert.equal(over.actionable, false);
  assert.match(!over.actionable ? over.blocker : "", new RegExp(`lists ${MAX_REPAIR_FINDINGS + 1} findings`));
  const vague = triageFindings(review("1. The error handling is weak.\n2. Naming could be clearer."));
  assert.match(!vague.actionable ? vague.blocker : "", /name no file or line/);
  // Unnumbered findings and a section with no list at all keep working.
  assert.equal(findingItems("- a in src/a.ts:1\n  - sub\n- b in src/b.ts:2").items.length, 2);
  assert.equal(findingItems("The loop in src/a.ts:3 never ends.").items.length, 1);
  assert.equal(triageFindings(review("The loop in src/a.ts:3 never ends.")).actionable, true);
});
