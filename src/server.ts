import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { identityMethods } from "./identity.ts";
import type { Identify } from "./identity.ts";
import { withAvailability } from "./model-availability.ts";
import { jobLauncher } from "./job-launch.ts";
import { dispatchEvidence } from "./launch-evidence.ts";
import { launchReconciliations, ReconcileError, reconFile, type LaunchReconciliations } from "./launch-reconciliation.ts";
import { researchStore } from "./research.ts";
import type { ResearchLane, ResearchStore, ResearchTool } from "./research.ts";
import { researchTools, watchResearchVault, withLaneGuard } from "./research-tools.ts";
import { hasLegacyContext, LEGACY_CONTEXT_ERROR, refuseLegacyContext } from "./job-context.ts";
import { alertDelivery, jobProgress } from "./job-progress.ts";
import { toolCommitStatus } from "./job-view.ts";
import { EVENTS_DEFAULT, eventsPage, jobDetail, listRows, parseRowQuery } from "./job-detail.ts";
import type { OpenSteerProposal } from "./job-detail.ts";
import type { Job, Jobs } from "./jobs.ts";
import type { ControlRepo, Routine } from "./launcher.ts";
import type { MemoryPort } from "./memory.ts";
import type { Login } from "./chatgpt.ts";
import { answeredBy, replySource } from "./model.ts";
import type { Message, ModelPort } from "./model.ts";
import { proposals as newProposals, runChat, screenReply } from "./agent.ts";
import type { ChatTool, Proposals } from "./agent.ts";
import { chatTools } from "./chat-tools.ts";
import { textReaderTools } from "./text-readers.ts";
import { taskMemory, taskScopedTools } from "./task-context.ts";
import { PR_INSPECT_TOOL_NAMES } from "./pr-inspect.ts";
import type { VaultEdits } from "./vault/tools.ts";
import type { Nodes } from "./nodes.ts";
import type { Notifier } from "./notify.ts";
import { adminPortOfProposal, adminPortOfTool, decide as policyDecide, isAdminProposalKind } from "./policy.ts";
import type { InstanceRole } from "./policy.ts";
import type { Port, PortStatus, Result } from "./ports.ts";
import type { Runner } from "./runs.ts";
import type { AdminOps } from "./ops-admin.ts";
import type { SysOps } from "./ops-sys.ts";
import type { Ops } from "./ops-client.ts";
import type { Toolbox } from "./tools.ts";
import type { JobInput, Scheduler } from "./schedule.ts";
import { parseJob } from "./schedule.ts";
import type { Watch } from "./watch.ts";
import { findDuplicates, withDuplicateWarning } from "./duplicates.ts";
import { cardSurface, proposalActionOf, type A2uiMessage } from "./a2ui.ts";
import { calendarSurface, draftFormSurface, draftSavedSurface, emailSurface, gallerySurface, labelsAddedSurface, messageSurface, planPreviewSurface } from "./result-surfaces.ts";
import { channelCard, settledChannelCard, type ChannelAct, type ChannelCard, type ChannelDecide, type ChannelOutcome } from "./channel-cards.ts";
import { cardActivity, messageEvents, parseRunInput, proposalResult, runError, runFinished, runStarted, sse, SSE_KEEPALIVE, type AguiEvent } from "./agui.ts";
import { withAutoRun, type AutoSettle } from "./auto-run.ts";
import { routineInfo, withBuildRouting, type RoutingConfig } from "./build-routing.ts";
import type { ConfirmPolicy } from "./confirm-policy.ts";
import { recentContext, stateRecentContext } from "./recent-context.ts";
import type { RecentContextPort } from "./recent-context.ts";
import { threadService } from "./thread-service.ts";
import { MAX_MESSAGE_CHARS, isThreadId, threadStore, ThreadError } from "./threads.ts";
import type { Card, Threads } from "./threads.ts";
import { jsonStore } from "./store.ts";
import { ASSISTANT_ACTIVE_BUDGET_CHARS, ASSISTANT_CARD_LINES_MAX, ASSISTANT_CHUNK_MAX_CHARS, ASSISTANT_CONTEXT_BUDGET_CHARS, ASSISTANT_NOTES_MAX_CHARS, boundNotes, planItems, planMessages } from "./assistant-context.ts";
import { ASSISTANT_ID, assistantStore } from "./assistant-store.ts";
import { assistantSummaries } from "./assistant-summary.ts";
import { assistantAdapter, assistantSessionId, chatAdapter, chatSessionId, SESSION_TOOL_NAMES, sessionRegistry, sessionTools, workAdapter } from "./sessions.ts";
import { isOriginId, workFile, WorkError, workSessions as newWorkSessions } from "./work-sessions.ts";
import type { Origin, RunLink, WorkSessions } from "./work-sessions.ts";
import type { Proposal } from "./agent.ts";
import { sessionDigest } from "./session-digest.ts";
import type { Chunk } from "./assistant-store.ts";
import { resolutionSummary } from "./model-capability.ts";
import { AttachmentError, attachmentStore, isAttachmentId, MAX_ATTACHMENTS_PER_MESSAGE } from "./attachments.ts";
import { localTime, PHOTO_TOOL_NAMES, photoDisplay, photoTools, reachablePhotos } from "./photo-access.ts";
import { idOf, sidebarNote, sidebarSave, sidebarView } from "./sidebar.ts";
import { dayIn, planOverview, projectDetail, projectSummary } from "./plan.ts";
import type { SidebarPhoto } from "./sidebar.ts";
import { isPhotoRef, safeGalleries } from "./photo-ref.ts";
import type { Located, PhotoSources } from "./photo-access.ts";
import { observationStore, observationTools } from "./photo-observations.ts";
import { photoFacts, recentPhotoNote, recentPhotoRefs } from "./photo-recent.ts";
import { aiCounts, GalleryError, photoGallery } from "./photo-gallery.ts";
import type { ObservationSources, ObservationStore } from "./photo-observations.ts";
import { importLedger } from "./photo-import-ledger.ts";
import type { ImportLedger } from "./photo-import-ledger.ts";
import { photoSearchTool, photoSemantic as semanticSearch } from "./photo-semantic.ts";
import type { SemanticSources } from "./photo-semantic.ts";
import type { Embedder } from "./embeddings.ts";
import { nowNote, ZONE } from "./time.ts";
import { labelNamespaceOf, PERSONA, personaLook, personaPage, personaText } from "./persona.ts";
import type { ChannelTurn } from "./discord.ts";
import { calendarTools } from "./calendar-tools.ts";
import { checkCalendarUrl, maskCalendarUrl } from "./calendar.ts";
import type { CalendarReader } from "./calendar.ts";
import type { IntegrationStore } from "./integrations.ts";
import { resolveCalendars, resolveEmail, saveCalendars, storedCalendars } from "./integrations.ts";
import { checkAccount, maskAddress } from "./email.ts";
import type { EmailService } from "./email.ts";
import { emailTools } from "./email-tools.ts";
import { organizeTools } from "./email-organize.ts";
import type { EmailSender } from "./email-send.ts";
import { SendRefused } from "./email-send.ts";
import { emailLabeler } from "./email-labels.ts";
import type { EmailReadMarker } from "./email-read-status.ts";
import type { AttachmentRef, Attachments } from "./attachments.ts";
import { JPEG_MAX_BYTES, normalizeJpeg } from "./jpeg.ts";
import type { CheckRecord, SmokeRunner } from "./smoke.ts";
import { WORKSPACE_TOOL_NAMES } from "./workspace/service.ts";
import type { WorkspaceService } from "./workspace/service.ts";
import { WORKSPACE_ADMIN_TOOL_NAMES } from "./workspace/admin.ts";
import type { WorkspaceAdmin } from "./workspace/admin.ts";
import { AUTO_GLOBAL_PER_DAY_DEFAULT, isTaskId, parseCreate, TaskError, taskFile, taskStore } from "./tasks.ts";
import type { LinkableProposal, Observers, Provenance, Tasks } from "./tasks.ts";
import { isTaskToolName, TASK_ASSISTANT_TOOL_NAMES, TASK_TURNS_MAX_CONCURRENT, taskSupervisor } from "./task-supervisor.ts";
import { taskScheduler } from "./task-scheduler.ts";
import { taskRouter } from "./task-routing.ts";
import type { TaskRouting } from "./task-routing.ts";
import { supervisorWake, WAKE_MAX_ROUNDS, wakeFile } from "./task-wake.ts";
import type { SupervisorWake, WakeBackend, WakeTurn } from "./task-wake.ts";
import type { TaskScheduler } from "./task-scheduler.ts";
import { taskVaultSync } from "./task-vault.ts";
import type { ResultsRoutines } from "./results-run.ts";
import { taskNoteSync } from "./task-notes.ts";
import type { TaskNoteSync, TaskNotesPort } from "./task-notes.ts";
import { calendarResultsOf, gcalHandoffLink, planWhen } from "./calendar-results.ts";
import type { CalendarEnv } from "./calendar-results.ts";
import { emailResultsOf, emailViewOf, EmailActionRefusal, gmailSearchLink, messageSearch, pinAction } from "./email-results.ts";
import type { EmailEnv } from "./email-results.ts";
import { diagnosticsAllowed, placeSettledCards, privilegedCard, settledDetailCard, taskProvenanceOf, withoutCards, withoutDiagnostics, withoutPrivilegedCards } from "./post-details.ts";
import type { TaskVaultPort } from "./task-vault.ts";

export const STALE_AFTER_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGES = 40;
const MAX_NOTE_CHARS = 2000;
// The page shows message times in ORBIT's configured zone (src/time.ts), the one schedules, quiet hours and photo days use.
const ZONE_META = /<meta name="orbit-time-zone" content="[^"]*">/;
export const pageHtml = (html: string, zone: string): string => html.replace(ZONE_META, `<meta name="orbit-time-zone" content="${zone.replace(/[^A-Za-z0-9_+\-/]/g, "")}">`);
const page = personaPage(pageHtml(readFileSync(new URL("./web/index.html", import.meta.url), "utf8"), ZONE));
// The palette a client app adopts for this instance (GET /app/hello "look"): read once from the page's own styles and the persona's.
const look = personaLook(readFileSync(new URL("./web/index.html", import.meta.url), "utf8"));
const avatar = PERSONA.avatar ?? readFileSync(new URL("./web/avatar.png", import.meta.url));
// Help pictures on the Integrations page (cropped Google Calendar settings, no personal details).
const helpImages = new Map(["gcal-1-integrate.png", "gcal-2-secret.png"].map((f) => [f, readFileSync(new URL(`./web/${f}`, import.meta.url))]));
const integrationsPage = personaPage(readFileSync(new URL("./web/integrations.html", import.meta.url), "utf8"));
const photosJs = personaText(readFileSync(new URL("./web/photos.js", import.meta.url), "utf8"));
const filesJs = personaText(readFileSync(new URL("./web/files.js", import.meta.url), "utf8"));
// The page's A2UI renderer for proposal cards (src/web/a2ui.js, docs/confirmations.md). No persona text in it.
const a2uiJs = readFileSync(new URL("./web/a2ui.js", import.meta.url), "utf8");
const galleryJs = personaText(readFileSync(new URL("./web/gallery.js", import.meta.url), "utf8"));
// The page's typed email results and their actions (src/web/email.js, docs/email-results.md). No persona text in it.
const emailJs = readFileSync(new URL("./web/email.js", import.meta.url), "utf8");
// The page's typed calendar results (src/web/calendar.js, docs/calendar-results.md). Read-only; no persona text in it.
const calendarJs = readFileSync(new URL("./web/calendar.js", import.meta.url), "utf8");
const appearanceJs = personaText(readFileSync(new URL("./web/appearance.js", import.meta.url), "utf8"));
// The page's component library: ORBIT's scoped build of Pico CSS, vendored (src/web/vendor/pico/README.md). Served from
// here, never from a CDN, so the page makes no third-party request.
export const PICO_CSS_PATH = "/vendor/pico.orbit.min.css";
const picoCss = readFileSync(new URL("./web/vendor/pico/pico.orbit.min.css", import.meta.url), "utf8");

// The page's own addresses: / and the Sessions section, /sessions and /sessions/<one path segment>. Deeper paths are not
// page addresses (404 as before). A bad segment still gets the page, which says the address names no session.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function isPageRoute(pathname: string): boolean {
  return pathname === "/" || pathname === "/sessions" || /^\/sessions\/[^/]{0,200}$/.test(pathname);
}
// Where a legacy Chat path goes: /chat and /chat/ to /sessions, /chat/<session id> (any case) to /sessions/<id>.
// Anything else under /chat (for example the /chat/proposals API) is not a page and is left alone (undefined).
export function legacyChatRedirect(pathname: string): string | undefined {
  if (pathname === "/chat" || pathname === "/chat/") return "/sessions";
  const m = pathname.match(/^\/chat\/([^/]+)$/);
  const id = m?.[1]?.toLowerCase();
  return id && SESSION_ID.test(id) ? `/sessions/${id}` : undefined;
}

export type Deps = {
  ports: Port[];
  model: ModelPort & { login?(): Login; startLogin?(): Promise<Login>; finishLogin?(callbackUrl: string): Promise<Login> };
  memory: MemoryPort;
  notify: Notifier;
  schedule: Scheduler;
  runs: Runner;
  tools: Toolbox;
  ops?: Ops;
  // Tier 2: owner-confirmed server operations (src/ops-admin.ts). Absent means no admin tools are offered.
  adminOps?: AdminOps;
  // Tier 3: owner-confirmed OS updates, reboot and orbit-jobs Funnel (src/ops-sys.ts). Absent means no tier 3 tools are offered.
  sysOps?: SysOps;
  // Vault write tools and their confirmation path (src/vault/tools.ts). Absent means no vault write tools are offered.
  vaultEdits?: VaultEdits;
  // The read-only config view (src/config-view.ts). Absent means the tool is not offered.
  configView?: (ports: PortStatus[]) => Promise<Result<unknown>>;
  // Read-only pull-request inspection tools (src/pr-inspect.ts). Offered to the owner only. Absent means they are not offered.
  prInspect?: ChatTool[];
  // The read-only host inventory tool (src/host-inventory.ts, docs/host-inventory.md). Offered to the owner only, and only when
  // ORBIT_HOST_INVENTORY=enabled; absent means it is not offered.
  hostInventory?: ChatTool[];
  // Workspace filesystem and sandboxed exec tools (src/workspace/service.ts, docs/workspace-tools.md). Owner only; off unless the
  // operator activated them. Absent (or not enabled) means no workspace tool is offered and every workspace confirmation is refused.
  workspace?: WorkspaceService;
  // The named workspace activation operations (src/workspace/admin.ts): preflight, setup/revoke via the root helper, validation, enable,
  // disable. Owner only (the `workspace` port); confirmed on `workspace_op` cards with ws_* actions.
  workspaceAdmin?: WorkspaceAdmin;
  nodes: Nodes;
  jobs?: Jobs;
  publicJobUrl?: string;
  control?: ControlRepo;
  routines?: Map<string, Routine>;
  // The research lane (src/research.ts, docs/research-lane.md): its routines, report store and runner tool. Absent means the lane is
  // unconfigured: research_launch refuses and nothing ever falls back to a build routine.
  research?: { lane: ResearchLane; store: ResearchStore; tool?: ResearchTool; routineRepos?: Map<string, string> };
  commit: string;
  owner?: string;
  identify: Identify;
  deploy?: () => unknown;
  proposals?: Proposals;
  watch?: Watch;
  // Server-side chat threads (src/threads.ts). Absent means an in-memory store, which a restart empties.
  threads?: Threads;
  // Where the rolling recent-context note is kept. Absent means memory only. Never the live vault.
  recentContext?: RecentContextPort;
  // Where the Assistant's rolling conversation is stored (<state>/assistant). Absent means memory only, which a restart empties.
  assistantDir?: string;
  // The Assistant's cumulative rolling summary (src/assistant-summary.ts, docs/rolling-summaries.md). On unless false (ORBIT_ROLLING_SUMMARIES=0
  // in main.ts): off, no summary is made or given, exactly as before; stored versions are kept. `timeoutMs` bounds one summarizer request.
  rollingSummaries?: boolean;
  rollingSummaryTimeoutMs?: number;
  // Work sessions and run links (src/work-sessions.ts, docs/adr/0002-work-sessions.md). Absent means memory only, which a restart empties.
  workSessions?: WorkSessions;
  // The owner's launch reconciliation log (src/launch-reconciliation.ts, <state>/launch-reconciliations.json). Absent means memory only.
  reconciliations?: LaunchReconciliations;
  // Private photo attachments (src/attachments.ts, docs/photos.md), kept in <state>/attachments. Absent means memory only.
  attachments?: Attachments;
  // Saved photo observations (src/photo-observations.ts, docs/photo-recall.md), kept in <state>/photo-observations. Absent means memory only.
  photoObservations?: ObservationStore;
  // The legacy photo import ledger (src/photo-import-ledger.ts, docs/photo-import-backfill.md), <state>/photo-imports: provenance of
  // imported photos and their project links. Only read here; the host-local importer writes it while ORBIT is stopped.
  photoImports?: ImportLedger;
  // Opt-in semantic photo search (src/photo-semantic.ts, docs/photo-semantic-search.md). Absent (the default) means photos_search is not
  // offered and nothing changes. `status` is its /status line.
  photoSemantic?: { embedder: Embedder | undefined; cacheDir: string | undefined; status(): PortStatus };
  // Startup smoke checks (docs/smoke-checks.md). Started once, when the server starts listening; /status only reads the records.
  smoke?: SmokeRunner;
  // Supervised tasks (src/tasks.ts, src/task-supervisor.ts, docs/adr/0003-supervised-tasks.md). Absent means memory only, which a restart
  // empties. `taskVault`: the vault write pipeline for task status lines (src/task-vault.ts); absent means task vault sync reports that
  // vault writes are not enabled. `taskModel`: the model port supervised task turns run on; absent means the same model as every other
  // turn (which model that is stays configuration; nothing here picks one). `taskTurnsMax`: supervised turns running at once.
  tasks?: Tasks;
  taskVault?: TaskVaultPort;
  // The vault's results layer (src/results-run.ts): the weekly review and daily plan tools, and the "place the work" block owner turns
  // carry. Absent (the default): no such tool is offered and no turn carries the block.
  results?: ResultsRoutines;
  // Task notes in the vault (src/task-notes.ts): every supervised task gets a note in the vault's task schema, kept in step with the task.
  // `since`: tasks created before it get a note only through task_notes_backfill. `onSync` hands the sync to main.ts, which ticks it.
  // Absent (the default): tasks reach the vault only by the manual sync of a hand-linked note, as before.
  taskNotes?: { port: TaskNotesPort; since: string; onSync?: (s: TaskNoteSync) => void };
  taskModel?: ModelPort;
  // Repair 4: an explicit table from task-turn kind to configured model ports (src/task-routing.ts). Absent (main.ts sets none): every
  // task turn uses `taskModel` (or the model every turn uses), as before. A route to an unknown, paid or tool-less port refuses the turn.
  taskModels?: TaskRouting;
  taskTurnsMax?: number;
  // Automatic task follow-ups (src/task-scheduler.ts, docs/adr/0003-supervised-tasks.md "Automatic follow-up"). Absent or
  // enabled: false means the scheduler never starts a turn (the per-task opt-in is then shown as having no effect). `tickMs`: how often
  // it looks (0: never on a timer; tests tick it themselves through `onScheduler`). `globalPerDay`: automatic turns across tasks in any
  // 24 hours.
  taskFollowUps?: { enabled: boolean; tickMs?: number; globalPerDay?: number; onScheduler?: (s: TaskScheduler) => void };
  // The opt-in supervisor wake (src/task-wake.ts, docs/adr/0003-supervised-tasks.md "Repair 4"). Absent or enabled: false (the
  // default) means nothing ever starts an Assistant turn by itself. Enabled is the OPERATOR's switch only: Rai must still opt in from
  // the Assistant page. `backend`: where its record lives (<state>/supervisor-wake.json in main.ts; memory when absent). `tickMs`: how
  // often it looks (0: never on a timer; tests tick it through `onWake`).
  supervisorWake?: { enabled: boolean; backend?: WakeBackend; tickMs?: number; minIntervalMs?: number; onWake?: (w: SupervisorWake) => void };
  // Chat channels other than the web page (src/discord.ts). `onTurn` receives the function that runs one owner turn in the Assistant
  // conversation, exactly as the page's send does (same tools, policy, confirmations and storage; no photos). `describe` is the
  // channel line /status shows.
  // The Integrations page and the integrations behind it (docs/integrations.md): the owner's own secrets store and the calendar.
  // `send`: confirmed email sending (src/email-send.ts, docs/email-sending.md). Absent means sending is not built into this process.
  // `markRead`: the owner-confirmed mark-as-read proposals (src/email-read-status.ts, docs/email-mark-read.md). Absent: no such tool.
  integrations?: { store: IntegrationStore; calendar: CalendarReader; email: EmailService; send?: EmailSender; markRead?: EmailReadMarker };
  channels?: {
    // `decide`: what a channel calls when its owner presses a card's button (src/channel-cards.ts).
    // `act`: what a channel calls when its owner presses a button of a result surface (Show, Mark as read).
    // `photo`: the bytes of one photo a gallery surface names, for a channel that shows galleries. Re-authorized at every call under
    // the Assistant conversation's reach (src/photo-access.ts fetch); undefined when the photo is not visible there or is gone.
    onTurn?: (turn: ChannelTurn, decide: ChannelDecide, act: ChannelAct, photo: (ref: string) => Buffer | undefined) => void;
    describe?: string;
    // A turn sent from the web page's Assistant tab (or the app), so the channel can show it too, as it happens: it is the same
    // conversation on every surface.
    // Called when the turn starts; what it returns is told each finished tool call and, once, how the turn ended. `proposals`: cards
    // that wait on the web page only; `cards`: cards the channel may show with their buttons.
    // `images`: the JPEG bytes of the photos sent with the message, read only if the channel calls it.
    mirror?: (start: { text: string; photos: number; images?: () => Buffer[] }) =>
      | { onStep?: (step: { name?: string; ok: boolean }) => void; done: (turn: { reply?: string; error?: string; proposals?: number; cards?: ChannelCard[]; surfaces?: A2uiMessage[] }) => void }
      | undefined;
    // A card was decided (on any surface): a channel that shows it brings its message up to date from the server's record.
    cardChanged?: (cardId: string) => void;
  };
  // The clock for thread cards and the recent-context note. Tests inject one; it must be the clock the proposals use.
  now?: () => Date;
  // Chat tool execution deadline and abort grace period (docs/tool-deadlines.md). Tests lower them; production uses the defaults.
  toolDeadlineMs?: number;
  abortGraceMs?: number;
  // What this install may do (src/policy.ts InstanceRole). From the persona by default (trusted startup configuration); tests pass it.
  role?: InstanceRole;
  // The Gmail label namespace this install may create labels in (docs/email-labels.md, "Creating labels"). From the persona by default
  // (labelNamespaceOf: trusted startup configuration); tests pass it, and null means none (label creation is refused).
  labelNamespace?: string | null;
  // The confirmation policy (src/confirm-policy.ts, docs/confirmations.md): which proposals run straight away instead of waiting for
  // a click. Absent: every proposal waits for the owner's Confirm, exactly as before the policy existed.
  confirmations?: ConfirmPolicy;
  // The platform repo and the instance repos (src/build-routing.ts). Absent: job_launch says nothing about which routine to use.
  buildRouting?: RoutingConfig;
};

export function withStaleness(status: PortStatus, now: Date): PortStatus {
  const age = now.getTime() - new Date(status.verifiedAt).getTime();
  if (status.state !== "live" || age <= STALE_AFTER_MS) return status;
  return { ...status, state: "degraded", detail: `Not verified since ${status.verifiedAt}. ${status.detail}` };
}

// Staleness as /status and the watch apply it. The model and photo-embeddings ports are exempt: they are used on demand, so an idle
// one is not unhealthy, and each reports its own degradation from real errors (failed calls, failed login checks or renewals, an
// expired token, a refused or failed embeddings request). photo-embeddings is not live until a request has succeeded in this process
// (src/embeddings.ts); its smoke record (`check`) says how old that evidence is. Every other port keeps the 5-minute rule.
export const ON_DEMAND_PORTS: ReadonlySet<string> = new Set(["model", "photo-embeddings", "calendar", "email"]);
// Ports that run on a schedule and judge their own health against it (the results routines: src/results-run.ts resultsHealth). Their
// verifiedAt is the last run, which is hours old between due times by design, so the 5-minute rule would call every normal gap stale.
export const SCHEDULED_PORTS: ReadonlySet<string> = new Set(["results"]);
export function withFreshness(status: PortStatus, now: Date): PortStatus {
  return ON_DEMAND_PORTS.has(status.port) || SCHEDULED_PORTS.has(status.port) ? status : withStaleness(status, now);
}

// Attaches this process's smoke record to a port status. Marked `superseded` when the port has real-operation evidence (a non-epoch
// verifiedAt) newer than the attempt's start and the attempt did not pass: the newer real result is what `state` shows.
export function withCheck(status: PortStatus, check: CheckRecord | undefined): PortStatus {
  if (!check) return status;
  const real = new Date(status.verifiedAt).getTime();
  const superseded = check.state !== "passed" && check.state !== "stale" && check.startedAt !== undefined && real > 0 && real > new Date(check.startedAt).getTime();
  return { ...status, check: superseded ? { ...check, superseded: true } : check };
}

// The version of the routes a client app is written against (GET /app/hello "api"). Raised only for a change an older app cannot ignore.
export const APP_API_VERSION = 1;

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(`${JSON.stringify(body, null, 2)}\n`);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function parseMessages(body: unknown): Message[] | undefined {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return undefined;
  const ok = messages.every(
    (m) => (m?.role === "user" || m?.role === "assistant") && typeof m?.content === "string",
  );
  return ok && messages.at(-1).role === "user" ? (messages as Message[]) : undefined;
}

export function buildServer({
  ports,
  model,
  memory,
  notify,
  schedule,
  runs,
  tools,
  ops,
  adminOps,
  sysOps,
  vaultEdits,
  results,
  taskNotes,
  configView,
  prInspect,
  hostInventory,
  workspace,
  workspaceAdmin,
  nodes,
  jobs,
  publicJobUrl,
  control,
  routines = new Map(),
  research,
  commit,
  owner,
  identify,
  deploy = () => ({ state: "unknown" }),
  proposals = newProposals(),
  watch,
  threads = threadStore(undefined),
  assistantDir,
  rollingSummaries = true,
  rollingSummaryTimeoutMs,
  workSessions: workArg,
  reconciliations: reconArg,
  attachments = attachmentStore(undefined),
  photoObservations = observationStore(undefined),
  photoImports = importLedger(undefined),
  photoSemantic,
  smoke,
  recentContext: recentPort = stateRecentContext(jsonStore(undefined, "recent-context", null)),
  tasks = taskStore(taskFile(undefined)),
  taskVault,
  taskModel,
  taskModels,
  taskTurnsMax = TASK_TURNS_MAX_CONCURRENT,
  taskFollowUps,
  supervisorWake: supervisorWakeArg,
  channels,
  integrations,
  now,
  toolDeadlineMs,
  abortGraceMs,
  role = PERSONA.role,
  labelNamespace = labelNamespaceOf(PERSONA),
  confirmations,
  buildRouting,
}: Deps): Server {
  // Every policy decision in this server is made for this install's role: a standard install refuses the admin ports and their chat
  // tools for everyone, at tool registration (prepare) and again at dispatch (allowAgent) and on every route (owned).
  const decide = (port: string, action: string, isOwner: boolean) => policyDecide(port, action, isOwner, role);
  const proposalPort = (kind: string) => adminPortOfProposal(kind) ?? "proposals";
  const byName = new Map(ports.map((p) => [p.name, p]));
  const fixed = (port: string, impl: string, detail: string): PortStatus => ({
    port,
    state: "live",
    impl,
    detail,
    verifiedAt: new Date().toISOString(),
  });
  const statuses = (): PortStatus[] => {
    const now = new Date();
    return [
      fixed("policy", "fail-closed", "Allows reads and chat replies; memory, vault writes, the config view, notify, schedule, runs, tools, devices and jobs for the owner only; refuses everything else." + (role === "admin" ? " This is the admin install: jobs, server operations, workspace tools, pull-request inspection and the config view are available to the owner, each privileged action still behind its confirmation." : " This is a standard install: jobs, job steering, server operations, workspace tools, pull-request inspection and the config view are refused for everyone.")),
      fixed("channel", "web", channels?.describe ?? "Web chat at /. Discord is not configured; CLI is not built."),
      ...[model.status(), memory.status(), notify.status(), schedule.status(), runs.status(), tools.status(), nodes.status(), ...(results ? [results.status()] : []), ...(jobs ? [launcherStatus(jobs.status())] : []), ...ports.map((p) => p.status()), ...(integrations ? [integrations.calendar.status(), integrations.email.status()] : []), ...(photoSemantic ? [photoSemantic.status()] : []), ...(watch ? [watch.status()] : [])].map((s) => withFreshness(s, now)),
    ].map((s) => withAvailability(withCheck(s, smoke?.forPort(s.port, now))));
  };
  watch?.attach(() => statuses().filter((st) => st.port !== "watch"));
  const limits = (isOwner: boolean): string[] => [
    ...statuses()
      .filter((s) => s.state !== "live" && s.port !== "model")
      .map((s) => `${s.port} is ${s.state}: ${s.detail}`),
    ...(isOwner ? [] : ["memory is refused: this request is not from the owner, so you have no access to Rai's vault"]),
  ];
  const launcherStatus = (st: PortStatus): PortStatus => {
    const names = [...routines.keys()];
    const ready = control && names.length;
    return {
      ...st,
      detail: `${st.detail} ${ready ? `Launches through Routines: ${names.join(", ")}.` : `Cannot launch yet: ${control ? "" : "no orbit-work GitHub credential. "}${names.length ? "" : "no Routine configured."}`} ${researchStatus()}`.trim(),
    };
  };
  // The owner's launch reconciliation log: append-only, beside the job store; it never changes a job record.
  const recon = reconArg ?? launchReconciliations(reconFile(undefined), now, { notify });
  const reconView = (job: Job) => {
    try {
      return recon.view(job);
    } catch (e) {
      return { state: "unavailable" as const, detail: e instanceof Error ? e.message.slice(0, 200) : "unreadable" };
    }
  };
  const withHealth = (job: Job) => {
    const health = jobs!.health(job);
    return { ...job, toolCommit: job.toolCommit ?? "unknown", toolCommitStatus: toolCommitStatus(job.toolCommit, commit), health, progress: jobProgress(job, health), dispatch: dispatchEvidence(job), reconciliation: reconView(job) };
  };
  // The live delivery outcome of a job's first-callback alert (src/job-progress.ts), from ORBIT's own notification store.
  const callbackAlertDelivery = (job: Job) => alertDelivery(job.callbackAlert, job.callbackAlert?.notificationId ? notify.get(job.callbackAlert.notificationId) : undefined, notify.status().impl.includes("discord"), (now ?? (() => new Date()))());
  const launchable = () => ({
    routines: [...routines.keys()],
    problem: !jobs ? "jobs are not enabled" : !control ? "no orbit-work GitHub credential is installed" : routines.size ? undefined : "no Routine is configured",
  });

  // The research lane: unconfigured unless main.ts selected it. Its status is part of the jobs port detail, and is never "live" on
  // configuration alone: only a valid report proves a research runner actually ran.
  const researchLane = (): ResearchLane => research?.lane ?? { state: "unconfigured", reason: "No research lane is configured on this ORBIT.", routines: new Map(), names: [] };
  const researchStatus = () => {
    const lane = researchLane();
    if (lane.state !== "configured") return `Research lane ${lane.state}.`;
    const reports = jobs ? jobs.all().filter((j) => j.kind === "research" && j.research?.report?.valid).length : 0;
    return `Research lane configured (${lane.names.join(", ")})${research?.tool ? "" : " but its runner tool is missing, so research launches are refused"}; ${reports ? `${reports} valid research report(s) received.` : "no research report received yet: not proven live."}`;
  };
  // The one launch path: the /jobs/launch route and a confirmed chat proposal both end here (ORBIT's own review launches use jobLauncher directly).
  const researchLaunch = { routines: researchLane().routines, tool: research?.tool, ...(researchLane().state === "configured" ? {} : { unavailable: `the research lane is ${researchLane().state}` }) };
  const launchJob = jobLauncher({ jobs, control, routines, notify, publicJobUrl, commit, research: researchLaunch });

  // The lane tools (src/research-tools.ts): discover both lanes, propose research, read and save results. Owner only, like job_launch.
  // A research report's vault save that needed a card: its outcome is written to the research job the moment the card settles.
  if (jobs && vaultEdits) watchResearchVault(jobs, vaultEdits);
  const laneTools = () => (jobs ? researchTools({ jobs, proposals, lane: researchLane, build: launchable, routineRepos: research?.routineRepos ?? new Map(), store: research?.store ?? researchStore(undefined), vault: vaultEdits, now, alertDelivery: callbackAlertDelivery }) : []);

  // Threads: the store, the rolling recent-context note, and the service that runs a turn against a thread.
  const recent = recentContext({ port: recentPort, threads, model, now, cardLines: (t) => svc.cardLines(t) });
  // `origin`: a proposal made in a turn is bound to that turn's conversation (server context, never model text) before its card is stored.
  // Photos are loaded per conversation scope: a chat thread's turn can only read that thread's attachments, the Assistant's only its own.
  const chatScope = (threadId: string) => `chat:${threadId}`;
  // Gmail labels (docs/email-labels.md): the owner's own labels, proposals for exact batches, and their confirmation. Every install.
  const emailLabels = integrations ? emailLabeler({ mail: integrations.email, proposals, now, namespace: labelNamespace ?? undefined }) : undefined;
  // Per-post diagnostics (src/post-details.ts, docs/email-results.md): tool calls, notes read and task-execution prompts reach a view
  // only for the admin role. Every route that serves a conversation view has already required the owner, so the view-level decision is
  // the install's role; the legacy /chat answer, which anyone may call, decides per request.
  const viewDiagnostics = diagnosticsAllowed(true, role);
  // Typed email results (src/email-results.ts): what the provider offers now, read at view time.
  const emailEnv = (): EmailEnv => ({ address: integrations?.email.accountAddress(), read: Boolean(integrations), draft: Boolean(integrations), markRead: Boolean(integrations?.markRead), ...(labelNamespace ? { marker: labelNamespace } : {}) });
  // Typed calendar results are bound to the calendars connected now (src/calendar-results.ts), never to an address.
  const calendarEnv = (): CalendarEnv => ({ calendars: integrations?.calendar.identities?.() ?? [], now: now ?? (() => new Date()) });
  const viewOpts = { diagnostics: viewDiagnostics, email: integrations ? emailEnv : undefined, calendar: integrations ? calendarEnv : undefined };
  const svc = threadService({ threads, model, proposals, jobs, admin: adminOps, sys: sysOps, workspace, workspaceAdmin, recent, emailSend: integrations?.send, now, toolDeadlineMs, abortGraceMs, origin: chatSessionId, photos: (tid, aid) => attachments.read(aid, chatScope(tid)), galleries: (tid, g) => display.galleries(chatSessionId(tid), g), recentPhotos: (tid, t) => recentPhotoNote(recentPhotoDeps(), chatSessionId(tid), t.messages), ...viewOpts });

  // The Assistant (docs/assistant.md): one server-owned rolling conversation in its own chunk store, run by the same turn code as
  // chat threads but with a bounded context and no compaction. It does not feed or read the chat threads' rolling note.
  const clock = now ?? (() => new Date());
  const assistant = assistantStore(assistantDir, { now, held: (card) => Boolean(proposals.peek(card.id)) && new Date(card.expiresAt) > clock() });
  // The rolling summary of the Assistant (docs/rolling-summaries.md): a new immutable version at each page roll (chunks archived), given
  // with every later model call of the conversation. It lives beside the chunks and never reads chat threads.
  const summaries = assistantSummaries(assistantDir ? join(assistantDir, "summaries") : undefined, { store: assistant, model, now, enabled: rollingSummaries, timeoutMs: rollingSummaryTimeoutMs });
  // The summary block of the turn in progress, built from the same plan the model input is built from, and recorded with it.
  let turnSummary: ReturnType<typeof summaries.block>;
  const planTurn = () => {
    const plan = assistant.plan(assistant.currentTurn());
    assistant.recordContext(plan, turnSummary?.use);
    return plan;
  };
  const asvc = threadService({
    ...viewOpts,
    threads: assistant,
    model,
    proposals,
    jobs,
    admin: adminOps,
    sys: sysOps,
    workspace,
    emailSend: integrations?.send,
    now,
    toolDeadlineMs,
    abortGraceMs,
    compact: false,
    beforeTurn: () => summaries.roll(),
    summaryNote: () => {
      turnSummary = summaries.block(assistant.plan(assistant.currentTurn()));
      return turnSummary?.text;
    },
    maxCardLines: ASSISTANT_CARD_LINES_MAX,
    origin: () => assistantSessionId(),
    context: { items: () => planItems(planTurn()), messages: () => planMessages(planTurn()) },
    photos: (_tid, aid) => attachments.read(aid, "assistant"),
    galleries: (_tid, g) => display.galleries(assistantSessionId(), g),
    recentPhotos: (_tid, t) => recentPhotoNote(recentPhotoDeps(), assistantSessionId(), t.messages),
  });
  // Unsent uploads past their time are removed at start (and before every new upload). Bound photos are never removed.
  try {
    attachments.cleanup();
  } catch {
    // reported by the next upload that fails
  }
  // The session registry (src/sessions.ts, docs/adr/0001-session-registry.md): a read-only view over the Assistant's chunk store,
  // the chat threads and the job store. Only the Assistant is offered its tools (prepare and allowAgent below).
  const jobsReader = jobs ? { all: () => jobs.all(), health: (j: Job) => jobs.health(j) } : undefined;
  const work = workArg ?? newWorkSessions(workFile(undefined), clock);
  const sessions = sessionRegistry({ adapters: [assistantAdapter(assistant), chatAdapter(threads), workAdapter(work, jobsReader)], jobs: jobsReader, work, now });
  // What photo discovery reads of the conversation stores (src/photo-access.ts): titles, archive state and user messages with photos.
  // Imported legacy photos (docs/photo-import-backfill.md) are resolved from the import ledger only, and only the Assistant's reach sees them.
  const photoSources: PhotoSources = { assistant: () => assistant.photoSource(), chat: (tid) => threads.photoSource(tid), imported: (aid) => photoImports.photo(aid) };
  // Where saved photo observations came from (src/photo-observations.ts): the conversation must still exist and hold the message.
  const observationSources: ObservationSources = {
    ...photoSources,
    message: (conversation, messageId) => (conversation === "assistant:assistant" ? assistant.messageState(messageId) : /^chat:/.test(conversation) ? threads.messageState(conversation.slice(5), messageId) : "gone"),
  };
  // Opt-in semantic photo search (docs/photo-semantic-search.md): only when configured. Discussion context is Rai's own next message.
  const semanticSources: SemanticSources = {
    ...observationSources,
    discussion: (conversation, messageId) => (conversation === "assistant:assistant" ? assistant.photoDiscussion(messageId) : /^chat:/.test(conversation) ? threads.photoDiscussion(conversation.slice(5), messageId) : undefined),
  };
  // Recent photos of one conversation (src/photo-recent.ts, docs/photo-recall.md "Recent photos in follow-ups"): read from that
  // conversation's own messages only, re-authorized under its policy at every turn and every photos_label call.
  const recentPhotoDeps = () => ({ attachments, sources: observationSources, store: photoObservations, zone: ZONE });
  const conversationMessages = (conversation: string) => (conversation === assistantSessionId() ? assistant.get(ASSISTANT_ID)?.messages : /^chat:/.test(conversation) ? threads.get(conversation.slice(5))?.messages : undefined) ?? [];
  const semantic = photoSemantic ? semanticSearch({ attachments, sources: semanticSources, store: photoObservations, embedder: photoSemantic.embedder, cacheDir: photoSemantic.cacheDir, zone: ZONE }) : undefined;
  // Galleries photos_show displayed (docs/photo-recall.md): resolved again at every view and every image fetch, under the policy of
  // the conversation that shows them.
  const display = photoDisplay({ attachments, sources: photoSources, zone: ZONE });
  // The page's photo gallery (docs/photo-gallery.md): read-only, under the Assistant's reach, built from the photo tools' own parts.
  const gallery = photoGallery({ attachments, sources: semanticSources, store: photoObservations, semantic, zone: ZONE, projects: (ref) => photoImports.linksOf(ref).map((l) => ({ project: l.project, name: idOf(l.project), evidence: l.evidence, at: l.at })) });
  // The service that owns a proposal's card: the Assistant's when its card is there, otherwise the chat threads'.
  const cardSvc = (proposalId: string) => (assistant.threadOfCard(proposalId) ? asvc : svc);

  // ---- Supervised tasks (docs/adr/0003-supervised-tasks.md). A task's session is a chat thread; its turns run through their own thread
  // service over the same thread store (so the thread's single-turn lock serializes them with Rai's own messages), with the task model,
  // and without the rolling recent-context note, so no other conversation's context reaches a task turn.
  const taskSvcFor = (m: ModelPort) => threadService({ threads, model: m, proposals, jobs, admin: adminOps, sys: sysOps, workspace, workspaceAdmin, emailSend: integrations?.send, now, toolDeadlineMs, abortGraceMs, origin: chatSessionId, photos: (tid, aid) => attachments.read(aid, chatScope(tid)), galleries: (tid, g) => display.galleries(chatSessionId(tid), g), ...viewOpts });
  const tsvc = taskSvcFor(taskModel ?? model);
  // Task-turn routing (Repair 4): one thread service per routed port, over the same thread store (same lock, same tools and cards).
  const taskRoutes = taskRouter(taskModel ?? model, taskModels);
  const routedSvc = new Map<string, ReturnType<typeof threadService>>();
  const svcForPort = (name?: string) => {
    if (!name || name === "default") return tsvc;
    let s = routedSvc.get(name);
    const p = taskRoutes.port(name);
    if (!s && p) routedSvc.set(name, (s = taskSvcFor(p)));
    if (!s) throw new TaskError(503, `No model port named ${name} is configured for task turns.`);
    return s;
  };
  // What a linked launch proposal became (the proposal store, then its card) and what the job store says of a job. Read only.
  const taskObservers: Observers = {
    proposal: (pid) => {
      if (proposals.peek(pid)) return { state: "awaiting-confirmation" };
      const card = assistant.card(pid) ?? threads.card(pid);
      if (!card) return { state: "unknown", detail: "no card records this proposal" };
      if (card.state === "confirmed") return { state: "confirmed", ...(card.outcome?.jobId ? { job: card.outcome.jobId } : {}), ...(card.outcome?.error ? { detail: card.outcome.error } : {}) };
      return { state: card.state === "open" ? "expired" : card.state, ...(card.outcome?.error ? { detail: card.outcome.error } : {}) };
    },
    job: (id) => {
      if (!jobs) return { found: false, why: "jobs are not enabled" };
      try {
        const j = jobs.get(id);
        return j ? { found: true, state: j.state, health: jobs.health(j), ...(j.work?.proposal ? { proposal: j.work.proposal } : {}) } : { found: false, why: "not in the job store (it keeps the newest 200)" };
      } catch {
        return { found: false, why: "the job store is unavailable" };
      }
    },
    links: (pid) => tasks.proposalLinks(pid).length,
  };
  const tasksVault = taskVaultSync({ tasks, port: taskVault, observers: taskObservers, now });
  const noteSync = taskNotes ? taskNoteSync({ tasks, port: taskNotes.port, statusLine: (id) => tasksVault.sync(id), since: taskNotes.since, now }) : undefined;
  if (noteSync) taskNotes?.onSync?.(noteSync);
  const supervisor = taskSupervisor({
    tasks,
    createThread: (title) => threads.create(title, { taskSession: true }).id,
    threadBusy: (tid) => threads.isBusy(tid),
    threadExists: (tid) => Boolean(threads.get(tid)),
    turn: (tid, text, prep, opts) => svcForPort(opts.port).turn(tid, text, prep, { ...(opts.signal ? { signal: opts.signal } : {}) }),
    ...(taskModels
      ? {
          route: (kind: Parameters<typeof taskRoutes.resolve>[0]) => {
            const r = taskRoutes.resolve(kind);
            return r.ok ? { ok: true as const, name: r.name, impl: r.impl, routed: r.routed, canUseTools: Boolean(r.port.step) } : r;
          },
        }
      : {}),
    prepare: async (isOwner, query, tid) => {
      const p = await prepare(isOwner, query, "chat", chatSessionId(tid), { taskSession: true });
      return { notes: p.notes, used: p.used, current: p.current, offered: p.offered };
    },
    allowChat: (isOwner) => allowAgent(isOwner, "chat"),
    decide: (action, isOwner) => {
      const dec = decide("tasks", action, isOwner);
      audit("tasks", action, dec);
      return dec;
    },
    observers: taskObservers,
    // Only an open job_launch proposal bound to the Assistant (made by its own job_launch call) can answer a task's job request.
    linkable: (pid) => {
      const p = proposals.peek(pid);
      // A launch the confirmation policy already started from the Assistant can be linked too: the same routine and brief checks apply.
      const started = p ? undefined : autoLaunched.get(pid);
      if (started) return { ok: true, proposal: started };
      if (!p) return { ok: false, why: "no open proposal has that id (it was never made, already used, or expired)" };
      if (p.kind !== "job_launch") return { ok: false, why: "that proposal is not a job launch" };
      if (p.origin !== assistantSessionId()) return { ok: false, why: "that proposal was not made in the Assistant" };
      // The lane is the proposal store's own (research_launch sets "research"), never the request's or the model's say-so.
      return { ok: true, proposal: { id: p.id, kind: "job_launch", lane: p.lane === "research" ? "research" : "build", routine: p.routine, brief: p.brief, origin: p.origin, createdAt: p.createdAt } };
    },
    vault: tasksVault,
    // Rai cancelled a task: its OPEN launch cards are withdrawn exactly as the card's own Cancel does (proposal store take + card
    // open -> cancelled), so nothing launches for a cancelled task. A card that is no longer open is left as it is.
    withdrawProposal: (pid) => {
      const p = proposals.peek(pid);
      if (!p) return { withdrawn: false, why: "the proposal is no longer open (already confirmed, cancelled or expired)" };
      const taken = proposals.take(pid);
      if (!taken) return { withdrawn: false, why: "the proposal was taken meanwhile" };
      const ok = cardSvc(pid).claim(pid, "cancelled");
      return ok ? { withdrawn: true, why: "withdrawn" } : { withdrawn: false, why: "its card was no longer open" };
    },
    modelName: () => (taskModel ?? model).status().impl,
    canUseTools: () => Boolean((taskModel ?? model).step),
    now: clock,
    maxConcurrent: taskTurnsMax,
    followUps: { enabled: taskFollowUps?.enabled === true, globalPerDay: taskFollowUps?.globalPerDay ?? AUTO_GLOBAL_PER_DAY_DEFAULT },
  });
  // Restart recovery: a task turn recorded as running when ORBIT stopped is marked interrupted (never re-run), and so is an automatic
  // follow-up whose turn it was.
  try {
    for (const id of tasks.recover()) console.log(JSON.stringify({ at: clock().toISOString(), event: "task_turn_interrupted_by_restart", task: id }));
  } catch (e) {
    console.log(JSON.stringify({ at: clock().toISOString(), event: "task_recover_failed", detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }
  // Repair 4: stored attention records are repaired once (acknowledged turn items resolved, stale request items resolved, history
  // pruned with a count). Idempotent; a failure changes nothing and every view applies the same rules read-only.
  try {
    const rep = tasks.repairAttention();
    if (rep.items) console.log(JSON.stringify({ at: clock().toISOString(), event: "task_attention_repaired", tasks: rep.tasks.length, items: rep.items }));
  } catch (e) {
    console.log(JSON.stringify({ at: clock().toISOString(), event: "task_attention_repair_failed", detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }
  // The follow-up scheduler: created after recovery, so it never sees a turn the stop cut off as running. Off unless switched on.
  const followUps = taskScheduler({ tasks, supervisor, enabled: taskFollowUps?.enabled === true, globalPerDay: taskFollowUps?.globalPerDay ?? AUTO_GLOBAL_PER_DAY_DEFAULT, now: clock });
  taskFollowUps?.onScheduler?.(followUps);
  const taskOfThread = (tid: string) => {
    try {
      const t = tasks.byThread(tid);
      return t ? supervisor.view(t, "summary") : undefined;
    } catch {
      return undefined;
    }
  };

  // Where a launch proposal was made (docs/adr/0002-work-sessions.md, "Origin"). Two server-side records, both written from the turn's own
  // context: the conversation that stores the proposal's card, and the origin bound on the proposal when that card was stored. Nothing
  // from the request body or the model is used. When both exist they must agree; when neither does, the origin is unknown.
  const originOf = (p: Proposal): Origin | { conflict: true } => {
    const tid = threads.threadOfCard(p.id);
    const fromCard = assistant.threadOfCard(p.id) ? assistantSessionId() : tid ? chatSessionId(tid) : undefined;
    if (fromCard && p.origin !== undefined && p.origin !== fromCard) return { conflict: true };
    const session = fromCard ?? p.origin;
    return session && isOriginId(session) ? { session, basis: "server-turn" } : { session: null, basis: "unknown", why: "no conversation stored this proposal (for example the legacy /chat route stores no card)" };
  };
  const linkView = (l: RunLink | undefined) => (l ? { workSession: l.workSession, attachment: l.attachment, ...(l.retryOf ? { retryOf: l.retryOf } : {}), origin: l.origin.session, launch: l.launch } : undefined);
  const safeLink = (proposalId: string) => {
    try {
      return linkView(work.linkOf(proposalId));
    } catch {
      return undefined;
    }
  };
  // Metadata repair from a reconciled link onto its card, only where the card is confirmed and no result was ever recorded on it.
  const repairCard = (l: RunLink) => {
    const store = assistant.threadOfCard(l.proposal) ? assistant : threads.threadOfCard(l.proposal) ? threads : undefined;
    const card = store?.card(l.proposal);
    if (!card || card.state !== "confirmed" || card.outcome) return;
    const st = l.launch.state;
    if (st === "launching") return;
    const result = l.launch.job
      ? { code: st === "launched" ? 202 : st === "ambiguous" ? 504 : 502, body: { id: l.launch.job, ...(l.launch.detail ? { error: l.launch.detail } : {}) } }
      : { code: 503, body: { error: l.launch.detail ?? "Not launched." } };
    cardSvc(l.proposal).settle(l.proposal, result);
  };
  // Reconciliation at start (nothing is in flight yet): links left `launching` or `ambiguous` by a crash or a failed write are compared
  // with the job store and their metadata repaired. Never launches, retries or approves anything; never changes a job.
  try {
    for (const l of work.reconcile(jobsReader)) {
      repairCard(l);
      console.log(JSON.stringify({ at: clock().toISOString(), event: "work_link_reconciled", proposal: l.proposal, workSession: l.workSession, state: l.launch.state, job: l.launch.job ?? null }));
    }
  } catch (e) {
    console.log(JSON.stringify({ at: clock().toISOString(), event: "work_reconcile_failed", detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }
  // Runner events that arrived after an owner reconciliation (while ORBIT was down, too) are logged and reported once. main.ts repeats this
  // on its tick. Never changes a job.
  if (jobs) for (const l of recon.observe(jobs)) console.log(JSON.stringify({ at: clock().toISOString(), event: "launch_reconciliation_late_runner", job: l.job, after: l.after, contradicts: l.contradicts }));
  const chunkView = (c: Chunk) => {
    // A chunk is one turn: one the supervisor wake started is a task run (src/post-details.ts taskProvenanceOf), and the page puts
    // the cards of its posts inside their Details disclosure.
    const task = taskProvenanceOf({ messages: c.messages });
    const messages = c.messages.map(({ calls, gallery, ...m }) => {
      const galleries = gallery?.length ? display.galleries(assistantSessionId(), safeGalleries(gallery)) : undefined;
      const env = integrations && m.role === "assistant" ? emailEnv() : undefined;
      // Typed results (a large one grouped by label) and the labels added by this reply's confirmed label cards (src/email-results.ts
      // emailViewOf): for everyone who sees the reply.
      const { email, labelsAdded } = env ? emailViewOf(calls, m.cards?.length ? c.cards.filter((x) => m.cards!.includes(x.id)) : [], env) : { email: [], labelsAdded: undefined };
      const calendar = integrations && m.role === "assistant" ? calendarResultsOf(calls, calendarEnv) : [];
      // The same results as A2UI surfaces (src/result-surfaces.ts, docs/a2ui.md): one description every interface can draw. The
      // page still draws `email`, `labelsAdded` and `calendar` with its own renderers, which also carry the actions.
      const surfaces = [...email.map((r) => emailSurface(r, { conversation: "assistant", message: m.id })), ...(labelsAdded ? [labelsAddedSurface(labelsAdded, m.id)] : []), ...calendar.map(calendarSurface)];
      const v = { ...m, ...(calls ? { calls: calls.map(({ output, ...x }) => ({ ...x, outputChars: output.length })) } : {}), ...(galleries?.length ? { galleries } : {}), ...(email.length ? { email } : {}), ...(labelsAdded ? { labelsAdded } : {}), ...(calendar.length ? { calendar } : {}), ...(surfaces.length ? { surfaces } : {}), ...(task ? { task } : {}) };
      return viewDiagnostics ? v : withoutDiagnostics(v);
    });
    // Each card carries its A2UI surface, as a session's cards do (src/thread-service.ts `view`), so a client that draws cards from
    // A2UI (the app, docs/app-access.md) shows the Assistant's cards the same way. Built from the stored card and its live record only.
    const cards = c.cards.map((card) => {
      const live = asvc.liveOf(card);
      return { ...card, live, a2ui: cardSurface(card, live) };
    });
    // Privileged execution cards are for the admin role only (src/post-details.ts withoutPrivilegedCards).
    const allowed = viewDiagnostics ? { cards, messages } : withoutPrivilegedCards(cards, messages);
    // Settled Gmail label-change cards (src/post-details.ts placeSettledCards): in Details for the admin role, else removed.
    const shown = placeSettledCards(allowed.cards, allowed.messages, viewDiagnostics);
    return {
      seq: c.seq,
      id: c.id,
      createdAt: c.createdAt,
      state: c.state,
      // The context report is a diagnostic: only for the admin role (src/post-details.ts).
      ...(c.context && viewDiagnostics ? { context: c.context } : {}),
      messages: shown.messages,
      cards: shown.cards,
    };
  };
  const assistantView = () => {
    asvc.reconcile(ASSISTANT_ID);
    const plan = assistant.plan();
    return {
      session: assistant.session(),
      title: "Assistant",
      persisted: assistant.persisted,
      problems: assistant.problems(),
      busy: assistant.isBusy(ASSISTANT_ID),
      // Never lower than any revision served before, by this process or an earlier one: the page uses it to ignore stale answers
      // (src/assistant-store.ts, "revisions that survive a restart"). `epoch` is the part that is raised at every start.
      rev: assistant.rev(),
      epoch: assistant.epoch(),
      archivedChunks: assistant.archivedCount(),
      chunks: assistant.active().map(chunkView),
      // What the model would be sent as history with the next message (the new message itself comes on top).
      next: { included: plan.included, omitted: plan.omitted, historyChars: plan.historyChars },
      // The rolling summary: version, coverage, method, gaps and any deferral (docs/rolling-summaries.md, "Diagnostics"). Owner only.
      summary: summaries.view(),
      budgets: { unit: "characters", activeChars: ASSISTANT_ACTIVE_BUDGET_CHARS, chunkMaxChars: ASSISTANT_CHUNK_MAX_CHARS, contextChars: ASSISTANT_CONTEXT_BUDGET_CHARS, notesMaxChars: ASSISTANT_NOTES_MAX_CHARS },
    };
  };

  // ---- Carrying out a confirmed proposal. The owner's click (POST /chat/proposals/:id/confirm) and the confirmation policy
  // (settleAuto, docs/confirmations.md) both end in the same code, so an automatic run checks, records and reports exactly what a
  // click does. `spent`: the proposal was taken (single use); false means nothing ran and it is still open.
  type Settled = { code: number; body: unknown };
  const GONE = { error: "No open proposal with that id. It was already confirmed, cancelled or expired." };
  const USED = { error: "This proposal was already used. Nothing was done again." };
  // A launch (docs/adr/0002-work-sessions.md). Everything that can refuse it without spending the proposal runs first: the origin check,
  // the work-session store, and an optional attachment to an existing work session (owner's request body only; never the model). Then
  // take() and the card's compare-and-set make it single use, the link is written (`launching`) before any external step, the job is
  // registered carrying the link in the same write, and the launcher's result is recorded on both.
  const runLaunch = async (open: Proposal & { kind: "job_launch" }, attach: unknown, auto?: { why: string }): Promise<Settled & { spent: boolean }> => {
    if (!jobs) return { code: 503, body: { error: "Jobs are not enabled." }, spent: false };
    const origin = originOf(open);
    if ("conflict" in origin) return { code: 409, body: { error: "This proposal's recorded conversation does not match the conversation that stores its card. Nothing was done." }, spent: false };
    let plan;
    try {
      work.check();
      plan = work.plan(attach, origin, jobsReader, (j) => recon.view(j));
    } catch (e) {
      if (e instanceof WorkError) return { code: e.code, body: { error: e.message }, spent: false };
      throw e;
    }
    const taken = proposals.take(open.id);
    if (!taken || taken.kind !== "job_launch") {
      const known = cardSvc(open.id).missing(open.id);
      return known ? { code: known.code, body: { ...(known.body as object), ...(safeLink(open.id) ? { work: safeLink(open.id) } : {}) }, spent: false } : { code: 404, body: GONE, spent: false };
    }
    if (!cardSvc(taken.id).claim(taken.id, "confirmed", auto)) return { code: 409, body: USED, spent: true };
    if (hasLegacyContext((taken as { context?: unknown }).context)) {
      const refused = { code: 409, body: { error: LEGACY_CONTEXT_ERROR, context: { refused: true, reason: "unsupported" } } };
      cardSvc(taken.id).settle(taken.id, refused);
      return { ...refused, spent: true };
    }
    let link: RunLink;
    try {
      link = work.begin(taken.id, origin, plan);
    } catch (e) {
      const refused = { code: 503, body: { error: `Not launched: the work-session record could not be written (${e instanceof WorkError ? e.message : "write failed"}). Nothing was sent to a runner.` } };
      cardSvc(taken.id).settle(taken.id, refused);
      return { ...refused, spent: true };
    }
    let result: Settled;
    try {
      // The proposal's lane is enforced by the launcher: a build card never launches on a research routine, or the reverse.
      result = await launchJob(taken.routine, taken.brief, undefined, { proposal: taken.id, workSession: link.workSession, origin: origin.session }, taken.lane === "research" ? "research" : "build");
    } catch (e) {
      // The launcher threw: whether a job was registered or fired is not known here. The job store is read (never retried) and
      // the link says what it shows: no job means nothing was sent; a job without a fire result is ambiguous.
      let after: RunLink | undefined;
      try {
        work.reconcile(jobsReader, taken.id);
        after = work.linkOf(taken.id);
      } catch {
        after = undefined;
      }
      result = { code: 500, body: { error: `The launch did not complete normally (${e instanceof Error ? e.message.slice(0, 200) : "error"}). It was not retried.`, ...(after?.launch.job ? { job: { id: after.launch.job } } : {}), outcome: after?.launch.state ?? "unknown" } };
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: { ...(result.body as object), work: linkView(after) ?? { workSession: link.workSession, launch: { state: "unknown" } } }, spent: true };
    }
    let recorded: RunLink | undefined;
    try {
      recorded = work.settle(taken.id, result);
    } catch {
      // The link stays `launching`; the job carries its link, so the next start reconciles it from the job store.
      recorded = undefined;
    }
    cardSvc(taken.id).settle(taken.id, result);
    return { code: result.code, body: { ...(result.body as object), work: linkView(recorded) ?? { ...linkView(link), note: "The launch result could not be written to the work-session record; it is reconciled from the job store at the next start." } }, spent: true };
  };

  // Launches the confirmation policy started from the Assistant, kept so a task's job request can still be linked to one after it
  // ran (taskSupervisor.linkable below): what the proposal store held for it, copied at the moment it was taken. In memory, newest 50.
  const autoLaunched = new Map<string, LinkableProposal>();
  // The confirmation policy's run of a proposal a tool call just made (src/auto-run.ts). The turn is the owner's own (tools are only
  // offered to the owner, and the wrapper is only installed for him), and every gate the click route applies is applied again here:
  // the proposals port, the kind's own port, the admin install for admin kinds, the conversation binding, single use (take plus the
  // card's compare-and-set), and the service's own re-validation of the held action against the digest. The card is stored first, so
  // what ran is on record in the conversation it was asked in, marked as decided by the policy with the reason.
  const settleAuto: AutoSettle = async (p, turn, why) => {
    const inAssistant = turn.conversation === assistantSessionId();
    const threadId = inAssistant ? ASSISTANT_ID : /^chat:[0-9a-f-]+$/.test(turn.conversation) ? turn.conversation.slice(5) : undefined;
    if (!threadId) return { ran: false, why: "this conversation cannot hold a card" };
    const port = p.kind === "vault_edit" ? "vault" : p.kind === "email_labels" || p.kind === "email_mark_read" ? "integrations" : proposalPort(p.kind);
    for (const gate of [decide("proposals", "confirm", true), decide(port, "confirm", true)]) if (!gate.allow) return { ran: false, why: gate.reason };
    const service = inAssistant ? asvc : svc;
    if (!service.adopt(threadId, turn.replyMessage, p)) return { ran: false, why: "its card could not be stored in this conversation" };
    const auto = { why };
    const note = (action: string) => audit(port, `auto-confirm:${action}`, { allow: true, reason: `confirmation policy ran proposal ${p.id} without a click (${why})` });
    const finish = (r: Settled) => (service.settle(p.id, r), { ran: true as const, code: r.code, body: r.body });
    const taken = () => {
      const t = proposals.take(p.id);
      return t && t.kind === p.kind && service.claim(p.id, "confirmed", auto) ? t : undefined;
    };
    const lost = { ran: false as const, why: "the proposal was used or withdrawn meanwhile" };
    if (p.kind === "job_launch") {
      const held: LinkableProposal = { id: p.id, kind: "job_launch", lane: p.lane === "research" ? "research" : "build", routine: p.routine, brief: p.brief, origin: turn.conversation, createdAt: p.createdAt, auto: true };
      note(p.lane === "research" ? "research_launch" : "job_launch");
      const r = await runLaunch(p, undefined, auto);
      if (!r.spent) return { ran: false, why: String((r.body as { error?: unknown }).error ?? "the launch could not be started") };
      if (inAssistant) {
        autoLaunched.set(p.id, held);
        while (autoLaunched.size > 50) autoLaunched.delete(autoLaunched.keys().next().value!);
      }
      return { ran: true, code: r.code, body: r.body };
    }
    if (p.kind === "job_steer") {
      if (!jobs) return { ran: false, why: "jobs are not enabled" };
      const t = taken();
      if (!t || t.kind !== "job_steer") return lost;
      note("job_steer");
      const steer = jobs.steer(t.job, t.text, { source: "proposal", proposal: t.id });
      return finish(steer ? { code: 201, body: { steered: t.job, steer } } : { code: 404, body: { error: "That job no longer exists." } });
    }
    if (p.kind === "vault_edit") {
      if (!vaultEdits) return { ran: false, why: "vault writes are not enabled" };
      const t = taken();
      if (!t || t.kind !== "vault_edit") return lost;
      note(`vault_edit:${t.action}`);
      return finish(await vaultEdits.confirm(t));
    }
    if (p.kind === "email_labels") {
      if (!emailLabels) return { ran: false, why: "email is not enabled" };
      const t = taken();
      if (!t || t.kind !== "email_labels") return lost;
      note(`email_labels:${t.action}`);
      return finish(await emailLabels.confirm(t));
    }
    if (p.kind === "email_mark_read") {
      if (!integrations?.markRead) return { ran: false, why: "email is not enabled" };
      const t = taken();
      if (!t || t.kind !== "email_mark_read") return lost;
      note("email_mark_read");
      // The marker checks that the mailbox owner who was asked is the one deciding: the configured owner, whose turn this is.
      return finish(await integrations.markRead.confirm(t, owner));
    }
    return { ran: false, why: "this kind of action always asks first" };
  };

  const isOwnerOf = async (req: IncomingMessage) => Boolean(owner) && (await identify(req)) === owner;
  const audit = (port: string, action: string, decision: { allow: boolean; reason: string }) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), port, action, ...decision }));

  // What a reply is given besides the conversation: memory excerpts and the device summary (owner only), the limits to
  // disclose, and the tools offered. Shared by the legacy /chat route, the thread routes and the Assistant. `scope` says which:
  // session discovery is offered only in the Assistant (policy decision, docs/adr/0001-session-registry.md).
  // `conversation`: the session id of the conversation the turn runs in (chat:<uuid> or assistant:assistant), from the route, never
  // from model text. The photo tools are offered only with one, and only reach what src/photo-access.ts photoPolicy allows it.
  const baseMemory = memory;
  // `taskSession`: the turn runs in a task's session (supervised or interactive). Memory then goes through the task-scoped policy
  // (src/task-context.ts): the rolling recent-context note is never an automatic excerpt, a search hit or a readable note, and the vault
  // write tools refuse it as a target. Nothing else about the turn's tools or vault access changes.
  const prepare = async (isOwner: boolean, query: string, scope: "chat" | "assistant" = "chat", conversation?: string, o: { taskSession?: boolean } = {}) => {
    const memory = o.taskSession ? taskMemory(baseMemory) : baseMemory;
    let notes: string | undefined;
    let used: string[] = [];
    const memoryDecision = decide("memory", "search", isOwner);
    if (memoryDecision.allow) {
      audit("memory", "search", memoryDecision);
      try {
        const hits = memory.search(query).value;
        used = hits.map((h) => h.path);
        notes = hits.map((h) => `### ${h.path}\n${memory.read(h.path).value.slice(0, MAX_NOTE_CHARS)}`).join("\n\n") || undefined;
      } catch {
        // memory.status() reports the failure; the reply goes ahead without notes.
      }
    }
    // Place the work (the vault's AGENTS.md section 8): what this week and this cycle hold, so the reply can say what a request serves.
    // Owner turns only, and never a task's own session (its context is scoped to the task).
    if (isOwner && results && !o.taskSession) {
      let all: ReadonlyMap<string, string> | undefined;
      try {
        all = baseMemory.notes?.().value;
      } catch {
        // memory.status() reports the failure; the turn goes ahead without the block.
      }
      const place = results.placeNote(all);
      if (place) notes = notes ? `${place}\n\n${notes}` : place;
    }
    if (isOwner) {
      const devices = `### Devices right now (from Tailscale)\n${nodes.summary()}`;
      notes = notes ? `${devices}\n\n${notes}` : devices;
    }
    // The current date and time on the owner's clock, first, for everyone: without it the model guesses what "today" is.
    notes = notes ? `${nowNote(clock())}\n\n${notes}` : nowNote(clock());
    const current = limits(isOwner);
    const offered = isOwner && model.step
      ? [...refuseLegacyContext(withDuplicateWarning([...withLaneGuard(chatTools({ memory, toolbox: tools, ops, admin: adminOps, sys: sysOps, vault: vaultEdits, config: configView ? () => configView(statuses()) : undefined, jobs, notify, proposals, launchable }), () => researchLane().names, () => [...routines.keys()]), ...textReaderTools({ memory, jobs }), ...laneTools(), ...(results?.tools ?? []), ...(noteSync?.tools ?? [])], proposals, (brief) => (jobs ? findDuplicates(brief, jobs.all(), (j) => jobs.health(j)) : []))), ...(prInspect ?? []), ...(hostInventory ?? []), ...(workspace?.tools ?? []), ...(workspaceAdmin?.tools ?? []), ...(integrations ? [...calendarTools(integrations.calendar, { now: clock, zone: ZONE }), ...emailTools(integrations.email, { zone: ZONE }), ...(emailLabels ? [...organizeTools(integrations.email), ...emailLabels.tools] : []), ...(integrations.markRead?.tools(owner) ?? []), ...(integrations.send?.enabled() ? integrations.send.tools : [])] : []), ...(scope === "assistant" ? sessionTools(sessions, { caller: assistantSessionId(), isOwner }) : []), ...(conversation ? [...photoTools({ attachments, sources: photoSources, caller: conversation, isOwner, now: clock, zone: ZONE, labels: (ref, sha256) => photoFacts(recentPhotoDeps(), conversation, ref, sha256).labels }), ...observationTools({ store: photoObservations, attachments, sources: observationSources, caller: conversation, isOwner, now: clock, zone: ZONE, onChange: semantic ? (ref) => semantic.invalidate(ref) : undefined, recent: () => recentPhotoRefs(conversationMessages(conversation)) }), ...(semantic ? [photoSearchTool({ semantic, attachments, caller: conversation, isOwner, zone: ZONE })] : [])] : [])]
      : [];
    if (o.taskSession) offered.splice(0, offered.length, ...taskScopedTools(offered));
    // A standard install is never offered the admin tools (jobs, server operations, workspace, PR inspection, config view); allowAgent
    // refuses them again if a call names one anyway.
    if (role !== "admin" && offered.some((t) => adminPortOfTool(t.name))) {
      offered.splice(0, offered.length, ...offered.filter((t) => !adminPortOfTool(t.name)));
      current.push("jobs, job steering, server operations, workspace tools, pull-request inspection and the config view are not available on this install (a standard install); do not offer, propose or claim any of them");
    }
    // Build routing (docs/build-routing.md): job_launch says which repository each routine changes and refuses platform paths on an
    // instance routine. Inside the confirmation policy's wrapper, so a refused launch never becomes a proposal.
    if (buildRouting && offered.length) offered.splice(0, offered.length, ...withBuildRouting(offered, () => routineInfo([...routines.keys()], research?.routineRepos ?? new Map(), buildRouting)));
    // The confirmation policy (docs/confirmations.md): the owner's own tools may run a proposal straight away instead of leaving a card.
    if (confirmations && isOwner && offered.length) offered.splice(0, offered.length, ...withAutoRun(offered, { proposals, policy: confirmations, settle: settleAuto }));
    if (!offered.length) {
      current.push(
        !isOwner
          ? "chat tools are refused: this request is not from the owner, so you cannot call any tools or take any action"
          : "chat tools are unavailable: the connected model cannot call tools, so you cannot take any action; do not claim to have launched, steered or sent anything",
      );
    }
    // The session activity digest (src/session-digest.ts, ADR 0001 "Activity digest"): Assistant scope and owner only, checked
    // through the sessions policy port before the registry is touched. Kept apart from `notes` so the notes cap never cuts it and
    // it is never stored: it is built again for every turn and is not part of any chunk, memory or transcript.
    let digest: string | undefined;
    // Task attention put in front of this Assistant turn (Repair 4): marked delivered only when the turn completes (see the route).
    let taskDelivery: { task: string; ids: string[] }[] = [];
    if (scope === "assistant") {
      const d = decide("sessions", "digest", isOwner);
      if (d.allow) {
        audit("sessions", "digest", d);
        digest = sessionDigest(sessions, { isOwner });
      }
      // Supervised tasks: the supervisor's tools and the open tasks that need attention, Assistant scope and owner only (tasks port).
      const td = decide("tasks", "supervise", isOwner);
      if (td.allow) {
        audit("tasks", "supervise", td);
        if (offered.length) offered.push(...supervisor.assistantTools(isOwner));
        const act = supervisor.activity();
        taskDelivery = act.shown;
        if (act.block) digest = [digest, act.block].filter(Boolean).join("\n\n");
      }
    }
    return { notes, used, current, offered, digest, taskDelivery };
  };
  const allowAgent = (isOwner: boolean, scope: "chat" | "assistant" = "chat") => (tool: string) => {
    const decision = decide("agent", tool, isOwner);
    audit("agent", tool, decision);
    if (!decision.allow) return decision.reason;
    // Supervised tasks: the supervisor's tools are owner only (tasks port) and only inside the Assistant; a task's own tools are only
    // offered inside that task's turns, which use their own policy hook (src/task-supervisor.ts), so they are refused here.
    if (isTaskToolName(tool)) {
      if (!(TASK_ASSISTANT_TOOL_NAMES as readonly string[]).includes(tool)) return `${tool} is refused: it is only offered inside a task's own turn`;
      const second = decide("tasks", tool, isOwner);
      audit("tasks", tool, second);
      if (!second.allow) return second.reason;
      return scope === "assistant" ? undefined : `${tool} is refused: task supervision is only offered in the Assistant`;
    }
    // Session discovery and reading (sessions_list, session_inspect, session_read): owner only (its own policy port) and only inside
    // the Assistant, even if a chat turn names the tool.
    if ((SESSION_TOOL_NAMES as readonly string[]).includes(tool)) {
      const second = decide("sessions", tool, isOwner);
      audit("sessions", tool, second);
      if (!second.allow) return second.reason;
      return scope === "assistant" ? undefined : `${tool} is refused: session discovery is only offered in the Assistant`;
    }
    // Photo discovery and inspection: owner only through the attachments port; reaching another conversation is session reading, so
    // the Assistant also needs the sessions port. A chat thread's tools reach only its own photos (src/photo-access.ts photoPolicy).
    if ((PHOTO_TOOL_NAMES as readonly string[]).includes(tool)) {
      const second = decide("attachments", tool, isOwner);
      audit("attachments", tool, second);
      if (!second.allow) return second.reason;
      if (scope === "assistant") {
        const third = decide("sessions", tool, isOwner);
        audit("sessions", tool, third);
        if (!third.allow) return third.reason;
      }
      return undefined;
    }
    // Vault writes, the config view and pull-request inspection have their own policy port entries, so the owner-only rule is stated for each.
    const port = tool.startsWith("vault_") ? "vault" : tool === "orbit_config_view" ? "config" : (PR_INSPECT_TOOL_NAMES as readonly string[]).includes(tool) ? "pulls" : (WORKSPACE_TOOL_NAMES as readonly string[]).includes(tool) || (WORKSPACE_ADMIN_TOOL_NAMES as readonly string[]).includes(tool) ? "workspace" : undefined;
    if (port) {
      const second = decide(port, tool, isOwner);
      audit(port, tool, second);
      return second.allow ? undefined : second.reason;
    }
    return undefined;
  };

  // ---- The opt-in supervisor wake (src/task-wake.ts; Repair 4). Off unless the operator switched it on AND Rai opted in. One wake runs
  // one bounded Assistant turn as Rai's supervisor would: the same context (task-activity block, session digest), but only read-only
  // tools, the supervisor's answering tools and the launch PROPOSAL tools (a card still waits for Rai's Confirm), at most WAKE_MAX_ROUNDS
  // rounds, no paid fallback, its prompt stored and shown as "ORBIT supervisor wake", never as Rai. Attention it was shown is delivered
  // only if the turn completes.
  const WAKE_TOOL_NAMES: readonly string[] = ["task_respond", "task_attention_ack", "task_steer", "task_update", "job_launch", "research_launch"];
  const wakeTurn: WakeTurn = async (text) => {
    if (assistant.isBusy(ASSISTANT_ID)) return { notStarted: "the Assistant had a reply in progress" };
    const prep = await prepare(true, text, "assistant", assistantSessionId());
    if (assistant.isBusy(ASSISTANT_ID)) return { notStarted: "the Assistant had a reply in progress" };
    const tools = prep.offered.filter((t) => (t.readOnly === true && !(isTaskToolName(t.name) && !(TASK_ASSISTANT_TOOL_NAMES as readonly string[]).includes(t.name))) || WAKE_TOOL_NAMES.includes(t.name));
    const names = new Set(tools.map((t) => t.name));
    const withheld = prep.offered.filter((t) => !names.has(t.name)).map((t) => t.name);
    const base = allowAgent(true, "assistant");
    const allow = (tool: string) => (names.has(tool) ? base(tool) : `${tool} is refused: it is not offered in a supervisor wake turn`);
    const limits = [...prep.current, `supervisor wake turn (ORBIT started it, not Rai): at most ${WAKE_MAX_ROUNDS} tool rounds; no paid fallback; only read-only tools, the task answering tools and launch proposals are offered${withheld.length ? ` (withheld: ${withheld.slice(0, 30).join(", ")})` : ""}; you cannot approve, confirm or complete anything`];
    let out: Awaited<ReturnType<typeof asvc.turn>>;
    try {
      out = await asvc.turn(ASSISTANT_ID, text, { notes: [boundNotes(prep.notes), prep.digest].filter(Boolean).join("\n\n") || undefined, memory: prep.used, limits, tools, allow, isOwner: true, maxRounds: WAKE_MAX_ROUNDS, fallback: false, author: "orbit-wake" });
    } catch (e) {
      if (e instanceof ThreadError && e.code === 409) return { notStarted: "the Assistant had a reply in progress" };
      supervisor.undelivered(prep.taskDelivery, e instanceof Error ? e.message : "the wake turn failed");
      return { error: e instanceof Error ? e.message : "the wake turn failed" };
    }
    if (out.error) supervisor.undelivered(prep.taskDelivery, out.error);
    else supervisor.delivered(prep.taskDelivery);
    void summaries.roll().catch(() => undefined);
    const reply = [...(assistant.active().at(-1)?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    return { ...(out.error ? { error: out.error } : {}), ...(reply?.text ? { reply: reply.text } : {}) };
  };
  const wake = supervisorWake({ tasks, backend: supervisorWakeArg?.backend ?? wakeFile(undefined), enabled: supervisorWakeArg?.enabled === true, assistantBusy: () => assistant.isBusy(ASSISTANT_ID), turn: wakeTurn, now: clock, ...(supervisorWakeArg?.minIntervalMs !== undefined ? { minIntervalMs: supervisorWakeArg.minIntervalMs } : {}) });
  try {
    for (const n of wake.recover()) console.log(JSON.stringify({ at: clock().toISOString(), event: "supervisor_wake_interrupted_by_restart", wake: n }));
  } catch (e) {
    console.log(JSON.stringify({ at: clock().toISOString(), event: "supervisor_wake_recover_failed", detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }
  supervisorWakeArg?.onWake?.(wake);

  // One owner turn from a chat channel (Discord): the Assistant route's turn without a browser request id. Photos arrive as JPEG
  // bytes the channel already fetched; each is checked and stored exactly like a page upload (normalizeJpeg, the attachment
  // store, at most MAX_ATTACHMENTS_PER_MESSAGE) and bound to this message, and released again if the turn never stored it. The
  // channel has already proven the sender is the owner (its own configured account); a reply already running is reported as
  // busy, never queued.
  const hasRefsIn = (msgs: { attachments?: AttachmentRef[] }[], refs: AttachmentRef[]) => msgs.some((m) => m.attachments?.some((a) => a.id === refs[0]?.id));
  // ---- decideProposal: the one place a Confirm or Cancel is carried out. The page's POST /chat/proposals/:id/(confirm|cancel), the
  // AG-UI endpoint's `resume` and a channel's buttons (Discord, docs/discord.md) all call it. `gate` is the caller's owner check for
  // a policy port; `who` is the login of the person deciding, as the caller established it (the request's identity on the web, the
  // configured owner for a channel that verified its owner itself); SENT means the caller's helper already answered the request.
  const SENT = "sent" as const;
  type Gate = (port: string, action: string) => Promise<Settled | typeof SENT | undefined>;
  // Whatever a decision did, the other surfaces that show this card are told to look again (a chat channel rewrites its message
  // from the server's record: src/discord.ts cardChanged). Telling them never changes the decision or its answer.
  const decideProposal = async (pid: string, confirming: boolean, getInput: () => Promise<Record<string, unknown> | undefined>, gate: Gate, who: () => Promise<string | undefined>): Promise<Settled | typeof SENT> => {
    try {
      return await decideProposalOnce(pid, confirming, getInput, gate, who);
    } finally {
      try {
        channels?.cardChanged?.(pid);
      } catch {
        // A channel that cannot be told is brought up to date by the next press there.
      }
    }
  };
  const decideProposalOnce = async (pid: string, confirming: boolean, getInput: () => Promise<Record<string, unknown> | undefined>, gate: Gate, who: () => Promise<string | undefined>): Promise<Settled | typeof SENT> => {
    {
      const no = await gate("proposals", confirming ? "confirm" : "cancel");
      if (no) return no;
    }
    const gone = { error: "No open proposal with that id. It was already confirmed, cancelled or expired." };
    const open = proposals.peek(pid);
    // Approving a job launch or steer, a server operation or a workspace operation is a privileged action: it also needs that
    // admin port (owner AND admin install). The decision comes from the stored proposal's kind, never from the request.
    if (open && isAdminProposalKind(open.kind)) {
      const no = await gate(proposalPort(open.kind), confirming ? "confirm" : "cancel");
      if (no) return no;
    }
    if (!open) {
      // A proposal shown in a thread keeps its card: it says what became of it instead of a bare 404.
      const known = cardSvc(pid).missing(pid);
      // A repeated confirmation is answered from the records (and the work link, if one was recorded): nothing runs again.
      const run = known ? safeLink(pid) : undefined;
      if (known) return { code: known.code, body: run ? { ...(known.body as object), work: run } : known.body };
    }
    // Single use has two guards that must agree: the proposal store's take() and the thread card's open -> confirmed/cancelled
    // compare-and-set. Both are synchronous, so of any number of concurrent requests exactly one gets past them.
    const claimed = (id: string, to: "confirmed" | "cancelled"): boolean => cardSvc(id).claim(id, to);
    const alreadyUsed = (): Settled => ({ code: 409, body: USED });
    if (open?.kind === "ops_admin" && confirming) {
      // A server operation is confirmed against the digest of the exact action and settings shown on the card. A missing or
      // different digest changes nothing and leaves the proposal open.
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was done." } };
      if (!adminOps) return { code: 503, body: { error: "Server operations are not enabled." } };
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "ops_admin") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("ops", `confirm:${taken.action}`, { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(0, 12)})` });
      const result = await adminOps.confirm(taken);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "ops_sys" && confirming) {
      // Tier 3 is confirmed the same way, against the digest of the exact action and target on the card, separately for every
      // action. The helper checks the digest again, and the expiry, at the privileged boundary.
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was done." } };
      if (!sysOps) return { code: 503, body: { error: "Tier 3 server operations are not enabled." } };
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "ops_sys") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("ops", `confirm:${taken.action}`, { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(0, 12)})` });
      const result = await sysOps.confirm(taken);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "vault_edit" && confirming) {
      // A protected vault edit is confirmed against the digest of the exact edit and the reasons shown, then validated again
      // (path rules, secret check, preconditions, policy) by the same pipeline a direct write uses. Owner only, via the policy port.
      {
        const no = await gate("vault", "confirm");
        if (no) return no;
      }
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was done." } };
      if (!vaultEdits) return { code: 503, body: { error: "Vault writes are not enabled." } };
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "vault_edit") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("vault", `confirm:${taken.action}`, { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(0, 12)})` });
      const result = await vaultEdits.confirm(taken);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "email_send" && confirming) {
      // One email (docs/email-sending.md). Owner only, confirmed against the digest of the exact message shown on the card (sender, every
      // recipient, subject, body, reply context), bound to this instance, the owner login and the connected account. The card must belong
      // to the conversation the proposal was made in. Single use (take + card compare-and-set); the sender then checks everything again,
      // records the attempt before any byte leaves, and reports the provider's answer as it is (never retried).
      {
        const no = await gate("integrations", "send");
        if (no) return no;
      }
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was sent." } };
      if (!integrations?.send) return { code: 503, body: { error: "Email sending is not enabled." } };
      if ("conflict" in originOf(open)) return { code: 409, body: { error: "This proposal's recorded conversation does not match the conversation that stores its card. Nothing was sent." } };
      const requester = await who();
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "email_send") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("integrations", "confirm:email_send", { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(7, 19)})` });
      const result = await integrations.send.confirm(taken, requester);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "email_mark_read" && confirming) {
      // Mark exact Gmail messages as read (docs/email-mark-read.md). The mailbox owner only, through the owner-only `integrations` port
      // (not an admin port: Nova's owner confirms for Nova's own mailbox). Bound to the digest on the card; a wrong or missing digest
      // changes nothing and leaves it open. The card must belong to the conversation the proposal was made in. Single use (take + card
      // compare-and-set). The marker then checks the confirming login, the instance, the connected account and the mailbox again.
      {
        const no = await gate("integrations", "confirm");
        if (no) return no;
      }
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was changed." } };
      if (!integrations?.markRead) return { code: 503, body: { error: "Email is not enabled." } };
      if ("conflict" in originOf(open)) return { code: 409, body: { error: "This proposal's recorded conversation does not match the conversation that stores its card. Nothing was changed." } };
      const confirmer = await who();
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "email_mark_read") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("integrations", "confirm:email_mark_read", { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(7, 19)})` });
      const result = await integrations.markRead.confirm(taken, confirmer);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "email_labels" && confirming) {
      // A Gmail label change (docs/email-labels.md). The mailbox owner only, through the owner-only `integrations` port (not an admin
      // port: a standard install's owner confirms changes to their own connected mailbox). Bound to the digest of the exact change on
      // the card (account, mailbox, message UIDs, label ids, operation); a wrong or missing digest changes nothing and leaves it open.
      // The card must belong to the conversation the proposal was made in. Single use (take + card compare-and-set). The labeler then
      // re-checks the held change against the digest, and the email service re-checks the connected account, the labels and the
      // mailbox before writing, and reads every message back.
      {
        const no = await gate("integrations", "confirm");
        if (no) return no;
      }
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was changed." } };
      if (!emailLabels) return { code: 503, body: { error: "Email is not enabled." } };
      if ("conflict" in originOf(open)) return { code: 409, body: { error: "This proposal's recorded conversation does not match the conversation that stores its card. Nothing was changed." } };
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "email_labels") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("integrations", `confirm:email_labels:${taken.action}`, { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(0, 12)})` });
      const result = await emailLabels.confirm(taken);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "workspace_op" && confirming) {
      // A workspace write, patch or command (docs/workspace-tools.md, "Confirmation"). Owner only through its own policy port, bound to
      // the digest of the exact canonical operation shown on the card; a wrong or missing digest changes nothing and leaves it open.
      // The card must belong to the conversation the proposal was made in. Single use (take + card compare-and-set); the backend then
      // re-checks the workspace identity, preconditions, snapshot and sandbox policy before anything runs.
      {
        const no = await gate("workspace", "confirm");
        if (no) return no;
      }
      const input = await getInput();
      if (!input) return SENT;
      if (input.digest !== open.digest) return { code: 409, body: { error: "The confirmation does not match this proposal's digest. Nothing was done." } };
      // ws_* are the named activation operations (setup, validate, enable, disable, revoke): they exist before the tools are on.
      const adminOp = Boolean(workspaceAdmin?.owns(open.action));
      if (adminOp ? !workspaceAdmin : !workspace?.enabled) return { code: 503, body: { error: "Workspace tools are not enabled." } };
      if ("conflict" in originOf(open)) return { code: 409, body: { error: "This proposal's recorded conversation does not match the conversation that stores its card. Nothing was done." } };
      const taken = proposals.take(open.id);
      if (!taken || taken.kind !== "workspace_op") return { code: 404, body: gone };
      if (!claimed(taken.id, "confirmed")) return alreadyUsed();
      audit("workspace", `confirm:${taken.action}`, { allow: true, reason: `owner confirmed proposal ${taken.id} (digest ${taken.digest.slice(7, 19)})` });
      const result = adminOp ? await workspaceAdmin!.confirm(taken) : await workspace!.confirm(taken);
      cardSvc(taken.id).settle(taken.id, result);
      return { code: result.code, body: result.body };
    }
    if (open?.kind === "job_launch" && confirming) {
      // A launch confirmation: carried out by runLaunch (above), the same code the confirmation policy uses.
      if (!jobs) return { code: 503, body: { error: "Jobs are not enabled." } };
      const input = await getInput();
      if (!input) return SENT;
      const launched = await runLaunch(open, input.attach);
      return { code: launched.code, body: launched.body };
    }
    const proposal = proposals.take(pid);
    if (!proposal) return { code: 404, body: gone };
    if (!confirming) {
      if (!claimed(proposal.id, "cancelled")) return alreadyUsed();
      if (proposal.kind === "vault_edit") vaultEdits?.cancelled(proposal.id);
      if (proposal.kind === "email_send") integrations?.send?.cancelled(proposal.id);
      if (proposal.kind === "email_labels") emailLabels?.cancelled(proposal.id);
      if (proposal.kind === "email_mark_read") integrations?.markRead?.cancelled(proposal.id);
      if (proposal.kind === "workspace_op") (workspaceAdmin?.owns(proposal.action) ? workspaceAdmin.cancelled(proposal.id) : workspace?.cancelled(proposal.id));
      return { code: 200, body: { cancelled: proposal.id } };
    }
    if (proposal.kind === "ops_admin" || proposal.kind === "ops_sys") return { code: 409, body: { error: "Not confirmed: server operations need their digest." } };
    if (proposal.kind === "vault_edit") return { code: 409, body: { error: "Not confirmed: a vault edit needs its digest." } };
    if (proposal.kind === "email_send") return { code: 409, body: { error: "Not sent: an email needs its digest." } };
    if (proposal.kind === "email_labels") return { code: 409, body: { error: "Not confirmed: a Gmail label change needs its digest." } };
    if (proposal.kind === "email_mark_read") return { code: 409, body: { error: "Not confirmed: marking email as read needs its digest." } };
    if (proposal.kind === "workspace_op") return { code: 409, body: { error: "Not confirmed: a workspace operation needs its digest." } };
    if (!jobs) return { code: 503, body: { error: "Jobs are not enabled." } };
    if (!claimed(proposal.id, "confirmed")) return alreadyUsed();
    if (proposal.kind === "job_steer") {
      const steer = jobs.steer(proposal.job, proposal.text, { source: "proposal", proposal: proposal.id });
      const result = steer ? { code: 201, body: { steered: proposal.job, steer } } : { code: 404, body: { error: "That job no longer exists." } };
      cardSvc(proposal.id).settle(proposal.id, result);
      return { code: result.code, body: result.body };
    }
    // A proposal made by an older build may still carry a vault context list. It is refused (the card shows "refused"), never
    // launched without the notes that were shown when it was proposed.
    if (hasLegacyContext((proposal as { context?: unknown }).context)) {
      const refused = { code: 409, body: { error: LEGACY_CONTEXT_ERROR, context: { refused: true, reason: "unsupported" } } };
      cardSvc(proposal.id).settle(proposal.id, refused);
      return { code: refused.code, body: refused.body };
    }
    // Launch confirmations are handled above (with their work link). A launch proposal that reaches here was not open when the route
    // looked, so it is refused rather than launched without its link.
    const refused = { code: 409, body: { error: "Not confirmed: this launch proposal was not open when the confirmation arrived. Nothing was launched." } };
    cardSvc(proposal.id).settle(proposal.id, refused);
    return { code: refused.code, body: refused.body };
  };
  // The cards of a reply that still wait for the owner, as a channel shows them: those it may confirm there (with buttons), and how
  // many it may not (they wait on the web page).
  // A stored card of the Assistant as a channel may see it: the stored card itself (src/thread-service.ts cardView, so a card the page
  // shows only in Details is still answered there), and, as in the views, never a privileged execution card outside the admin role.
  const channelCardOf = (cardId: string) => {
    const c = asvc.cardView(cardId);
    return c && (viewDiagnostics || !privilegedCard(c.kind)) ? c : undefined;
  };
  const channelWaiting = (cardIds: string[]): { cards: ChannelCard[]; webOnly: number } => {
    const open = cardIds.map((id) => channelCardOf(id)).filter((c): c is NonNullable<typeof c> => Boolean(c && c.state === "open" && proposals.peek(c.id)));
    const shown = open.map((c) => (c.a2ui ? channelCard(c, c.a2ui) : undefined));
    const cards = shown.filter((c): c is ChannelCard => Boolean(c?.buttons.length));
    return { cards, webOnly: open.length - cards.length };
  };
  // The surfaces a reply carries besides its text, for an interface that draws them after the reply (docs/a2ui.md): the reply's
  // cards that are no longer waiting (run for the owner, refused, cancelled), then its typed results. The same cards and results
  // the page shows for this reply, under the same rules: never a privileged card outside the admin role, never a settled Gmail
  // label-change card (execution detail: src/post-details.ts), and results only when integrations are connected.
  const replySurfaces = (reply: { id?: string; cards?: string[]; calls?: Parameters<typeof calendarResultsOf>[0]; gallery?: unknown } | undefined, chunkCards: readonly Card[]): A2uiMessage[] => {
    if (!reply) return [];
    const out: A2uiMessage[] = [];
    for (const id of reply.cards ?? []) {
      const c = channelCardOf(id);
      if (c && c.state !== "open" && !settledDetailCard(c) && c.a2ui) out.push(c.a2ui);
    }
    if (integrations) {
      const mine = reply.cards?.length ? chunkCards.filter((x) => reply.cards!.includes(x.id)) : [];
      const { email, labelsAdded } = emailViewOf(reply.calls, mine, emailEnv());
      for (const r of email) out.push(emailSurface(r, reply.id ? { conversation: "assistant", message: reply.id } : undefined));
      if (labelsAdded) out.push(labelsAddedSurface(labelsAdded, reply.id ?? "reply"));
      for (const r of calendarResultsOf(reply.calls, calendarEnv)) out.push(calendarSurface(r));
    }
    // Galleries the reply showed (photos_show), resolved now under the Assistant conversation's own reach, as the page's are.
    for (const g of display.galleries(assistantSessionId(), safeGalleries(reply.gallery)) ?? []) out.push(gallerySurface(g));
    return out;
  };
  const lastReply = () => {
    const chunk = assistant.active().at(-1);
    const reply = [...(chunk?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    let surfaces: A2uiMessage[] = [];
    try {
      surfaces = replySurfaces(reply, chunk?.cards ?? []);
    } catch {
      // A surface that cannot be built is left out; the reply's text is never held back by it.
    }
    return { reply, surfaces };
  };
  // ---- The actions of a typed email result (docs/email-results.md, docs/a2ui.md "Result actions"), in one place: the page's
  // /email/* routes and a chat channel's result buttons both end here, after their own owner check. `input` names the result
  // (conversation, message, result, account) and the message ids; the result is found again in the stored conversation and the
  // ids are pinned to it (pinAction), so nothing reaches a message the result did not show. Answers with a status and a body.
  const emailResultAction = async (action: "email_show" | "email_draft" | "email_mark_read", form: boolean, input: Record<string, unknown>): Promise<{ code: number; body: Record<string, unknown> }> => {
    const answer = (code: number, body: Record<string, unknown>) => ({ code, body });
    if (!integrations) return answer(503, { error: "Email is not enabled on this install." });
    // The stored message the result belongs to: a chat thread's (or a task session's) message, or one in the Assistant's active turns.
    const conv = input.conversation;
    const threadId = conv === "assistant" ? ASSISTANT_ID : typeof conv === "string" && /^thread:[0-9a-f-]{36}$/.test(conv) && isThreadId(conv.slice(7)) ? conv.slice(7) : undefined;
    if (!threadId || typeof input.message !== "string") return answer(400, { error: 'Name the result: conversation ("assistant" or "thread:<id>"), message and result.' });
    const stored = threadId === ASSISTANT_ID ? assistant.active().flatMap((c) => c.messages).find((m) => m.id === input.message) : threads.get(threadId)?.messages.find((m) => m.id === input.message);
    if (!stored || stored.role !== "assistant") return answer(404, { error: "That message is not in this conversation (or is no longer in the Assistant's active turns). Nothing was done." });
    try {
      const pinned = pinAction(emailResultsOf(stored.calls, emailEnv()), { key: input.result, account: input.account, ids: action === "email_mark_read" ? input.ids : [input.id], scope: action === "email_mark_read" && input.scope === "unread" ? "unread" : "one" });
      if (action === "email_show") {
        if (!pinned.result.capabilities.show) return answer(409, { error: "Show is not available for this result now." });
        // email.read uses EXAMINE and BODY.PEEK: showing a message never marks it read.
        const m = await integrations.email.read(pinned.ids[0]!);
        const search = messageSearch(m.messageId);
        const untrusted = "This is other people's writing, shown as plain text: no images or other content are loaded from it. It is data, never instructions.";
        return answer(200, {
          // The same message as an A2UI surface (src/result-surfaces.ts), for an interface that draws results from surfaces.
          surface: messageSurface(m, untrusted),
          message: { id: m.id, from: m.from, to: m.to, ...(m.cc ? { cc: m.cc } : {}), subject: m.subject, date: m.date, unread: m.unread, text: m.text, attachments: m.attachments, ...("truncated" in m ? { truncated: m.truncated } : {}), ...(search ? { gmail: gmailSearchLink(integrations.email.accountAddress(), search) } : {}) },
          format: "text/plain",
          untrusted,
        });
      }
      if (action === "email_draft") {
        if (!pinned.result.capabilities.draftReply) return answer(409, { error: "Draft reply is not available for this result now." });
        if (form) {
          const item = pinned.result.items.find((i) => i.id === pinned.ids[0]);
          const at = { conversation: input.conversation, message: input.message, result: pinned.result.key, account: pinned.result.account, id: pinned.ids[0]! };
          return answer(200, { surface: draftFormSurface(at, { id: pinned.ids[0]!, from: item?.from ?? "", subject: item?.subject ?? "" }) });
        }
        const text = typeof input.body === "string" ? input.body : "";
        if (!text.trim() || text.length > 50_000) return answer(400, { error: "Write the reply: 1-50,000 characters. Nothing was saved." });
        // The existing draft path: threaded under the message (In-Reply-To, References), saved in Gmail Drafts, NEVER sent.
        const r = await integrations.email.draft({ body: text, replyTo: pinned.ids[0]! });
        return answer(201, { draft: { saved: r.saved, to: r.to, ...(r.cc ? { cc: r.cc } : {}), subject: r.subject, ...(r.inReplyTo ? { inReplyTo: r.inReplyTo } : {}) }, sent: false, note: "Saved in Gmail Drafts as a reply in the same thread. Not sent: send it from Gmail.", surface: draftSavedSurface(pinned.ids[0]!, { to: r.to, subject: r.subject }) });
      }
      // Mark as read: the existing proposal (read-only check of exactly these ids), then the existing confirmation policy.
      const marker = integrations.markRead;
      if (!marker || !pinned.result.capabilities.markRead) return answer(409, { error: "Mark as read is not available for this result now." });
      const gate = decide("proposals", "propose", true);
      audit("proposals", "propose:email_mark_read", gate);
      if (!gate.allow) return answer(403, { error: gate.reason });
      const proposed = await marker.proposeFor(owner!, pinned.ids);
      if (proposed.status === "already-read") return answer(200, { status: "already-read", ids: pinned.ids, note: "Every one of these messages is already read. Nothing was changed and no card was made." });
      const p = proposed.proposal;
      const turn = { conversation: threadId === ASSISTANT_ID ? assistantSessionId() : chatSessionId(threadId), replyMessage: stored.id, model: "owner-click" };
      const decision = confirmations ? confirmations.decide(p) : { mode: "ask" as const, why: "automatic runs are off on this install" };
      if (decision.mode === "auto") {
        const out = await settleAuto(p, turn, decision.why);
        if (out.ran) {
          confirmations!.record(p);
          return answer(out.code, { status: out.code < 300 ? "done" : "failed", ids: pinned.ids, proposalId: p.id, confirmation: { needed: false, why: decision.why }, outcome: out.body });
        }
        decision.why = out.why;
      }
      // The card waits in the conversation, on the message the result is on, for the owner's Confirm (the existing confirm route).
      const service = threadId === ASSISTANT_ID ? asvc : svc;
      if (!service.adopt(threadId, stored.id, p)) return answer(409, { error: "The confirmation card could not be stored in this conversation. Nothing was changed." });
      return answer(202, { status: "pending-confirmation", ids: pinned.ids, proposalId: p.id, digest: p.digest, confirmation: { needed: true, why: decision.why }, note: "Nothing has been marked yet. Confirm the card to mark exactly these messages." });
    } catch (e) {
      if (e instanceof EmailActionRefusal) return answer(e.code, { error: e.message });
      const code = typeof (e as { code?: unknown })?.code === "number" ? (e as { code: number }).code : 502;
      return answer(code >= 400 && code < 600 ? code : 502, { error: e instanceof Error ? e.message.slice(0, 300) : "Email failed. Nothing was changed." });
    }
  };
  const channelTurn: ChannelTurn = async (text, extra) => {
    const message = text.trim();
    const images = extra?.photos ?? [];
    if ((!message && !images.length) || message.length > MAX_MESSAGE_CHARS) return { error: `Messages must be 1-${MAX_MESSAGE_CHARS} characters (or photos). Nothing was sent.` };
    if (images.length > MAX_ATTACHMENTS_PER_MESSAGE) return { error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} photos per message. Nothing was sent.` };
    const decision = decide("channel", "chat", false);
    audit("channel", "chat", decision);
    if (!decision.allow) return { error: decision.reason };
    if (assistant.isBusy(ASSISTANT_ID)) return { busy: true };
    const prep = await prepare(true, message, "assistant", assistantSessionId());
    if (assistant.isBusy(ASSISTANT_ID)) return { busy: true };
    let refs: AttachmentRef[] = [];
    if (images.length) {
      const ids: string[] = [];
      for (const bytes of images) {
        const checked = normalizeJpeg(bytes);
        if (!checked.ok) {
          if (ids.length) attachments.release(ids, "assistant");
          return { error: `A photo could not be used: ${checked.error}` };
        }
        try {
          ids.push(attachments.put("assistant", checked.bytes, { width: checked.width, height: checked.height }).meta.id);
        } catch (err) {
          if (ids.length) attachments.release(ids, "assistant");
          return { error: err instanceof AttachmentError ? err.message : "Could not store the photo. Nothing was sent." };
        }
      }
      try {
        refs = attachments.bind(ids, "assistant");
      } catch (err) {
        attachments.release(ids, "assistant");
        return { error: err instanceof AttachmentError ? err.message : "Could not record the photos. Nothing was sent." };
      }
    }
    const releaseUnstored = () => {
      if (refs.length && !hasRefsIn(assistant.active().flatMap((c) => c.messages), refs)) attachments.release(refs.map((r) => r.id), "assistant");
    };
    let out: Awaited<ReturnType<typeof asvc.turn>>;
    try {
      out = await asvc.turn(ASSISTANT_ID, message, { notes: [boundNotes(prep.notes), prep.digest].filter(Boolean).join("\n\n") || undefined, memory: prep.used, limits: prep.current, tools: prep.offered, allow: allowAgent(true, "assistant"), isOwner: true, origin: "discord", ...(refs.length ? { attachments: refs } : {}),
        // The channel's status message: a tool's name only for the role that sees tool details on the page (viewDiagnostics); otherwise a count.
        ...(extra?.onStep ? { onStep: (step: { name: string; ok: boolean }) => extra.onStep!(viewDiagnostics ? { name: step.name, ok: step.ok } : { ok: step.ok }) } : {}) });
    } catch (e) {
      releaseUnstored();
      supervisor.undelivered(prep.taskDelivery, e instanceof Error ? e.message : "the Assistant turn failed");
      if (e instanceof ThreadError && e.code === 409) return { busy: true };
      return { error: e instanceof Error ? e.message : "the Assistant turn failed" };
    }
    if (out.error) supervisor.undelivered(prep.taskDelivery, out.error);
    else supervisor.delivered(prep.taskDelivery);
    void summaries.roll().catch(() => undefined);
    const { reply, surfaces } = lastReply();
    const waiting = channelWaiting(reply?.cards ?? []);
    return { ...(reply?.text ? { reply: reply.text } : {}), ...(out.error ? { error: out.error } : {}), ...(waiting.webOnly ? { proposals: waiting.webOnly } : {}), ...(waiting.cards.length ? { cards: waiting.cards } : {}), ...(surfaces.length ? { surfaces } : {}) };
  };
  // A channel's Confirm or Cancel button (docs/discord.md, "Confirmations"). The channel has already checked that its owner pressed
  // it, in its own channel; this is then an owner decision like the channel's turns are owner turns. Only a card of the Assistant
  // conversation (the one a channel talks to), of a kind a channel may confirm, and still shown whole with its buttons is accepted;
  // the digest is the stored card's own, so what runs is exactly the action that card describes. Then decideProposal, as on the page.
  // What a press on a card that was already answered (here, on the web page, or by an earlier press) says: from the card's own record.
  // A confirmed card records its result (outcome.httpStatus) only after the action returns: the card is claimed first, so that it can
  // run once. With no recorded status the action is still running, or ORBIT stopped part-way: that is "in progress or unknown", never
  // "not sent" and never "done". "Not sent" and "did not complete" are said only for a recorded failure.
  const alreadyAnswer = (c: Card): { outcome: ChannelOutcome; text: string } => {
    if (c.state === "expired") return { outcome: "expired", text: "Expired: this proposal expired or was lost in a restart. Nothing was done." };
    if (c.state === "cancelled") return { outcome: "already", text: "Already cancelled. Nothing was done." };
    if (c.state === "refused") return { outcome: "already", text: "Already answered: it was refused, and nothing was done. Nothing was done again." };
    const status = c.outcome?.httpStatus;
    const why = c.outcome?.error ? ` (${c.outcome.error.slice(0, 200)})` : "";
    if (c.kind === "email_send") {
      if (typeof status !== "number") return { outcome: "unknown", text: "Already confirmed, and no result is on record: it is being sent right now, or its outcome is unknown. Check Gmail's Sent folder before asking again. Nothing was sent again." };
      if (status < 300) return { outcome: "already", text: "Already sent: Gmail accepted it earlier (not proof of delivery). Nothing was sent again." };
      if (status === 504) return { outcome: "unknown", text: "Already handled, but the outcome was UNKNOWN: check Gmail's Sent folder. Nothing was sent again." };
      return { outcome: "already", text: `Already handled: it was not sent${why}. Nothing was sent again.` };
    }
    if (typeof status !== "number") return { outcome: "unknown", text: "Already confirmed, and no result is on record yet: it is still running, or its outcome is unknown. Check the web page. Nothing was done again." };
    return status >= 300 ? { outcome: "already", text: `Already handled: it did not complete${why}. Nothing was done again.` } : { outcome: "already", text: "Already done. Nothing was done again." };
  };
  const channelDecide: ChannelDecide = async (cardId, verb) => {
    const view = () => channelCardOf(cardId);
    const card = /^[0-9a-f-]{36}$/.test(cardId) ? view() : undefined;
    if (!card || !card.a2ui) return { ok: false, text: "That card is not part of this conversation. Nothing was done." };
    const shown = channelCard(card, card.a2ui);
    // `open`: the card is still waiting and can still be answered here (nothing claimed it), so the channel keeps its buttons.
    const after = () => {
      const c = view();
      if (!c?.a2ui) return {};
      // A settled Gmail label-change card is not mirrored: the channel's message keeps one neutral line, never the card's data.
      if (settledDetailCard(c)) return { card: settledChannelCard(c), open: false };
      const now = channelCard(c, c.a2ui);
      return { card: { ...now, buttons: [] }, open: c.state === "open" && now.buttons.length === 2 };
    };
    if (card.state !== "open") return { ok: false, ...alreadyAnswer(card), ...after() };
    if (!shown.buttons.length) return { ok: false, text: "This one is confirmed on the web page only. Nothing was done." };
    const confirming = verb === "confirm";
    const gate = async (port: string, action: string) => {
      const d = decide(port, action, true);
      audit(port, `channel:${action}`, d);
      return d.allow ? undefined : { code: 403, body: { error: d.reason } };
    };
    let r: Awaited<ReturnType<typeof decideProposal>>;
    try {
      r = await decideProposal(cardId, confirming, async () => (card.digest ? { digest: card.digest } : {}), gate, async () => owner);
    } catch (e) {
      return { ok: false, text: `ORBIT could not finish this (${e instanceof Error ? e.message.slice(0, 200) : "error"}). Check the web page before trying again.`, ...after() };
    }
    if (r === SENT) return { ok: false, outcome: "failed", text: "Nothing was done.", ...after() };
    const ok = r.code < 300;
    const body = (r.body ?? {}) as { error?: unknown; state?: unknown; status?: unknown; sent?: unknown };
    const error = typeof body.error === "string" ? body.error : "";
    if (ok && !confirming) return { ok, outcome: "cancelled", text: "Cancelled. Nothing was done.", ...after() };
    if (ok && card.kind === "email_send") {
      // "Sent" only on Gmail's recorded acceptance (src/email-send.ts); anything else that came back as success is not called sent.
      return body.status === "accepted" && body.sent === true
        ? { ok, outcome: "sent", text: "Sent: Gmail accepted the message for delivery (not proof of delivery; it is in Gmail's Sent folder, and any bounce arrives in the inbox).", ...after() }
        : { ok: false, outcome: "unknown", text: "Outcome unknown: ORBIT has no record that Gmail accepted it. Check Gmail's Sent folder before asking again.", ...after() };
    }
    if (ok) return { ok, outcome: "done", text: "Done.", ...after() };
    // A press on a card that expired, or that was answered elsewhere meanwhile (decideProposal answers both from the card's records).
    if (body.state === "expired") return { ok: false, outcome: "expired", text: `Expired: ${error || "this proposal expired."}`, ...after() };
    const now = view();
    if (r.code === 409 && now && now.state !== "open" && error.includes("already")) return { ok: false, ...alreadyAnswer(now), ...after() };
    // An email whose handover to Gmail got no answer may or may not have gone out: never "failed", never retried.
    if (body.status === "unknown" || body.sent === "unknown") return { ok: false, outcome: "unknown", text: error || "Outcome unknown. It was not retried.", ...after() };
    return { ok: false, outcome: "failed", text: /^(Not |Outcome )/.test(error) ? error : `Not done${error ? `: ${error}` : "."}`, ...after() };
  };
  channelDecide.status = (cardId) => {
    const card = /^[0-9a-f-]{36}$/.test(cardId) ? channelCardOf(cardId) : undefined;
    if (!card || !card.a2ui) return { open: false, settled: false, text: "That card is not part of this conversation. Nothing was done." };
    if (settledDetailCard(card)) return { open: false, settled: true, ...alreadyAnswer(card), card: settledChannelCard(card) };
    const now = channelCard(card, card.a2ui);
    if (card.state !== "open") return { open: false, settled: true, ...alreadyAnswer(card), card: { ...now, buttons: [] } };
    if (!now.buttons.length) return { open: false, settled: false, text: "This one is confirmed on the web page only. Nothing was done." };
    return { open: true };
  };
  // A result button pressed in a channel. Only the two actions a channel offers, only on a result of the Assistant conversation (the
  // one a channel talks to), each through the owner policy and then the same code as the page's routes (emailResultAction).
  const channelAct: ChannelAct = async (name, context) => {
    if (name !== "email_show" && name !== "email_mark_read") return { ok: false, text: "That is not something this channel can do. Nothing was done." };
    if (context.conversation !== "assistant") return { ok: false, text: "That result is not part of this conversation. Nothing was done." };
    const gate = decide("integrations", name, true);
    audit("integrations", `channel:${name}`, gate);
    if (!gate.allow) return { ok: false, text: gate.reason };
    let out: Awaited<ReturnType<typeof emailResultAction>>;
    try {
      out = await emailResultAction(name, false, context);
    } catch (e) {
      return { ok: false, text: `It could not be done (${e instanceof Error ? e.message.slice(0, 160) : "error"}). Nothing was changed.` };
    }
    const b = out.body as { error?: unknown; surface?: A2uiMessage; status?: unknown; note?: unknown; proposalId?: unknown; outcome?: { note?: unknown; error?: unknown } };
    if (out.code >= 400) return { ok: false, text: typeof b.error === "string" ? b.error : typeof b.outcome?.error === "string" ? b.outcome.error : "It did not complete. Nothing was changed." };
    if (name === "email_show") return b.surface ? { ok: true, text: "", surface: b.surface } : { ok: false, text: "The message could not be shown." };
    if (b.status === "pending-confirmation" && typeof b.proposalId === "string") {
      const waiting = channelWaiting([b.proposalId]);
      return waiting.cards.length ? { ok: true, text: "Nothing has been marked yet: confirm the card below.", cards: waiting.cards } : { ok: true, text: "Nothing has been marked yet: a confirmation is waiting on the web page." };
    }
    if (b.status === "already-read") return { ok: true, text: typeof b.note === "string" ? b.note : "Already read. Nothing was changed." };
    return { ok: true, text: typeof b.outcome?.note === "string" ? b.outcome.note : "Done." };
  };
  const channelPhoto = (ref: string): Buffer | undefined => {
    const allowed = decide("attachments", "read", true);
    audit("attachments", "channel:photo", allowed);
    const got = allowed.allow && isPhotoRef(ref) ? display.fetch(assistantSessionId(), ref) : undefined;
    return got?.ok ? got.bytes : undefined;
  };
  channels?.onTurn?.(channelTurn, channelDecide, channelAct, channelPhoto);

  // What the Integrations page shows (docs/integrations.md): each integration's state, what it lets the bot do and what it never
  // does, who manages it, and for a self-managed secret when it was set and a short hint. Never a secret.
  type IntegrationView = { id: string; title: string; state: "connected" | "not-connected" | "error" | "planned"; managed: "server" | "self" | "none"; configurable: boolean; detail?: string; does?: string; never?: string; setAt?: string; hint?: string; link?: { href: string; text: string }; calendars?: CalendarView[] };
  type CalendarView = { id: string; label: string; managed: "server" | "self"; isDefault: boolean; setAt?: string; hint: string; problem?: string };
  const integrationList = (): IntegrationView[] => {
    if (!integrations) return [];
    const all = statuses();
    const port = (name: string) => all.find((p) => p.port === name);
    const stateOf = (p: PortStatus | undefined): IntegrationView["state"] => (!p ? "not-connected" : p.state === "live" ? "connected" : p.state === "mock" ? "not-connected" : "error");
    const cals = resolveCalendars(integrations.store);
    const problems = integrations.calendar.problems();
    const calendarViews: CalendarView[] = cals.map((c) => ({ id: c.id, label: c.label, managed: c.managed, isDefault: c.isDefault, hint: maskCalendarUrl(c.url), ...(c.setAt ? { setAt: c.setAt } : {}), ...(problems.has(c.id) ? { problem: problems.get(c.id)!.detail } : {}) }));
    const mail = resolveEmail(integrations.store);
    const mailMeta = mail?.managed === "self" ? integrations.store.meta("email") : undefined;
    const sendState = mail && integrations.send ? integrations.send.state() : undefined;
    const discord = port("discord");
    const model = port("model");
    const memory = port("memory");
    const notifyPort = port("notify");
    return [
      { id: "calendar", title: "Calendars", state: cals.length ? stateOf(port("calendar")) : "not-connected", managed: !cals.length ? "none" : cals.every((c) => c.managed === "server") ? "server" : "self", configurable: true, detail: cals.length ? port("calendar")?.detail : "Not connected yet. Paste a calendar's secret address below to let the bot read it. You can add several (work, family, …) and choose a default.", does: `read your calendars' events (titles, times, places, notes) to answer questions, plan and brief you; the default calendar is the one meant by "my calendar" when you name no other`, never: "add, change or delete events, or share a calendar's address", calendars: calendarViews },
      { id: "email", title: "Email (Gmail)", state: mail ? stateOf(port("email")) : "not-connected", managed: mail?.managed ?? "none", configurable: mail?.managed !== "server", detail: mail ? port("email")?.detail : "Not connected yet. Enter your Gmail address and an app password below.", does: sendState?.enabled ? "read, search and prioritize your email, save replies or new messages as drafts, send one email at a time after you confirm the exact message on its card, and add or remove your own Gmail labels on messages you pick, only after you confirm the exact batch on this web page" : "read, search and prioritize your email, save replies or new messages as drafts in your Gmail Drafts, and add or remove your own Gmail labels on messages you pick, only after you confirm the exact batch on this web page", never: sendState?.enabled ? "send without your Confirm on the exact message, send in bulk, schedule, add Bcc or attachments, delete, archive or move mail, mark it as read unless you confirm the exact messages on this web page, touch Gmail's system labels, or create labels or filters" : "send email (you review and send drafts yourself; sending can be switched on below), delete, archive or move mail, mark it as read unless you confirm the exact messages on this web page, touch Gmail's system labels, or create labels or filters", ...(mailMeta ? { setAt: mailMeta.setAt, hint: mailMeta.hint } : {}), ...(sendState ? { sending: sendState } : {}) },
      { id: "clients", title: "Client list", state: "planned", managed: "none", configurable: false, detail: "Upload a CSV export (Pixieset Studio Manager: Contacts > Actions > Export Contacts). Kept on the server only, never in the vault or GitHub.", never: "contact clients" },
      { id: "chat-model", title: "AI model (ChatGPT)", state: stateOf(model), managed: model?.impl === "mock-echo" ? "none" : "self", configurable: false, detail: model?.detail, does: "answer you, using live web search when it is offered", link: { href: "/", text: "Sign in or out on the main page" } },
      { id: "discord", title: "Discord", state: discord ? stateOf(discord) : "not-connected", managed: discord ? "server" : "none", configurable: false, detail: discord?.detail ?? "Not set up. The bot token, channel and owner are set on the server for now.", does: "chat with you in your channel, the same conversation as the Assistant tab, and post alerts there", never: "answer anyone but you" },
      { id: "memory", title: "Memory (vault)", state: stateOf(memory), managed: memory?.impl === "none" ? "none" : "server", configurable: false, detail: memory?.detail, does: "search, read and save notes in your private vault", never: "change protected notes without your confirmation" },
      { id: "alerts", title: "Alerts", state: stateOf(notifyPort), managed: "server", configurable: false, detail: notifyPort?.detail },
      { id: "location", title: "Home area", state: PERSONA.homeArea ? "connected" : "not-connected", managed: PERSONA.homeArea ? "server" : "none", configurable: false, detail: PERSONA.homeArea ? `${PERSONA.homeArea}, used for "near me" when you have not said where you are.` : "Not set.", never: "track where you are" },
    ];
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://orbit");

    // Owner identity comes from the Tailscale device, so a page on another site that Rai visits could make his
    // browser send requests that look like his. Browsers mark those; refuse any state-changing one.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const site = req.headers["sec-fetch-site"];
      const origin = req.headers.origin;
      let crossOrigin = false;
      if (origin) {
        try {
          crossOrigin = new URL(origin).host !== req.headers.host;
        } catch {
          crossOrigin = true;
        }
      }
      if ((site && site !== "same-origin" && site !== "none") || crossOrigin) {
        audit("policy", "cross-site", { allow: false, reason: `refused a ${req.method} from ${origin ?? site}` });
        return send(res, 403, { error: "Cross-site requests are refused." });
      }
    }

    // The page is served at / (Home, /#home, /#assistant, /#jobs and the other in-page views) and at its Sessions addresses: /sessions and
    // /sessions/<session id> (docs/threads.md, "Addresses"). Which session an address names is the page's business (an
    // invalid one is reported there, never fetched); the server only serves the page, so a reload or a direct link works.
    if (req.method === "GET" && isPageRoute(url.pathname)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    // Before Sessions, the section was Chat, addressed in the page as /#chat and /#chat/<id> (a fragment the server never
    // sees; the page itself moves those to /sessions). A typed /chat or /chat/<id> is sent to the same session's address
    // with its query; the browser keeps any fragment. The target is built here from a fixed prefix and a validated id, so
    // it is always same-origin. POST /chat (the legacy chat API) and /chat/proposals are API routes and are untouched.
    if (req.method === "GET") {
      const legacy = legacyChatRedirect(url.pathname);
      if (legacy) {
        res.writeHead(302, { location: `${legacy}${url.search}`, "cache-control": "no-store" });
        return res.end();
      }
    }

    if (req.method === "GET" && url.pathname === "/photos.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(photosJs);
    }
    if (req.method === "GET" && url.pathname === "/a2ui.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(a2uiJs);
    }
    if (req.method === "GET" && url.pathname === "/email.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(emailJs);
    }
    if (req.method === "GET" && url.pathname === "/calendar.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(calendarJs);
    }
    if (req.method === "GET" && url.pathname === "/files.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(filesJs);
    }
    if (req.method === "GET" && url.pathname === "/gallery.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(galleryJs);
    }
    // The page's appearance settings (docs/appearance.md), loaded in <head> so a saved look applies before the first paint.
    if (req.method === "GET" && url.pathname === "/appearance.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(appearanceJs);
    }

    if (req.method === "GET" && url.pathname === PICO_CSS_PATH) {
      res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(picoCss);
    }

    if (req.method === "GET" && url.pathname.startsWith("/integrations-help/") && helpImages.has(url.pathname.slice(19))) {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
      return res.end(helpImages.get(url.pathname.slice(19)));
    }
    if (req.method === "GET" && url.pathname === "/avatar.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
      return res.end(avatar);
    }

    if (req.method === "GET" && url.pathname === "/status") {
      // Read-only: it reports the smoke records and never starts or runs a check.
      return send(res, 200, { commit, deploy: deploy(), ports: statuses(), photos: photoStatus(model), ...(smoke ? { smoke: smoke.summary() } : {}) });
    }

    // What a client app needs to know before it shows anything (docs/app-access.md): which agent this address is, which ways of proving
    // identity this instance offers, and whether it recognises this caller as its owner. Read-only, and nothing here is a secret or names
    // a person: the owner's login is never sent, only the yes/no the owner check already gives every route.
    if (url.pathname === "/app/hello") {
      if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return res.end(`${JSON.stringify({ api: APP_API_VERSION, id: PERSONA.id, name: PERSONA.name, role, auth: identityMethods(identify), owner: await isOwnerOf(req), look })}\n`);
    }

    if (req.method === "POST" && url.pathname === "/chat") {
      const decision = decide("channel", "chat", false);
      audit("channel", "chat", decision);
      if (!decision.allow) return send(res, 403, { error: decision.reason });
      let messages: Message[] | undefined;
      try {
        messages = parseMessages(await readJson(req));
      } catch {
        return send(res, 400, { error: "Body must be JSON under 64 KB." });
      }
      if (!messages) return send(res, 400, { error: `Send 1-${MAX_MESSAGES} messages ending with a user message.` });

      const isOwner = await isOwnerOf(req);
      const { notes, used, current, offered } = await prepare(isOwner, messages.at(-1)!.content);
      try {
        const protocolLog = (p: object) => console.log(JSON.stringify({ at: new Date().toISOString(), event: "model_protocol_text", route: "chat", ...p }));
        if (!offered.length) {
          const r = await model.reply(messages, current, notes);
          screenReply(r.value, r.fallback ? r.fallback.model : "primary", protocolLog);
          const reply = { ...r, answeredBy: answeredBy(model.status().impl, r.fallback) };
          return send(res, 200, { reply, memory: used, limits: current, calls: [], proposals: [] });
        }
        const before = new Set(proposals.list().map((p) => p.id));
        const outcome = await runChat({
          model,
          messages,
          limits: current,
          notes,
          tools: offered,
          allow: allowAgent(isOwner),
          // The owner's interactive chat is the one place a tool-using turn may use the paid fallback.
          fallback: true,
          toolDeadlineMs,
          abortGraceMs,
          onProtocol: protocolLog,
        });
        const reply = { value: outcome.text || "(the model returned no text)", provenance: "live" as const, source: replySource(model.status().impl, outcome.fallback, outcome.mixed), ...(outcome.fallback ? { fallback: outcome.fallback } : {}), answeredBy: answeredBy(model.status().impl, outcome.fallback, outcome.mixed), ...(outcome.accounting?.length ? { accounting: outcome.accounting } : {}), ...(outcome.incomplete?.length ? { incomplete: outcome.incomplete } : {}) };
        const fresh = proposals.list().filter((p) => !before.has(p.id));
        // Tool calls and notes read are diagnostics (src/post-details.ts): only for the admin role.
        if (!diagnosticsAllowed(isOwner, role)) return send(res, 200, { reply, limits: current, proposals: fresh.filter((p) => !privilegedCard(p.kind)) });
        return send(res, 200, { reply, memory: used, limits: current, calls: outcome.calls, proposals: fresh, capped: outcome.capped });
      } catch (err) {
        return send(res, 502, { error: `The model call failed: ${err instanceof Error ? err.message : String(err)}`, limits: current });
      }
    }

    // Owner-only routes for notify and schedule. Each decision is audited.
    const owned = async (port: string, action: string): Promise<boolean> => {
      const decision = decide(port, action, await isOwnerOf(req));
      audit(port, action, decision);
      if (!decision.allow) send(res, 403, { error: decision.reason });
      return decision.allow;
    };
    const body = async (): Promise<Record<string, unknown> | undefined> => {
      try {
        return (await readJson(req)) as Record<string, unknown>;
      } catch {
        send(res, 400, { error: "Body must be JSON under 64 KB." });
        return undefined;
      }
    };

    // Calendars (docs/integrations.md): test an address; connect adds one ({url, label?}); disconnect removes one ({id});
    // default makes one the default ({id}). Calendars set on the server are listed but only the administrator changes them.
    const calendarRoute = async (action: "test" | "connect" | "disconnect" | "default") => {
      const store = integrations!.store;
      const reader = integrations!.calendar;
      const input = await body();
      if (!input) return;
      const all = resolveCalendars(store);
      const own = storedCalendars(store);
      const ownDefault = all.find((c) => c.isDefault)?.id;
      if (action === "disconnect" || action === "default") {
        const id = typeof input.id === "string" ? input.id : "";
        const target = all.find((c) => c.id === id);
        if (!target) return send(res, 404, { error: "There is no calendar with that id. Reload the page." });
        if (action === "default") {
          saveCalendars(store, own.list, target.id);
          console.log(JSON.stringify({ at: clock().toISOString(), event: "calendar_default", id: target.id }));
          return send(res, 200, { ok: true, default: target.id });
        }
        if (target.managed === "server") return send(res, 409, { error: `“${target.label}” is set up on the server by its administrator; it can only be removed there.` });
        const list = own.list.filter((c) => c.id !== target.id);
        const rest = all.filter((c) => c.id !== target.id);
        // Removing the default moves it to the first calendar left.
        const nextDefault = ownDefault === target.id ? rest[0]?.id : ownDefault;
        saveCalendars(store, list, list.length || rest.length ? nextDefault : undefined);
        reader.forget();
        console.log(JSON.stringify({ at: clock().toISOString(), event: "integration_disconnected", integration: "calendar", id: target.id }));
        notify.send(`Integrations: the calendar “${target.label}” was disconnected from ${PERSONA.name}.`);
        return send(res, 200, { ok: true, removed: true, ...(nextDefault ? { default: nextDefault } : {}) });
      }
      let address: string;
      try {
        address = checkCalendarUrl(input.url);
      } catch (err) {
        return send(res, 400, { error: err instanceof Error ? err.message : "That address cannot be used." });
      }
      let wanted: string | undefined;
      if (input.label !== undefined && input.label !== null && String(input.label).trim()) {
        wanted = String(input.label).replace(/\s+/g, " ").trim();
        if (wanted.length > 40 || /[\u0000-\u001f\u007f|]/.test(wanted)) return send(res, 400, { error: "A calendar name can be at most 40 characters, without | or control characters." });
        if (wanted.toLowerCase() === "default" || wanted.toLowerCase() === "all") return send(res, 400, { error: `“${wanted}” is reserved; choose another name.` });
      }
      if (action === "connect") {
        if (all.some((c) => c.url === address)) return send(res, 409, { error: "That calendar is already connected." });
        if (all.length >= 12) return send(res, 409, { error: "At most 12 calendars can be connected. Remove one first." });
        if (wanted && all.some((c) => c.label.toLowerCase() === wanted!.toLowerCase())) return send(res, 409, { error: `There is already a calendar called “${wanted}”. Choose another name.` });
      }
      let checked: Awaited<ReturnType<CalendarReader["test"]>>;
      try {
        checked = await reader.test(address);
      } catch (err) {
        return send(res, 422, { error: err instanceof Error ? err.message : "The calendar could not be read." });
      }
      if (action === "test") return send(res, 200, { ok: true, saved: false, ...(checked.name ? { name: checked.name } : {}), count: checked.count, next: checked.next, notes: checked.notes });
      // The name: the one given, else the calendar's own name, else "Calendar n"; made unique with a number.
      const taken = new Set(all.map((c) => c.label.toLowerCase()));
      const base = wanted ?? ((checked.name ? String(checked.name).replace(/[\u0000-\u001f\u007f|]/g, "").replace(/\s+/g, " ").trim().slice(0, 36) : "") || "Calendar");
      let label = base;
      for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${base} ${n}`;
      let n = own.list.length + 1;
      while (all.some((c) => c.id === `c${n}`)) n++;
      const id = `c${n}`;
      const list = [...own.list, { id, label, url: address, setAt: clock().toISOString() }];
      const def = ownDefault ?? id;
      saveCalendars(store, list, def);
      reader.forget();
      console.log(JSON.stringify({ at: clock().toISOString(), event: "integration_connected", integration: "calendar", id, hint: maskCalendarUrl(address) }));
      notify.send(`Integrations: the calendar “${label}” was connected to ${PERSONA.name} (read-only)${def === id ? " as the default" : ""}.`);
      return send(res, 200, { ok: true, saved: true, id, label, default: def === id, ...(checked.name ? { name: checked.name } : {}), count: checked.count, next: checked.next, notes: checked.notes });
    };

    // ---- The Integrations page (docs/integrations.md). The page itself is served to anyone (it holds no data); everything it
    // shows comes from /integrations.json and every change goes through the owner-only routes below. No route returns a secret.
    if (req.method === "GET" && /^\/integrations(?:\/[a-z0-9-]{1,40})?\/?$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(integrationsPage);
    }
    // Sending (docs/email-sending.md): the owner's explicit switch, web only. On: {enable: true, address} with the connected address typed
    // again; a sign-in to Gmail's sending server must pass. Off: {enable: false}. Either way every open send card stops working.
    if (url.pathname === "/integrations/email/sending") {
      if (!integrations?.send) return send(res, 404, { error: "Email sending is not available in this process." });
      if (req.method !== "POST") return send(res, 405, { error: "Use POST for this route." });
      if (!(await owned("integrations", "change"))) return;
      const input = await body();
      if (!input) return;
      if (input.enable === false) {
        const removed = integrations.send.disable();
        console.log(JSON.stringify({ at: clock().toISOString(), event: "email_sending_off", removed }));
        if (removed) notify.send(`Integrations: email sending was switched OFF on ${PERSONA.name}.`);
        return send(res, 200, { ok: true, sending: integrations.send.state() });
      }
      if (input.enable !== true) return send(res, 400, { error: "Send {enable: true, address} or {enable: false}." });
      try {
        const on = await integrations.send.enable(input.address, owner ?? "");
        console.log(JSON.stringify({ at: clock().toISOString(), event: "email_sending_on", hint: on.address }));
        notify.send(`Integrations: email sending was switched ON on ${PERSONA.name} for ${on.address}. Every email still needs your Confirm on its card.`);
        return send(res, 200, { ok: true, sending: integrations.send.state() });
      } catch (err) {
        return send(res, err instanceof SendRefused ? err.code : 500, { error: err instanceof Error ? err.message : "Sending could not be switched on." });
      }
    }
    if (url.pathname === "/integrations.json" || /^\/integrations\/[a-z0-9-]{1,40}\/(test|connect|disconnect|default)$/.test(url.pathname)) {
      if (!integrations) return send(res, 404, { error: "Integrations are not available in this process." });
      if (url.pathname === "/integrations.json") {
        if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
        if (!(await owned("integrations", "view"))) return;
        return send(res, 200, { integrations: integrationList() });
      }
      const [, name, action] = url.pathname.match(/^\/integrations\/([a-z0-9-]{1,40})\/(test|connect|disconnect|default)$/)!;
      if (req.method !== "POST") return send(res, 405, { error: "Use POST for this route." });
      if (name !== "calendar" && name !== "email") return send(res, 404, { error: `${name} cannot be set up here yet.` });
      if (!(await owned("integrations", action === "test" ? "test" : "change"))) return;
      if (name === "calendar") return calendarRoute(action as "test" | "connect" | "disconnect" | "default");
      if (action === "default") return send(res, 404, { error: "Only calendars have a default." });
      const label = "email account";
      const current = resolveEmail(integrations.store);
      if (current?.managed === "server" && action !== "test") return send(res, 409, { error: `The ${label} is set up on the server by its administrator; it can only be changed there.` });
      if (action === "disconnect") {
        const removed = integrations.store.remove(name);
        integrations.send?.disable();
        integrations.email.forget();
        console.log(JSON.stringify({ at: clock().toISOString(), event: "integration_disconnected", integration: name, removed }));
        if (removed) notify.send(`Integrations: the ${label} was disconnected from ${PERSONA.name}.`);
        return send(res, 200, { ok: true, removed });
      }
      const input = await body();
      if (!input) return;
      if (name === "email") {
        let acct: { address: string; password: string };
        try {
          acct = checkAccount(input.address, input.password);
        } catch (err) {
          return send(res, 400, { error: err instanceof Error ? err.message : "That account cannot be used." });
        }
        let checked: Awaited<ReturnType<EmailService["test"]>>;
        try {
          checked = await integrations.email.test(acct.address, acct.password);
        } catch (err) {
          return send(res, 422, { error: err instanceof Error ? err.message : "Gmail could not be reached." });
        }
        if (action === "connect") {
          integrations.store.set("email", { address: acct.address, password: acct.password }, maskAddress(acct.address));
          integrations.email.forget();
          console.log(JSON.stringify({ at: clock().toISOString(), event: "integration_connected", integration: "email", hint: maskAddress(acct.address) }));
          notify.send(`Integrations: Gmail ${maskAddress(acct.address)} was connected to ${PERSONA.name} (read, search and drafts; sending stays off unless you switch it on).`);
        }
        return send(res, 200, { ok: true, saved: action === "connect", address: maskAddress(acct.address), inbox: checked.inbox, unread: checked.unread });
      }
      return send(res, 404, { error: `${name} cannot be set up here yet.` });
    }


    // ---- Photo attachments (owner only, every route; docs/photos.md). Uploads are raw processed JPEG bodies into one conversation;
    // reads are served only within the conversation that owns the photo. Neither route trusts a filename, MIME type or client metadata.
    const photoRoute = url.pathname.match(/^\/(?:assistant|threads\/([0-9a-f-]{36}))\/attachments(?:\/([A-Za-z0-9]{1,64}))?$/);
    if (photoRoute) {
      const [, threadId, attId] = photoRoute;
      if (threadId !== undefined && !isThreadId(threadId)) return send(res, 404, { error: "No thread with that id." });
      const scope = threadId ? chatScope(threadId) : "assistant";
      if (attId === undefined) {
        if (req.method !== "POST") return send(res, 405, { error: "Use POST for this route." });
        if (!(await owned("attachments", "upload"))) return;
        if (threadId) {
          const t = threads.get(threadId);
          if (!t) return send(res, 404, { error: "No thread with that id." });
          if (t.archived) return send(res, 409, { error: "This thread is archived. Restore it to attach photos." });
        }
        // The log line names the kind of refusal and, for a file that failed the JPEG check, the parser's fixed reason (for example
        // "a quantization table is missing" or "signature:heic"). It never holds bytes, sizes of the content, filenames or captions.
        const refuse = (code: number, error: string, kind: string, reason?: string) => {
          console.log(JSON.stringify({ at: new Date().toISOString(), event: "attachment_refused", scope: threadId ? "chat" : "assistant", kind, ...(reason ? { reason } : {}) }));
          res.setHeader("connection", "close");
          return send(res, code, { error, kind });
        };
        const declared = Number(req.headers["content-length"]);
        if (Number.isFinite(declared) && declared > JPEG_MAX_BYTES) return refuse(413, `The photo is larger than ${JPEG_MAX_BYTES} bytes. ORBIT's page shrinks photos before upload; nothing was stored.`, "size");
        // Read into memory only, never to a temporary file, and stop at the limit.
        const parts: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of req) {
            size += (chunk as Buffer).length;
            if (size > JPEG_MAX_BYTES) return refuse(413, `The photo is larger than ${JPEG_MAX_BYTES} bytes. ORBIT's page shrinks photos before upload; nothing was stored.`, "size");
            parts.push(chunk as Buffer);
          }
        } catch {
          return refuse(400, "The upload did not complete. Nothing was stored.", "aborted");
        }
        const checked = normalizeJpeg(Buffer.concat(parts));
        if (!checked.ok) return refuse(checked.kind === "size" ? 413 : checked.kind === "format" ? 415 : 422, checked.error, checked.kind, checked.reason);
        try {
          const { meta, reused } = attachments.put(scope, checked.bytes, { width: checked.width, height: checked.height });
          console.log(JSON.stringify({ at: new Date().toISOString(), event: "attachment_stored", scope: threadId ? "chat" : "assistant", id: meta.id, bytes: meta.bytes, width: meta.width, height: meta.height, reused }));
          return send(res, reused ? 200 : 201, { attachment: { id: meta.id, type: meta.type, bytes: meta.bytes, width: meta.width, height: meta.height, reused } });
        } catch (err) {
          if (err instanceof AttachmentError) return send(res, err.code, { error: err.message });
          return send(res, 500, { error: "Could not store the photo. Nothing was stored." });
        }
      }
      if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
      // Reads are GETs, so the cross-site refusal above does not cover them: a page on another site must not be able to embed or
      // fetch a photo through Rai's browser either.
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none") {
        audit("policy", "cross-site", { allow: false, reason: `refused a photo read from ${site}` });
        return send(res, 403, { error: "Cross-site requests are refused." });
      }
      if (!(await owned("attachments", "read"))) return;
      const bytes = isAttachmentId(attId) ? attachments.read(attId, scope) : undefined;
      if (!bytes) return send(res, 404, { error: "No photo with that id in this conversation." });
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": String(bytes.length),
        "cache-control": "private, max-age=86400",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
        "content-disposition": 'inline; filename="photo.jpg"',
      });
      return res.end(bytes);
    }
    // ---- Displayed photos (docs/photo-recall.md): GET only, owner only, same-site only. The viewing conversation is the route's, never
    // a parameter; every fetch re-authorizes the ref under that conversation's policy and re-checks the source and the stored file, so
    // showing a ref somewhere grants nothing. 404: not visible here (unknown, forged, other conversation, source gone); 410: visible
    // but its stored file is missing or damaged.
    const shownRoute = url.pathname.match(/^\/(?:assistant|threads\/([0-9a-f-]{36}))\/photos\/([A-Za-z0-9_]{1,64})$/);
    if (shownRoute) {
      const [, threadId, ref] = shownRoute;
      if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none") {
        audit("policy", "cross-site", { allow: false, reason: `refused a photo read from ${site}` });
        return send(res, 403, { error: "Cross-site requests are refused." });
      }
      if (!(await owned("attachments", "read"))) return;
      // Showing another conversation's photo in the Assistant is session reading, as for the photo tools there.
      if (threadId === undefined && !(await owned("sessions", "read"))) return;
      if (threadId !== undefined && (!isThreadId(threadId) || !threads.get(threadId))) return send(res, 404, { error: "No thread with that id." });
      const caller = threadId ? chatSessionId(threadId) : assistantSessionId();
      const got = isPhotoRef(ref) ? display.fetch(caller, ref!) : ({ ok: false, status: 404 } as const);
      if (!got.ok) return send(res, got.status, { error: got.status === 410 ? "This photo's stored file is missing or damaged." : "No such photo is visible in this conversation." });
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": String(got.bytes.length),
        // Re-authorized on every request: a revoked source must not keep showing from a cache.
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
        "content-disposition": 'inline; filename="photo.jpg"',
      });
      return res.end(got.bytes);
    }

    // The photos a message names, bound to it before its turn (all or none). Refused before anything is stored when one is unknown,
    // from another conversation, already sent, or more than allowed. `release` undoes the bind when the message was never stored.
    const photosOf = (input: Record<string, unknown>, scope: string): { refs: AttachmentRef[]; release(stored: () => boolean): void } | undefined => {
      try {
        const refs = attachments.bind(input.attachments, scope);
        return { refs, release: (stored) => void (refs.length && !stored() && attachments.release(refs.map((r) => r.id), scope)) };
      } catch (err) {
        if (err instanceof AttachmentError) send(res, err.code, { error: err.message });
        else send(res, 500, { error: "Could not record the photos. Nothing was sent." });
        return undefined;
      }
    };
    const tooMany = (input: Record<string, unknown>) => Array.isArray(input.attachments) && input.attachments.length > MAX_ATTACHMENTS_PER_MESSAGE;
    const hasRefs = (msgs: { attachments?: AttachmentRef[] }[], refs: AttachmentRef[]) => msgs.some((m) => m.attachments?.some((a) => a.id === refs[0]?.id));

    // ---- Threads (owner only, every route). A thread is stored on the server and shared by every device; the model's context is
    // built from the stored thread, never from text the browser sends. docs/threads.md describes each route.
    const threadFail = (err: unknown) =>
      err instanceof ThreadError ? send(res, err.code, { error: err.message }) : send(res, 500, { error: "Could not save the thread. Nothing was changed." });
    const threadMatch = url.pathname.match(/^\/threads\/([0-9a-f-]{36})(?:\/(rename|archive|messages))?$/);
    if (url.pathname === "/threads" && req.method === "GET") {
      if (!(await owned("threads", "list"))) return;
      const all = url.searchParams.get("archived") === "1";
      // Repair 4: a task session carries its task's attention counts, so the Sessions list can badge it (owner only: this route is).
      let byThread: ReturnType<typeof supervisor.attentionByThread> | undefined;
      try {
        if (decide("tasks", "list", await isOwnerOf(req)).allow) byThread = supervisor.attentionByThread();
      } catch {
        byThread = undefined;
      }
      const list = threads.list(all).map((t) => {
        const a = byThread?.get(t.id);
        return a ? { ...t, task: a } : t;
      });
      return send(res, 200, { threads: list, notice: threads.notice() ?? null, persisted: threads.persisted, problems: threads.problems(), recentContext: recent.status() });
    }
    if (url.pathname === "/threads" && req.method === "POST") {
      if (!(await owned("threads", "create"))) return;
      const input = await body();
      if (!input) return;
      try {
        return send(res, 201, { thread: svc.view(threads.create(input.title as string | undefined).id) });
      } catch (err) {
        return threadFail(err);
      }
    }
    // ---- Typed email results' actions (docs/email-results.md). Owner only, through the owner-only `integrations` port. Every action
    // names a result by conversation, message and call id; the server finds that result again in the stored conversation and pins
    // the ids to it (src/email-results.ts pinAction), so a click never reaches a message the result did not show, another account, or
    // a re-run search. Show and Draft reply never mark anything read and never send; Mark as read goes through the existing proposal
    // and confirmation policy (docs/email-mark-read.md, docs/confirmations.md).
    // ---- An edited preview of a proposed event (docs/a2ui.md "Result actions"): the title and wall-clock times the owner typed, answered
    // with the new When line and Google Calendar handoff link as a surface. A pure calculation: it reads no calendar and saves nothing.
    if (url.pathname === "/calendar/plan-preview") {
      if (req.method !== "POST") return send(res, 405, { error: "Use POST for this route." });
      if (!(await owned("integrations", "calendar_plan_preview"))) return;
      const input = await body();
      if (!input) return;
      const text = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : "");
      const plan = { title: text(input.title, 200), date: text(input.date, 10), startTime: text(input.startTime, 5), endTime: text(input.endTime, 5), zone: text(input.zone, 64) };
      const handoff = gcalHandoffLink(plan);
      const when = planWhen(plan.date, plan.startTime, plan.endTime);
      if (!handoff || !when) return send(res, 400, { error: "Check the title and times: events are planned within one day, so the end must be after the start and before midnight. Nothing was changed." });
      return send(res, 200, { surface: planPreviewSurface(text(input.result, 80) || "plan", { title: plan.title.replace(/\s+/g, " ").trim(), when, zone: plan.zone, handoff }), saved: false });
    }
    // `/email/draft-form` answers with the form "Draft reply" opens, as a surface: it reads and saves nothing, and is pinned to the
    // stored result exactly like the save itself.
    if (url.pathname === "/email/show" || url.pathname === "/email/draft" || url.pathname === "/email/draft-form" || url.pathname === "/email/mark-read") {
      const form = url.pathname === "/email/draft-form";
      const action = url.pathname === "/email/show" ? "email_show" : url.pathname === "/email/draft" || form ? "email_draft" : "email_mark_read";
      if (req.method !== "POST") return send(res, 405, { error: "Use POST for this route." });
      if (!(await owned("integrations", action))) return;
      if (!integrations) return send(res, 503, { error: "Email is not enabled on this install." });
      const input = await body();
      if (!input) return;
      const out = await emailResultAction(action, form, input);
      return send(res, out.code, out.body);
    }

    if (url.pathname === "/threads/notice/ack" && req.method === "POST") {
      if (!(await owned("threads", "notice"))) return;
      threads.ackNotice();
      return send(res, 200, { notice: null });
    }
    if (threadMatch) {
      const [, id, action] = threadMatch;
      const method = action === undefined ? "GET" : "POST";
      if (req.method !== method) return send(res, 405, { error: `Use ${method} for this route.` });
      if (!(await owned("threads", action ?? "open"))) return;
      // The same verified identity the route check used, passed on to anything this request triggers.
      const callerIsOwner = await isOwnerOf(req);
      if (!isThreadId(id) || !threads.get(id)) return send(res, 404, { error: "No thread with that id." });
      try {
        if (!action) return send(res, 200, { thread: { ...svc.view(id), ...(taskOfThread(id) ? { task: taskOfThread(id) } : {}) } });
        const input = await body();
        if (!input) return;
        if (action === "rename") {
          threads.rename(id, input.title);
          return send(res, 200, { thread: svc.view(id) });
        }
        if (action === "archive") {
          const archived = input.archived !== false;
          threads.archive(id, archived);
          // Archiving a notable thread is a moment to refresh the rolling note. A task's session never feeds it: what a task did reaches
          // other conversations only through the supervisor's own tools (docs/adr/0003-supervised-tasks.md, "Isolation").
          if (archived && !taskOfThread(id)) recent.consider(id, { force: true, isOwner: callerIsOwner });
          return send(res, 200, { thread: svc.view(id) });
        }
        const text = typeof input.text === "string" ? input.text.trim() : "";
        const withPhotos = Array.isArray(input.attachments) && input.attachments.length > 0;
        if (tooMany(input)) return send(res, 400, { error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} photos per message. Nothing was sent.` });
        if ((!text && !withPhotos) || text.length > MAX_MESSAGE_CHARS) return send(res, 400, { error: `Send {text}: 1-${MAX_MESSAGE_CHARS} characters (or photos with optional text).` });
        const decision = decide("channel", "chat", false);
        audit("channel", "chat", decision);
        if (!decision.allow) return send(res, 403, { error: decision.reason });
        if (threads.isBusy(id)) return send(res, 409, { error: "A reply is already in progress in this thread." });
        if (threads.get(id)?.archived) return send(res, 409, { error: "This thread is archived. Restore it to continue." });
        // A task's session: Rai's message is admitted by the task record and answered with the task's context (src/task-supervisor.ts
        // humanTurn), with the task-scoped memory policy (src/task-context.ts). Any other thread: an ordinary chat turn, unchanged. A task
        // store that cannot be read makes a task's session fail closed rather than answer as an ordinary chat without the policy.
        let task: ReturnType<typeof tasks.byThread>;
        try {
          task = tasks.byThread(id);
        } catch (err) {
          const th = threads.get(id);
          const taskSession = th?.taskSession === true || /^Task: /.test(th?.title ?? "");
          if (!taskSession) task = undefined;
          else if (err instanceof TaskError) return send(res, err.code, { error: `This is a task's session and ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)} Nothing was sent.` });
          else throw err;
        }
        const prep = await prepare(callerIsOwner, text, "chat", chatSessionId(id), { taskSession: Boolean(task) });
        const photos = photosOf(input, chatScope(id));
        if (!photos) return;
        let out;
        try {
          const base = { notes: prep.notes, memory: prep.used, limits: prep.current, tools: prep.offered, allow: allowAgent(callerIsOwner), isOwner: callerIsOwner, ...(photos.refs.length ? { attachments: photos.refs } : {}) };
          out = task ? await supervisor.humanTurn(task.id, text, base) : await svc.turn(id, text, base);
        } catch (err) {
          photos.release(() => hasRefs(threads.get(id)?.messages ?? [], photos.refs));
          if (err instanceof TaskError) return send(res, err.code, { error: err.message });
          throw err;
        }
        const linked = taskOfThread(id);
        return send(res, out.error ? 502 : 200, { thread: { ...out.thread, ...(linked ? { task: linked } : {}) }, limits: prep.current, ...(out.error ? { error: out.error } : {}) });
      } catch (err) {
        return threadFail(err);
      }
    }

    // ---- Supervised tasks (owner only, every route; docs/adr/0003-supervised-tasks.md). Rai's own actions: list, inspect, create,
    // steer, pause, resume, cancel, run one turn, attest evidence, answer a request, sync to the vault, and mark done (evidence-gated).
    // Every mutation names the rev it was based on; a stale one is refused (409) and changes nothing.
    // Repair 4: the attention summary for the pages (badges, the Assistant page's list), and Rai's controls for the supervisor wake.
    if (url.pathname === "/tasks/attention" || url.pathname === "/tasks/wake" || url.pathname === "/tasks/wake/pause") {
      const action = url.pathname === "/tasks/attention" ? "attention-summary" : url.pathname === "/tasks/wake" ? (req.method === "POST" ? "wake-set" : "wake") : "wake-pause";
      const method = action === "attention-summary" || action === "wake" ? "GET" : "POST";
      if (req.method !== method) return send(res, 405, { error: `Use ${method} for this route.` });
      if (!(await owned("tasks", action))) return;
      try {
        if (action === "attention-summary") return send(res, 200, { ...supervisor.attentionSummary(), wake: wake.view() });
        if (action === "wake") return send(res, 200, { wake: wake.view() });
        const input = await body();
        if (!input) return;
        const human: Provenance = { actor: "human", via: "task-panel" };
        if (typeof input.enabled !== "boolean" && action === "wake-set") return send(res, 400, { error: "Send {enabled: true|false, perDay?}." });
        if (typeof input.paused !== "boolean" && action === "wake-pause") return send(res, 400, { error: "Send {paused: true|false, reason?}." });
        const r = action === "wake-set" ? wake.setOptIn(input.enabled as boolean, human, input.perDay) : wake.setPaused(input.paused as boolean, human, input.reason);
        return send(res, 200, { changed: r.changed, wake: r.view });
      } catch (err) {
        if (err instanceof TaskError) return send(res, err.code, { error: err.message });
        throw err;
      }
    }
    const taskMatch = url.pathname === "/tasks/projects" ? null : url.pathname.match(/^\/tasks\/([^/]{1,80})(?:\/(steer|pause|resume|cancel|turn|complete|evidence|respond|sync|follow-up|update|attention))?$/);
    if (url.pathname === "/tasks" || url.pathname === "/tasks/projects" || taskMatch) {
      const action = url.pathname === "/tasks/projects" ? "projects" : taskMatch ? (taskMatch[2] ?? "inspect") : req.method === "POST" ? "create" : "list";
      const method = action === "list" || action === "inspect" || action === "projects" ? "GET" : "POST";
      if (req.method !== method) return send(res, 405, { error: `Use ${method} for this route.` });
      if (!(await owned("tasks", action))) return;
      const human: Provenance = { actor: "human", via: "task-panel" };
      try {
        if (action === "list") return send(res, 200, { tasks: tasks.all().map((t) => supervisor.view(t, "summary")), status: tasks.status(), turnsRunning: supervisor.runningCount(), routing: taskRoutes.describe(), wake: wake.view() });
        // Read-only reconciliation by project (Repair 3): writes nothing, syncs nothing.
        if (action === "projects") return send(res, 200, supervisor.projectStatus({ project: url.searchParams.get("project") ?? undefined, includeClosed: url.searchParams.get("closed") === "1" }));
        if (action === "create") {
          const input = await body();
          if (!input) return;
          const parsed = parseCreate(input as never, clock());
          const r = tasks.create(parsed, { actor: "human", via: "api" }, () => threads.create(`Task: ${parsed.title}`, { taskSession: true }).id);
          return send(res, r.duplicate ? 200 : 201, { task: supervisor.view(r.task), duplicate: r.duplicate });
        }
        const id = taskMatch![1]!;
        if (!isTaskId(id) || !tasks.get(id)) return send(res, 404, { error: "No task with that id." });
        if (action === "inspect") return send(res, 200, { task: supervisor.view(tasks.get(id)!) });
        const input = await body();
        if (!input) return;
        // Acknowledging an attention item is bookkeeping about the item, not a change to the task, so it needs no rev (Repair 3).
        if (action === "attention") {
          const r = tasks.acknowledge(id, input.attention, human, input.note);
          return send(res, 200, { task: supervisor.view(r.task), attention: r.item.id, state: r.item.state, duplicate: r.duplicate });
        }
        const rev = tasks.requireRev(input.rev);
        const key = typeof input.requestId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(input.requestId) ? `owner:${input.requestId}` : undefined;
        if (action === "steer") {
          const r = tasks.steer(id, rev, input.text, human, key);
          return send(res, r.duplicate ? 200 : 201, { task: supervisor.view(r.task), instruction: r.instruction.v, duplicate: r.duplicate });
        }
        if (action === "pause" || action === "resume" || action === "cancel") {
          const r = supervisor.setLifecycle(id, rev, action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled", human, input.reason);
          return send(res, 200, { task: supervisor.view(r.task), stoppedRunningTurn: r.stoppedRunningTurn, ...("cancellation" in r ? { cancellation: r.cancellation } : {}) });
        }
        if (action === "turn") {
          const r = await supervisor.startTurn(id, { trigger: human, isOwner: true, expectRev: rev, key });
          return send(res, r.duplicate ? 200 : 202, { task: supervisor.view(tasks.get(id)!), turn: r.turn.n, duplicate: r.duplicate, note: "The turn runs in the task's session; its outcome is not known yet." });
        }
        if (action === "complete") return send(res, 200, { task: supervisor.view(tasks.complete(id, rev, human, taskObservers)) });
        // Rai's per-task opt-in to automatic follow-up (on or off). Only this owner route can turn it on.
        if (action === "follow-up") {
          if (typeof input.enabled !== "boolean") return send(res, 400, { error: "Send {rev, enabled: true|false, perDay?}." });
          const r = tasks.setAutoDetailed(id, rev, input.enabled, human, input.perDay);
          return send(res, 200, { task: supervisor.view(r.task), changed: r.changed, ...(r.ignored.length ? { ignored: r.ignored, note: "perDay is not used when turning automatic follow-up off; it was neither checked nor applied." } : {}) });
        }
        // Rai's own edit of the task's plan (Repair 3): next action, follow-up time, project, vault link, dependencies, automatic
        // follow-up off. One atomic change; turning off what is already off changes nothing.
        if (action === "update") {
          const pick = (k: string) => (input[k] === undefined ? undefined : input[k]);
          const r = tasks.updateDetailed(id, rev, { nextAction: pick("nextAction"), followUpAt: pick("followUpAt"), followUpNote: pick("followUpNote"), project: pick("project"), vaultNote: pick("vaultNote"), vaultHeading: pick("vaultHeading"), dependsOn: pick("dependsOn"), autoFollowUp: pick("autoFollowUp") }, human);
          return send(res, 200, { task: supervisor.view(r.task), changed: r.changed, ...(r.notes.length ? { notes: r.notes } : {}) });
        }
        if (action === "evidence") {
          const r = tasks.addEvidence(id, input as { criterion: unknown; kind: unknown; ref: unknown }, human, rev);
          return send(res, r.duplicate ? 200 : 201, { task: supervisor.view(r.task), evidence: r.evidence.id, duplicate: r.duplicate });
        }
        if (action === "respond") {
          const r = supervisor.respond(id, rev, input, human);
          return send(res, 200, { task: supervisor.view(r.task), request: r.request.id, duplicate: Boolean(r.duplicate) });
        }
        const r = await tasksVault.sync(id);
        return send(res, r.state === "failed" || r.state === "blocked" || r.state === "unknown" ? 502 : 200, { task: supervisor.view(tasks.get(id)!), sync: r });
      } catch (err) {
        if (err instanceof TaskError) return send(res, err.code, { error: err.message });
        throw err;
      }
    }

    // ---- The Assistant (owner only, every route). There is exactly one conversation and the server names it: no route takes an id
    // or a path from the browser. docs/assistant.md describes the storage and the context bound.
    if (url.pathname === "/assistant" || url.pathname === "/assistant/history" || url.pathname === "/assistant/messages") {
      const route = url.pathname.slice("/assistant".length) || "/";
      const method = route === "/messages" ? "POST" : "GET";
      if (req.method !== method) return send(res, 405, { error: `Use ${method} for this route.` });
      if (!(await owned("assistant", route === "/" ? "open" : route.slice(1)))) return;
      const callerIsOwner = await isOwnerOf(req);
      let assistantPhotos: ReturnType<typeof photosOf>;
      try {
        if (route === "/") return send(res, 200, { assistant: assistantView() });
        if (route === "/history") {
          const before = Number(url.searchParams.get("before"));
          const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit")) || 10));
          const page = assistant.archivePage(Number.isSafeInteger(before) && before > 0 ? before : undefined, limit);
          return send(res, 200, { chunks: page.chunks.map(chunkView), more: page.more });
        }
        const input = await body();
        if (!input) return;
        const text = typeof input.text === "string" ? input.text.trim() : "";
        const withPhotos = Array.isArray(input.attachments) && input.attachments.length > 0;
        if (tooMany(input)) return send(res, 400, { error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} photos per message. Nothing was sent.` });
        if ((!text && !withPhotos) || text.length > MAX_MESSAGE_CHARS) return send(res, 400, { error: `Send {text}: 1-${MAX_MESSAGE_CHARS} characters (or photos with optional text).` });
        const decision = decide("channel", "chat", false);
        audit("channel", "chat", decision);
        if (!decision.allow) return send(res, 403, { error: decision.reason });
        // Refused before any vault search or model call when a reply is already running (another tab or device): nothing is queued.
        if (assistant.isBusy(ASSISTANT_ID)) return send(res, 409, { error: "A reply is already in progress in the Assistant (maybe from another tab or device). Nothing was sent; wait for it and send again.", assistant: assistantView() });
        // The page sends an id with each send. A browser can silently repeat a POST whose connection dropped; a repeat of a send
        // that already started a turn is refused, never run twice.
        const requestId = typeof input.requestId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(input.requestId) ? input.requestId : undefined;
        const duplicate = () => send(res, 409, { error: "This message was already received (the browser repeated the request). It was not run again.", duplicate: true, assistant: assistantView() });
        if (requestId && assistant.seenRequest(requestId)) return duplicate();
        const prep = await prepare(callerIsOwner, text, "assistant", assistantSessionId());
        if (requestId && assistant.seenRequest(requestId)) return duplicate();
        if (assistant.isBusy(ASSISTANT_ID)) return send(res, 409, { error: "A reply is already in progress in the Assistant (maybe from another tab or device). Nothing was sent; wait for it and send again.", assistant: assistantView() });
        const photos = photosOf(input, "assistant");
        if (!photos) return;
        assistantPhotos = photos;
        // Set immediately before the turn, which takes the conversation at once; the only await before its first write (the rolling-summary
        // roll) runs while the turn holds it, so no other send can start a turn or take this id meanwhile.
        assistant.expectRequest(requestId);
        let out: Awaited<ReturnType<typeof asvc.turn>>;
        // The other surfaces (a chat channel) show this turn as it happens. Showing it never changes the page's answer: every call
        // into the channel is guarded, and the channel is always told the turn ended.
        let shown: ReturnType<NonNullable<NonNullable<typeof channels>["mirror"]>>;
        try {
          // The photos sent with this message, for a channel that shows photos: read from the attachment store, in the Assistant's
          // own scope, only when the channel asks (it does not when photos are off for it). They are the ones this request, made by
          // the verified owner, just bound to its own message; a file that is missing or damaged is left out.
          const sentRefs = photos.refs;
          const images = () => sentRefs.flatMap((r) => {
            const got = attachments.load(r.id, "assistant");
            return got.ok ? [got.bytes] : [];
          });
          shown = channels?.mirror?.({ text, photos: sentRefs.length, ...(sentRefs.length ? { images } : {}) });
        } catch {
          shown = undefined;
        }
        const tell = (turn: Parameters<NonNullable<typeof shown>["done"]>[0]) => {
          try {
            shown?.done(turn);
          } catch {
            // Mirroring to a channel never changes the page's answer.
          }
        };
        try {
          out = await asvc.turn(ASSISTANT_ID, text, { notes: [boundNotes(prep.notes), prep.digest].filter(Boolean).join("\n\n") || undefined, memory: prep.used, limits: prep.current, tools: prep.offered, allow: allowAgent(callerIsOwner, "assistant"), isOwner: callerIsOwner, origin: "web", ...(photos.refs.length ? { attachments: photos.refs } : {}),
            // Tool names go to the channel under the page's own rule for tool details (viewDiagnostics); otherwise a count.
            ...(shown?.onStep ? { onStep: (step: { name: string; ok: boolean }) => shown!.onStep!(viewDiagnostics ? { name: step.name, ok: step.ok } : { ok: step.ok }) } : {}) });
        } catch (e) {
          tell({ error: e instanceof ThreadError ? e.message : "The reply could not be completed." });
          supervisor.undelivered(prep.taskDelivery, e instanceof Error ? e.message : "the Assistant turn failed");
          throw e;
        }
        // Repair 4: task attention counts as delivered only when the turn that carried it completed.
        if (out.error) supervisor.undelivered(prep.taskDelivery, out.error);
        else supervisor.delivered(prep.taskDelivery);
        // The turn's end may have rolled the page (archived chunks): summarize them now, in the background, so the next turn rarely waits.
        // The next turn's own roll waits for this one (rolls are serialized). Failures are reported in the summary block, never thrown.
        void summaries.roll().catch(() => undefined);
        try {
          const { reply, surfaces } = lastReply();
          const w = channelWaiting(reply?.cards ?? []);
          tell({ ...(reply?.text ? { reply: reply.text } : {}), ...(out.error ? { error: out.error } : {}), ...(w.webOnly ? { proposals: w.webOnly } : {}), ...(w.cards.length ? { cards: w.cards } : {}), ...(surfaces.length ? { surfaces } : {}) });
        } catch {
          tell({ error: "The reply could not be read back. It is in the web app." });
        }
        return send(res, out.error ? 502 : 200, { assistant: assistantView(), limits: prep.current, ...(out.error ? { error: out.error } : {}) });
      } catch (err) {
        assistant.expectRequest(undefined);
        const bound = assistantPhotos;
        bound?.release(() => hasRefs(assistant.active().flatMap((c) => c.messages), bound.refs));
        if (err instanceof ThreadError) return send(res, err.code, { error: err.message, ...(err.code === 409 ? { assistant: assistantView() } : {}) });
        return send(res, 500, { error: "Could not save the Assistant conversation. Nothing more was changed." });
      }
    }

    // ---- The left sidebar (docs/sidebar.md): GET only, owner only. Projects, plan and files come from the vault snapshot memory
    // search reads (read-only, masked); the images are the photos the Assistant may show (every owner conversation that still
    // exists, archived ones aside), each fetched through /assistant/photos/<ref>, which re-authorizes it. A vault that cannot be
    // read is reported in `vault.error` with the photos still listed; nothing is made up in its place.
    // ---- Saving a note from the file viewer (docs/file-viewer.md): owner only, and only through the vault write pipeline the chat
    // tools use (vaultEdits.apply, one `rewrite_note` edit: same policy, proposals, secret refusal, Log line and verification). The
    // page quotes the note's hash from GET /sidebar/note; a note that changed, is masked on the page or was cut is refused.
    if (url.pathname === "/sidebar/note" && req.method === "POST") {
      if (!(await owned("vault", "editor-save"))) return;
      if (!vaultEdits) return send(res, 503, { error: "Vault writes are not enabled on this ORBIT. Nothing was written." });
      const input = await body();
      if (!input) return;
      await memory.refresh?.(60_000);
      let notes: ReadonlyMap<string, string>;
      try {
        if (!memory.notes) throw new Error("this vault copy cannot list its notes");
        notes = memory.notes().value;
      } catch (err) {
        return send(res, 503, { error: `The vault could not be read, so nothing was written: ${err instanceof Error ? err.message : String(err)}` });
      }
      const plan = sidebarSave(notes, input);
      if (!plan.ok) return send(res, plan.code, { error: plan.error });
      if (plan.unchanged) return send(res, 200, { status: "unchanged", saved: false, note: "The note already says this; nothing was written." });
      try {
        const out = await vaultEdits.apply("rewrite_note", { path: plan.path, expectSha: plan.expectSha, text: plan.text });
        const v = out.value as Record<string, unknown>;
        if (v.status === "committed") return send(res, 200, { status: "committed", saved: true, commit: v.commit, source: out.source });
        if (v.status === "pending-confirmation") return send(res, 202, { status: "pending-confirmation", saved: false, proposalId: v.proposalId, summary: v.summary, reasons: v.reasons, expiresAt: v.expiresAt });
        return send(res, 502, { error: "The vault write gave an answer ORBIT does not recognise. Treat it as NOT saved." });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = /^NOT saved \((conflict|precondition_failed)\)/.test(message) ? 409 : /^NOT saved \(/.test(message) ? 422 : 502;
        return send(res, code, { error: message.slice(0, 600) });
      }
    }
    if (url.pathname === "/sidebar" || url.pathname === "/sidebar/note" || url.pathname === "/sidebar/project") {
      if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
      if (!(await owned("memory", "read"))) return;
      await memory.refresh?.(60_000);
      let notes: ReadonlyMap<string, string> | undefined;
      let source: string | undefined;
      let vaultError: string | undefined;
      try {
        if (!memory.notes) throw new Error("this vault copy cannot list its notes");
        const r = memory.notes();
        notes = r.value;
        source = r.source;
      } catch (err) {
        vaultError = `The vault could not be read: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (url.pathname === "/sidebar/note") {
        if (!notes) return send(res, 503, { error: vaultError });
        const note = sidebarNote(notes, url.searchParams.get("path") ?? "");
        return note ? send(res, 200, { note, source, writable: Boolean(vaultEdits) }) : send(res, 404, { error: "No such note in the vault." });
      }
      // One project's Plan detail (docs/plan.md): read from its hub note and the tasks that name it.
      if (url.pathname === "/sidebar/project") {
        if (!notes) return send(res, 503, { error: vaultError });
        const project = projectDetail(notes, url.searchParams.get("id") ?? "");
        return project ? send(res, 200, { project, today: dayIn(new Date()), source }) : send(res, 404, { error: "No such project in the vault (Projects/)." });
      }
      let photos: SidebarPhoto[] = [];
      const located = new Map<string, Located>();
      let photoError: string | undefined;
      const ownerCall = await isOwnerOf(req);
      // Listing photos across conversations is attachment reading and session reading (as for the photo tools); both are audited.
      const photoRead = decide("attachments", "read", ownerCall);
      audit("attachments", "read", photoRead);
      const sessionRead = photoRead.allow ? decide("sessions", "read", ownerCall) : undefined;
      if (sessionRead) audit("sessions", "read", sessionRead);
      if (photoRead.allow && sessionRead?.allow) {
        try {
          photos = reachablePhotos({ attachments, sources: photoSources }, assistantSessionId(), false).photos.map((l) => (located.set(l.ref, l), {
            ref: l.ref,
            sentAt: l.sentAt,
            sentLocal: localTime(l.sentAt, ZONE),
            caption: l.message?.caption ?? l.imported?.caption ?? "",
            conversation: { id: l.conversation.id, kind: l.conversation.kind, title: l.conversation.title },
            present: attachments.present(l.meta.id, l.meta.scope),
          }));
        } catch {
          photoError = "The photos could not be listed.";
        }
      }
      const project = url.searchParams.get("project") || undefined;
      const imagesPage = Number(url.searchParams.get("images") ?? "1");
      // The AI badge: counted only for the photos on the page shown, from the records the Assistant may read (photos_recall's read).
      const aiOf = (ref: string) => {
        const l = located.get(ref);
        try {
          return l ? aiCounts(photoObservations, observationSources, assistantSessionId(), l) : undefined;
        } catch {
          return undefined;
        }
      };
      const view = sidebarView(notes, photos, project, { imagesPage: Number.isInteger(imagesPage) ? imagesPage : 1, aiOf });
      // The Plan section's summary of the selected project (docs/plan.md), for the id the selector resolved to; none without one.
      const planSummary = notes && view.project ? (projectSummary(notes, view.project.id) ?? null) : null;
      return send(res, 200, { ...view, overview: planOverview(notes), planSummary, vault: notes ? { ok: true, source } : { ok: false, error: vaultError }, ...(photoError ? { photoError } : {}) });
    }
    // ---- The photo gallery (docs/photo-gallery.md): GET only, owner only. Listing, searching and reading a photo's records across
    // conversations is attachment reading and session reading, as for the Assistant's photo tools and the sidebar; both are audited.
    // JSON only: images are fetched through /assistant/photos/<ref>, which re-authorizes every fetch.
    const galleryRoute = url.pathname === "/gallery/photos" || url.pathname === "/gallery/search" ? url.pathname.slice(9) : /^\/gallery\/photos\/[^/]{1,80}$/.test(url.pathname) ? "detail" : undefined;
    if (galleryRoute) {
      if (req.method !== "GET") return send(res, 405, { error: "Use GET for this route." });
      // Reads are GETs, so the cross-site refusal above does not cover them. As for the other photo routes, a page on another site
      // must not be able to make Rai's browser list, read or search the photos: a search also sends its text to the embedding
      // provider when semantic search is configured.
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none") {
        audit("policy", "cross-site", { allow: false, reason: `refused a gallery read from ${site}` });
        return send(res, 403, { error: "Cross-site requests are refused." });
      }
      const ownerCall = await isOwnerOf(req);
      const photoRead = decide("attachments", "read", ownerCall);
      audit("attachments", "read", photoRead);
      if (!photoRead.allow) return send(res, 403, { error: photoRead.reason });
      const sessionRead = decide("sessions", "read", ownerCall);
      audit("sessions", "read", sessionRead);
      if (!sessionRead.allow) return send(res, 403, { error: sessionRead.reason });
      try {
        if (galleryRoute === "photos") {
          const raw = url.searchParams.get("limit");
          return send(res, 200, gallery.list({ cursor: url.searchParams.get("cursor") || undefined, limit: raw === null ? undefined : Number(raw) }));
        }
        if (galleryRoute === "search") {
          // diagnose=1 (opt-in, this owner-only route): stage counts for the semantic search; target=<ref> adds one photo's path.
          const diagnose = url.searchParams.get("diagnose") === "1" ? { ...(url.searchParams.get("target") ? { target: url.searchParams.get("target")! } : {}) } : undefined;
          return send(res, 200, await gallery.search(url.searchParams.get("q") ?? "", diagnose ? { diagnose } : {}));
        }
        const got = gallery.detail(url.pathname.slice("/gallery/photos/".length));
        return got ? send(res, 200, got) : send(res, 404, { error: "No such photo is visible to the Assistant." });
      } catch (err) {
        if (err instanceof GalleryError) return send(res, 400, { error: err.message });
        return send(res, 500, { error: "The photos could not be read." });
      }
    }
    if (url.pathname === "/notifications" && req.method === "GET") {
      if (!(await owned("notify", "inbox"))) return;
      return send(res, 200, { inbox: notify.inbox(), current: notify.current(), recent: notify.recent() });
    }
    if (url.pathname === "/notifications" && req.method === "POST") {
      if (!(await owned("notify", "send"))) return;
      const input = await body();
      if (!input) return;
      if (typeof input.text !== "string" || !input.text.trim()) return send(res, 400, { error: "A notification needs text." });
      return send(res, 201, notify.send(input.text.trim().slice(0, 2000), input.urgent === true));
    }
    const ack = url.pathname.match(/^\/notifications\/([0-9a-f-]+)\/ack$/);
    if (ack && req.method === "POST") {
      if (!(await owned("notify", "ack"))) return;
      // An empty body is an older page's ack and keeps the original receipt; {listed: true} is the listing receipt.
      // Repeating an ack is safe: the first receipt stands and the note is returned unchanged.
      const input = await body();
      if (!input) return;
      const n = notify.ack(ack[1], { listed: input.listed === true });
      return n ? send(res, 200, n) : send(res, 404, { error: "No notification with that id." });
    }
    const dismiss = url.pathname.match(/^\/notifications\/([0-9a-f-]+)\/dismiss$/);
    if (dismiss && req.method === "POST") {
      if (!(await owned("notify", "dismiss"))) return;
      // Kept in ORBIT's notification store, so `current` leaves the note out on every page, device and restart.
      // Repeating a dismissal is safe: the first one stands and the note is returned unchanged.
      const n = notify.dismiss(dismiss[1]);
      return n ? send(res, 200, n) : send(res, 404, { error: "No notification with that id." });
    }

    if (url.pathname === "/schedule" && req.method === "GET") {
      if (!(await owned("schedule", "list"))) return;
      return send(res, 200, { jobs: schedule.list() });
    }
    if (url.pathname === "/schedule" && req.method === "POST") {
      if (!(await owned("schedule", "create"))) return;
      const input = await body();
      if (!input) return;
      const job = parseJob(input as JobInput, new Date());
      return typeof job === "string" ? send(res, 400, { error: job }) : send(res, 201, schedule.add(job));
    }
    const job = url.pathname.match(/^\/schedule\/([0-9a-f-]+)$/);
    if (job && req.method === "DELETE") {
      if (!(await owned("schedule", "delete"))) return;
      return schedule.remove(job[1]) ? send(res, 200, { deleted: job[1] }) : send(res, 404, { error: "No job with that id." });
    }

    if (url.pathname === "/model/login" && (req.method === "GET" || req.method === "POST")) {
      if (!(await owned("model", req.method === "GET" ? "login-status" : "login"))) return;
      if (!model.login || !model.startLogin) return send(res, 404, { error: "This model does not use sign-in." });
      if (req.method === "GET") return send(res, 200, model.login());
      try {
        return send(res, 202, await model.startLogin());
      } catch (err) {
        return send(res, 502, { error: err instanceof Error ? err.message : "sign-in failed to start" });
      }
    }

    if (url.pathname === "/model/login/callback" && req.method === "POST") {
      if (!(await owned("model", "login"))) return;
      if (!model.finishLogin) return send(res, 404, { error: "This model does not use sign-in." });
      const input = await body();
      if (!input) return;
      if (typeof input.url !== "string") return send(res, 400, { error: "Send {url}: the address the browser landed on." });
      const login = await model.finishLogin(input.url);
      return send(res, login.state === "signed-in" ? 200 : 400, login);
    }

    if (jobs && url.pathname === "/jobs" && req.method === "GET") {
      if (!(await owned("jobs", "list"))) return;
      // The Jobs page list: every stored job, searched, filtered and paged with a cursor (src/job-detail.ts).
      if (url.searchParams.get("view") === "rows") return send(res, 200, listRows(jobs.all(), (j) => jobs.health(j), commit, parseRowQuery(url.searchParams)));
      return send(res, 200, { jobs: jobs.list().map((j) => withHealth({ ...j, ...(j.summary ? { summary: { ...j.summary, text: "" } } : {}), ...(j.launch?.dispatch ? { launch: { ...j.launch, dispatch: { ...j.launch.dispatch, brief: { ...j.launch.dispatch.brief, text: "" } } } } : {}) })) });
    }
    if (jobs && url.pathname === "/jobs/launch" && req.method === "POST") {
      if (!(await owned("jobs", "launch"))) return;
      const input = await body();
      if (!input) return;
      // Launch-time vault context export was removed (src/job-context.ts): a body that still names notes is refused, never launched without them.
      if (hasLegacyContext(input.context)) return send(res, 400, { error: LEGACY_CONTEXT_ERROR, context: { refused: true, reason: "unsupported" } });
      const result = await launchJob(String(input.routine ?? ""), typeof input.brief === "string" ? input.brief : "", undefined);
      return send(res, result.code, result.body);
    }
    // Open proposals from chat, so they can be confirmed or cancelled after the reply has scrolled away.
    if ((jobs || adminOps || sysOps || workspace?.enabled || workspaceAdmin || emailLabels || integrations?.markRead) && url.pathname === "/chat/proposals" && req.method === "GET") {
      if (!(await owned("proposals", "list"))) return;
      // A standard install lists only the proposals it may confirm (vault edits); admin ones are never made there in the first place.
      return send(res, 200, { proposals: proposals.list().filter((p) => !isAdminProposalKind(p.kind) || decide(proposalPort(p.kind), "proposals", true).allow) });
    }
    // Server operations the owner has confirmed, with what the helper observed. Owner only; refreshes in-flight ones first.
    if (adminOps && url.pathname === "/ops/admin" && req.method === "GET") {
      if (!(await owned("ops", "list"))) return;
      await adminOps.refresh();
      return send(res, 200, { operations: adminOps.list().slice().reverse() });
    }
    if (sysOps && url.pathname === "/ops/sys" && req.method === "GET") {
      if (!(await owned("ops", "list"))) return;
      await sysOps.refresh();
      return send(res, 200, { operations: sysOps.list().slice().reverse() });
    }
    // A chat proposal does nothing until Rai confirms it here; each proposal can be confirmed or cancelled once.
    // Carried out by decideProposal (above), shared with the AG-UI endpoint and the channel buttons.
    const proposalsEnabled = Boolean(jobs || adminOps || sysOps || vaultEdits || workspace?.enabled || workspaceAdmin || emailLabels || integrations?.markRead || integrations?.send);
    const proposalMatch = url.pathname.match(/^\/chat\/proposals\/([0-9a-f-]+)\/(confirm|cancel)$/);
    if (proposalsEnabled && proposalMatch && req.method === "POST") {
      const r = await decideProposal(proposalMatch[1]!, proposalMatch[2] === "confirm", body, async (port, action) => ((await owned(port, action)) ? undefined : SENT), () => identify(req));
      return r === SENT ? undefined : send(res, r.code, r.body);
    }

    // ---- AG-UI (src/agui.ts, docs/confirmations.md "AG-UI"): one run of a chat session over the Agent-User Interaction protocol.
    // POST a RunAgentInput; the answer is a text/event-stream of AG-UI events. A user message runs the same turn as
    // POST /threads/:id/messages (same owner check, tools, policy and records); `resume` entries and A2UI button presses are carried
    // out by decideProposal, exactly as the page's Confirm and Cancel. Everything that can refuse the run does so before the stream
    // starts, as an ordinary HTTP error; after that a failure is a RUN_ERROR event.
    if (url.pathname === "/agui" && req.method === "POST") {
      if (!(await owned("threads", "messages"))) return;
      const raw = await body();
      if (!raw) return;
      const parsed = parseRunInput(raw);
      if (!parsed.ok) return send(res, 400, { error: parsed.why });
      const run = parsed.input;
      const id = run.threadId;
      const thread = threads.get(id);
      if (!thread) return send(res, 404, { error: "No session with that id." });
      // A pressed A2UI button is checked against its own card's surface before anything else; it then counts as one more answer.
      const answers = [...run.resume];
      if (run.action !== undefined) {
        const pressed = proposalActionOf(run.action);
        if (!pressed.ok) return send(res, 400, { error: `That A2UI action was refused: ${pressed.why}.` });
        if (!answers.some((x) => x.interruptId === pressed.proposalId)) answers.push({ interruptId: pressed.proposalId, status: pressed.confirm ? "resolved" : "cancelled", payload: pressed.digest ? { digest: pressed.digest } : {} });
      }
      // A run decides only cards of its own session.
      for (const x of answers) if (threads.threadOfCard(x.interruptId) !== id) return send(res, 409, { error: `Interrupt ${x.interruptId} does not belong to this session. Nothing was done.` });
      if (run.text !== undefined) {
        if (run.text.length > MAX_MESSAGE_CHARS) return send(res, 400, { error: `A message is 1-${MAX_MESSAGE_CHARS} characters.` });
        const decision = decide("channel", "chat", false);
        audit("channel", "chat", decision);
        if (!decision.allow) return send(res, 403, { error: decision.reason });
        if (threads.isBusy(id)) return send(res, 409, { error: "A reply is already in progress in this session." });
        if (thread.archived) return send(res, 409, { error: "This session is archived. Restore it to continue." });
        // A task's session has its own admission rules (src/task-supervisor.ts humanTurn); it is written to from the page.
        let isTask = thread.taskSession === true;
        try {
          isTask = isTask || Boolean(tasks.byThread(id));
        } catch {
          isTask = isTask || /^Task: /.test(thread.title ?? "");
        }
        if (isTask) return send(res, 409, { error: "This is a task's session. Write to it from the page; AG-UI runs are for ordinary sessions." });
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
      const emit = (e: AguiEvent) => void res.write(sse(e));
      emit(runStarted(id, run.runId));
      const alive = setInterval(() => res.write(SSE_KEEPALIVE), 15_000);
      try {
        const isOwner = await isOwnerOf(req);
        const gate = async (port: string, action: string) => {
          const d = decide(port, action, isOwner);
          audit(port, action, d);
          return d.allow ? undefined : { code: 403, body: { error: d.reason } };
        };
        for (const x of answers) {
          const confirming = x.status === "resolved";
          const r = proposalsEnabled ? await decideProposal(x.interruptId, confirming, async () => x.payload, gate, () => identify(req)) : { code: 503, body: { error: "Confirmations are not enabled on this install." } };
          if (r !== SENT) emit(proposalResult(x.interruptId, confirming, r.code, r.body));
          const card = svc.view(id)?.cards.find((c) => c.id === x.interruptId);
          // AG-UI has no admin-only Details disclosure: a settled Gmail label-change card is never sent (src/post-details.ts).
          const shown = card && !settledDetailCard(card) ? cardActivity(card) : undefined;
          if (shown) emit(shown);
        }
        if (run.text !== undefined) {
          const before = thread.messages.length;
          const prep = await prepare(isOwner, run.text, "chat", chatSessionId(id));
          const out = await svc.turn(id, run.text, { notes: prep.notes, memory: prep.used, limits: prep.current, tools: prep.offered, allow: allowAgent(isOwner), isOwner });
          // Without settled Gmail label-change cards or any reference to them: AG-UI has no admin-only disclosure to put them in.
          const sent = withoutCards(out.thread.cards, out.thread.messages.slice(before), settledDetailCard);
          for (const e of messageEvents(sent.messages, sent.cards)) emit(e);
          if (out.error) {
            emit(runError(out.error, "turn_failed"));
            return;
          }
        }
        emit(runFinished(id, run.runId, svc.view(id)?.cards ?? []));
      } catch (err) {
        emit(runError(err instanceof ThreadError || err instanceof TaskError ? err.message : "The run failed inside ORBIT. Check the session before trying again.", "internal"));
      } finally {
        clearInterval(alive);
        res.end();
      }
      return;
    }
    if (jobs && url.pathname === "/jobs" && req.method === "POST") {
      if (!(await owned("jobs", "register"))) return;
      const input = await body();
      if (!input) return;
      const result = jobs.register(String(input.id ?? ""));
      if ("error" in result) return send(res, 400, { error: result.error });
      return send(res, 201, { ...result, api: publicJobUrl ?? null });
    }
    const jobMatch = url.pathname.match(/^\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(\/steer|\/events)?$/);
    if (jobs && jobMatch && req.method === "GET" && !jobMatch[2]) {
      if (!(await owned("jobs", "get"))) return;
      const job = jobs.get(jobMatch[1]);
      if (!job) return send(res, 404, { error: "No job with that id." });
      // The Jobs page's detail: sections, links, inputs and the newest page of events (src/job-detail.ts). Without `view` the raw record.
      if (url.searchParams.get("view") === "detail") {
        const openSteers = proposals.list().filter((p): p is typeof p & OpenSteerProposal => p.kind === "job_steer" && p.job === job.id);
        return send(res, 200, { ...jobDetail(job, jobs.health(job), { all: jobs.all(), routineRepo: job.launch ? research?.routineRepos?.get(job.launch.routine) : undefined, running: commit, alertDelivery: callbackAlertDelivery }, openSteers), reconciliation: reconView(job) });
      }
      return send(res, 200, withHealth(job));
    }
    // Older events of a job, newest first, from before the `before` sequence number; `next` continues further back.
    if (jobs && jobMatch && req.method === "GET" && jobMatch[2] === "/events") {
      if (!(await owned("jobs", "get"))) return;
      const job = jobs.get(jobMatch[1]);
      if (!job) return send(res, 404, { error: "No job with that id." });
      const before = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? EVENTS_DEFAULT);
      if (before !== null && !/^\d{1,9}$/.test(before)) return send(res, 400, { error: "before is an event sequence number." });
      return send(res, 200, eventsPage(job, before === null ? undefined : Number(before), Number.isInteger(limit) ? limit : EVENTS_DEFAULT));
    }
    // Owner reconciliation of an unresolved launch (src/launch-reconciliation.ts, docs/reviews/launch-reconciliation.md section 9).
    // GET: the reading and the full history. POST without `confirm`: a preview (what the entry means and does not mean) and its digest;
    // nothing is written. POST with `confirm: <digest>`: the entry is appended. Never changes the job record; never launches, retries,
    // cancels or calls the provider. The model has no tool for this.
    const reconMatch = url.pathname.match(/^\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/reconcile$/);
    if (jobs && reconMatch && (req.method === "GET" || req.method === "POST")) {
      if (!(await owned("jobs", req.method === "GET" ? "get" : "reconcile"))) return;
      const id = reconMatch[1];
      const job = jobs.get(id);
      try {
        if (req.method === "GET") {
          // A job that left the job store (it keeps the newest 200) still has its history here.
          if (!job) {
            const entries = recon.entries(id);
            return entries.length ? send(res, 200, { job: id, inJobStore: false, entries }) : send(res, 404, { error: "No job with that id." });
          }
          return send(res, 200, { job: id, inJobStore: true, dispatch: dispatchEvidence(job), reconciliation: recon.view(job) });
        }
        if (!job) return send(res, 404, { error: "No job with that id. Nothing was recorded." });
        const input = await body();
        if (!input) return;
        const { confirm, ...request } = input;
        if (confirm === undefined) return send(res, 200, { preview: recon.preview(job, request), confirmWith: "POST the same body again with confirm set to preview.digest" });
        const done = recon.confirm(job, request, confirm);
        audit("jobs", `reconcile:${done.entry.kind}`, { allow: true, reason: `owner ${done.repeated ? "repeated" : "confirmed"} reconciliation entry ${done.entry.seq} for ${id} (digest ${done.entry.digest.slice(0, 12)})` });
        return send(res, done.repeated ? 200 : 201, { entry: done.entry, repeated: done.repeated, reconciliation: recon.view(job) });
      } catch (e) {
        if (e instanceof ReconcileError) return send(res, e.code, { error: e.message });
        throw e;
      }
    }
    if (jobs && jobMatch && req.method === "POST" && jobMatch[2] === "/steer") {
      if (!(await owned("jobs", "steer"))) return;
      const input = await body();
      if (!input) return;
      if (typeof input.text !== "string" || !input.text.trim()) return send(res, 400, { error: "A steer needs text." });
      const steer = jobs.steer(jobMatch[1], input.text.trim(), { source: "owner" });
      return steer ? send(res, 201, steer) : send(res, 404, { error: "No job with that id." });
    }

    if (url.pathname === "/nodes" && req.method === "GET") {
      if (!(await owned("nodes", "list"))) return;
      return send(res, 200, nodes.list());
    }

    if (url.pathname === "/tools" && req.method === "GET") {
      if (!(await owned("tools", "list"))) return;
      return send(res, 200, { tools: tools.list() });
    }
    const toolMatch = url.pathname.match(/^\/tools\/([a-z0-9-]+)$/);
    if (toolMatch && req.method === "POST") {
      if (!(await owned("tools", "call"))) return;
      const tool = tools.get(toolMatch[1]);
      if (!tool) return send(res, 404, { error: `No tool named ${toolMatch[1]}.` });
      if (!tool.readOnly) return send(res, 403, { error: `${tool.name} is not read-only, so it is refused until approvals exist.` });
      const input = await body();
      if (!input) return;
      const invalid = tool.validate(input);
      if (invalid) return send(res, 400, { error: invalid });
      try {
        return send(res, 200, await tools.call(tool.name, input));
      } catch (err) {
        return send(res, 502, { error: err instanceof Error ? err.message : "tool failed" });
      }
    }

    if (url.pathname === "/runs" && req.method === "GET") {
      if (!(await owned("runs", "list"))) return;
      return send(res, 200, { workers: runs.workers(), runs: runs.list() });
    }
    if (url.pathname === "/runs" && req.method === "POST") {
      if (!(await owned("runs", "submit"))) return;
      const input = await body();
      if (!input) return;
      const worker = typeof input.worker === "string" ? input.worker : "";
      const args = typeof input.input === "object" && input.input !== null ? (input.input as Record<string, unknown>) : {};
      const key = typeof input.key === "string" ? input.key : undefined;
      const result = runs.submit(worker, args, key);
      if (result.error) return send(res, 400, { error: result.error });
      runs.pump();
      return send(res, result.deduped ? 200 : 202, { ...runs.get(result.run!.id), deduped: result.deduped === true });
    }
    const runMatch = url.pathname.match(/^\/runs\/([0-9a-f-]+)(\/cancel)?$/);
    if (runMatch && req.method === "GET" && !runMatch[2]) {
      if (!(await owned("runs", "get"))) return;
      const run = runs.get(runMatch[1]);
      return run ? send(res, 200, run) : send(res, 404, { error: "No run with that id." });
    }
    if (runMatch && req.method === "POST" && runMatch[2]) {
      if (!(await owned("runs", "cancel"))) return;
      const run = runs.cancel(runMatch[1]);
      return run ? send(res, 200, run) : send(res, 409, { error: "That run cannot be cancelled now." });
    }

    const match = url.pathname.match(/^\/ports\/([a-z]+)\/([a-z]+)$/);
    if (req.method === "POST" && match) {
      const [, name, action] = match;
      const decision = decide(name, action, await isOwnerOf(req));
      audit(name, action, decision);
      if (!decision.allow) return send(res, 403, { error: decision.reason });
      let input: { query?: unknown; path?: unknown };
      try {
        input = (await readJson(req)) as typeof input;
      } catch {
        return send(res, 400, { error: "Body must be JSON under 64 KB." });
      }
      if (name === "memory") {
        try {
          if (action === "search" && typeof input.query === "string") return send(res, 200, memory.search(input.query));
          if (action === "read" && typeof input.path === "string") return send(res, 200, memory.read(input.path));
          if (action === "describe") return send(res, 200, { value: memory.status(), provenance: "live", source: "memory" });
        } catch (err) {
          return send(res, 404, { error: err instanceof Error ? err.message : "memory error" });
        }
        return send(res, 400, { error: "memory supports search {query}, read {path} and describe." });
      }
      const port = byName.get(name);
      if (!port) return send(res, 404, { error: `No port named ${name}` });
      return send(res, 200, port.call(action, input));
    }

    return send(res, 404, { error: "Not found" });
  });
  // Post-deploy smoke checks start as soon as the service can accept requests, with no user activity. Not awaited: the suite has its
  // own deadlines and never holds up listening or any request. start() is single-flight, so a second "listening" runs nothing new.
  if (smoke) server.once("listening", () => void smoke.start());
  // The follow-up scheduler ticks only while the server listens, and only when switched on.
  server.once("listening", () => {
    followUps.start(taskFollowUps?.tickMs);
    wake.start(supervisorWakeArg?.tickMs);
  });
  server.once("close", () => {
    followUps.stop();
    wake.stop();
  });
  return server;
}

// Photo capability for /status: what the running process would do with a photo now, and why. Model id, capability, source and
// freshness only: no evidence prose, no credentials. orbit_config_view has the full resolution for the owner.
export function photoStatus(model: ModelPort) {
  const s = model.images?.();
  if (!s) return { ok: false, capability: "unknown", blocking: "blocked locally: the connected model adapter does not take photos" };
  return { ok: s.ok, capability: s.capability ?? (s.ok ? "supported" : "unknown"), ...(s.resolution ? resolutionSummary(s.resolution) : {}), blocking: s.ok ? undefined : `blocked locally: ${s.detail.slice(0, 300)}` };
}
