import { readFileSync } from "node:fs";
import type { A2uiMessage } from "../../src/a2ui.ts";
import type { CalendarResult } from "../../src/calendar-results.ts";
import type { EmailResult, LabelsAdded } from "../../src/email-results.ts";
import { calendarSurface, emailSurface, labelsAddedSurface } from "../../src/result-surfaces.ts";

// Results on the page are drawn from their A2UI surfaces by src/web/a2ui.js (docs/a2ui.md). These helpers give a browser test the
// same surfaces the server builds for a reply, and draw them in a bare page with the page's own renderer.

export const A2UI_JS = readFileSync(new URL("../../src/web/a2ui.js", import.meta.url), "utf8");

// The surfaces of one reply, in the order the server's views give them: email results, labels added, calendar results.
export function surfacesOf(m: { id: string; email?: EmailResult[]; labelsAdded?: LabelsAdded; calendar?: CalendarResult[] }, conversation = "assistant"): A2uiMessage[] {
  return [...(m.email ?? []).map((r) => emailSurface(r, { conversation, message: m.id })), ...(m.labelsAdded ? [labelsAddedSurface(m.labelsAdded, m.id)] : []), ...(m.calendar ?? []).map(calendarSurface)];
}

// Draws surfaces into #out, one <section class="a2ui-result"> each, and records every raised action on window.raised.
// `page` is a Playwright page that already has a2ui.js (addScriptTag({ content: A2UI_JS })) and an element with id "out".
export async function drawSurfaces(page: { evaluate: (fn: (arg: any) => unknown, arg: unknown) => Promise<unknown> }, surfaces: A2uiMessage[]): Promise<void> {
  await page.evaluate((list: unknown[]) => {
    const w = window as unknown as { A2UI: { render(s: unknown, onAction: (m: unknown) => void): Element | null }; raised: unknown[] };
    w.raised = [];
    const out = document.getElementById("out")!;
    out.replaceChildren(
      ...list.map((s) => {
        const section = document.createElement("section");
        section.className = "a2ui-result";
        const node = w.A2UI.render(s, (m) => void w.raised.push(m));
        if (node) section.append(node);
        return section;
      }),
    );
  }, surfaces);
}

// A hand-built view (a fake API's thread or Assistant view) with each reply's `surfaces` added, as the server's own views carry them.
export function withSurfaces<V extends { id?: string; messages?: any[]; chunks?: { messages: any[] }[] }>(view: V): V {
  const add = (conversation: string) => (m: any) => {
    const surfaces = m.role === "assistant" ? surfacesOf(m, conversation) : [];
    return surfaces.length ? { ...m, surfaces } : m;
  };
  if (Array.isArray(view.chunks)) return { ...view, chunks: view.chunks.map((c) => ({ ...c, messages: c.messages.map(add("assistant")) })) };
  if (Array.isArray(view.messages)) return { ...view, messages: view.messages.map(add(`thread:${view.id}`)) };
  return view;
}
