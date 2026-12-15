import { existsSync } from "node:fs";

// Browser tests run only where Playwright AND its Chromium are installed. The package alone is not enough: it is a dev dependency,
// so it is present after every `pnpm install`, while the browser is a separate download (`pnpm exec playwright install chromium`).
// A test file calls this inside its try/catch; when it throws, the file's browser tests are skipped, as they always were on a
// machine without Playwright. The CI job that installs Chromium (Delivery, "browser") is where they are required to run.
export function playwrightReady(require: (id: string) => any): any {
  const playwright = require("playwright");
  if (!existsSync(playwright.chromium.executablePath())) throw new Error("Playwright's Chromium is not installed here");
  return playwright;
}
