/**
 * The model catalog (RFC-0041 §4.2, framework 0.6+ `ModelCatalogToken`): which class and which
 * policy a state machine's records are authorized under. This file swaps the framework's token for
 * one of its own (the framework's Application binds the real one), so the test app can bind a
 * catalog of the test's own; the package reads it through its seam (`src/model-catalog.ts`).
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@strutvane/framework', async (importOriginal) => {
  const { token } = await import('@strutvane/framework/core')
  return {
    ...(await importOriginal<object>()),
    ModelCatalogToken: token('strutvane.framework.modelCatalog'),
  }
})

const { Contract, Invoice, actor } = await import('./helpers/app.ts')
const { flowApp } = await import('./helpers/flow.ts')
const { InvoiceStatus } = await import('./helpers/definitions.ts')
const { modelCatalogToken } = await import('../src/model-catalog.ts')
type Catalog = import('../src/model-catalog.ts').ModelCatalogLike

/** The API's policy for invoices in these tests: everyone may view and submit. */
const servedPolicy = {
  view: () => true,
  transitionSubmit: () => true,
}

async function appWith(catalog: Catalog) {
  const t = await flowApp()
  const catalogToken = modelCatalogToken()
  if (catalogToken === undefined) throw new Error('the mocked token is missing')
  t.app.container.value(catalogToken, catalog)
  const invoice = await t.app.run(() => Invoice.forceCreate({ status: 'draft', owner_id: '7' }))
  return { t, invoice }
}

describe('model catalog', () => {
  it("authorizes with the catalog's policy, not the class name's", async () => {
    const { t, invoice } = await appWith({
      forTable: async (table) =>
        table === 'invoices' ? { model: Invoice, policy: servedPolicy } : undefined,
    })
    // The class-name policy lets only the owner (7) see and submit; the served one lets anyone.
    const path = `/api/_workflows/machines/invoice-status/${String(invoice['id'])}`
    expect((await t.json('GET', path, { actor: actor('8') })).status).toBe(200)
    const moved = await t.json('POST', `${path}/transitions/submit`, { actor: actor('8') })
    expect(moved).toMatchObject({ status: 200, body: { data: { state: 'submitted' } } })
    // A transition the served policy doesn't grant is denied (deny by default).
    expect(
      (
        await t.json('POST', `${path}/transitions/void`, {
          actor: actor('8'),
          body: { reason: 'x' },
        })
      ).body['code'],
    ).toBe('workflows_forbidden')
  })

  it('refuses every record of a table the catalog does not name under the machine class, and says so once', async () => {
    for (const answer of [undefined, { model: Contract, policy: servedPolicy }]) {
      const { t, invoice } = await appWith({ forTable: async () => answer })
      const path = `/api/_workflows/machines/invoice-status/${String(invoice['id'])}`
      expect((await t.json('GET', path, { actor: actor('7') })).status).toBe(404)
      expect((await t.json('GET', `${path}/history`, { actor: actor('7') })).status).toBe(404)
      expect(
        (await t.json('POST', `${path}/transitions/submit`, { actor: actor('7') })).body['code'],
      ).toBe('workflows_not_found')
      // App code with an actor follows the same rule; a trusted system transition doesn't ask.
      expect(
        await t.codeOf(
          t.run((s) => s.transition(InvoiceStatus, invoice, 'submit', { actor: actor('7') })),
        ),
      ).toBe('workflows_not_found')
      expect(
        await t.codeOf(
          t.run((s) =>
            s.transition(InvoiceStatus, invoice, 'submit', { actor: null, trusted: true }),
          ),
        ),
      ).toBe('ok')
      const warned = t.logger
        .messages('warn')
        .filter((m) => m.includes('is not served under its class'))
      expect(warned).toHaveLength(1)
    }
  })

  it('fails closed when the catalog can not be read', async () => {
    const { t, invoice } = await appWith({
      forTable: async () => {
        throw Object.assign(new Error('not booted'), { code: 'not_booted' })
      },
    })
    const path = `/api/_workflows/machines/invoice-status/${String(invoice['id'])}`
    expect((await t.json('GET', path, { actor: actor('7') })).status).toBe(404)
    expect((await t.json('GET', path, { actor: actor('7') })).status).toBe(404)
    // Logged once however often it fails, so a lasting failure doesn't flood the log.
    expect(
      t.logger
        .messages('warn')
        .filter((m) => m === 'workflows: the model catalog could not be read'),
    ).toHaveLength(1)
  })

  it('refuses, never falls back, when the framework has a catalog but none is bound', async () => {
    const t = await flowApp()
    const invoice = await t.app.run(() => Invoice.forceCreate({ status: 'draft', owner_id: '7' }))
    const path = `/api/_workflows/machines/invoice-status/${String(invoice['id'])}`
    // The owner would pass the class-name policy; without the bound catalog nothing passes.
    expect((await t.json('GET', path, { actor: actor('7') })).status).toBe(404)
    expect(t.logger.messages('warn')).toContain(
      'workflows: the framework has a model catalog but none is bound',
    )
  })

  it("hides records whose state column the catalog's policy leaves out of readableFields", async () => {
    const { t, invoice } = await appWith({
      forTable: async () => ({
        model: Invoice,
        policy: { ...servedPolicy, readableFields: () => ['id', 'total'] },
      }),
    })
    const path = `/api/_workflows/machines/invoice-status/${String(invoice['id'])}`
    expect((await t.json('GET', path, { actor: actor('8') })).status).toBe(404)
    expect((await t.json('GET', `${path}/history`, { actor: actor('8') })).status).toBe(404)
    expect((await t.json('POST', `${path}/transitions/submit`, { actor: actor('8') })).status).toBe(
      404,
    )
  })
})
