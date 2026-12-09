// The organize flow's collection step (docs/email-labels.md, "Organizing: every unread message"): when the owner asks to organize
// without naming messages, ORBIT reads ALL unread inbox messages, however many there are, not only the first page.
//
// email_list returns at most 25 messages per call (the newest). That is a per-call bound, not a bound on the organization: this
// module pages through every match with the mail service's UID cursor (src/email.ts list `before`/`next`), page by page of 25, until
// no older match is left, and hands the model every id split into label batches of at most LABEL_BATCH_MAX (the email_label_propose
// cap). email_list, email_labels and email_label_propose are unchanged; this is orchestration on top of them.
//
// The display grouping (EMAIL_GROUP_AT, 16+ shown as label groups, 15 or fewer one by one) is presentation only: it adds a
// `presentation` note for the reply and never changes how many messages are collected, batched or proposed.
//
//   email_organize_collect   every message matching a Gmail search (default "in:inbox is:unread"), ids in batches of 25   read-only
import type { ChatTool } from "./agent.ts";
import type { EmailService } from "./email.ts";
import { EMAIL_GROUP_AT } from "./email-results.ts";
import { LARGE_RESULT_NOTE } from "./email-tools.ts";

export const ORGANIZE_QUERY = "in:inbox is:unread";
// email_list's own per-call bound: one page.
export const ORGANIZE_PAGE_SIZE = 25;
// email_label_propose's message cap (LABEL_BATCH_MAX in src/email-labels.ts; repeated here to avoid an import cycle, and tested equal).
export const ORGANIZE_BATCH_SIZE = 25;

type ListPage = Pick<EmailService, "list">;
export type Collected = { query: string; account: string; ids: string[]; total: number; pages: number };

export class CollectRefusal extends Error {}

// Every message matching `query`, newest first, across as many pages as there are. Each page continues strictly below the previous
// page's oldest UID, so it always ends. A mailbox renumbered between pages (a different UIDVALIDITY) stops it: ids from two numberings
// cannot be mixed in one organization.
export async function collectAll(mail: ListPage, query: string = ORGANIZE_QUERY, o: { pageSize?: number } = {}): Promise<Collected> {
  const size = o.pageSize ?? ORGANIZE_PAGE_SIZE;
  const ids: string[] = [];
  const seen = new Set<string>();
  let before: number | undefined;
  let account = "", validity: number | undefined, total = 0, pages = 0;
  for (;;) {
    const r = await mail.list(query, size, before === undefined ? {} : { before });
    pages++;
    if (validity !== undefined && r.validity !== validity) throw new CollectRefusal("The mailbox was renumbered while reading it. Nothing was proposed; collect again.");
    if (account && r.account !== account) throw new CollectRefusal("The connected Gmail account changed while reading it. Nothing was proposed; collect again.");
    validity = r.validity;
    account = r.account;
    if (pages === 1) total = r.total;
    for (const m of r.messages) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      ids.push(m.id);
    }
    if (r.next === undefined || (before !== undefined && r.next >= before)) break;
    before = r.next;
  }
  return { query, account, ids, total, pages };
}

// `ids` (deduplicated, in order) as consecutive batches of at most `size`: every id in exactly one batch.
export function labelBatches(ids: readonly string[], size: number = ORGANIZE_BATCH_SIZE): string[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("batch size must be a positive integer.");
  const distinct = [...new Set(ids)];
  const out: string[][] = [];
  for (let i = 0; i < distinct.length; i += size) out.push(distinct.slice(i, i + size));
  return out;
}

// The tool's output bound: ids only (about 16 characters each), so a large inbox still fits. A few thousand unread is ~70k.
const OUTPUT_MAX = 120_000;

export const ORGANIZE_COLLECT_GUIDANCE = `To organize ALL unread inbox messages (the default when the owner names no subset), call email_organize_collect first: it reads every unread inbox message across as many pages of ${ORGANIZE_PAGE_SIZE} as there are (email_list alone shows only the newest ${ORGANIZE_PAGE_SIZE}) and returns every id in batches of at most ${ORGANIZE_BATCH_SIZE}. Then, for EVERY batch, read it with email_labels and propose with email_label_propose (at most ${ORGANIZE_BATCH_SIZE} ids per call; several calls per batch when messages need different labels). Never stop after the first page or the first batch, and in the reply give the total number of messages organized.`;

export function organizeTools(mail: EmailService): ChatTool[] {
  return [
    {
      name: "email_organize_collect",
      readOnly: true,
      maxOutputChars: OUTPUT_MAX,
      description: `The owner's Gmail, read-only: EVERY message matching a Gmail search (default "${ORGANIZE_QUERY}"), however many, by paging through all of them ${ORGANIZE_PAGE_SIZE} at a time. Returns the ids only, split into batches of at most ${ORGANIZE_BATCH_SIZE} for email_labels and email_label_propose. Nothing is changed or marked read. ${ORGANIZE_COLLECT_GUIDANCE}`,
      parameters: { type: "object", properties: { query: { type: "string", description: `Gmail search; leave out for "${ORGANIZE_QUERY}"` } }, required: [], additionalProperties: false },
      strict: true,
      run: async (a) => {
        const query = typeof a.query === "string" && a.query.trim() ? a.query.trim().slice(0, 300) : ORGANIZE_QUERY;
        const c = await collectAll(mail, query);
        const batches = labelBatches(c.ids);
        const n = c.ids.length;
        return {
          value: {
            query: c.query,
            account: c.account,
            // Every message collected: the number to organize and to report, never only the first page.
            collected: n,
            pages: c.pages,
            batchSize: ORGANIZE_BATCH_SIZE,
            batches,
            note: n
              ? `${n} message${n === 1 ? "" : "s"} in ${batches.length} batch${batches.length === 1 ? "" : "es"}. Read and propose labels for every batch, not only the first; the owner confirms each card. In the reply, say how many of the ${n} were proposed for labelling.`
              : "No messages match; nothing to organize.",
            ...(n >= EMAIL_GROUP_AT ? { presentation: LARGE_RESULT_NOTE(n) } : {}),
          },
          provenance: "live",
          source: "gmail (read-only)",
        };
      },
    },
  ];
}

// How many messages a reply's collect calls gathered (the largest), from the stored outputs: the "of N" in the labels-added summary.
export function collectedOf(calls: readonly { name: string; ok: boolean; output: string }[] | undefined): number | undefined {
  let best: number | undefined;
  for (const c of calls ?? []) {
    if (!c.ok || c.name !== "email_organize_collect") continue;
    try {
      const o = JSON.parse(c.output) as { ok?: unknown; result?: { collected?: unknown } };
      const n = o.ok === true ? o.result?.collected : undefined;
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) best = Math.max(best ?? 0, n);
    } catch {
      // A cut or malformed output says nothing about the count.
    }
  }
  return best;
}
