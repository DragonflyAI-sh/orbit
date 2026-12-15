import { PERSONA } from "./persona.ts";

export type Decision = { allow: boolean; reason: string };

// What this install is allowed to be (persona.json "role", src/persona.ts). Trusted server-side configuration only: it is read from the
// instance's own persona at startup, never from a request, a prompt, model output or a client flag. An instance that does not say
// "admin" is a standard (non-admin) install: fail closed. ORBIT is the admin install; Nova and later specializations are standard
// installs. Being the admin install does not approve anything by itself: every privileged action keeps its owner confirmation.
export type InstanceRole = "admin" | "standard";
export const INSTANCE_ROLES: readonly InstanceRole[] = ["admin", "standard"];

// Ports only the admin install has: Claude build/research jobs (launch, steer, register, list, the job proposals and their
// confirmation), server operations ("ops", including the host inventory), the operator workspace tools ("workspace"), pull-request
// inspection ("pulls") and the operator config view ("config"). On a standard install they are refused for everyone, the owner too.
export const ADMIN_PORTS: ReadonlySet<string> = new Set(["jobs", "ops", "workspace", "pulls", "config"]);

// Proposal kinds whose confirmation is a privileged action (approving it runs a job or changes the host). A vault edit is not: it is an
// ordinary owner action on the instance's own vault.
const ADMIN_PROPOSAL_PORTS: ReadonlyMap<string, string> = new Map([["job_launch", "jobs"], ["job_steer", "jobs"], ["ops_admin", "ops"], ["ops_sys", "ops"], ["workspace_op", "workspace"]]);

// Which admin port a chat tool belongs to, or undefined for an ordinary tool. Named by pattern so a new tool in one of these families is
// admin by default; test/instance-role.test.ts pins every exported tool-name list against it.
export function adminPortOfTool(tool: string): string | undefined {
  if (/^(job|jobs|research|routines)_/.test(tool)) return "jobs";
  if (/^ops_/.test(tool)) return "ops";
  if (/^(fs|exec|workspace)_/.test(tool)) return "workspace";
  if (/^pr_/.test(tool)) return "pulls";
  if (tool === "orbit_config_view") return "config";
  return undefined;
}

// The admin port that approving a proposal of this kind needs, or undefined for an ordinary one (a vault edit).
export const adminPortOfProposal = (kind: string): string | undefined => ADMIN_PROPOSAL_PORTS.get(kind);
export const isAdminProposalKind = (kind: string): boolean => ADMIN_PROPOSAL_PORTS.has(kind);

// Fails closed. Reads and chat replies pass; memory, vault writes, the config view, notify, schedule, runs, tools, model sign-in, nodes, jobs, pull-request inspection ("pulls"), server operations, chat threads, the Assistant conversation, session discovery and bounded reading ("sessions", offered only in the Assistant), photo attachments and photo discovery/inspection/display ("attachments"; photos_list, photos_inspect, photos_show and the observation tools photos_observe, photos_recall, photos_correct, photos_forget and photos_label, and the Assistant's photo display route, in the Assistant also need "sessions"), chat tool calls ("agent"), chat proposals ("proposals"), the workspace tools and their confirmations ("workspace", docs/workspace-tools.md), and supervised tasks ("tasks", docs/adr/0003-supervised-tasks.md) need the owner; everything else waits for real approvals.
// On top of that, the admin ports (and the chat tools that belong to them) need the admin install (`role`, see InstanceRole above).
const OPEN_ACTIONS = new Set(["describe", "chat"]);
const OWNER_PORTS = new Set(["integrations", "memory", "notify", "schedule", "runs", "tools", "model", "nodes", "jobs", "ops", "agent", "threads", "assistant", "vault", "config", "pulls", "sessions", "attachments", "workspace", "tasks", "proposals"]);

export function decide(port: string, action: string, isOwner: boolean, role: InstanceRole = PERSONA.role): Decision {
  if (role !== "admin") {
    const admin = ADMIN_PORTS.has(port) ? port : port === "agent" ? adminPortOfTool(action) : undefined;
    if (admin && action !== "describe") return { allow: false, reason: `${port}.${action} is refused: ${admin} is only available on the admin install, and this is a standard install` };
  }
  if (OWNER_PORTS.has(port) && action !== "describe") {
    return isOwner
      ? { allow: true, reason: `${port}.${action} is allowed for the owner` }
      : { allow: false, reason: `${port}.${action} is refused: only the owner can use ${port}` };
  }
  return OPEN_ACTIONS.has(action) || OWNER_PORTS.has(port)
    ? { allow: true, reason: `${action} has no effect outside ORBIT` }
    : { allow: false, reason: `${port}.${action} is refused: approvals are not built yet` };
}
