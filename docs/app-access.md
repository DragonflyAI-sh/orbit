# App access: how a client app reaches an instance

A client app (the Tauri mobile and desktop app, repository `agent-app`) is one more front door to an instance, beside the web
page and Discord. This page says how it is let in today, and where another way of proving identity would be added later.

## Today: the tailnet, and nothing else

Nothing about who gets in has changed. A device must be on the tailnet, and the instance asks its local `tailscaled` who owns
the node a request came from (`tailscaleIdentify`, src/identity.ts). That login is compared with the configured owner
(`isOwnerOf`, src/server.ts) and every privileged route goes through `decide` (src/policy.ts). There are no accounts, sessions,
cookies, tokens or pairing codes, and no public endpoint for the app.

The app makes its requests from its native side, not from a web view, so they carry no `Origin` and pass the cross-site guard
at the top of the request handler unchanged. The guard is not loosened for the app.

## The seam: `identifyChain`

`Identify` (src/identity.ts) is the one question "who is this request from", answered with a login or `undefined`. src/main.ts
builds it as a chain of named methods:

```ts
identify: identifyChain([{ name: "tailnet", identify: tailscaleIdentify() }])
```

Rules of the chain, pinned by test/app-access.test.ts:

- Methods are tried in order; the first that names a login answers.
- A method that throws, rejects, does not settle within its deadline (3 seconds), or returns anything but a non-empty string
  counts as unknown for that method.
- When no method answers, the chain answers `undefined`, which every caller treats as not the owner. An empty chain
  identifies nobody.
- Method names are lowercase slugs and unique; anything else stops startup.

The chain can only say less than its methods do. It is not a way in by itself.

## `GET /app/hello`

What an app needs before it shows anything. Read-only, for anyone who can reach the port (the same audience as the page and
`GET /status`):

```json
{ "api": 1, "id": "nova", "name": "Nova", "role": "standard", "auth": ["tailnet"], "owner": true }
```

| Field | Meaning |
| --- | --- |
| `api` | The version of the routes an app is written against (`APP_API_VERSION`). |
| `id`, `name`, `role` | The instance's persona id, display name and role (docs/instance-roles.md). |
| `auth` | The names of the identity methods this instance offers, in order. |
| `owner` | Whether this request is from the owner: the same check every owner route makes. |

It never sends the owner's login, the caller's login, or anything from the state directory. `owner: false` is also the answer
when the caller cannot be identified, so the app tells a person to turn Tailscale on rather than guessing why.

## Adding a method later (not built)

A later method is one more `IdentityMethod` in the list in src/main.ts, plus whatever enrols a credential. Requirements that
any method must meet, because the owner check gates every privileged action and every confirmation:

- fail closed (unknown is `undefined`, never a guess);
- bind a credential to one device and one instance, and let the owner revoke it;
- never weaken the tailnet path, and never accept a credential in a URL;
- keep secrets out of the repository;
- if it is ever reachable from outside the tailnet, be served by its own narrow listener (as src/ingress.ts is), not by the main
  one, which serves the page and `GET /status` to anyone who can reach it.

| Method | Would be | Needs |
| --- | --- | --- |
| Device pairing | an `Identify` reading `Authorization: Bearer`, a one-time code shown on the owner's page, an owner-only device list with revoke | a hashed token store in the state directory, code expiry and rate limiting |
| Passkeys | an `Identify` backed by a session a WebAuthn ceremony created | hand-written WebAuthn verification, a stable HTTPS domain, app-to-domain association files, and a first enrolment through an already trusted path |
| Identity provider | an `Identify` that verifies a provider's ID token and maps it to the owner | client registration, key fetching and token verification, an owner mapping in configuration |

## What an app draws

A client app draws from what the routes already return, the same data the web page uses:

- **Replies and notifications** are Markdown text. Render them without parsing HTML (the page's own renderer is the `markdown` block
  in src/web/index.html).
- **Confirmation cards** carry their A2UI v1.0 surface as `a2ui` (src/a2ui.ts), on a session's cards (`GET /threads/:id`) and on the
  Assistant's (`GET /assistant`). A button press is the surface's `proposal_confirm` or `proposal_cancel` event; the app sends it to
  `POST /chat/proposals/:id/confirm` or `/cancel` with the event's `digest`, and the instance checks the owner, the digest and single
  use itself. The page's renderer is src/web/a2ui.js.

