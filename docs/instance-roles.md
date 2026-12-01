# Instance roles: the admin / standard boundary

Each install of the platform is either the **admin** install (ORBIT) or a **standard** install (Nova and any later
specialization). They are separate installs with separate owners, state and credentials; this is not multitenancy.

## Where the role comes from

`persona/persona.json` `"role"`: `"admin"` or `"standard"` (src/persona.ts). It is trusted startup configuration that only
the instance repo sets, so it is never read from a request, a prompt, model output, a client flag or a header.

- Missing: `standard` (fails closed).
- Anything other than the two literals (`"Admin"`, `true`, ...): startup stops, as for any invalid persona value.
- `GET /status` (the `policy` port) and the startup log say which role is running.

## What a standard install refuses

`src/policy.ts` `decide(port, action, isOwner, role)` refuses the admin ports to everyone on a standard install, the owner
included:

| Port | Covers |
| --- | --- |
| `jobs` | Claude build and research jobs: launch, register, steer, list and read, the job proposal tools, and approving a `job_launch` / `job_steer` proposal |
| `ops` | server operations (`ops_*` tools including the host inventory, `/ops/*`), approving `ops_admin` / `ops_sys` proposals |
| `workspace` | the operator workspace file and exec tools and their `workspace_op` approvals |
| `pulls` | pull-request inspection (`pr_*`) |
| `config` | the operator config view (`orbit_config_view`) |

It is enforced at three layers, all server-side:

1. **Tool registration** (`prepare` in src/server.ts): the admin tools are never offered to the model, and the model is told
   they are not available on this install.
2. **Dispatch** (`allowAgent`): a call that names an admin tool anyway is refused by `decide("agent", tool)`, which classifies
   tools with `adminPortOfTool` (by family, so a new `job_*`, `ops_*`, `fs_*`/`exec_*`/`workspace_*` or `pr_*` tool is admin by
   default).
3. **Routes** (`owned`): `/jobs*` and `/ops/*` are refused. Proposals are listed and confirmed through the owner-only
   `proposals` port, and confirming or cancelling a privileged kind (`adminPortOfProposal`) also needs that kind's admin port.
   The kind is read from the stored proposal, never from the request. The job listener (`ORBIT_INGRESS_PORT`) does not start.

Ordinary owner tools are unchanged on a standard install: memory, vault edits and their confirmation, notify, schedule, runs,
threads, the Assistant, sessions, photos, calendar, email and supervised tasks.

## The admin install

The admin role does not approve anything on its own. Every privileged action on ORBIT is still owner-only and still behind
its existing confirmation: `job_launch` only proposes, and only the owner's Confirm launches; server and workspace operations
keep their digests.

## Follow-up configuration in the instance repos (not done by this change)

These go in the instance repos, through their own pull requests:

- **`DragonflyAI-sh/orbit`**: add `"role": "admin"` to `persona/persona.json` **before or together with** the platform sync that
  brings this change in. Without it ORBIT starts as a standard install, and its jobs, server operations, workspace tools, PR
  inspection and config view are refused until the line is added.
- **`DragonflyAI-sh/nova`**: nothing is required (a missing role is standard). Adding `"role": "standard"` makes it explicit.
