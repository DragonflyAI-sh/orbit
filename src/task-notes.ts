import type { ChatTool } from "./agent.ts";
import { openRequests, TaskError } from "./tasks.ts";
import type { Task, Tasks } from "./tasks.ts";
import type { SyncOutcome } from "./task-vault.ts";
import { ZONE } from "./time.ts";
import { fmValue, VaultError } from "./vault/edit.ts";
import type { VaultEdit } from "./vault/edit.ts";

// One store for tasks (the vault's AGENTS.md section 8, "Keep one store"; docs/results-layer.md).
//
// Before this, a supervised task reached the vault only if Rai linked an existing note to it by hand and someone then asked for a sync
// (src/task-vault.ts: retry "manual", no note is ever created). So tasks lived in <state>/tasks.json alone.
//
// With this, every supervised task has a task note in the vault's own schema (System/conventions.md, `type: task`), and that note is
// what Rai and every other agent read:
// - a task with no linked note gets `Tasks/<kebab-title>.md`, created by ORBIT with `origin: orbit` and `orbit_task: <id>`, and is
//   linked to it (heading `## Notes`);
// - the note's `status` follows the task's lifecycle (below), and `completed` is set when it ends. Only notes ORBIT created (they carry
//   this task's `orbit_task`) have their front matter changed; a note Rai linked by hand only ever gets the appended status line;
// - the dated status line (src/task-vault.ts) is appended automatically whenever the task's facts change, with the same idempotency.
// tasks.json keeps what is only ORBIT's: turns, requests, evidence records and the sync bookkeeping.
//
// Lifecycle to vault status: active with an open request waiting on Rai -> `waiting`; active -> `next`; paused -> `someday`;
// done -> `done` (a task is only ever marked done by Rai with attested evidence; the note says so); cancelled -> `dropped`.
//
// What it never does: mark a task done or dropped that the task store has not ended; change a note it did not create beyond the
// appended line; overwrite a human edit (each change is one front matter field or one appended line); delete anything.
//
// Existing tasks are not swept in silently. Notes are created automatically only for tasks created at or after `since` (when the
// feature was first turned on). For older tasks, `task_notes_backfill` lists what would be created and creates them only when Rai asks.

export type TaskNotesPort = {
  // The note's current text on the remote (fetch first), or undefined when it does not exist.
  read(path: string): Promise<string | undefined>;
  // One commit of direct edits through the vault pipeline. Throws VaultError otherwise.
  write(edits: VaultEdit[], summary: string): Promise<{ commit: string }>;
};

export const NOTE_HEADING = "## Notes";
export const SWEEP_MAX = 3;
// A failed write is tried again after these waits (by number of failures), then once a day.
export const RETRY_AFTER_MS = [5 * 60_000, 30 * 60_000, 2 * 3_600_000, 24 * 3_600_000];

const day = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
const oneLine = (s: string, n: number) => {
  const x = s.replace(/\s+/g, " ").trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

export function slugOf(title: string): string {
  const s = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return s || "task";
}

export function vaultStatus(t: Task): "next" | "waiting" | "someday" | "done" | "dropped" {
  if (t.lifecycle === "done") return "done";
  if (t.lifecycle === "cancelled") return "dropped";
  if (t.lifecycle === "paused") return "someday";
  return openRequests(t).length ? "waiting" : "next";
}

// The project link, only when the task's project reference names a vault project note (`Projects/x.md`, `[[x]]` or `x` with that note
// present). A repository name that is not a project note is kept in Context as text, never turned into a link.
const projectId = (ref: string | undefined): string | undefined => {
  if (!ref) return undefined;
  const m = /^(?:Projects\/)?\[?\[?([a-z0-9][a-z0-9-]*)\]?\]?(?:\.md)?$/.exec(ref.trim());
  return m?.[1];
};

export function noteContent(t: Task, at: Date, project: string | undefined): string {
  const status = vaultStatus(t);
  const created = /^\d{4}-\d{2}-\d{2}/.test(t.createdAt) ? day(new Date(t.createdAt)) : day(at);
  const ended = status === "done" || status === "dropped";
  return [
    "---",
    "type: task",
    "aliases:",
    `  - ${JSON.stringify(oneLine(t.title, 120))}`,
    `status: ${status}`,
    "priority: 3",
    ...(project ? [`project: "[[${project}]]"`] : []),
    "kind: action",
    ...(status === "waiting" ? [`waiting_on: "Rai (an open request from this ORBIT task)"`] : []),
    "origin: orbit",
    `orbit_task: ${t.id}`,
    `created: ${created}`,
    `updated: ${day(at)}`,
    `completed:${ended ? ` ${day(t.completedAt ? new Date(t.completedAt) : at)}` : ""}`,
    "---",
    "## Context",
    `A task ORBIT supervises (${t.id}). Its turns, requests and evidence records are in ORBIT; this note is the task's record in the vault.`,
    "",
    `Goal: ${oneLine(t.goal, 600)}`,
    ...(t.scope ? [`Scope: ${oneLine(t.scope, 400)}`] : []),
    ...(t.project && !project ? [`Project reference: ${oneLine(t.project, 120)}`] : []),
    "Done when:",
    ...t.acceptance.map((c) => `- ${oneLine(c.text, 300)}`),
    "",
    NOTE_HEADING,
    `- ${day(at)} Note created by ORBIT from its task record.`,
    "",
  ].join("\n");
}

export type NoteOutcome = { task: string; title: string; action: "created" | "status" | "line" | "none" | "failed" | "would-create"; note?: string; detail: string; commit?: string };
export type TaskNoteSync = ReturnType<typeof taskNoteSync>;

export function taskNoteSync(deps: { tasks: Tasks; port: TaskNotesPort; statusLine: (id: string) => Promise<SyncOutcome>; since: string; now?: () => Date }) {
  const { tasks, port } = deps;
  const now = deps.now ?? (() => new Date());
  const by = { actor: "orbit", via: "system" } as const;
  let running = false;
  // Failures of note creation or a status write, per task, in memory: a restart tries again once, which is harmless.
  const failed = new Map<string, { n: number; at: number; error: string }>();
  const waiting = (id: string) => {
    const f = failed.get(id);
    return Boolean(f && now().getTime() - f.at < RETRY_AFTER_MS[Math.min(f.n - 1, RETRY_AFTER_MS.length - 1)]!);
  };
  const fail = (t: Task, e: unknown): NoteOutcome => {
    const error = `${e instanceof VaultError ? `${e.code}: ` : ""}${e instanceof Error ? e.message.slice(0, 300) : "error"}`;
    failed.set(t.id, { n: (failed.get(t.id)?.n ?? 0) + 1, at: now().getTime(), error });
    return { task: t.id, title: t.title, action: "failed", detail: `NOT saved (${error}). Nothing was written for this task.` };
  };

  // Where a new note for `t` goes: the kebab-case title; if that name is taken, with the creation date; then with the task's short id.
  async function freePath(t: Task): Promise<string> {
    const slug = slugOf(t.title);
    const short = t.id.replace(/[^a-z0-9]/gi, "").slice(-8).toLowerCase();
    for (const name of [slug, `${slug}-${t.createdAt.slice(0, 10)}`, `${slug}-${short}`]) {
      const path = `Tasks/${name}.md`;
      const text = await port.read(path);
      if (text === undefined || fmValue(text, "orbit_task") === t.id) return path;
    }
    throw new VaultError("precondition_failed", "No free note name was found for this task under Tasks/.");
  }

  async function create(t: Task): Promise<NoteOutcome> {
    try {
      const path = await freePath(t);
      const pid = projectId(t.project);
      const project = pid && (await port.read(`Projects/${pid}.md`)) !== undefined ? pid : undefined;
      let commit: string | undefined;
      // A crash between the write and the link leaves the note without a link: the next run finds it by `orbit_task` and only links it.
      if ((await port.read(path)) === undefined) commit = (await port.write([{ op: "create_note", path, content: noteContent(t, now(), project) }], `task note for ${oneLine(t.title, 50)}`)).commit;
      const fresh = tasks.get(t.id);
      if (!fresh) throw new TaskError(404, "the task is gone");
      tasks.update(t.id, fresh.rev, { vaultNote: path, vaultHeading: NOTE_HEADING }, by);
      failed.delete(t.id);
      return { task: t.id, title: t.title, action: "created", note: path, detail: commit ? `Created ${path} and linked it.` : `${path} was already there for this task; linked it.`, ...(commit ? { commit } : {}) };
    } catch (e) {
      return fail(t, e);
    }
  }

  // Brings one linked task's note up to date: the status field (ORBIT's own notes only), then the status line.
  async function update(t: Task): Promise<NoteOutcome> {
    const link = t.vault!;
    try {
      const text = await port.read(link.note);
      let commit: string | undefined;
      let action: NoteOutcome["action"] = "none";
      if (text !== undefined && fmValue(text, "orbit_task") === t.id && !text.includes("\r")) {
        const want = vaultStatus(t);
        const ok: VaultEdit[] = [];
        if (fmValue(text, "status") !== want) {
          ok.push({ op: "set_frontmatter", path: link.note, key: "status", value: want });
          // `completed:` is filled only when the line is there once and empty; anything else is left as it is.
          const empty = text.split("\n").filter((l) => l === "completed:").length === 1;
          if ((want === "done" || want === "dropped") && empty) ok.push({ op: "replace_text", path: link.note, find: "\ncompleted:\n", replace: `\ncompleted: ${day(t.completedAt ? new Date(t.completedAt) : now())}\n` });
        }
        if (ok.length) {
          commit = (await port.write(ok, `task status ${want} for ${oneLine(t.title, 50)}`)).commit;
          action = "status";
        }
      }
      const line = await deps.statusLine(t.id);
      if (line.state === "failed" || line.state === "blocked" || line.state === "unknown") throw new Error(line.error ?? `the status line was not saved (${line.state})`);
      if (line.written && action === "none") action = "line";
      failed.delete(t.id);
      return { task: t.id, title: t.title, action, note: link.note, detail: action === "none" ? "Already up to date." : `Updated ${link.note}.`, ...(line.commit ?? commit ? { commit: line.commit ?? commit } : {}) };
    } catch (e) {
      return fail(t, e);
    }
  }

  // Whether a linked task's note may be behind, judged without the network: never synced, or synced with facts that have since changed
  // (the status line's key is checked by statusLine itself, which answers `up-to-date` without a fetch when nothing changed).
  const dirty = new Map<string, number>();
  const changed = (t: Task) => dirty.get(t.id) !== t.rev;

  // Called from the tick. At most SWEEP_MAX tasks per call, oldest change first; one sweep at a time.
  async function sweep(): Promise<NoteOutcome[]> {
    if (running) return [];
    running = true;
    const out: NoteOutcome[] = [];
    try {
      let all: Task[];
      try {
        all = tasks.all();
      } catch {
        return [];
      }
      const due = all.filter((t) => !waiting(t.id) && (t.vault ? changed(t) : t.createdAt >= deps.since)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      for (const t of due.slice(0, SWEEP_MAX)) {
        const r = t.vault ? await update(t) : await create(t);
        // A created note changes the task (the link); its first status line is written on the next sweep.
        if (r.action !== "failed" && t.vault) dirty.set(t.id, tasks.get(t.id)?.rev ?? t.rev);
        if (r.action !== "none") out.push(r);
      }
    } finally {
      running = false;
    }
    return out;
  }

  // Tasks older than `since` that have no note. `apply` creates their notes (at most 20 a call); without it nothing is written.
  async function backfill(apply: boolean): Promise<NoteOutcome[]> {
    const missing = tasks.all().filter((t) => !t.vault).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!apply) return missing.map((t) => ({ task: t.id, title: t.title, action: "would-create" as const, note: `Tasks/${slugOf(t.title)}.md`, detail: `lifecycle ${t.lifecycle}; the note would have status ${vaultStatus(t)}` }));
    const out: NoteOutcome[] = [];
    for (const t of missing.slice(0, 20)) out.push(await create(t));
    return out;
  }

  const tools: ChatTool[] = [
    {
      name: "task_notes_backfill",
      description:
        "ORBIT's supervised tasks that have no task note in the vault yet (tasks from before task notes were turned on). Without `apply` it only lists them and the note each would get; nothing is written. With `apply: true` it creates those notes (at most 20 per call) in the vault's task schema and links them. Use `apply` only after Rai has seen the list and said to create them.",
      parameters: { type: "object", properties: { apply: { type: "boolean", description: "true to create the notes; leave out to list only" } }, required: [], additionalProperties: false },
      run: async (a) => {
        const r = await backfill(a.apply === true);
        return { value: { applied: a.apply === true, tasks: r, note: a.apply === true ? "Only entries with action `created` were saved." : "Nothing was written. This is the list of notes that would be created." }, provenance: "live" as const, source: "tasks + vault" };
      },
    },
  ];

  return { sweep, backfill, tools, failures: () => [...failed].map(([task, f]) => ({ task, attempts: f.n, error: f.error })) };
}
