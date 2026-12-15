# Browser tests

About 500 of the tests draw the real page in a real browser (Playwright's Chromium) and check what a person would see: layout at phone widths, keyboard use, what a card or a result shows, that nothing from mail or a calendar becomes markup. They live in 46 files under `test/` (any file that calls `playwrightReady`).

## Where they run

| Where | What happens |
| --- | --- |
| `pnpm test` on a machine without Chromium | The browser tests skip themselves. Playwright is a dev dependency, so the package is always there; the browser is a separate download, and without it `playwrightReady` (`test/helpers/browser.ts`) makes each file skip its browser tests |
| `pnpm test` after `pnpm exec playwright install chromium` | They run with everything else |
| CI, job `checks` (the status the merge rule requires) | No Chromium is installed, so they skip. This job is unchanged |
| CI, job `browser` | Chromium is installed and `node tools/browser-tests.mjs` (`pnpm test:browser`) runs every file that has browser tests |

Until December 2026 they ran nowhere: Playwright was not a dependency and no workflow installed it.

## The known-failures list

When the browser tests were first run in CI, six failed on Linux (five every time, one only sometimes). None is about results, cards or Discord: they are page layout checks at phone widths, one jobs page check, and the UI library's isolation check. They are listed in `test/browser-known-failures.txt`.

`tools/browser-tests.mjs` fails when:

- a test that is **not** on the list fails (something broke), or
- a test that **is** on the list passes (it was fixed: remove its line, so it cannot break again unnoticed), or
- a listed name no longer exists.

A line starting with `~ ` marks a test that fails only some of the time: it may fail without failing the job, and its failures are printed. One test is listed that way (it failed on the first CI run and passed on the next with no change in between). An unstable test is a defect in the test or the page like any other; the mark only keeps it from flipping the job at random.

So the list can only get shorter. When it is empty, the `browser` job can be made a required status and the list deleted.

The `browser` job is separate from `checks` on purpose: the same workflow runs in the instance repos (orbit, nova), where the `checks` status gates the automatic platform sync and deploy. A red browser test must be seen, but must not stop a deploy until someone has decided it should.

## On a Mac

Layout tests depend on fonts and the platform's rendering, so a few behave differently on macOS than on CI's Linux (some listed tests pass there, and a couple of others fail). CI is the authority; use a local run for the tests you are working on:

```
PERSONA_DIR=test/fixtures/persona node --test test/email-results.test.ts
```
