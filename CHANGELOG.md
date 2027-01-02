# @strutvane/workflows

## 0.1.4

### Patch Changes

- 0d83048: The catalogue fields in package.json `strutvane` follow the hub catalogue's manifest rules. `description` is now "State machines with history, durable workflows and approvals" (60 characters; it was 61, over the one-line limit), and the tag "state machines" is now `state-machines` (tags are lower-case words joined by dashes). The hub catalogue build fails closed on both, so releases 0.1.0 to 0.1.3 kept the installer's catalogue from being rebuilt. A new test checks these fields before a release.

## 0.1.3

### Patch Changes

- 356929b: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.8 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- c8d9c25: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.8 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.
- 24f3ba0: `node strut workflows:tick` and `node strut workflows:prune` now exist (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so both answered "Unknown command" while the tick was still scheduled every minute: deadlines, escalations, sleeps, wait timeouts and lost-job recovery never ran on a real cron. The new `dist/cli.mjs` module exposes the provider's commands, each booting the app and running the command the provider registered; a missing provider is a configuration error (exit 3) that says to add `WorkflowsServiceProvider`.
  
  README: the status line no longer says "not on npm yet"; transition names must be lowerCamelCase (they become policy methods), which the README now says; and the prune schedule example passes `--days=90` in the arguments array (in the name it would run a command that doesn't exist).

## 0.1.1

### Patch Changes

- dc1ef73: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.8 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.0

### Minor Changes

- 8652680: First release of `@strutvane/workflows` for `@strutvane/framework` ^0.5.8 (RFC-0041, accepted). What it includes:
  
  - **State machines** on a model column (`defineStateMachine`), authorized by the model's policy (`transition<Name>`, deny by default). With the framework's model catalog (0.6 and later), the policy is the one the app's API serves the table under. Each transition has guards, hooks, reasons and a history row; a compare-and-set reads the history before the record, and a deadlock answers 409.
  - **Durable workflows** (`defineWorkflow` with `step`, `sleep`, `waitForApproval`, `waitForEvent`; experimental in 0.1). Runs are advanced by one queue job and are resumable, with retries, timeouts, idempotency keys, exactly-once results, cancellation and versioned definitions.
  - **Approvals** to users and roles, with comments, a deadline and one escalation.
  - **HTTP and admin:** a JSON API under `/api/_workflows`, and approvals and runs screens (`workflows.*.view` permissions).
  - **Domain events:** `workflows.*`, with `version: 1` and an idempotency key.
  - **Commands:** `workflows:tick` (scheduled every minute) and `workflows:prune` (retention for finished runs).
  - **Installer:** `install:workflows`, which refuses table-name clashes and computed tenancy.
