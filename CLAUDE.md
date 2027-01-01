# CLAUDE.md: Strutvane Workflows (`@strutvane/workflows`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

State machines, durable workflows and approvals for Strutvane apps: typed transitions on a model column authorized by the app's policies with a history table; step-based runs (`step`, `sleep`, `waitForApproval`, `waitForEvent`) advanced by one framework queue job, resumable after crashes, each step's result recorded once; approvals assigned to users or roles with deadlines and one escalation. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.8.0) through its public subpaths, never on another add-on. Design: hub RFC-0041 (`docs/rfcs/0041-workflows.md`, draft hub#99).

## Status

- 0.1 in development on `feat/workflows-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Code map

- `src/machine.ts`, `src/workflow.ts`, `src/approval-spec.ts`: the definitions (`defineStateMachine`, `defineWorkflow` and step builders, approval specs), checked when defined.
- `src/registry.ts`: registered definitions (versions, clashes, limits checked at register).
- `src/machines.ts`: applying transitions (history seq read first, then the record; view → ability → state → reason → guard → approval or apply), history; `src/model-check.ts`: the schema checks on a machine's model; `src/model-catalog.ts`: the seam to framework 0.6's `ModelCatalogToken` (read by name).
- `src/runs.ts`: the run engine: one action per `advance()` (claim → execute → record with a lease), signals, cancel, stalled runs, limits.
- `src/approvals.ts`: approvals (assignees, decide once, deadline → escalate once → expire), the inbox.
- `src/store.ts`: the append-only event log (the `(subject, subject_id, seq)` unique index is the compare-and-set) and the global timer index.
- `src/tick.ts`: the sweep of due timers, each acted on inside its own tenant; `src/prune.ts`: `workflows:prune` retention.
- `src/http/`: the JSON API (strict queries and bodies, problems, lists); `src/screens.ts`: two table-timeline screens.
- `src/provider.ts`, `src/jobs.ts`, `src/commands.ts`, `src/installer.ts`, `src/install/stubs.ts`, `src/install/clash.ts`: wiring into the framework.
- `src/cli.ts`: the `strutvane.commands` module (`dist/cli.mjs`): `node strut` finds commands there, not from providers; each boots the app and runs the provider's command (#13). `test/cli.test.ts` checks that every documented and scheduled command resolves.
- `src/errors.ts`: the one problem catalog; `src/json.ts`, `src/text.ts`, `src/duration.ts`, `src/settings.ts`: input checks.

## Gotchas

- Every mutation of a run appends an event with the next seq inside one transaction; a unique violation means another worker won, never retry blindly.
- A step may run more than once (crash, timeout); its result is recorded once. Step code must use `idempotencyKey` for outside effects.
- Dispatch and domain events happen after commit (`afterCommit`); the timer row is the safety net when a queue push is lost (`workflows:tick`).
- The package's model helper is `workflowModel()` (not `packageModel`, the name RFC-0029 gives the framework's).
- Tenancy is decided in the provider's `boot()` (`deps.tenancy()`), never in `register()`.
- In tests, a tenancy app needs the framework's queue tables created `{ global: true }` (framework gap, see NEXT.md).
- PGlite suites are slow on a loaded machine: suite timeout 90 s.

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox; the queue is the framework's `memory` connection driven with `processNext`.

## Boundaries (non-negotiable)

- Connections used: container tokens (`PolicyRegistryToken`, `ModelCatalogToken` when bound, `LoggerToken`, `ClockToken`, `EventBusToken`, `QueueManagerToken`, `ScreenRegistryToken`; its own `WorkflowsServiceToken`), HTTP routes (`app.addRoutes`), domain events (`workflows.*`), console commands and a scheduled task, the installer.
