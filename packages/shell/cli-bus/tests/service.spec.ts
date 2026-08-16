import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import CliBusService, {
  CLI_BUS_API_VERSION,
  CliAdapterError,
  type CliAdapter,
  type CliAdapterInvocation,
  type CliAdapterManifest,
} from '@deepseek-ai/dsh-cli-bus'

const contexts: Context[] = []
const signal = new AbortController().signal

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

async function setup(permissions: Record<string, 'allow' | 'ask' | 'deny'> = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(CliBusService, { permissions, maxTimeoutMs: 1_000 })
  return ctx
}

function manifest(overrides: Partial<CliAdapterManifest> = {}): CliAdapterManifest {
  return {
    apiVersion: CLI_BUS_API_VERSION,
    name: 'fixture.echo',
    description: 'Echo one integer.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { value: { type: 'integer' } }, required: ['value'],
    },
    outputSchema: {
      type: 'object', additionalProperties: false,
      properties: { value: { type: 'integer' } }, required: ['value'],
    },
    permissions: ['fixture.read'],
    timeoutMs: 500,
    ...overrides,
  }
}

describe('CliBusService', () => {
  it('discovers, describes, invokes, and effect-disposes adapters', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    const fiber = await ctx.plugin({
      inject: ['cliBus'],
      apply(inner: Context) {
        inner.cliBus.register({
          manifest: manifest(),
          invoke: async ({ input }) => input,
        })
      },
    })

    expect(ctx.cliBus.list().map(entry => entry.name)).toEqual(['fixture.echo'])
    expect(ctx.cliBus.describe('fixture.echo')).toMatchObject({ apiVersion: CLI_BUS_API_VERSION })
    await expect(ctx.cliBus.invoke('fixture.echo', { value: 7 }, { signal })).resolves.toEqual({ value: 7 })

    await fiber.dispose()
    expect(ctx.cliBus.list()).toEqual([])
  })

  it('rejects duplicate and malformed manifests before publication', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    ctx.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    expect(() => ctx.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input }))
      .toThrow(/already registered/)
    expect(() => ctx.cliBus.register({
      manifest: manifest({ name: 'bad/name' }),
      invoke: async ({ input }) => input,
    })).toThrow(/must match/)
    expect(ctx.cliBus.list().map(entry => entry.name)).toEqual(['fixture.echo'])
  })

  it('rejects every malformed manifest and service policy boundary', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    const registration = (overrides: Partial<CliAdapterManifest>) => () => ctx.cliBus.register({
      manifest: manifest(overrides),
      invoke: async ({ input }) => input,
    })

    expect(registration({ apiVersion: 'future' as never })).toThrow(/unsupported apiVersion/)
    expect(registration({ description: '  ' })).toThrow(/non-empty description/)
    expect(registration({ timeoutMs: 0 })).toThrow(/integer between/)
    expect(registration({ timeoutMs: 1.5 })).toThrow(/integer between/)
    expect(registration({ timeoutMs: 2_147_483_648 })).toThrow(/integer between/)
    expect(registration({ permissions: ['fixture.read', 'fixture.read'] })).toThrow(/duplicate permissions/)
    expect(registration({ permissions: ['Invalid Permission'] })).toThrow(/invalid permission/)
    expect(registration({ inputSchema: { type: 'number', minimum: -0 } as never })).toThrow(/lossless JSON/)
    expect(() => ctx.cliBus.register({ manifest: manifest(), invoke: null } as unknown as CliAdapter))
      .toThrow(/invoke must be a function/)

    const invalidKey = new Context()
    contexts.push(invalidKey)
    expect(() => new CliBusService(invalidKey, { permissions: { 'Bad Key': 'allow' } }))
      .toThrow(/permission key/)
    const invalidDecision = new Context()
    contexts.push(invalidDecision)
    expect(() => new CliBusService(invalidDecision, {
      permissions: { 'fixture.read': 'invalid' as never },
    })).toThrow(/invalid decision/)
    for (const maxTimeoutMs of [0, 1.5, 2_147_483_648]) {
      const invalidTimeout = new Context()
      contexts.push(invalidTimeout)
      expect(() => new CliBusService(invalidTimeout, { maxTimeoutMs })).toThrow(/integer between/)
    }
  })

  it('uses defaults and returns stable sorted manifest snapshots', () => {
    const ctx = new Context()
    contexts.push(ctx)
    const service = new CliBusService(ctx)
    service.register({
      manifest: manifest({ name: 'fixture.zed', permissions: [] }),
      invoke: async ({ input }) => input,
    })
    service.register({
      manifest: manifest({ name: 'fixture.alpha', permissions: [] }),
      invoke: async ({ input }) => input,
    })
    expect(service.list().map(entry => entry.name)).toEqual(['fixture.alpha', 'fixture.zed'])
    expect(service.describe('missing')).toBeUndefined()
  })

  it('validates input and output against the manifest schemas', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    ctx.cliBus.register({ manifest: manifest(), invoke: async () => ({ value: 'wrong' }) })

    await expect(ctx.cliBus.invoke('fixture.echo', { value: 'wrong' }, { signal }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(ctx.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'INVALID_OUTPUT' })
    await expect(ctx.cliBus.invoke('missing', {}, { signal }))
      .rejects.toMatchObject({ code: 'ADAPTER_NOT_FOUND' })
  })

  it('rejects non-lossless JSON input and output', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    ctx.cliBus.register({ manifest: manifest(), invoke: async () => undefined })
    await expect(ctx.cliBus.invoke('fixture.echo', -0, { signal }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(ctx.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'INVALID_OUTPUT' })
  })

  it('fails closed for missing, denied, and unavailable ask permissions', async () => {
    const missing = await setup()
    missing.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    await expect(missing.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'PERMISSION_UNCONFIGURED' })

    const denied = await setup({ 'fixture.read': 'deny' })
    denied.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    await expect(denied.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    const ask = await setup({ 'fixture.read': 'ask' })
    ask.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    await expect(ask.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'APPROVAL_UNAVAILABLE' })
  })

  it('executes ask-gated adapters only after an allowed-once approval', async () => {
    const ctx = await setup({ 'fixture.read': 'ask' })
    const outcomes: ApprovalOutcome[] = ['allowed-once', 'rejected']
    const request = vi.fn(async () => outcomes.shift() ?? 'unavailable')
    ctx.provide('approval', { request } as unknown as Context['approval'])
    const invoke = vi.fn(async ({ input }: CliAdapterInvocation) => input)
    ctx.cliBus.register({ manifest: manifest(), invoke })
    const agent = { id: 'approval-fixture' } as Agent

    await expect(ctx.cliBus.invoke('fixture.echo', { value: 1 }, { agent, signal }))
      .resolves.toEqual({ value: 1 })
    await expect(ctx.cliBus.invoke('fixture.echo', { value: 2 }, { agent, signal }))
      .rejects.toMatchObject({ code: 'APPROVAL_REJECTED' })
    expect(invoke).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      agent,
      toolName: 'dshx:fixture.echo',
    }))
  })

  it('classifies unavailable and failed approval channels', async () => {
    const noAgent = await setup({ 'fixture.read': 'ask' })
    noAgent.provide('approval', { request: vi.fn() } as unknown as Context['approval'])
    noAgent.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    await expect(noAgent.cliBus.invoke('fixture.echo', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'APPROVAL_UNAVAILABLE' })

    const failed = await setup({ 'fixture.read': 'ask' })
    failed.provide('approval', {
      request: async () => { throw { message: 'approval transport failed' } },
    } as unknown as Context['approval'])
    failed.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    const failedInvocation = failed.cliBus.invoke('fixture.echo', { value: 1 }, { agent: {} as Agent, signal })
    await expect(failedInvocation).rejects.toMatchObject({ code: 'APPROVAL_UNAVAILABLE' })
    await expect(failedInvocation).rejects.toThrow('approval transport failed')
  })

  it('observes cancellation before, during, and after approval or invocation', async () => {
    const during = await setup({ 'fixture.read': 'ask' })
    during.provide('approval', {
      request: async ({ signal: approvalSignal }: { signal: AbortSignal }) => await new Promise((_resolve, reject) => {
        approvalSignal.addEventListener('abort', () => { reject(new Error('approval timed out')) }, { once: true })
      }),
    } as unknown as Context['approval'])
    during.cliBus.register({ manifest: manifest({ timeoutMs: 5 }), invoke: async ({ input }) => input })
    await expect(during.cliBus.invoke('fixture.echo', { value: 1 }, { agent: {} as Agent, signal }))
      .rejects.toMatchObject({ code: 'TIMEOUT' })

    const before = await setup({ 'fixture.read': 'ask' })
    const beforeController = new AbortController()
    before.provide('approval', {
      request: async () => {
        beforeController.abort(new Error('cancel before invoke'))
        return 'allowed-once' as const
      },
    } as unknown as Context['approval'])
    before.cliBus.register({ manifest: manifest(), invoke: async ({ input }) => input })
    await expect(before.cliBus.invoke('fixture.echo', { value: 1 }, {
      agent: {} as Agent,
      signal: beforeController.signal,
    })).rejects.toMatchObject({ code: 'ABORTED' })

    const after = await setup({ 'fixture.read': 'allow' })
    const afterController = new AbortController()
    after.cliBus.register({
      manifest: manifest(),
      invoke: async ({ input }) => {
        afterController.abort(new Error('cancel after invoke'))
        return input
      },
    })
    await expect(after.cliBus.invoke('fixture.echo', { value: 1 }, { signal: afterController.signal }))
      .rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('normalizes Error, message-object, and primitive adapter failures', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    const failures: Array<[string, unknown, string]> = [
      ['fixture.error', new Error('ordinary failure'), 'ordinary failure'],
      ['fixture.object', { message: 'object failure' }, 'object failure'],
      ['fixture.primitive', 42, '42'],
    ]
    for (const [name, failure, message] of failures) {
      ctx.cliBus.register({
        manifest: manifest({ name }),
        invoke: async () => { throw failure },
      })
      const invocation = ctx.cliBus.invoke(name, { value: 1 }, { signal })
      await expect(invocation).rejects.toMatchObject({ code: 'ADAPTER_FAILURE' })
      await expect(invocation).rejects.toThrow(message)
    }
  })

  it('classifies cooperative timeout, caller abort, and adapter details', async () => {
    const ctx = await setup({ 'fixture.read': 'allow' })
    ctx.cliBus.register({
      manifest: manifest({ name: 'fixture.timeout', timeoutMs: 5 }),
      invoke: async ({ signal: invocationSignal }) => await new Promise((_resolve, reject) => {
        invocationSignal.addEventListener('abort', () => { reject(new Error('fixture timeout aborted')) }, { once: true })
      }),
    })
    await expect(ctx.cliBus.invoke('fixture.timeout', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'TIMEOUT' })

    const controller = new AbortController()
    ctx.cliBus.register({
      manifest: manifest({ name: 'fixture.abort' }),
      invoke: async ({ signal: invocationSignal }) => await new Promise((_resolve, reject) => {
        invocationSignal.addEventListener('abort', () => { reject(new Error('fixture caller aborted')) }, { once: true })
      }),
    })
    const pending = ctx.cliBus.invoke('fixture.abort', { value: 1 }, { signal: controller.signal })
    controller.abort(new Error('cancel fixture'))
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })

    ctx.cliBus.register({
      manifest: manifest({ name: 'fixture.failure' }),
      invoke: async () => { throw new CliAdapterError('provider failed', { providerCode: 'NOPE' }) },
    })
    await expect(ctx.cliBus.invoke('fixture.failure', { value: 1 }, { signal }))
      .rejects.toMatchObject({ code: 'ADAPTER_FAILURE', details: { providerCode: 'NOPE' } })
  })
})
