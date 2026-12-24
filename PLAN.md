# OpenCode Orchestrator — project plan

Status: Phases 0–1 complete; Phase 3 single-task routing and Phase 4 bounded handoffs implemented. Native Desktop controls and separately approved sequential guided steps have acceptance evidence. Optional trusted exact-summary and separately approved native-command verification are implemented. The opt-in guided-history persistence slice has passed automated and real-host restart checks; **native Desktop saving/archive-write/restart acceptance remains pending explicit user opt-in**. Broader correctness verification, resumable execution and full autonomous coordination remain planned. Updated: 2026-11-26.

Persistence acceptance checkpoint (2026-11-26): **220 tests / 1,643 assertions, 0 failures**, formatting (67 files), strict TypeScript, server/TUI/GUI builds, independent source review and Git whitespace checks passed. An isolated real OpenCode **2.2.7** host completed four boots/three abrupt restarts against the same XDG storage: default-off specialist work saved no archive; seven-day opt-in captured `HISTORY_OK`, report/model/session references without panel polling; completed specialist work recovered read-only, held running work recovered interrupted, and archive IDs could not prepare execution or commands. The completed-step workflow remained stopped/unverified only because required command `true` was never approved or dispatched. Cross-chat/project access was blocked, and delete/clear each survived restart. Nine localhost synthetic provider requests preceded restart; recovery/read/delete/clear made zero additional provider requests and no commands/shells. Owned fixture/host were stopped; user keys/settings were unchanged. Evidence: `/private/tmp/workflow-history-runtime.8m5wHv/evidence.json` and companion script/logs.

Remaining native Desktop acceptance: the actual Greeting panel showed history off, 30-day retention and no entries; the privacy/retention dialog opened and Cancel preserved off. Saving settings, GUI archive creation and GUI restart/recovery have not been performed and await the user's explicit temporary opt-in approval. Host/API restart evidence above is not a substitute for those GUI actions. After that flow is accepted, the user still owns commit, push, PR/merge, local-main update and next-branch synchronization. No commit, push or new checkpoint `.md` file was created.

Persistence implementation handoff (2026-11-15): `workflow-persistence` adds a versioned project-scoped native-storage archive for guided workflows, off by default with explicit project-wide consent. It saves bounded/redacted task/report excerpts, models, public run and specialist-session references, and recorded verification/command outcomes without executable commands, approvals, expected criteria, full contexts or raw provider diagnostics. Recording observes transitions independently of panel polling. Native Desktop history is read-only and chat-scoped; restored active/ready workflows are interrupted/unknown, never automatically resumed, cancelled, replayed or marked verified. Session metadata reconciliation is read-only and does not fetch contexts or make model calls. Retention is 7/30/90 days, at most 50 workflows and 1,000,000 bytes per project, with confirmed entry/chat deletion and separately confirmed whole-project corrupt-history reset. Disabling keeps existing records until expiry/deletion. No storage failure authorizes replay or a false successful-save message.

Historical implementation boundary (2026-11-15): work stopped before testing as requested. At that point regression cases were written but unrun; the previous 192-test verification checkpoint was not acceptance of persistence. The November 26 checkpoint above supersedes that testing status. Standalone task/terminal run history, resuming work after restart and broad correctness remain outside this guided archive slice.

Source-review fixes implemented after that handoff and covered by the November 26 automated regressions: monotonic settings intents prevent an older delayed request from overriding the newest validated opt-out; oversized entries progressively trim narrative fields within the 200,000-byte per-entry budget while keeping identity/state/session metadata and marking report truncation; an essential-metadata-only overflow withholds that snapshot with a warning instead of disabling all history; bounded metadata reconciliation fairly prioritizes unseen/oldest-observed references rather than repeatedly refreshing only the first few. Archived verification is the original recorded verdict, not a fresh check of the bounded/redacted excerpt or proof of current file correctness.

Historical resume handoff (2026-11-16): completed the regression authoring interrupted by the usage limit without restarting implementation. Settings-ordering cases use a causal held-scope barrier, and the budget cases include an impossible essential-metadata floor that must withhold only the oversized snapshot while preserving usable history and a visible warning. Written coverage also includes long multibyte reports and fair refresh across more session references than one bounded batch. Those cases remained unrun during that resume; they were subsequently exercised by the November 26 automated checkpoint. No tests, typecheck, build, runtime smoke, GUI acceptance, commit or push were performed during the November 16 resume, and no new checkpoint `.md` file was created.

Final verification checkpoint (2026-11-14): **192 tests / 1,419 assertions**, formatting (61 files), strict types and all server/TUI/GUI builds pass. Exact OpenCode 2.2.7 host/API fixtures cover summary match/mismatch/unverified behavior and native command exit zero/nonzero, originating-chat permission rejection, confirmed cancellation and 30-second timeout. The Desktop permission bug is fixed: assertions belong to the originating chat and the plugin confirmation closes before waiting for native permission. Fresh native GUI workflow `workflow-56cfba19-84cd-4aa8-be72-90d1d5d69ad3` in Greeting used real Google Gemini 3.5 Flash Lite, exact summary `VERIFY_DESKTOP_OK` and command `true`; **Allow once** was visible directly in Greeting, native exit zero passed the command and aggregate check, and the workflow completed. No child permission chat was created or old failed run replayed. See README for precise evidence and remaining broader acceptance boundaries. No credentials/model settings changed, commit or push was performed; broader correctness is not claimed.

## Purpose

An AI team inside OpenCode. The orchestrator splits a request into tasks, each task goes to a specialist agent on a model matched to its difficulty, a verifier checks the work, and the user gets one final answer.

- The right model for each job: never spend a big model or high reasoning effort on easy work such as reading.
- A WhatsApp-like workspace: see every agent's chat and status, and talk to any agent directly with normal prompts.
- A visualizer that explains code and tasks with diagrams, later with interactive animations.
- The user stays in control of models, approvals and spending.
- The main user experience is normal chat in the **OpenCode desktop app**; the terminal is the initial development/testing interface, not the final limitation.

## How it runs in OpenCode

- The **server plugin** (`@opencode/plugin`) runs inside the OpenCode engine, which both the desktop app and the terminal app use. Agents, model routing and orchestration therefore work in either app.
- The **terminal plugin** (`@opencode/plugin/tui`) only changes the terminal app. The earlier desktop-API limitation was checked against 2.0.22. Current official docs now describe a [GUI-experimental plugin part](https://opencode.ai/v2/docs/build/plugins) for Desktop; evaluate it in future desktop work, not this branch.
- Decision: the agent workspace (Phase 5) and the visualizer (Phase 7) are a **local web page served by the plugin** and opened in the browser, so they work with the desktop app and the terminal alike. The terminal plugin keeps small extras such as the startup notification.
- Each specialist runs in a normal OpenCode session, so it should also appear in the desktop app's own session list (to verify).

## Constraints

- The plugin API dependency remains pinned to **`@opencode/plugin` 2.0.22**; final runtime acceptance used installed OpenCode **2.2.0**. The Orchestrator's result tool requires native `permission.assert` and fails closed if that capability is missing. Future app or dependency upgrades need dedicated compatibility checks before adoption; this branch changes neither the dependency pin nor the installed app.
- **OpenCode's free models (`opencode/*-free`) reject custom agents** with "OpenCode's free tier can only be used from within OpenCode". Verified 2026-10-08: the built-in `build` agent works on a free model; our `explorer` and `orchestrator` are rejected. The tier picker must exclude or clearly flag these models for our agents. Connected providers (Google, OpenAI and others) and local models work.
- The plugin never asks for or stores API keys; OpenCode's provider connections handle them.
- No LangGraph or other workflow engine unless OpenCode's session system proves insufficient.

## Roadmap

| # | Phase | Status | Scope |
| --- | --- | --- | --- |
| 0 | Confirm OpenCode APIs | Done | V2 only, pinned to 2.0.22, no V1 examples or deprecated fields |
| 1 | Create the project | Done | Server + terminal plugins, shared types, config, installer, tests; both plugins verified loaded in OpenCode 2.0.22 |
| 2 | Agents | Mostly done | 8 agents with role instructions, permissions and step limits exist; real coordinated delegation still needs verification |
| 3 | Model system | Implemented single-task slice | Project-scoped tiers, manual or local rules-based difficulty, capability checks, approved isolated session execution, reasoning variants, opt-in same-tier fallback and higher-tier escalation, bounded retries, status/cancel; full workflow graph and independent verification remain Phase 4 |
| 4 | Orchestration engine | Guided sequential slice implemented | Bounded handoffs, workflow drafts, separately approved dependency-ordered steps, opt-in prior summaries and stop handling. Optional user-entered summary equality and separately confirmed native commands block dependents when required checks do not pass; without a criterion results remain explicitly unverified with legacy progression. Native Desktop guided happy-path acceptance passed; broad correctness verification, automatic delegation/context collection, coordinated final answers and pause/continue remain planned |
| 5 | Agent workspace (browser) | Planned | Plugin-served local page: agent list, chat per agent, working/waiting/completed/failed, model and task, parent/child links, approval alerts, typing to any agent (reported back to the orchestrator), manual take-over and hand-back per agent, `#a8f5e9` accent |
| 6 | Control and safety | Planned | Editable plan preview, approvals, per-agent permissions, token/cost/step budgets, worktrees so parallel agents never edit the same files, record of which agent changed what |
| 7 | Visualizer | Planned | Mermaid, ASCII flows, dependency graphs, activity timelines, code walkthroughs; then interactive animations and simulations in the same browser page |
| 8 | Memory and workflows | Guided history automated/host checks passed; native GUI write/restart pending | Opt-in bounded project/chat read-only history, retention/deletion and conservative recovery; standalone history, reusable workflows/presets, safe resume after restart and reused explorer findings remain planned. Secrets must not be supplied in task/report narratives; known credential patterns are redacted, not guaranteed secret detection |
| 9 | Testing | Planned | Providers, tiers, modes, parallel agents, permissions, cancellation and failed models, restore, budgets, conflicting edits, clean-machine install |
| 10 | Release | Planned | License, GitHub and npm, docs, agent presets, example workflows, version checks |

### MVP route

Context-handoffs slice (implemented 2026-10-22; final acceptance 2026-10-28): `/orchestration-handoff preview|run JSON` validates a versioned, bounded package (objective/files/findings/constraints/prior summaries/acceptance checks), then reuses existing model routing and explicit approval. The full package is immutable across approval; no file/history collection or permission expansion. A normal terminal session outcome plus a valid final JSON report completes the run; invalid reports fail without replay, and report checks/evidence remain self-reported. `/orchestration-run result RUN_ID` retrieves JSON provenance/report; the orchestrator can read an existing ID with `orchestration_handoff_result`, guarded by role and explicit native `permission.assert` for the exact run ID. Missing native assertion support fails closed. Next handoffs explicitly include selected previous findings; no automatic dependency scheduling. See README for copy-paste commands and `examples/handoff.json` for the full request.

Final acceptance used the installed OpenCode **2.2.0** host and a synthetic localhost HTTP model fixture: a completed report returned `HANDOFF_CHECK_OK`/`evidenceVerified:false`, repeated retrieval made no extra model request, native permission rejection withheld the report, one-time approval returned it, and Explorer was blocked. All seven model requests were local, not paid-provider generation. Permission replies were tested through the API, not visual TUI clicks. The owned fixture/server were stopped and user credentials/global settings were not used or changed. **89 tests / 655 assertions**, types, formatting, build, working-tree/staged whitespace checks and independent review passed. No app upgrade, dependency-pin change, persistence implementation, commit or merge was performed. Evidence: `/private/tmp/handoff-final.tVS373/`.

Routing slice: `/orchestration-models` manages project selections; `/orchestration-route` previews manual or `auto` rules-based task assessment without generation. `/orchestration-run` requires explicit TUI confirmation, then creates isolated agent sessions with selected models; status/cancel use run IDs. `/orchestration-policy` persists separately opt-in named reasoning variants, one same-tier fallback per tier, escalation and 0–3 retries. Credentials/permissions/ambiguous failures do not replay; confirmed pre-generation provider failures may retry only this task. Mode options do not yet activate full workflow scheduling. Desktop chat controls remain future work; evaluate native GUI-experimental support separately while retaining the existing browser-workspace plan until a choice is made.

Branch-finish safety (2026-10-20): structured RPC errors preserve missing-tier/validation messages and block invalid approval/dispatch. Active plugin-owned child sessions disable OpenCode's built-in retry; ordinary user chats are unchanged. Final failure requires sufficient stop evidence; uncertain stops stay stopping and retain capacity. Latest official isolated CLI checked for this run: 2.0.32. Deterministic local HTTP fixture checks passed successful completion and a single-request 429 failure (1/1 attempt, no hidden retry), plus explicit TUI missing-tier errors. These latest-version checks are transport/state tests, not a real model answer. Separate real-provider acceptance passed on installed OpenCode 2.0.28: explorer used the saved small-tier Google Gemini 3.8 Flash and returned `ROUTING_LIVE_OK`, completed 1/1, zero tools and no retries/fallback; the original chat model was unchanged. Observed cost: $0.0035865. Real-provider generation on latest isolated 2.0.32 and README/tool-use verification are not claimed. After the fixes, all 69 tests (289 assertions), types, formatting, build and Git whitespace checks passed. This branch's implementation and acceptance work is complete; the user's review/commit remains. No automatic commit is authorized.

Build narrow slices instead of finishing phases in order:

Phase 3 (tier selection + difficulty routing) → Phase 4 (one task at a time + handoff + verifier) → Phase 5 (basic browser workspace).

MVP flow: install plugin → choose models → enter a task → orchestrator plans → agents work in separate sessions → user watches and talks to them → verifier checks → final answer.

### Decisions (2026-10-08)

1. The plugin creates and drives each specialist's session itself (`session.create` with parent, agent, model and permissions).
2. The user can take over any agent manually at any time, in every mode, and hand it back to the orchestrator.
3. The optional workflow controls below wait until the MVP works end to end.

### Still to verify

- What happens when the user messages a busy agent (queued or interrupting).
- Whether plugin-created sessions appear in the desktop app's session list.
- Exact behaviour of `session.interrupt` (with `resume`), `session.wait` and worktree setup.

## Future items (parked)

- **Broader correctness verification.** Exact report-summary equality proves only that text matches a user-approved criterion; native exit zero proves only that the chosen command passed. Neither proves files or underlying work are universally correct. Implemented commands are frozen in step review and require separate native confirmation/permission, a native 30-second timeout and authoritative shell events; no automatic command execution/replay or stdout verdict. Keep execution state, local check outcome and specialist self-report separate. Stronger risk-based review and broader correctness checks still need scoped implementation and evidence.

- **Persistent run/result history (Phase 8).** The `workflow-persistence` guided archive slice has automated and real-host restart acceptance; native GUI saving/archive-write/restart acceptance remains pending. Project-scoped public run IDs, specialist-session references, recorded states and bounded structured reports survive restart as read-only display data, with retention/delete controls and conservative native metadata reconciliation. It never restores execution or approvals and makes no provider request during recovery. Standalone task/terminal history, safe continuation after restart and reusable workflows remain future work. This was not part of the earlier `context-handoffs` completion criteria.
- **Re-enable claude-mem in OpenCode.** It was disabled on 2026-10-08 because it is a V1 plugin and fails to load in V2. The file was moved to `~/.config/opencode/disabled-plugins/claude-mem.js` and the previous global config backed up to `~/.config/opencode/disabled-plugins/opencode.json.bak` (it used the V1 key `"plugin"`). Re-add it only once a V2-compatible claude-mem exists (`Plugin.define({ id, setup })`, listed under the `plugins` key); restoring the old file as-is will fail again.
- **Plugin API dependency upgrade (separate future branch):** evaluate a newer `@opencode/plugin` API than the pinned 2.0.22, re-test against intended OpenCode runtimes and required capabilities, then update the dependency pin if approved. Installed-runtime acceptance on 2.2.0 does not itself upgrade or establish compatibility with every API version.
- **Free models for trivial work:** check whether OpenCode's terms allow routing trivial read-only tasks to built-in agents on free models before considering it.
- **Desktop interface (separate future branch):** evaluate the now-documented native GUI-experimental plugin API for the primary normal-chat desktop experience. Keep the existing browser-workspace plan pending that evaluation; no GUI implementation or architecture change belongs to `context-handoffs`.

## Optional workflow controls

The sections below were planned before the roadmap above. Their steps are labelled C0–C5 to avoid clashing with the roadmap phase numbers: C1 belongs to roadmap Phases 3 and 6, C2 to Phase 4, C3 to Phase 6, C4 to Phase 8 and C5 to Phase 9.

### Core routing decision

Route by task difficulty, not a fixed model per agent. Users choose which connected models fill the small, mid, and big tiers and can override a task's model. Roles describe responsibilities and may suggest a default tier when difficulty is unclear. Capability requirements also matter. Planning can assess difficulty without a separate classification call.

Automatic, Guided, and Manual describe workflow control. The options below are independent of those modes and are individually opt-in. Merely choosing Automatic does not enable these extras.

### Optional settings

All nine settings start disabled unless the user explicitly applies a preset or enables them. They can be saved as project preferences and overridden for a run. Show effective settings before dispatch; changes to active tasks apply at a safe boundary, not halfway through a model request.

| User option | Enabled behaviour | Disabled behaviour / controls |
| --- | --- | --- |
| Retry only failed steps | Preserve valid completed work and retry the failed task on an approved stronger tier. | No automatic escalation; user can retry manually. Choose eligible fallback tiers and retry count. Invalidate dependent work if the corrected result changes its inputs. |
| Risk-based verification | Assign deeper verification and a stronger approved reviewer model to risky changes. | Use baseline acceptance checks with the chosen verifier model. Choose reviewer tier and review depth. Disabling this does not disable ordinary verification. |
| Focused context | Send relevant files, evidence and summaries rather than the entire available conversation. | Use normal explicitly selected project/task context. Offer a context preview and let users add missing material. Always preserve instructions and constraints. |
| Task budget | Enforce configured spend estimate, token allowance, retry count and concurrency limits. | No extra user budget; normal platform/provider limits still apply. Show observed cost separately from estimates. Stop scheduling and ask for a revised budget when necessary. |
| Workflow preset | Apply an explicit Fast, Balanced or Thorough configuration. | Use individually configured settings. Display preset changes before applying; later overrides label it Custom. |
| Reuse findings | Share Explorer evidence between relevant tasks instead of repeating reads. | Tasks gather their own evidence. Track source file/version; refresh stale findings and isolate unrelated projects. |
| Direct path for simple tasks | Send suitable simple requests directly to one capable agent. | Use the standard planning path. Permissions and acceptance checks still apply. |
| Routing preview | Show tasks, dependencies, difficulty, model, routing reason and estimated cost before dispatch; allow edits. | No extra preview screen; required Guided-mode approvals and permissions still apply. Estimates can be unavailable and are never presented as guaranteed costs. |
| Performance-based routing suggestions | Use observed verification results, retries, cost and latency to suggest better tier assignments. | No additional performance history or recommendations. Suggestions require acceptance before changing chosen models. Provide clear/delete controls. |

#### Preset proposals

- Fast: shallow planning, direct path and focused/reused context; baseline verification for ordinary work.
- Balanced: standard planning, focused/reused context and risk-based verification; optionally one approved stronger-tier retry.
- Thorough: deeper planning and broader verification; optionally more retries within user limits.

Presets must preview their changes. They cannot choose new providers, invent spend limits, enable performance history collection, or bypass approvals. Model tiers, budgets and telemetry remain explicit user choices. Presets are conveniences, not locked modes.

### Additional cost-saving options

Goal: never spend a big model, or high reasoning effort, on easy work. The user requested these alongside the nine options above. They follow the same rules: opt-in, disabled by default, user-overridable, and presets may only enable them with a preview.

Already covered by the table above: focused context (Focused context), shortcut for easy requests (Direct path), remembering explorer findings (Reuse findings), budgets and pre-run cost estimates (Task budget, Routing preview), and learning from history (Performance-based routing suggestions).

| User option | Enabled behaviour | Disabled behaviour / controls | Step |
| --- | --- | --- | --- |
| Reasoning effort by difficulty | Use model variants (e.g. `#low` / `#high`) as a second dial: an easy task may run on a capable model at low effort instead of switching models. | Use each model's default variant. User chooses allowed variants per tier. Only use variants the model actually lists (`ui.model.variant.list`, `ModelRef.variant`). | C1–C2 |
| Diff-only review | Reviewers receive the change diff plus minimal surrounding context instead of re-reading whole files. | Reviewer gathers context normally. Reviewer can request more context when the diff is insufficient. | C3 |
| Free checks first | Run deterministic checks (tests, lint, typecheck) before any model review; skip paid review when they fail and route the failure back instead. | Model review runs regardless. User chooses which commands count as checks; shell permissions still apply. | C3 |
| Prompt-cache-friendly prompts | Keep each agent's instruction prefix stable across calls so providers can reuse cached input; report cache hits from token usage (`tokens.cache`). | No prefix ordering constraints. Never drop required instructions to improve cache hits. | C2 |
| Step limits by difficulty | Cap model steps per task by difficulty (few for easy, more for hard), within the agent's `steps` maximum. | Use the agent profile's `steps` value. User sets per-tier limits; hitting a limit returns partial results rather than silently escalating. | C2 |
| Same-tier fallback | When a model is unavailable or rate-limited, retry on another user-approved model in the same tier before considering a higher tier. | Fail the task and report the provider error. User lists fallback models per tier; never fall back to an unapproved model or provider. | C3 |
| Local models for trivial tasks | Allow a user-connected local model (e.g. via Ollama) to fill the small tier for trivial tasks. | Small tier uses the user's chosen hosted model. Only models the user has connected in OpenCode are eligible; local models are never installed or downloaded by the plugin. | C1 |

Guard: report savings from observed usage only (e.g. cost of the chosen tier versus the user's big-tier pricing when known); never present estimated savings as measured.

### C0 — documentation discovery

Inspected the installed `@opencode/plugin@2.0.22` and matching client/schema declarations, along with `src/shared/types.ts` and `test/options.test.ts`.

Allowed patterns to copy and verify against these declarations:

- Session selection: `node_modules/@opencode/client/dist/promise/generated/client.d.ts` and `types.d.ts`: `session.switchModel({ sessionID, model: { providerID, id, variant? } })`; prompt inputs have no per-prompt model override.
- Context: `session.context({ sessionID })`; `session.prompt` supports text, files and metadata. Use a separate task session for model isolation rather than concurrently switching a shared session.
- Inventory: `model.list(...).data` contains model information; registry transform candidates are not proof of active availability.
- Persistence: `node_modules/@opencode/plugin/dist/storage.d.ts`: `get`, `set`, `remove`, `scan` for versioned JSON.
- Controls: `node_modules/@opencode/plugin/dist/tui/context.d.ts`: selection/confirmation dialogs and durable local settings; cancellation returns `undefined`.
- Cost: session schema reports observed USD cost and tokens; model schema has optional prices per million tokens, including context/cache tiers. `data.session.cost(sessionID)` is available in the TUI.

Guards: do not mutate readonly model hook references, invent prompt model overrides, interpret unavailable pricing as free, assume aggregate family cost, or promise an exact hard dollar cap for already in-flight requests. Confirm dispatch ordering against the running host before release.

### C1 — settings and user interface

Implement a versioned options schema, independently editable toggles, model-tier selection, per-run overrides and explicit preset application. Copy parser patterns from `src/shared/types.ts` and storage/dialog patterns from C0 declarations. Keep policy separate from run state.

Verify: extras are disabled by default; modes do not silently enable them; saving/reloading preserves explicit choices; preset application shows all changes; cancel dispatches nothing; unavailable models are rejected clearly.

Guard: no settings-only feature may be presented as working execution behaviour.

### C2 — task graph, routing and context handoff

Implement task IDs, dependencies, difficulty and capability requirements, model overrides, context manifests, Explorer evidence reuse, optional direct path and optional routing preview. Copy V2 session/model patterns from C0 declarations.

Verify: one agent uses different selected tiers across tasks; overrides win; independent tasks have isolated sessions; stale evidence refreshes; essential instructions remain in focused context; preview cancellation starts no work.

Guard: avoid fixed role-to-model routing and concurrent changes to one shared session's model.

### C3 — budgets, selective retries and verification

Implement the optional budget scheduler, per-task checkpoint/results, dependency invalidation, approved escalation and risk-based reviewer selection. Preserve baseline verification regardless of enhancement settings. Use V2 session/context/cost types from C0.

Verify: successful unaffected tasks are not rerun; invalidated dependents are rerun when needed; retries cannot exceed configured limits; credential/permission/network errors do not blindly escalate; expensive review is selected only by the configured policy; budget checks include reserved in-flight work.

Guard: retry side-effecting work only when replay is safe; otherwise require review. Show estimates and observed usage distinctly, accounting for cost-reporting delays and unknown prices.

### C4 — optional performance history

Implement opt-in project-scoped records of model/task outcomes, verification results, retries, observed cost and latency, plus inspect/delete controls and routing recommendations. Copy versioned storage patterns from C0.

Verify: no extra performance history is saved while disabled; records can be cleared; recommendations cite observed evidence; model changes require acceptance; failed tests do not automatically prove model failure.

Guard: do not use self-reported model confidence as evidence of correctness or silently override model choices.

### C5 — complete workflow verification

Test options independently and together in Automatic, Guided and Manual modes against the supported V2 host. Confirm every API against installed types, then run proportional end-to-end checks for dispatch, model isolation, context, cancellation, retries and budgets. Include unknown pricing, provider failures, stale findings and changed dependency results.

Separately verify that the startup notification appears in a running interactive OpenCode terminal; successful module imports do not establish visibility.

### Controls delivery sequence

Settings and tier selection → task routing/context/preview → budgets → selective retries and risk-based review → presets and evidence reuse → performance suggestions → full workflow verification.

This document adds planned product options only. No orchestration behaviour is implemented by adding this plan.
