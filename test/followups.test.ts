/**
 * The package follow-ups of RFC-0041's acceptance (§17), each with the class of failure it
 * closes: the transition compare-and-set reading history before the record (and deadlocks as
 * conflicts), boot refusals (no queue, tenancy disagreements) and the database-queue warning,
 * machines on global tables or with an invalid state default, versioned event payloads with
 * idempotency keys, `workflows:prune`, timers with a refused tenant key, and 503 only for
 * database failures.
 */
type Command = {
  name: string
  readonly supportsDryRun?: boolean
  run(ctx: unknown): Promise<{ data?: unknown; exitCode?: number }>
}

import { sql } from '@strutvane/framework/database'
import { QueueManagerToken } from '@strutvane/framework/queue'
import { describe, expect, it, vi } from 'vitest'
import { defineStateMachine } from '../src/machine.ts'
import { WorkflowsServiceProvider } from '../src/provider.ts'
import {
  actor,
  type EngineName,
  Invoice,
  MemoryLogger,
  Note,
  type Row,
  TENANT_A,
  TENANT_B,
  workflowsApp,
} from './helpers/app.ts'
import { Expense, InvoiceStatus } from './helpers/definitions.ts'
import { DAY, flowApp } from './helpers/flow.ts'

const engines: EngineName[] = ['sqlite', 'pglite']

const machineOn = (model: unknown, column: string, states: string[], initial?: string) =>
  defineStateMachine({
    name: `m-${column.replaceAll('_', '-')}-${states.join('')}${initial ?? ''}`,
    model: model as never,
    column,
    states,
    ...(initial === undefined ? {} : { initial }),
    transitions: { go: { from: states[0] ?? 'a', to: states[1] ?? 'b' } },
  })

describe.each(engines)('follow-ups on %s', (engine) => {
  it('reads the history seq before the record: a transition committed after the load collides (no stale apply)', async () => {
    const t = await flowApp(engine)
    // A competing transition commits between this one's load and its insert (simulated in the
    // guard, which runs after the load): its history row takes seq 1 and it moves the record.
    const Racing = defineStateMachine({
      name: 'racing',
      model: Invoice as never,
      column: 'phase',
      states: ['a', 'b', 'c'],
      transitions: {
        toB: {
          from: 'a',
          to: 'b',
          guard: async ({ record }) => {
            const id = String((record as Row)['id'])
            await t.raw(
              sql`INSERT INTO workflow_transitions (machine, record_id, seq, transition, from_state, to_state, created_at, updated_at) VALUES ('racing', ${id}, 1, 'toC', 'a', 'c', ${new Date()}, ${new Date()})`,
            )
            await t.raw(sql`UPDATE invoices SET phase = 'c' WHERE id = ${Number(id)}`)
            return true
          },
        },
      },
    })
    await t.run(async (s) => {
      s.register(Racing)
    })
    const row = await t.app.run(() => Invoice.forceCreate({ status: 'draft', phase: 'a' }))
    expect(
      await t.codeOf(
        t.run((s) => s.transition(Racing, row, 'toB', { actor: null, trusted: true })),
      ),
    ).toBe('workflows_state_conflict')
    // Nothing of this transition stays. (On one connection the simulated competitor shares the
    // transaction, so the rollback takes its rows too; with two connections they would stand.)
    const history = await t.raw(sql`SELECT count(*) AS n FROM workflow_transitions`)
    expect(Number(history[0]?.['n'])).toBe(0)
    expect((await t.app.run(() => Invoice.find(row['id'])))?.['phase']).toBe('a')
  })

  it('answers a deadlock or serialization failure as a state conflict', async () => {
    const t = await flowApp(engine)
    const Flaky = defineStateMachine({
      name: 'flaky',
      model: Invoice as never,
      column: 'phase',
      states: ['a', 'b'],
      transitions: { go: { from: 'a', to: 'b' } },
    })
    await t.run(async (s) => {
      s.register(Flaky)
    })
    const failures: Record<string, unknown>[] = [
      { code: '40001' },
      { code: '40P01' },
      { code: 'ER_LOCK_DEADLOCK', errno: 1213 },
    ]
    for (const failure of failures) {
      const row = await t.app.run(() => Invoice.forceCreate({ status: 'draft' }))
      // The record's save (the ORM's UPDATE) is where the database reports the deadlock.
      const save = vi
        .spyOn(Invoice.prototype as { save(): Promise<unknown> }, 'save')
        .mockRejectedValue(Object.assign(new Error('deadlock detected'), failure))
      expect(
        await t.codeOf(
          t.run((s) => s.transition(Flaky, row, 'go', { actor: null, trusted: true })),
        ),
      ).toBe('workflows_state_conflict')
      save.mockRestore()
      expect((await t.app.run(() => Invoice.find(row['id'])))?.['phase']).toBe('a')
    }
  })

  it('refuses a machine whose state column defaults to no valid state, or not to initial', async () => {
    const t = await flowApp(engine)
    const register = (machine: ReturnType<typeof machineOn>) =>
      t.codeOf(
        t.run(async (s) => {
          s.register(machine)
        }),
      )
    // owner_id has no default; phase defaults to 'a'.
    expect(await register(machineOn(Invoice, 'owner_id', ['a', 'b']))).toBe(
      'workflows_invalid_definition',
    )
    expect(await register(machineOn(Invoice, 'phase', ['x', 'y']))).toBe(
      'workflows_invalid_definition',
    )
    expect(await register(machineOn(Invoice, 'phase', ['a', 'b'], 'b'))).toBe(
      'workflows_invalid_definition',
    )
    const error = await t
      .run(async (s) => s.register(machineOn(Invoice, 'phase', ['a', 'b'], 'b')))
      .catch((e: unknown) => e)
    expect(String((error as Error).message)).toContain(`.default('b')`)
    expect(await register(machineOn(Invoice, 'phase', ['a', 'b'], 'a'))).toBe('ok')
  })

  it('versions every event payload and keys it by the event log entry it reports', async () => {
    const t = await flowApp(engine)
    const row = await t.app.run(() => Invoice.forceCreate({ status: 'draft', owner_id: '7' }))
    await t.run((s) => s.transition(InvoiceStatus, row, 'submit', { actor: actor('7') }))
    const run = await t.run((s) =>
      s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const byType = (type: string) => t.events.filter((e) => e.type === type).map((e) => e.payload)
    expect(byType('workflows.transitioned')).toEqual([
      expect.objectContaining({
        version: 1,
        idempotencyKey: `transition:invoice-status:${String(row['id'])}:1`,
      }),
    ])
    expect(byType('workflows.run.started')).toEqual([
      expect.objectContaining({
        version: 1,
        workflowVersion: 1,
        idempotencyKey: `run:${run.id}:1`,
      }),
    ])
    const [requested] = byType('workflows.approval.requested')
    expect(requested).toMatchObject({
      version: 1,
      idempotencyKey: `approval:${String(requested?.['approvalId'])}:1`,
    })
    await t.run((s) =>
      s.decide(String(requested?.['approvalId']), actor('5', ['manager']), 'approve'),
    )
    expect(byType('workflows.approval.decided')).toEqual([
      expect.objectContaining({
        version: 1,
        idempotencyKey: `approval:${String(requested?.['approvalId'])}:2`,
      }),
    ])
    // Every key is unique: a consumer that drops repeats never drops a different event.
    const keys = t.events.map((e) => e.payload['idempotencyKey'])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('prunes the personal data of finished runs, keeps the audit rows, and is idempotent', async () => {
    const t = await flowApp(engine)
    const old = await t.run((s) =>
      s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const [approval] = (
      await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10))
    ).data
    await t.run((s) =>
      s.decide(approval?.id ?? '', actor('5', ['manager']), 'reject', 'No receipt'),
    )
    await t.drain()
    t.clock.advance(40 * DAY)
    const recent = await t.run((s) => s.start(Expense, { expenseId: 2, amount: 2 }))
    await t.drain()
    const dry = await t.run((s) => s.prune(30, { dryRun: true }))
    expect(dry).toMatchObject({ runs: 1, comments: 1 })
    expect(dry.events).toBeGreaterThan(0)
    expect(await t.run((s) => s.run(old.id))).toMatchObject({ input: { expenseId: 1 } })
    const done = await t.run((s) => s.prune(30))
    expect(done).toEqual(dry)
    expect(await t.run((s) => s.run(old.id))).toMatchObject({
      status: 'rejected',
      input: null,
      results: null,
    })
    const leftovers = await t.raw(
      sql`SELECT count(*) AS n FROM workflow_events WHERE subject_id = ${old.id} AND data IS NOT NULL`,
    )
    expect(Number(leftovers[0]?.['n'])).toBe(0)
    const kinds = await t.raw(
      sql`SELECT count(*) AS n FROM workflow_events WHERE subject_id = ${old.id}`,
    )
    expect(Number(kinds[0]?.['n'])).toBeGreaterThan(1)
    const decided = await t.run(async (s) => s.approvals.find(approval?.id ?? ''))
    expect(decided).toMatchObject({ status: 'rejected', comment: null })
    // The run that is still waiting keeps its data; a second prune finds nothing.
    expect(await t.run((s) => s.run(recent.id))).toMatchObject({ input: { expenseId: 2 } })
    expect(await t.run((s) => s.prune(30))).toEqual({ runs: 0, events: 0, comments: 0, timers: 0 })
    expect(await t.codeOf(t.run((s) => s.prune(0)))).toBe('workflows_invalid_config')
  })
})

describe('workflows:prune command', () => {
  const out = () => {
    const lines: string[] = []
    const sink = (line: string) => lines.push(line)
    return { lines, out: { info: sink, warn: sink, success: sink } }
  }

  it('checks its flags and prunes', async () => {
    const t = await flowApp()
    const command = t.app.commands.find((c) => c.name === 'workflows:prune') as Command | undefined
    expect(command).toBeDefined()
    for (const flags of [
      {},
      { days: '0' },
      { days: 'x' },
      { days: '36501' },
      { days: '9', tenant: TENANT_A },
    ]) {
      const { out: o } = out()
      expect(
        (await command?.run({ args: {}, flags, globals: { dryRun: false }, out: o }))?.exitCode,
      ).toBe(2)
    }
    const { lines, out: o } = out()
    // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun, and the CLI
    // passes it only to commands that declare it (framework 0.6.2+).
    expect(command?.supportsDryRun).toBe(true)
    const result = await command?.run({
      args: {},
      flags: { days: '30' },
      globals: { dryRun: true },
      out: o,
    })
    expect(result?.data).toMatchObject({ runs: 0, dryRun: true })
    expect(lines.join('\n')).toContain('Would clear 0 run(s)')
  })

  it('needs --tenant in a tenancy app and prunes only that tenant', async () => {
    const t = await flowApp('pglite', { tenancy: true, runtimeRole: true })
    const ids: string[] = []
    for (const tenant of [TENANT_A, TENANT_B])
      await t.as(tenant, async (s) => {
        const run = await s.start(Expense, { expenseId: 1, amount: 1 })
        await s.cancel(run.id)
        ids.push(run.id)
      })
    t.clock.advance(2 * DAY)
    const command = t.app.commands.find((c) => c.name === 'workflows:prune') as Command | undefined
    for (const flags of [{ days: '1' }, { days: '1', tenant: 'NOT-A-UUID' }]) {
      const { out: o } = out()
      expect(
        (await command?.run({ args: {}, flags, globals: { dryRun: false }, out: o }))?.exitCode,
      ).toBe(2)
    }
    const { out: o } = out()
    const result = await command?.run({
      args: {},
      flags: { days: '1', tenant: TENANT_A },
      globals: { dryRun: false },
      out: o,
    })
    expect(result?.data).toMatchObject({ runs: 1 })
    expect(await t.as(TENANT_A, (s) => s.run(ids[0] ?? ''))).toMatchObject({ input: null })
    expect(await t.as(TENANT_B, (s) => s.run(ids[1] ?? ''))).toMatchObject({
      input: { expenseId: 1 },
    })
  })
})

describe('boot', () => {
  it('fails without a queue manager: runs would never move', () => {
    const provider = new WorkflowsServiceProvider()
    const app = {
      container: { has: (token: unknown) => token !== QueueManagerToken },
      make: () => new MemoryLogger(),
      configRepository: { has: () => false, get: () => undefined },
    }
    expect(() => provider.boot(app as never)).toThrow(
      expect.objectContaining({ code: 'workflows_invalid_config' }),
    )
  })

  it('fails closed when the tables and the tenancy config disagree', async () => {
    // The framework wraps a provider's boot error; the cause is ours.
    await expect(workflowsApp({ tenancy: true, tablesTenancy: false })).rejects.toMatchObject({
      cause: { code: 'workflows_invalid_config' },
    })
    await expect(workflowsApp({ tenancy: false, tablesTenancy: true })).rejects.toMatchObject({
      cause: { code: 'workflows_invalid_config' },
    })
  })

  it('warns about tenancy with the database queue, and only then', async () => {
    const message = 'workflows: tenancy with the database queue can not advance runs yet'
    const db = await workflowsApp({
      tenancy: true,
      settings: { queue: { connection: 'database' } },
    })
    expect(db.logger.messages('warn')).toContain(message)
    const memory = await workflowsApp({ tenancy: true })
    expect(memory.logger.messages('warn')).not.toContain(message)
    const single = await workflowsApp({ settings: { queue: { connection: 'database' } } })
    expect(single.logger.messages('warn')).not.toContain(message)
  })
})

describe('tenancy and timers', () => {
  it('refuses machines on global tables in a tenancy app', async () => {
    const t = await flowApp('sqlite', { tenancy: true })
    expect(
      await t.codeOf(
        t.run(async (s) => {
          s.register(machineOn(Note, 'state', ['draft', 'done']))
        }),
      ),
    ).toBe('workflows_invalid_definition')
    const single = await flowApp('sqlite')
    expect(
      await single.codeOf(
        single.run(async (s) => {
          s.register(machineOn(Note, 'state', ['draft', 'done']))
        }),
      ),
    ).toBe('ok')
  })

  it('drops a timer whose tenant key is not a tenant id', async () => {
    const t = await flowApp('sqlite', { tenancy: true })
    await t.raw(
      sql`INSERT INTO workflow_timers (tenant_key, kind, subject_id, due_at) VALUES ('../../etc', 'wake', ${'0194d2a0-0000-7000-8000-000000000009'}, ${new Date(t.clock.now() - 1000)})`,
    )
    const result = await t.run((s) => s.tick())
    expect(result).toMatchObject({ due: 1, woken: 0, failed: 0 })
    expect(t.logger.messages('warn')).toContain(
      'workflows: a timer has an invalid tenant key; dropped',
    )
    const left = await t.raw(sql`SELECT count(*) AS n FROM workflow_timers`)
    expect(Number(left[0]?.['n'])).toBe(0)
  })
})

describe('field visibility', () => {
  it("hides a record's state, history and transitions when the policy's readableFields leave the column out", async () => {
    const { invoicePolicy } = await import('./helpers/app.ts')
    for (const readable of [['id', 'total'], ['id', 'status'], undefined]) {
      const t = await workflowsApp({
        policies: {
          Invoice: { ...invoicePolicy, readableFields: () => readable } as never,
        },
      })
      await t.as(undefined, async (s) => {
        s.register(InvoiceStatus)
      })
      const row = await t.app.run(() => Invoice.forceCreate({ status: 'draft', owner_id: '7' }))
      const path = `/api/_workflows/machines/invoice-status/${String(row['id'])}`
      const want = readable === undefined || readable.includes('status') ? 200 : 404
      expect((await t.json('GET', path, { actor: actor('7') })).status).toBe(want)
      expect((await t.json('GET', `${path}/history`, { actor: actor('7') })).status).toBe(want)
      expect(
        (await t.json('POST', `${path}/transitions/submit`, { actor: actor('7') })).status,
      ).toBe(want)
    }
  })
})

describe('errors over HTTP', () => {
  it('answers a deadlock outside a transition as a state conflict, and retries a decision', async () => {
    const t = await flowApp()
    const service = await t.run(async (s) => s)
    const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' })
    const spy = vi.spyOn(service.runs, 'cancel').mockRejectedValue(deadlock())
    const run = await t.run((s) => s.start(Expense, { expenseId: 1, amount: 1 }))
    const res = await t.json('POST', `/api/_workflows/runs/${run.id}/cancel`, {
      actor: actor('1', ['admin']),
    })
    expect(res).toMatchObject({ status: 409, body: { code: 'workflows_state_conflict' } })
    spy.mockRestore()
    // A decision whose effect deadlocks once is tried again and goes through.
    const row = await t.app.run(() => Invoice.forceCreate({ status: 'submitted', owner_id: '7' }))
    const asked = await t.run((s) =>
      s.transition(InvoiceStatus, row, 'approve', { actor: actor('7') }),
    )
    const approvalId = asked.kind === 'approval' ? asked.approval.id : ''
    const save = vi
      .spyOn(Invoice.prototype as { save(): Promise<unknown> }, 'save')
      .mockRejectedValueOnce(deadlock())
    await t.run((s) => s.decide(approvalId, actor('9', ['finance-manager']), 'approve'))
    save.mockRestore()
    expect((await t.app.run(() => Invoice.find(row['id'])))?.['status']).toBe('approved')
  })

  it('never shows a definition problem to the caller; the log has it', async () => {
    const t = await flowApp()
    const { Gadget } = await import('./helpers/app.ts')
    await t.run(async (s) => {
      s.register(
        defineStateMachine({
          name: 'gadget-state',
          model: Gadget as never,
          column: 'state',
          states: ['draft', 'done'],
          transitions: { finish: { from: 'draft', to: 'done' } },
        }),
      )
    })
    const res = await t.call('GET', '/api/_workflows/machines/gadget-state/1', {
      actor: actor('1'),
    })
    expect(res.status).toBe(500)
    const body = await res.text()
    expect(body).toContain('workflows_invalid_definition')
    expect(body).not.toMatch(/gadget|Gadget/)
    expect(t.logger.messages('error')).toContain('workflows: a definition is invalid')
  })

  it('answers 503 only for database failures; a bug is the framework 500', async () => {
    const t = await flowApp()
    const service = await t.run(async (s) => s)
    const spy = vi.spyOn(service.approvals, 'inbox').mockRejectedValue(new TypeError('bug'))
    const res = await t.call('GET', '/api/_workflows/approvals', { actor: actor('5') })
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('workflows_unavailable')
    spy.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ECONNREFUSED' }))
    const down = await t.json('GET', '/api/_workflows/approvals', { actor: actor('5') })
    expect(down).toMatchObject({ status: 503, body: { code: 'workflows_unavailable' } })
  })

  it('answers 503 when the tables are missing', async () => {
    const t = await workflowsApp({ tables: false })
    const res = await t.json('GET', '/api/_workflows/approvals', { actor: actor('5') })
    expect(res).toMatchObject({ status: 503, body: { code: 'workflows_unavailable' } })
  })
})
