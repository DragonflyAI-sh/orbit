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

`test/browser-known-failures.txt` is **empty**. When the browser tests were first run in CI (15 December 2026) six failed on GitHub's runner; all six were fixed the same day:

| Test | Cause | Fix |
| --- | --- | --- |
| Three tests about the header at 320px (links on one row, 44px touch areas, a compact header) | With the runner's wider system font the fourth page link dropped to a second row, which doubled the header and covered the first links' touch area. A phone with a larger text size or a wide font would do the same | The page: at 360px and below the links never wrap; they give up padding and then narrow, clipped sideways only so their touch frame stays whole |
| A job's detail at 390px has no sideways scroll | A steer's state is a whole sentence in a badge that could not wrap, so it pushed the page wider | The page: that badge wraps |
| The UI library changes nothing outside `.pico` | The test compared the resolved pixel offsets of positioned elements, which move by a pixel when a control above is a pixel taller | The test: offsets are geometry, like sizes, and are not compared |
| Ctrl/Cmd+Enter sends (failed only sometimes) | The test sent its second message while the first reply was still being written; the page takes one at a time | The test: it waits for the first reply |

The list and the rule around it stay, for the next time. `tools/browser-tests.mjs` fails when:

- a test that is **not** on the list fails (something broke), or
- a test that **is** on the list passes (it was fixed: remove its line, so it cannot break again unnoticed), or
- a listed name no longer exists.

A line starting with `~ ` marks a test that fails only some of the time: it may fail without failing the job, and its failures are printed. That is for a test nobody has diagnosed yet, never a place to leave one.

The `browser` job is separate from `checks` because the same workflow runs in the instance repos (orbit, nova), where the `checks` status gates the automatic platform sync and deploy. With the list empty, `browser` can now be made a required status in the branch rule; that is a repository setting, not something this workflow decides.

## Reproducing CI

Layout tests depend on fonts. Three environments gave three different answers for the same code: this repo's tests on macOS, the Playwright Linux image (`mcr.microsoft.com/playwright:v<version>-noble`), and GitHub's runner. The first two could not reproduce the header failures at all. When a layout test fails only on CI, make its assertion message carry the measurements (several now do) and read them from the job's log.

## On a Mac

Layout tests depend on fonts and the platform's rendering, so a few behave differently on macOS than on CI's Linux (some listed tests pass there, and a couple of others fail). CI is the authority; use a local run for the tests you are working on:

```
PERSONA_DIR=test/fixtures/persona node --test test/email-results.test.ts
```
