# strutvane-workflows

> **Status: 0.1 on npm** (`npm install @strutvane/workflows`). Design: hub [RFC-0041](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0041-workflows.md).

**State machines, durable workflows and approvals** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps: typed transitions on a model column authorized by your policies with a history table; step-based runs that survive crashes and record each step's result once; approvals with deadlines and one escalation.

| | |
|---|---|
| Package | `@strutvane/workflows` |
| Needs | `@strutvane/framework` `^0.5.8 || ^0.6.0 || ^0.7.0 || ^0.8.0` (peer); a queue worker and the scheduler |
| License | MIT © Vishwajit Mall |

## What you get

- **State machines** (`defineStateMachine`): the states and transitions of a model column, checked at compile time. A transition is allowed only when the model's policy says so (`transitionSubmit(user, record)`, deny by default), the record is in a `from` state and the guard passes. Every applied transition is a row in `workflow_transitions` (who, when, from, to, reason, approval).
- **Durable workflows** (`defineWorkflow`, **experimental in 0.1**: its API may change in 0.2): `step`, `sleep`, `waitForApproval`, `waitForEvent`. A run is persisted, advanced by one framework queue job, and resumes where it stopped after a crash or deploy. Steps retry with backoff, time out, and get an idempotency key for the outside systems they call. A step's result is recorded once, even when a stuck worker comes back after another took over.
- **Approvals** assigned to users and/or roles, decided with a comment over HTTP (never by the requester), with a deadline and one escalation; an expired approval counts as a rejection. A deadline takes effect when it passes: deciding after it escalates or expires the request first, even if the scheduler is late. Approvals are decided by people (user actors) only. A transition can require one (`approval:`); a workflow waits for one (`waitForApproval`).
- A JSON API under `/api/_workflows`, two admin screens (approvals inbox, runs), domain events (`workflows.*`) for your notifications and audit, a `workflows:tick` command scheduled every minute, and `workflows:prune` for retention.
- Per team (tenant) in a tenancy app, with row-level security on PostgreSQL.
- **Databases:** tested on SQLite and PostgreSQL. MySQL and MariaDB are not tested in 0.1 (deadlocks there are still answered as `409 workflows_state_conflict`); use them at your own risk until the real-engine suite covers them.

## Install

```text
node strut install:workflows     # config/workflows.ts, app/policies/workflow-run.policy.ts, the tables migration, the provider
node strut queue:table           # only if the app queues on the database and has no queue tables yet
node strut migrate
```

Run a queue worker (`node strut queue:work`) and the scheduler every minute (`node strut schedule:run` from cron). `install:workflows` detects tenancy from a literal `enabled: true|false` in `config/tenancy.ts` (anything computed needs `--tenancy` / `--no-tenancy`), refuses if the app already has a table named like one of the five workflow tables, and adds no `.env` keys.

**Boot checks:** the app must have the framework queue (always there in a v2 app); tenancy is decided at boot and must agree with the workflow tables (a tenant column or not), or the boot stops naming the fix.

**Tenancy with the database queue:** the framework's queue tables are not shared across tenants yet (framework#101), so a tenancy app can't advance runs on the database queue; the boot warns. Until that fix ships, set `queue: { connection: 'redis' }` (or another non-database connection) in `config/workflows.ts`. Installing twice changes nothing; uninstalling removes the provider and config entry and keeps your files and data.

**Keep every state column out of `fillable`** (and `readOnly` in its resource), so the generated CRUD API can't write it: only transitions change it. Give it a `.default()` in the migration that is `initial` (or one of the states), so a record created through the API starts in a valid state. `register()` (or the first transition) refuses a machine whose state column is fillable or has no valid default, whose table isn't keyed by `id`, whose model uses another database connection than the workflow tables, or, in a tenancy app, whose table isn't tenant-scoped (machines on global tables aren't supported in 0.1).

## State machines

```ts
import { defineStateMachine } from '@strutvane/workflows'

export const InvoiceStatus = defineStateMachine({
  name: 'invoice-status',
  model: Invoice,                       // class Invoice extends Model('invoices')
  column: 'status',
  states: ['draft', 'submitted', 'approved', 'paid', 'void'],
  transitions: {
    submit: { from: 'draft', to: 'submitted' },
    approve: {
      from: 'submitted',
      to: 'approved',
      approval: ({ record }) => ({
        title: `Approve invoice ${record.number}`,
        assignees: { roles: ['finance-manager'] },
        deadline: '2d',
        escalate: { to: { roles: ['cfo'] }, deadline: '1d' },
      }),
    },
    pay: { from: 'approved', to: 'paid', guard: ({ record }) => record.total > 0 },
    void: { from: ['draft', 'submitted'], to: 'void', reason: 'required' },
  },
  after: { pay: async ({ record }) => { /* runs after commit; a failure is logged, never undone */ } },
})
```

Register definitions in a provider's `boot()` with `workflows().register(InvoiceStatus, ExpenseApproval)`, and authorize on the model's policy (`InvoicePolicy`): a transition named `submit` needs `transitionSubmit(user, invoice)` to return `true`. A missing method denies.

**Transition names are lowerCamelCase** (`requestDischarge`, not `request_discharge`; `^[a-z][a-zA-Z0-9]{0,62}$`), because each one becomes a policy method, `transition` + the name with its first letter upper-cased (`transitionRequestDischarge`). A name that doesn't match stops the app at boot, naming the machine and the transition. State names and the column's values are free-form (`discharge_pending` is fine).

**Which policy:** on framework 0.6 and later, the policy is the one the app's own API serves the table under (the framework's model catalog), and the machine's `model` must be that class: a table the catalog doesn't know, serves to admins only, or serves under another class gets `404` for every record (logged once). On framework 0.5.8 the policy is looked up by the class name, and route gates on the model's own API (`role:`, `can:`) are **not** applied here: keep `view` as strict as that API. A transition is not a CRUD write: it doesn't run the resource's validation, hooks or field-write rules; `transition<Name>` is the authority over the column.

```ts
const result = await workflows().transition(InvoiceStatus, invoice, 'submit', { actor: user })
// { kind: 'applied', state: 'submitted', entry } or, for approve, { kind: 'approval', approval }
await workflows().transition(InvoiceStatus, invoice, 'pay', { actor: null, trusted: true }) // system: no policy, guard still runs
await workflows().available(InvoiceStatus, invoice, user) // { state, transitions this user may take now }
await workflows().history(InvoiceStatus, invoice, user)   // newest first
```

Checks run in a fixed order, so a caller learns nothing they shouldn't: can't see the record → 404; may not take the transition, or no transition has that name → 403; wrong state → 409 `workflows_invalid_transition`; guard or a `before` hook refuses → 409 `workflows_transition_blocked`; another transition won the race, or the database reported a deadlock → 409 `workflows_state_conflict` (read again and retry). The race check covers transitions made through this package: app code writing the column directly (`record.status = …; save()`) is neither detected nor recorded. An approved transition is re-checked (state and guard, as the approver) when it is decided; if the record moved meanwhile, the decision stays and the move doesn't happen.

## Durable workflows

```ts
import { defineWorkflow, sleep, step, waitForApproval, waitForEvent } from '@strutvane/workflows'

export const ExpenseApproval = defineWorkflow<{ readonly expenseId: number; readonly amount: number }>({
  name: 'expense-approval',
  version: 1,
  input: ExpenseInput,                    // optional Standard Schema (Zod 4, Valibot, …)
  steps: [
    step('check', ({ input }) => ({ within: input.amount <= 500 })),
    waitForApproval('manager', ({ input }) => ({ title: `Expense ${input.expenseId}`, assignees: { roles: ['manager'] }, deadline: '3d' })),
    waitForEvent('receipt', 'receipt.uploaded', { timeout: '7d' }),
    sleep('cool-off', '1h'),
    step('pay', async ({ input, idempotencyKey, signal }) => {
      await payments.pay(input.expenseId, { idempotencyKey, signal }) // the provider deduplicates retries
      return { paid: true }
    }, { tries: 3, backoff: [10, 60], timeout: 30 }),
  ],
})

const run = await workflows().start(ExpenseApproval, { expenseId: 42, amount: 120 }, { actor: user })
await workflows().signal(run.id, 'receipt.uploaded', { fileId: 9 })
await workflows().cancel(run.id, user)
```

**Signals are not buffered in 0.1:** send one only once the run waits for that event (`run.status === 'waiting'` with `waitingFor` set), and retry on `409 workflows_not_waiting`.

- A step's result must be plain JSON (it is stored); secret-looking keys (`password`, `token`, `apiKey`, …) are refused in inputs, results and event payloads. Inputs, results and the whole run have byte limits (`limits` in the config).
- **Steps run at least once, results are recorded exactly once.** A step can run again after a crash or a timeout, so anything it does outside the database must use `idempotencyKey` (stable per run and step).
- Timeouts are 1–75 seconds per step, enforced with `signal` and a lease; retries 1–10 with a list of delays or `'exponential'`. Sleeps, wait timeouts and approval deadlines may not exceed `limits.maxDuration` (365 days by default); a wait without a timeout (or an approval without a deadline) waits until it is signalled, decided or cancelled, and holds no timer.
- **Versions:** a run keeps the version it started with. Bump `version` when you change steps and keep the old definition registered until its runs finish. A run whose definition is missing or whose steps changed under the same version is held as `stalled` (never guessed) and resumes once the definition is back.
- Every run has a bound on how many changes it may make, so a definition can't loop forever.
- **Crash recovery:** if a worker dies or the database is down while a step's result is recorded, the result is not kept; the run's lease runs out (the step timeout + 30 s) and `workflows:tick` advances it again: the next attempt, with the same idempotency key. A lost queue job is found the same way.
- **Clocks:** leases and due times use each machine's clock. Keep workers and the server running the scheduler in sync (NTP) to well within the 30-second lease grace, as for the queue.

**Retention:** `node strut workflows:prune --days=90 [--tenant=<uuid>] [--dry-run]` clears the input, results, event data and approval comments of runs finished more than 90 days ago, and deletes leftover timers. The rows stay (they are the audit trail) and state-machine history is not touched. With teams, `--tenant` is required. Nothing is pruned unless you run or schedule it (`schedule.command('workflows:prune', ['--days=90']).daily()`: the arguments go in the array, the first string is only the command's name).

## HTTP API

Under `/api/_workflows` (`path` moves it), with the app's API middleware. Lists answer `{ data, meta: { page: { size, hasMore, nextCursor } } }`; errors are RFC 9457 problems with stable codes.

| Route | Needs |
|---|---|
| `GET /machines/{machine}/{id}` | record `view`; the state and the transitions you may take now |
| `GET /machines/{machine}/{id}/history?cursor=&limit=` | record `view` |
| `POST /machines/{machine}/{id}/transitions/{transition}` `{ reason? }` | the policy ability; `200`, or `202 { approval }` |
| `GET /approvals?status=pending\|decided\|all&cursor=&limit=` | signed in; your approvals as an assignee |
| `GET /approvals/{id}` | assignee or requester |
| `POST /approvals/{id}/approve` `{ comment? }`, `POST /approvals/{id}/reject` `{ comment }` | assignee, not the requester |
| `GET /runs?workflow=&status=&cursor=&limit=` | `viewAny` and `view` on `WorkflowRun` |
| `GET /runs/{id}` | `view`; input and results only with `viewResults` |
| `POST /runs/{id}/cancel` | `view` and `cancel` |

Anything hidden, missing, malformed or in another team is the same `404 workflows_not_found`. **Who sees a record's state and history here is decided by the model policy's `view` alone:** route middleware on the model's own API (`role:`, `can:`) does not apply to these routes, so keep `view` as strict as that API. Unknown query parameters or body keys are refused. Without a team (tenancy on), every route answers `403 workflows_tenant_required`. Who may see and cancel runs is `app/policies/workflow-run.policy.ts` (denies everyone until you edit it).

## Events

Emitted after the transaction commits, through the framework event bus, never with inputs or results: `workflows.transitioned`, `workflows.approval.requested` / `.escalated` / `.decided`, `workflows.run.started` / `.completed` / `.failed` / `.cancelled` / `.rejected` / `.stalled`. Every payload has `version: 1` and an `idempotencyKey` (`"run:<id>:<seq>"`, `"approval:<id>:<seq>"`, `"transition:<machine>:<recordId>:<seq>"`), so a listener can drop repeats; run events carry the definition's version as `workflowVersion`.

The bus is in process and best effort: a failing listener is logged and never undoes the work, and a crash between the commit and the listener loses the event. For a reaction that must happen, dispatch a job with `viaOutbox()` from the transition's `before` hook (it runs inside the transaction), or make it a workflow step. `workflow_transitions` and `workflow_events` are the durable record.

## Admin screens

`workflows.approvals` (permission `workflows.approvals.view`) and `workflows.runs` (permission `workflows.runs.view`), asked of the app's `PermissionProvider`; every endpoint checks access again. `screens: false` turns them off.

## Residual risks (0.1)

- On framework 0.5.8, route gates on a model's own API are not applied to `/api/_workflows` (keep `view` as strict as that API).
- App code can still write a state column directly; such a change has no history row.
- Domain events are at most once until the framework's outbox carries add-on events.
- The approvals inbox filters roles in memory up to a scan cap, so a busy team can get short pages (an assignee index is planned for 0.2).

## Not in 0.1

Transition and approve buttons in the admin (the framework's manifest has no resource actions yet), parallel branches and child workflows, more than one escalation, and delegation. Framework seams 0.1 is missing are listed in RFC-0041 §11.

## Development

```text
npm ci
npm run ci      # Biome, tsc, Vitest with coverage (SQLite and PGlite in process, no Docker), tsdown
```

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © Vishwajit Mall. See also [TRADEMARKS.md](TRADEMARKS.md).
