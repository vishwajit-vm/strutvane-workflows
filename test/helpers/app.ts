/**
 * Shared test setup: a real booted v2 `Application` with the workflows provider, a real database
 * (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly), the app's migration
 * plus the installer's own `create_workflow_tables` migration, replayed through the framework's
 * real migration sandbox and run with its real migrator (so the tenant variant gets composite keys
 * and, on PostgreSQL, the ADR-0007 row-level-security policies), and the framework's real queue
 * (memory driver) on a clock the tests move.
 *
 * Tables: `invoices` (integer ids, tenant, a `status` column), `contracts` (UUID ids, tenant).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  ModelCatalogToken,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { QueueManagerToken, queueTablesMigration } from '@strutvane/framework/queue'
import { afterEach } from 'vitest'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { WorkflowsServiceProvider } from '../../src/provider.ts'
import type { WorkflowsService } from '../../src/service.ts'
import { workflows } from '../../src/workflows.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 13, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'workflows-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = [], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** A row as the tests read it. */
export interface Row {
  [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/** The model-class members the tests use (the registry types are the app's, not ours). */
export interface TestModel {
  readonly table: string
  readonly name: string
  readonly prototype: object
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  find(key: unknown): Promise<Row | undefined>
  query(): { get(): Promise<Row[]> }
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => TestModel

const untyped = Model as unknown as UntypedModel

type Ctor = new () => object

/** The app's `Invoice` model, as an app writes it (`class Invoice extends Model('invoices')`). */
export const Invoice: TestModel = (() => {
  const Base = untyped('invoices') as unknown as Ctor
  class Invoice extends Base {}
  return Invoice as unknown as TestModel
})()

/** An `Invoice` model that lets the CRUD API write its state column (unsafe: refused). */
export const FillableInvoice: TestModel = (() => {
  const Base = untyped('invoices', { fillable: ['status', 'total'] }) as unknown as Ctor
  class FillableInvoice extends Base {}
  return FillableInvoice as unknown as TestModel
})()

/** A model keyed by `code`, not `id` (refused: history is keyed by id). */
export const Gadget: TestModel = (() => {
  const Base = untyped('gadgets') as unknown as Ctor
  class Gadget extends Base {}
  return Gadget as unknown as TestModel
})()

/** A model on a table that is never tenant-scoped (`{ global: true }` in a tenancy app). */
export const Note: TestModel = (() => {
  const Base = untyped('notes') as unknown as Ctor
  class Note extends Base {}
  return Note as unknown as TestModel
})()

/** The app's `Contract` model (UUID ids). */
export const Contract: TestModel = (() => {
  const Base = untyped('contracts') as unknown as Ctor
  class Contract extends Base {}
  return Contract as unknown as TestModel
})()

function has(user: AuthUser | null, role: string): boolean {
  return user !== null && (user as Actor).roles.includes(role)
}

/** A policy with the package's own abilities (`transition<Name>`, `viewResults`, `cancel`). */
export type AppPolicy<T> = Policy<T> & { readonly [ability: string]: unknown }

const owns = (user: AuthUser | null, record: Row): boolean =>
  user !== null && record['owner_id'] === String(user.id)

/**
 * Invoices: owners and admins see them; owners submit and ask for approval; finance pays; admins
 * void. `transitionReopen` is deliberately missing (deny by default).
 */
export const invoicePolicy: AppPolicy<Row> = {
  view: (user, invoice) => has(user, 'admin') || owns(user, invoice),
  transitionSubmit: (user: AuthUser | null, invoice: Row) => owns(user, invoice),
  transitionApprove: (user: AuthUser | null, invoice: Row) =>
    owns(user, invoice) || has(user, 'admin'),
  transitionPay: (user: AuthUser | null) => has(user, 'finance'),
  transitionVoid: (user: AuthUser | null) => has(user, 'admin'),
  transitionBoom: () => {
    throw new Error('policy exploded')
  },
}

/** Contracts: every signed-in user may see and sign them. */
export const contractPolicy: AppPolicy<Row> = {
  view: (user) => user !== null,
  transitionSign: (user: AuthUser | null) => user !== null,
}

/** Runs: admins see everything; starters see theirs; only admins see results and cancel. */
export const runPolicy: AppPolicy<{ readonly startedBy: string | null }> = {
  viewAny: (user) => user !== null,
  view: (user, run) => has(user, 'admin') || (user !== null && run.startedBy === String(user.id)),
  viewResults: (user: AuthUser | null) => has(user, 'admin'),
  cancel: (user: AuthUser | null) => has(user, 'admin'),
}

const APP_TABLES = (
  tenancy: boolean,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('invoices', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('status').default('draft')
      t.integer('total').default(0)
      t.string('owner_id').nullable()
      t.string('phase').default('a')
      t.timestamps()
    })
    schema.create('contracts', (t) => {
      t.uuid('id').primary()
${tenancy ? '      t.tenant()\n' : ''}      t.string('state').default('draft')
    })
    schema.create('gadgets', (t) => {
      t.uuid('code').primary()
${tenancy ? '      t.tenant()\n' : ''}      t.string('state').default('draft')
    })
    schema.create('notes', (t) => {
      t.id()
      t.string('state').default('draft')
    }${tenancy ? ', { global: true }' : ''})
  },
  down(schema) {
    schema.dropIfExists('notes')
    schema.dropIfExists('gadgets')
    schema.dropIfExists('contracts')
    schema.dropIfExists('invoices')
  },
})
`

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<Replay>>()

/** The replayed migrations for a variant (the sandbox runs once per variant per file). */
function replayFor(tenancy: boolean): Promise<Replay> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'workflows-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_app_tables.ts'), APP_TABLES(tenancy))
      // The framework's own queue tables, as `node strut queue:table` writes them.
      // In a tenancy app the framework's queue tables must be shared ({ global: true }): its
      // completed-job ledger is read inside each job's tenant, and 0.5.8's queueTablesMigration()
      // doesn't mark them (a framework gap, RFC-0041 "Framework gaps" and NEXT.md).
      writeFileSync(
        join(dir, '2026_01_01_000001_create_queue_tables.ts'),
        tenancy
          ? queueTablesMigration().replaceAll(
              '{ internal: true }',
              '{ internal: true, global: true }',
            )
          : queueTablesMigration(),
      )
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      try {
        // 60 s instead of the default 10 s: on a loaded machine (a shared laptop, a busy CI runner)
        // the sandbox child alone can take longer than 10 s to start, which failed whole suites.
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link workflowsApp}. */
export interface WorkflowsAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/workflows.ts` (default: none, every default). */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Policies registered explicitly (default: Invoice, Contract, WorkflowRun above). */
  readonly policies?: Readonly<Record<string, Policy<never>>>
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
  /** Leave config/queue.ts out (default: a memory connection, plus an unused database one). */
  readonly queue?: boolean
  /** Build the tables for this tenancy instead of the app's (a mismatched install). */
  readonly tablesTenancy?: boolean
}

/** What {@link workflowsApp} returns. */
export interface WorkflowsApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string
      readonly headers?: Record<string, string>
    },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown },
  ): Promise<{ status: number; body: Record<string, unknown> }>
  /** Run `work` inside the app, in `tenant` when given, with the app's workflows service. */
  as<T>(tenant: string | undefined, work: (service: WorkflowsService) => Promise<T>): Promise<T>
  /**
   * Run every queued job that is due now (the memory queue on the test clock), repeatedly, until
   * none is left; returns how many ran.
   */
  drain(max?: number): Promise<number>
  /** Run raw SQL as the connection's role, outside any tenant (test inspection). */
  raw(statement: ReturnType<typeof sql>): Promise<Record<string, unknown>[]>
}

/** A real Application with the workflows provider, booted (APP_ENV=testing). */
export async function workflowsApp(options: WorkflowsAppOptions = {}): Promise<WorkflowsApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('workflows-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const replay = await replayFor(options.tablesTenancy ?? tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables:
      options.tables === false
        ? {}
        : Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  const policies = options.policies ?? {
    Invoice: invoicePolicy,
    Contract: contractPolicy,
    WorkflowRun: runPolicy,
  }
  class TestProvider extends ServiceProvider {
    override register(app: Application): void {
      // Framework 0.6+ binds a model catalog, and the package authorizes a machine's records only
      // under the class and policy the catalog names (RFC-0041 §4.2). No route serves these test
      // tables, so the app registers its machine models, as the catalog's docs say an app does
      // (Gadget too, so the invalid-definition tests reach the definition check).
      // (test/catalog.test.ts swaps the token for one it binds itself: nothing to register then.)
      if (!app.container.has(ModelCatalogToken)) return
      const catalog = app.make(ModelCatalogToken)
      for (const model of [Invoice, Contract, Gadget]) catalog.register(model as never)
    }

    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      const registry = app.make(PolicyRegistryToken)
      for (const [name, policy] of Object.entries(policies)) registry.register({ name }, policy)
    }
  }
  const settings = options.settings ?? null
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'workflows',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(options.queue === false
        ? {}
        : {
            queue: defineConfig(() => ({
              default: 'memory',
              connections: { memory: { driver: 'memory' }, database: { driver: 'database' } },
            })),
          }),
      ...(settings === null ? {} : { workflows: defineConfig(() => settings) }),
    })
    .withProviders([WorkflowsServiceProvider, TestProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: WorkflowsApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(text === undefined
          ? {}
          : { body: text, headers: { 'content-type': 'application/json', ...init.headers } }),
      }),
      { testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) } },
    )
  }
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    as(tenant, work) {
      return app.run(() =>
        tenant === undefined ? work(workflows()) : runWithTenant(tenant, () => work(workflows())),
      )
    },
    async drain(max = 200) {
      let ran = 0
      const manager = app.make(QueueManagerToken)
      while (ran < max) {
        const result = await app.run(() => manager.processNext('memory', ['default']))
        if (result === undefined) break
        ran += 1
      }
      return ran
    },
    async raw(statement) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', statement)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}
