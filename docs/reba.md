# RE/BA: Reasoning Engine for Bot Architecture

Code: `src/reba/`, `src/reasoning-effort.ts`. Tests: `test/reba-*.test.ts`. Specification it follows: "Adaptive Reasoning Runtime (ARR)", version 0.2.

RE/BA is ORBIT's own reasoning loop. It gets an answer from a cheap model, has it challenged, recomputes its arithmetic, repairs it, tries another approach when repairs stop helping, and says how far the result is proven. The model is a replaceable text processor; the loop, the checks and the limits are code.

**No measured improvement is claimed yet.** RE/BA has only run against scripted models in tests. Run the benchmark (below) before relying on it to beat the model's own reasoning.

## What ORBIT decides on each message

`src/reba/router.ts` picks one of four modes for every owner turn:

| Mode | The model's own reasoning | RE/BA | For |
| --- | --- | --- | --- |
| `none` | least the model allows | no | chat, a fact, one plain action |
| `native` | low, medium or high | no | explaining, writing, ordinary multi-step tool use |
| `reba` | least the model allows | yes | a self-contained problem with a checkable answer |
| `both` | medium or high | yes | hard and consequential, or open-ended and exacting |

In this order: what Rai says in the message ("use RE/BA", "without RE/BA", "think hard", "just answer"); a greeting or a thank-you is `none` with no model call; a fixed mode, if one is set; the decision model, in one short call; plain rules, if that call fails or takes over 6 seconds.

If the answer depends on facts ORBIT must look up, RE/BA does not run up front. ORBIT gathers the facts with its tools and then calls `reba_solve`, which is given the real results of those tool calls. ORBIT can also call `reba_solve` on any other turn when it finds it needs it.

RE/BA runs before the reply starts, so such a reply takes longer: up to `ORBIT_REBA_MAX_SECONDS`. The page shows `· RE/BA` beside the model name; hover for the outcome.

**When RE/BA cannot run** (a model error, a limit, photos in the message), or ends without an answer that holds, the model's own reasoning is used and the reply's record says why. RE/BA never fails a turn. A model that fails 3 times in a row is left alone for 10 minutes; one at its usage limit, until the reset.

**Least the model allows.** Some models refuse effort `none` (OpenAI documents this for `gpt-6.2-sol`); they are asked for `low`. Any other refused value is dropped, remembered, and the request repeated without it. The OpenRouter fallback keeps its reasoning off whatever the mode.

## One run

`src/reba/engine.ts` runs the loop, `src/reba/policy.ts` decides each step:

1. A hard problem starts with up to 3 different approaches; the first two are solved separately, at the same time. Others go straight to one attempt.
2. Free checks run at once: the requirements that have one, and every calculation the answer rests on.
3. An answer known to be wrong is repaired (at most twice). Otherwise the decision model tries to prove it wrong, once per version.
4. Two standing answers are compared in random order. A disagreement is reported with the result.
5. It stops when nothing material is left, when repairs stop helping and no approach is left, or at a limit.

| Status | Means |
| --- | --- |
| `verified` | every hard requirement passed a program's check on exactly this text, and at least one check was about its content, not only its form |
| `provisional` | breaks no check, but is **not proven**; problems a review left open are listed with it |
| `failed` | the best answer still breaks a check |
| `exhausted` | a limit ended the run before the answer was reviewed |

A model agreeing never makes a result `verified`. The status is about RE/BA's own answer: the reply ORBIT then writes is new text and is not itself checked.

## Configuration

Operator defaults, in `/opt/orbit/orbit.env` (a restart applies them). All are optional; a bad value is reported on `/status` and its default used.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ORBIT_REBA` | `auto` | `auto`: ORBIT decides. `native`, `reba`, `both`: that mode for everything but small talk. `off`: no RE/BA, no routing, requests exactly as before; chat cannot lift it |
| `ORBIT_REBA_INFERENCE_MODEL` | `gpt-6-luna` | proposes, solves, repairs |
| `ORBIT_REBA_DECISION_MODEL` | `gpt-6-luna` | routes messages, challenges and compares answers |
| `ORBIT_REBA_MODELS` | (none) | more model ids ORBIT may choose, comma-separated. Always allowed: the defaults and `main` (ORBIT's chat model) |
| `ORBIT_REBA_PAID` | off | `on` allows `openrouter` as a model: the configured OpenRouter model, under its existing ledger and caps |
| `ORBIT_REBA_MAX_CALLS` | `12` | model calls per reply |
| `ORBIT_REBA_MAX_SECONDS` | `60` | per run |
| `ORBIT_REBA_MAX_TOKENS` | `120000` | per reply |
| `ORBIT_REBA_MAX_USD` | `0.25` | per reply, at list prices |

`gpt-6-luna` was the cheapest text model on OpenAI's price list on 2026-12-27 ($0.10 in, $0.50 out per million tokens; `gpt-6.2-sol` is $2 and $10). On the ChatGPT sign-in, calls are not billed per token but do use the plan's allowance. Prices in `src/reba/config.ts` only estimate and cap.

**ORBIT's own changes.** In chat, `reba_settings` shows and changes the mode and both models, within the allowed list. They are kept in `<state>/reba-settings.json`, win over `orbit.env`, and apply from the next message. "Set RE/BA back to default" removes them. `reba_solve` can also use another allowed model for one problem.

## What is sent and kept

RE/BA sends the message, up to 6 recent messages, reference notes and tool results of the turn, all cut to size, to the provider ORBIT already uses (OpenRouter only with `ORBIT_REBA_PAID=on`). Everything from outside is marked as data. RE/BA has no tools: it cannot act.

Kept: per reply, the mode, reason and outcome; per run, numbers only (`<state>/reba-runs.json`, the last 200, and one `reba_run` log line). Drafts and rejected answers are not stored.

## Giving ORBIT access

RE/BA is platform code, so it lives in `DragonflyAI-sh/agent-platform`, never in the instance repos.

| ORBIT needs to | Through | State on 2026-12-27 |
| --- | --- | --- |
| see how RE/BA does, change its models and mode | `reba_settings` | works once this is deployed |
| measure it on live models | `reba_benchmark` (runs inside ORBIT; job runners have no model login) | works once this is deployed |
| change its code | a job on the `agent-platform` routine, which opens a PR and a review | working: it opened #66 and #67 |
| get a merged change into ORBIT and Nova | the hourly Platform sync PR in each instance repo | working: `PLATFORM_SYNC_TOKEN` is set in both |
| merge by itself | `docs/follow-up-policies.md` | optional; off unless switched on |

If the routine is ever missing: create it on claude.ai/code/routines with write access to `agent-platform` and `orbit-work` (`deploy/routines/orbit-jobs.md` has the prompt and settings), install its token as the credential `orbit.routine.agent-platform`, and name it in `ORBIT_ROUTINES` and `ORBIT_ROUTINE_REPOS`.

### Hands-off merging (optional)

This lets ORBIT merge its own reviewed, green PRs, code that then runs on the server with ORBIT's credentials. Leave it off until RE/BA has settled. It needs the `orbit.github-merge` credential and, in `orbit.env`, `ORBIT_POLICY_MERGE_PREP=on` with `ORBIT_POLICY_REPOS=DragonflyAI-sh/agent-platform`; `docs/follow-up-policies.md` has the rest, including the sync half.

## Improving RE/BA

The loop, in chat with ORBIT:

1. "Run the RE/BA benchmark." Then, a few minutes later, "show me the report."
2. "Launch an agent-platform job to improve RE/BA. Put the report in the brief." The brief should name one weakness, and say to follow this section.
3. Review and merge the PR; merge the sync PR.
4. Run the benchmark again and compare. Keep the change only if it helped.

Rules for a job that changes RE/BA:

- One idea per PR, with a test in `test/reba-*.test.ts` that fails without it.
- Any change to prompt text bumps `PROMPT_VERSION`; any change to the policy's rules bumps its `version`. Reports with different versions are different systems.
- Never weaken what `verified` means, let a model's opinion set it, put an expected answer in a prompt, or raise a limit to make a score look better.
- Never edit an answer in `DEV_SET` by hand: `test/reba-bench.test.ts` recomputes all of them, and a new case needs its computation there.
- A runner cannot call the models. It must say so, and leave the measuring to step 4.

The benchmark compares, on the same problems: `cheap` (the inference model alone), `prompted` (the same model in one call, told to draft and check first), `native` (the chat model reasoning hard) and `reba`. RE/BA has to beat `prompted`, or the prompt was doing the work. `providerReasoning` says whether the provider reported hidden reasoning tokens: a row marked `active` is not a test of a model with its reasoning off, and `gpt-6.2-sol` always reasons a little. The whole benchmark stops at $5 at list prices.

`DEV_SET` is 12 small problems, for finding regressions and large differences. Because it is tuned on, a score on it proves nothing in general. A real claim needs a separate set of Rai's own tasks that no job has seen.

## What of the specification is not built

- **Learned policy** (phase 6): needs run data first. `DecisionPolicy` is the place for it.
- **Expected-value estimates** (section 9): steps are ranked by plain rules, because there are no measured numbers to estimate from.
- **Exact token-level continuation**: OpenAI's API does not offer it. An interrupted answer continues in a new request, recorded as `semantic`.
- **Running code or tests as a check**: checks are arithmetic, numbers, text, length and JSON. ORBIT's sandboxed workspace tools could supply more.
- **The rest of the model ladder** (section 11.4): RE/BA reaches OpenAI models through ORBIT's sign-in and one OpenRouter model. Claude, Gemini, DeepSeek's prefix completion and self-hosted models each need an adapter behind `ModelPort.complete`.
- **Budget sweeps and engine ablations** (sections 13.4 and 13.5).
- **Domain adapters, a held-out dataset, distributed execution** (sections 10.3, 13, phase 7).
