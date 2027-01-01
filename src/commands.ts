/**
 * The package's console commands:
 * - `node strut workflows:tick`: handle the due timers once (RFC-0041 §5.6). The provider
 *   schedules it every minute (`onOneServer`, `withoutOverlapping`); it is safe to run by hand.
 * - `node strut workflows:prune`: retention for finished runs (§6.1).
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand, EXIT } from '@strutvane/framework/console'
import type { PruneResult } from './prune.ts'
import type { TickResult } from './tick.ts'

/** The command's name. */
export const TICK_COMMAND = 'workflows:tick'

/**
 * The `workflows:tick` command.
 *
 * @example
 * app.addCommand(tickCommand(() => app.run(() => service.tick())))
 */
export function tickCommand(run: () => Promise<TickResult>): AnyCommand {
  return defineCommand({
    name: TICK_COMMAND,
    description: 'Wake due workflow runs and handle approval deadlines',
    details:
      'Handles the oldest due timers (tick.batch in config/workflows.ts): dispatches the advance job of each due run and escalates or expires due approvals, each inside its own tenant. Scheduled every minute by the provider.',
    examples: ['node strut workflows:tick'],
    async run(ctx) {
      const result = await run()
      ctx.out.info(
        `Due ${String(result.due)}: woke ${String(result.woken)} run(s), handled ${String(result.deadlines)} deadline(s), ${String(result.failed)} failed (retried next minute).`,
      )
      return { data: result }
    },
  })
}

/** The prune command's name. */
export const PRUNE_COMMAND = 'workflows:prune'

/** A tenant id as the command accepts it (tenant ids are UUIDs). */
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The longest retention `--days` accepts (100 years: a typo guard, not a policy). */
export const MAX_PRUNE_DAYS = 36_500

/**
 * What the prune command needs.
 *
 * @example
 * pruneCommand({ tenancy: () => false, run: (days, options) => app.run(() => service.prune(days, options)) })
 */
export interface PruneCommandOptions {
  readonly tenancy: () => boolean
  /** Prune with the app booted, in `tenant` when given. */
  readonly run: (
    days: number,
    options: { readonly dryRun: boolean; readonly tenant: string | undefined },
  ) => Promise<PruneResult>
}

/**
 * `node strut workflows:prune --days=N [--tenant=<uuid>] [--dry-run]` (RFC-0041 §6.1): clear the
 * inputs, results, event data and approval comments of runs finished more than N days ago; keep
 * the audit rows. In a tenancy app `--tenant` is required (the framework has no tenant listing
 * yet). Nothing is pruned unless the app runs or schedules it.
 *
 * @example
 * app.addCommand(pruneCommand(options))
 */
export function pruneCommand(options: PruneCommandOptions): AnyCommand {
  return defineCommand({
    name: PRUNE_COMMAND,
    description: 'Clear the personal data of finished workflow runs',
    details:
      'Sets input and results of runs finished more than --days ago to NULL, with the data of their events and their approvals’ comments, and deletes leftover timers. The rows stay (the audit trail); state-machine history is not touched. With teams, give --tenant.',
    // --dry-run (count what would be cleared; change nothing) is the CLI's global flag. Declaring
    // it here too shadowed the global, and framework 0.6.2+ refuses --dry-run for a command that
    // doesn't say it supports it (dry_run_unsupported), so `--dry-run` never reached the command.
    supportsDryRun: true,
    flags: {
      days: {
        type: 'string',
        valueName: '<n>',
        description: 'Prune runs finished more than n days ago',
      },
      tenant: {
        type: 'string',
        valueName: '<id>',
        description: 'The team to prune (required with teams)',
      },
    },
    examples: [
      'node strut workflows:prune --days=90',
      'node strut workflows:prune --days=90 --dry-run',
      'node strut workflows:prune --days=365 --tenant=0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b',
    ],
    async run(ctx) {
      const rawDays = ctx.flags.days
      const days = typeof rawDays === 'string' && /^[0-9]{1,6}$/.test(rawDays) ? Number(rawDays) : 0
      if (days < 1 || days > MAX_PRUNE_DAYS) {
        ctx.out.warn(`Give --days, a whole number of days from 1 to ${String(MAX_PRUNE_DAYS)}.`)
        return { exitCode: EXIT.USAGE }
      }
      const tenant = typeof ctx.flags.tenant === 'string' ? ctx.flags.tenant : undefined
      const dryRun = ctx.globals.dryRun === true
      if (options.tenancy()) {
        if (tenant === undefined || !TENANT_ID.test(tenant)) {
          ctx.out.warn('The app has teams: give --tenant=<id> (a lowercase uuid).')
          return { exitCode: EXIT.USAGE }
        }
      } else if (tenant !== undefined) {
        ctx.out.warn('--tenant applies only when the app has tenancy (config/tenancy.ts).')
        return { exitCode: EXIT.USAGE }
      }
      const result = await options.run(days, { dryRun, tenant })
      const summary = `${String(result.runs)} run(s), ${String(result.events)} event(s), ${String(result.comments)} comment(s), ${String(result.timers)} timer(s)`
      ctx.out.success(dryRun ? `Would clear ${summary}.` : `Cleared ${summary}.`)
      return { data: { ...result, dryRun } }
    },
  })
}
