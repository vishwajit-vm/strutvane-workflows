/**
 * The catalogue fields of package.json `strutvane` follow the hub catalogue's manifest rules
 * (hub `catalogue/src/manifest/rules.ts` and `schema.ts`, manifest v1). The hub build fails closed
 * on a release that breaks them, so a release with a long description, a tag with a space or a
 * category the hub does not know stops the installer's catalogue from being rebuilt. These tests
 * catch that here, before a release.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** The hub's categories (hub `catalogue/source.json` `categories`); `design` is for designs only. */
const HUB_CATEGORIES = [
  'operations',
  'data',
  'back-office',
  'integrations',
  'money',
  'ai',
  'identity',
  'content',
  'developer',
  'app',
  'core',
] as const

/** Lower-case words joined by dashes (hub `TAG`). */
const TAG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

interface CatalogueFields {
  readonly manifestVersion?: unknown
  readonly displayName?: unknown
  readonly description?: unknown
  readonly category?: unknown
  readonly tags?: unknown
}

const manifest = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    strutvane?: CatalogueFields
  }
).strutvane

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`package.json strutvane.${field} must be a string`)
  return value
}

describe('package.json strutvane (hub catalogue rules, manifest v1)', () => {
  it('declares manifest version 1', () => {
    expect(manifest?.manifestVersion).toBe(1)
  })

  it('fits one picker line: displayName at most 30, description at most 60 characters', () => {
    expect(text(manifest?.displayName, 'displayName').length).toBeLessThanOrEqual(30)
    expect(text(manifest?.description, 'description').length).toBeLessThanOrEqual(60)
  })

  it('uses a category the hub knows', () => {
    expect(HUB_CATEGORIES).toContain(text(manifest?.category, 'category'))
  })

  it('has at most 8 distinct tags, each lower-case words joined by dashes (at most 24 characters)', () => {
    const tags = manifest?.tags
    if (!Array.isArray(tags)) throw new Error('package.json strutvane.tags must be an array')
    expect(tags.length).toBeLessThanOrEqual(8)
    expect(new Set(tags).size).toBe(tags.length)
    for (const tag of tags) {
      expect(text(tag, 'tags[]')).toMatch(TAG)
      expect(text(tag, 'tags[]').length).toBeLessThanOrEqual(24)
    }
  })
})
