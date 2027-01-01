/**
 * Tenancy: every table but the timer index is per tenant (PostgreSQL row-level security as a
 * non-owner runtime role, ADR-0007), jobs and the tick act inside the owner's tenant, and nothing
 * is visible, decidable or signalable across tenants.
 */
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { actor, Invoice, TENANT_A, TENANT_B } from './helpers/app.ts'
import { Expense } from './helpers/definitions.ts'
import { DAY, flowApp } from './helpers/flow.ts'

const P = '/api/_workflows'

describe.each(['sqlite', 'pglite'] as const)('tenancy on %s', (engine) => {
  it('keeps runs, approvals and history per tenant, and the jobs and tick act in the right one', async () => {
    const t = await flowApp(engine, { tenancy: true, runtimeRole: engine === 'pglite' })
    const runA = await t.as(TENANT_A, (s) =>
      s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }),
    )
    const runB = await t.as(TENANT_B, (s) =>
      s.start(Expense, { expenseId: 2, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    expect(await t.as(TENANT_A, (s) => s.run(runA.id))).toMatchObject({ status: 'waiting' })
    expect(await t.as(TENANT_A, (s) => s.run(runB.id))).toBeUndefined()
    expect(await t.as(TENANT_B, (s) => s.run(runB.id))).toMatchObject({ status: 'waiting' })

    const managerA = actor('5', ['manager'], TENANT_A)
    const managerB = actor('5', ['manager'], TENANT_B)
    const inboxA = await t.json('GET', `${P}/approvals`, { actor: managerA })
    const idsA = (inboxA.body['data'] as { id: string; runId: string }[]).map((a) => a.runId)
    expect(idsA).toEqual([runA.id])
    const approvalB =
      (await t.as(TENANT_B, (s) => s.approvals.inbox(managerB, 'pending', undefined, 10))).data[0]
        ?.id ?? ''
    // Tenant A's manager can't see, decide or cancel B's things, whatever ids they send.
    expect((await t.json('GET', `${P}/approvals/${approvalB}`, { actor: managerA })).status).toBe(
      404,
    )
    expect(
      (await t.json('POST', `${P}/approvals/${approvalB}/approve`, { actor: managerA, body: {} }))
        .status,
    ).toBe(404)
    expect(
      (await t.json('GET', `${P}/runs/${runB.id}`, { actor: actor('1', ['admin'], TENANT_A) }))
        .status,
    ).toBe(404)
    expect(
      (
        await t.json('POST', `${P}/runs/${runB.id}/cancel`, {
          actor: actor('1', ['admin'], TENANT_A),
        })
      ).status,
    ).toBe(404)
    expect(await t.codeOf(t.as(TENANT_A, (s) => s.signal(runB.id, 'receipt.uploaded', {})))).toBe(
      'workflows_not_found',
    )
    // Requests without a tenant are refused in a tenancy app.
    expect(
      (await t.json('GET', `${P}/approvals`, { actor: actor('5', ['manager']) })).body['code'],
    ).toBe('workflows_tenant_required')

    // Deadlines in both tenants: one tick (outside any tenant) escalates each inside its own.
    t.clock.advance(2 * DAY)
    expect(await t.as(undefined, (s) => s.tick())).toMatchObject({ deadlines: 2, failed: 0 })
    for (const [tenant, run] of [
      [TENANT_A, runA],
      [TENANT_B, runB],
    ] as const) {
      const director = await t.as(tenant, (s) =>
        s.approvals.inbox(actor('9', ['director'], tenant), 'pending', undefined, 10),
      )
      expect(director.data.map((a) => a.runId)).toEqual([run.id])
    }
  })

  it('applies transitions per tenant', async () => {
    const t = await flowApp(engine, { tenancy: true, runtimeRole: engine === 'pglite' })
    const invoiceB = await t.as(TENANT_B, () =>
      Invoice.forceCreate({ status: 'draft', total: 1, owner_id: '7' }),
    )
    const id = String(invoiceB['id'])
    expect(
      (
        await t.json('POST', `${P}/machines/invoice-status/${id}/transitions/submit`, {
          actor: actor('7', [], TENANT_A),
        })
      ).status,
    ).toBe(404)
    const ok = await t.json('POST', `${P}/machines/invoice-status/${id}/transitions/submit`, {
      actor: actor('7', [], TENANT_B),
    })
    expect(ok.status).toBe(200)
    expect(
      (
        await t.json('GET', `${P}/machines/invoice-status/${id}/history`, {
          actor: actor('7', [], TENANT_A),
        })
      ).status,
    ).toBe(404)
  })
})

describe('row-level security (PGlite, runtime role)', () => {
  it('hides every per-tenant row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const t = await flowApp('pglite', { tenancy: true, runtimeRole: true })
    const who = await t.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    await t.as(TENANT_A, (s) =>
      s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const count = async (table: string, tenantId?: string): Promise<number> => {
      const result = await t.app.run(() =>
        runWithoutTenant('attack test', () =>
          t.connection.run(
            unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM ${sql.id(table)}`),
            tenantId === undefined ? {} : { tenantId },
          ),
        ),
      )
      return Number(result.rows[0]?.['n'])
    }
    for (const table of ['workflow_runs', 'workflow_events', 'workflow_approvals']) {
      // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
      // statement instead of answering 0 (framework#188).
      await expect(count(table), table).rejects.toMatchObject({
        code: 'tenant_bypass_blocked_by_rls',
      })
      expect([table, await count(table, TENANT_A)]).toEqual([table, expect.any(Number)])
      expect(await count(table, TENANT_A)).toBeGreaterThan(0)
      expect(await count(table, TENANT_B)).toBe(0)
    }
    const forge = (statement: ReturnType<typeof sql>) =>
      t.app.run(() =>
        runWithoutTenant('attack test', () =>
          t.connection.run(unsafeRaw('attack test', statement), { tenantId: TENANT_B }),
        ),
      )
    await expect(forge(sql`UPDATE workflow_runs SET status = 'completed'`)).resolves.toMatchObject({
      rowsAffected: 0,
    })
    await expect(
      forge(sql`UPDATE workflow_approvals SET status = 'approved'`),
    ).resolves.toMatchObject({ rowsAffected: 0 })
    await expect(
      forge(
        sql`INSERT INTO workflow_transitions (tenant_id, machine, record_id, seq, transition, from_state, to_state, created_at, updated_at) VALUES (${TENANT_A}, 'm', '1', 1, 't', 'a', 'b', now(), now())`,
      ),
    ).rejects.toThrow()
  })
})
