import { ModelCatalogToken } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { Contract, Gadget, Invoice, Note } from './helpers/app.ts'
import { flowApp } from './helpers/flow.ts'

describe('test model catalog registration', () => {
  it('registers the shared test models before the catalog freezes', async () => {
    const t = await flowApp()
    const catalog = t.app.make(ModelCatalogToken)

    expect((await catalog.forTable('invoices'))?.model).toBe(Invoice)
    expect((await catalog.forTable('contracts'))?.model).toBe(Contract)
    expect((await catalog.forTable('gadgets'))?.model).toBe(Gadget)
    expect((await catalog.forTable('notes'))?.model).toBe(Note)
  })
})
