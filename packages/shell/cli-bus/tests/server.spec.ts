import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CliBusService, {
  CLI_BUS_API_VERSION,
  CliBusError,
  type CliBusErrorCode,
} from '@deepseek-ai/dsh-cli-bus'
import { CliBusClient } from '../src/client.ts'
import * as CliBusServer from '@deepseek-ai/dsh-cli-bus/server'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function owner(ctx: Context): { agent: Agent; dispose: () => Promise<void> } {
  const fiber = ctx.plugin(() => {})
  const id = SessionId('cli-bus-server-agent')
  const session = Session.create(id, [], { version: 0, id, createdAt: 0, cwd: process.cwd() })
  return {
    agent: { id, ctx: fiber.ctx, session } as Agent,
    dispose: () => fiber.dispose(),
  }
}

async function requestInChunks(url: string, token: string, chunks: readonly string[]): Promise<{
  status: number
  body: string
}> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
    }, (response) => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', (chunk: string) => { body += chunk })
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, body }) })
    })
    request.on('error', reject)
    for (const chunk of chunks) request.write(chunk)
    request.end()
  })
}

async function triggerParserClientError(endpoint: string): Promise<void> {
  const parsed = new URL(endpoint)
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ host: parsed.hostname, port: Number(parsed.port) }, () => {
      socket.end('GET / HTTP/1.1\r\nMalformed Header\r\n\r\n')
    })
    socket.once('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error)
    })
    socket.once('close', () => { resolve() })
  })
}

describe('CLI bus loopback carrier', () => {
  it('authenticates one agent and serves list, describe, invoke, limits, and revocation', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ShellEnv)
    await ctx.plugin(CliBusService, { permissions: { 'fixture.read': 'allow' } })
    ctx.cliBus.register({
      manifest: {
        apiVersion: CLI_BUS_API_VERSION,
        name: 'fixture.echo',
        description: 'Echo a JSON string.',
        inputSchema: { type: 'string' },
        outputSchema: { type: 'string' },
        permissions: ['fixture.read'],
        timeoutMs: 1_000,
      },
      invoke: async ({ input }) => input,
    })
    ctx.cliBus.register({
      manifest: {
        apiVersion: CLI_BUS_API_VERSION,
        name: 'fixture.large',
        description: 'Return multibyte output larger than the carrier cap.',
        inputSchema: { type: 'null' },
        outputSchema: { type: 'string' },
        permissions: ['fixture.read'],
        timeoutMs: 1_000,
      },
      invoke: async () => '界'.repeat(4_000),
    })
    await ctx.plugin(CliBusServer, { port: 0, maxRequestBytes: 256, maxOutputBytes: 1_536 })

    const owned = owner(ctx)
    expect(ctx.shellEnv.collect({})).not.toHaveProperty('DSH_CLI_BUS_URL')
    const environment = ctx.shellEnv.collect({ agent: owned.agent })
    expect(environment.DSH_CLI_BUS_COMMAND).toBe('dshx')
    expect(environment.DSH_CLI_BUS_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(environment.DSH_CLI_BUS_TOKEN).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(ctx.shellEnv.collect({ agent: owned.agent })).toEqual(environment)
    const client = new CliBusClient(environment.DSH_CLI_BUS_URL as string, environment.DSH_CLI_BUS_TOKEN as string)

    const listed = await client.list()
    expect(listed).toMatchObject({ ok: true })
    if (!listed.ok || !('data' in listed)) throw new Error('expected complete adapter list')
    expect((listed.data as { name: string }[]).map(entry => entry.name)).toEqual(['fixture.echo', 'fixture.large'])

    await expect(client.describe('fixture.echo')).resolves.toMatchObject({
      ok: true,
      data: { name: 'fixture.echo', apiVersion: CLI_BUS_API_VERSION },
    })
    await expect(client.invoke('fixture.echo', 'hello')).resolves.toEqual({ ok: true, data: 'hello' })

    const large = await client.invoke('fixture.large', null)
    expect(large).toMatchObject({ ok: true, truncation: { truncated: true } })
    if (!large.ok || !('truncation' in large)) throw new Error('expected truncation envelope')
    expect(large.truncation.originalBytes).toBeGreaterThan(1_536)
    expect(large.truncation.preview).not.toContain('�')
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(1_536)

    const unauthorized = await fetch(`${environment.DSH_CLI_BUS_URL}/adapters`)
    await expect(unauthorized.json()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
    const wrongScheme = await fetch(`${environment.DSH_CLI_BUS_URL}/adapters`, {
      headers: { authorization: 'Basic fixture' },
    })
    await expect(wrongScheme.json()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
    const tooLarge = await fetch(`${environment.DSH_CLI_BUS_URL}/adapters/fixture.echo/invoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${environment.DSH_CLI_BUS_TOKEN}` },
      body: JSON.stringify('x'.repeat(300)),
    })
    await expect(tooLarge.json()).resolves.toMatchObject({ ok: false, error: { code: 'REQUEST_TOO_LARGE' } })
    const streamedTooLarge = await requestInChunks(
      `${environment.DSH_CLI_BUS_URL}/adapters/fixture.echo/invoke`,
      environment.DSH_CLI_BUS_TOKEN as string,
      ['"', 'y'.repeat(300), '"'],
    )
    expect(streamedTooLarge.status).toBe(413)
    expect(JSON.parse(streamedTooLarge.body) as unknown).toMatchObject({
      ok: false,
      error: { code: 'REQUEST_TOO_LARGE' },
    })
    await triggerParserClientError(environment.DSH_CLI_BUS_URL as string)

    await owned.dispose()
    await expect(client.list()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
  })

  it('retains a UTF-8-safe bounded preview in the final envelope', () => {
    const serialized = CliBusServer.serializeSuccess('🙂'.repeat(1_000), 512)
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(512)
    expect(serialized).not.toContain('�')
    expect(JSON.parse(serialized)).toMatchObject({ ok: true, truncation: { truncated: true } })

    const escaped = CliBusServer.serializeSuccess('\\'.repeat(1_000), 512)
    expect(Buffer.byteLength(escaped)).toBeLessThanOrEqual(512)
    expect(JSON.parse(escaped)).toMatchObject({ ok: true, truncation: { truncated: true } })
    expect(() => {
      CliBusServer.serializeSuccess('cannot fit', 1)
    }).toThrow(/cannot hold its truncation envelope/)
  })

  it('maps routing, parsing, registry, policy, timeout, and bounded error failures', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ShellEnv)
    await ctx.plugin(CliBusService, { permissions: { 'fixture.read': 'allow' } })
    ctx.cliBus.register({
      manifest: {
        apiVersion: CLI_BUS_API_VERSION,
        name: 'fixture.echo',
        description: 'Echo a string for transport edge cases.',
        inputSchema: { type: 'string' },
        outputSchema: { type: 'string' },
        permissions: ['fixture.read'],
        timeoutMs: 1_000,
      },
      invoke: async ({ input }) => input,
    })
    await ctx.plugin(CliBusServer, { port: 0, maxRequestBytes: 512, maxOutputBytes: 512 })
    const owned = owner(ctx)
    const environment = ctx.shellEnv.collect({ agent: owned.agent })
    const endpoint = environment.DSH_CLI_BUS_URL as string
    const token = environment.DSH_CLI_BUS_TOKEN as string
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    }
    const origin = new URL(endpoint).origin

    const wrongListMethod = await fetch(`${endpoint}/adapters`, { method: 'POST', headers, body: 'null' })
    await expect(wrongListMethod.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'METHOD_NOT_ALLOWED' },
    })
    const missingRoutes = [
      `${origin}/nope/x/y`,
      `${endpoint}/wrong/x`,
      `${endpoint}/adapters/`,
      `${endpoint}/adapters/fixture.echo/nope`,
      `${endpoint}/adapters/fixture.echo/invoke/extra`,
    ]
    for (const route of missingRoutes) {
      const response = await fetch(route, { headers })
      await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code: 'ROUTE_NOT_FOUND' } })
    }
    const invalidPath = await fetch(`${endpoint}/adapters/%E0%A4%A`, { headers })
    await expect(invalidPath.json()).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_PATH' } })
    const missingAdapter = await fetch(`${endpoint}/adapters/missing`, { headers })
    await expect(missingAdapter.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'ADAPTER_NOT_FOUND' },
    })
    const wrongInvokeMethod = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, { headers })
    await expect(wrongInvokeMethod.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'METHOD_NOT_ALLOWED' },
    })
    const invalidInput = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
      method: 'POST', headers, body: '{}',
    })
    await expect(invalidInput.json()).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    const malformed = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
      method: 'POST', headers, body: '{bad',
    })
    await expect(malformed.json()).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } })
    const lossy = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
      method: 'POST', headers, body: '-0',
    })
    await expect(lossy.json()).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } })

    const statusCases: ReadonlyArray<readonly [CliBusErrorCode, number]> = [
      ['ADAPTER_NOT_FOUND', 404],
      ['INVALID_INPUT', 400],
      ['PERMISSION_DENIED', 403],
      ['PERMISSION_UNCONFIGURED', 403],
      ['APPROVAL_REJECTED', 403],
      ['APPROVAL_UNAVAILABLE', 403],
      ['TIMEOUT', 504],
      ['ABORTED', 499],
      ['ADAPTER_FAILURE', 500],
      ['INVALID_OUTPUT', 500],
    ]
    const invoke = vi.spyOn(ctx.cliBus, 'invoke')
    for (const [code, status] of statusCases) {
      invoke.mockRejectedValueOnce(new CliBusError(
        code,
        `fixture ${code}`,
        code === 'INVALID_OUTPUT' ? { fixture: true } : undefined,
      ))
      const response = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
        method: 'POST', headers, body: '"mapped"',
      })
      expect(response.status).toBe(status)
      await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } })
    }

    invoke.mockRejectedValueOnce(new CliBusError('ADAPTER_FAILURE', '\0'.repeat(4_000)))
    const longError = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
      method: 'POST', headers, body: '"long"',
    })
    const longBody = await longError.text()
    expect(Buffer.byteLength(longBody)).toBeLessThanOrEqual(512)
    expect(JSON.parse(longBody) as unknown).toMatchObject({ ok: false, error: { code: 'ADAPTER_FAILURE' } })

    invoke.mockRejectedValueOnce(new CliBusError('ADAPTER_FAILURE', 'short', {
      payload: 'x'.repeat(4_000),
    }))
    const detailedError = await fetch(`${endpoint}/adapters/fixture.echo/invoke`, {
      method: 'POST', headers, body: '"details"',
    })
    await expect(detailedError.json()).resolves.toEqual({
      ok: false,
      error: { code: 'ADAPTER_FAILURE', message: 'short' },
    })
    invoke.mockRestore()

    const warned: unknown[] = []
    vi.spyOn(ctx.logger, 'warn').mockImplementation((error) => { warned.push(error) })
    const list = vi.spyOn(ctx.cliBus, 'list')
    list.mockImplementationOnce(() => { throw new Error('fixture internal failure') })
    const internalError = await fetch(`${endpoint}/adapters`, { headers })
    await expect(internalError.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    })
    const primitiveFailure = 'primitive failure' as never
    list.mockImplementationOnce(() => { throw primitiveFailure })
    const primitiveError = await fetch(`${endpoint}/adapters`, { headers })
    await expect(primitiveError.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    })
    list.mockReturnValueOnce([-0] as never)
    const lossyList = await fetch(`${endpoint}/adapters`, { headers })
    await expect(lossyList.json()).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    list.mockRestore()

    const describe = vi.spyOn(ctx.cliBus, 'describe').mockReturnValueOnce(-0 as never)
    const lossyManifest = await fetch(`${endpoint}/adapters/fixture.echo`, { headers })
    await expect(lossyManifest.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    })
    describe.mockRestore()
    expect(warned).toHaveLength(4)
    await owned.dispose()
  })

  it('forwards an HTTP client disconnect to the adapter signal', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ShellEnv)
    await ctx.plugin(CliBusService, { permissions: { 'fixture.read': 'allow' } })
    const started = Promise.withResolvers<undefined>()
    const cancelled = Promise.withResolvers<undefined>()
    ctx.cliBus.register({
      manifest: {
        apiVersion: CLI_BUS_API_VERSION,
        name: 'fixture.wait',
        description: 'Wait until the HTTP caller disconnects.',
        inputSchema: { type: 'null' },
        outputSchema: { type: 'null' },
        permissions: ['fixture.read'],
        timeoutMs: 5_000,
      },
      invoke: async ({ signal }) => await new Promise<null>((_resolve, reject) => {
        started.resolve(undefined)
        const abort = (): void => {
          cancelled.resolve(undefined)
          reject(new Error('fixture adapter cancelled'))
        }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      }),
    })
    await ctx.plugin(CliBusServer, { port: 0 })
    const owned = owner(ctx)
    const environment = ctx.shellEnv.collect({ agent: owned.agent })
    const controller = new AbortController()
    const request = fetch(`${environment.DSH_CLI_BUS_URL}/adapters/fixture.wait/invoke`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${environment.DSH_CLI_BUS_TOKEN}`,
        'content-type': 'application/json',
      },
      body: 'null',
      signal: controller.signal,
    })

    await started.promise
    controller.abort(new Error('fixture HTTP caller disconnected'))
    await expect(request).rejects.toThrow()
    await cancelled.promise
    await owned.dispose()
  })

  it('validates direct configuration defaults and rejects an occupied port', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ShellEnv)
    await ctx.plugin(CliBusService)

    await expect(CliBusServer.apply(ctx, { port: 0.5 })).rejects.toThrow(/port must be an integer/)
    await expect(CliBusServer.apply(ctx, { port: -1 })).rejects.toThrow(/port must be an integer/)
    await expect(CliBusServer.apply(ctx, { port: 65_536 })).rejects.toThrow(/port must be an integer/)
    await expect(CliBusServer.apply(ctx, { maxRequestBytes: 0.5 })).rejects.toThrow(/positive integer/)
    await expect(CliBusServer.apply(ctx, { maxRequestBytes: 0 })).rejects.toThrow(/positive integer/)
    await expect(CliBusServer.apply(ctx, { maxOutputBytes: 511.5 })).rejects.toThrow(/at least 512/)
    await expect(CliBusServer.apply(ctx, { maxOutputBytes: 511 })).rejects.toThrow(/at least 512/)
    await CliBusServer.apply(ctx)
    const owned = owner(ctx)
    expect(ctx.shellEnv.collect({ agent: owned.agent }).DSH_CLI_BUS_URL).toMatch(/^http:\/\/127\.0\.0\.1:/)

    const blocker = createHttpServer()
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(0, '127.0.0.1', () => { resolve() })
    })
    try {
      const collision = new Context()
      contexts.push(collision)
      await collision.plugin(ShellEnv)
      await collision.plugin(CliBusService)
      const port = (blocker.address() as AddressInfo).port
      await expect(CliBusServer.apply(collision, { port })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await new Promise<void>((resolve) => { blocker.close(() => { resolve() }) })
    }
    await owned.dispose()
  })

  it('cancels active adapter invocations when the server is disposed', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(ShellEnv)
    await ctx.plugin(CliBusService, { permissions: { 'fixture.read': 'allow' } })
    const started = Promise.withResolvers<undefined>()
    const cancelled = Promise.withResolvers<undefined>()
    ctx.cliBus.register({
      manifest: {
        apiVersion: CLI_BUS_API_VERSION,
        name: 'fixture.dispose-wait',
        description: 'Wait until server disposal cancels the invocation.',
        inputSchema: { type: 'null' },
        outputSchema: { type: 'null' },
        permissions: ['fixture.read'],
        timeoutMs: 5_000,
      },
      invoke: async ({ signal }) => await new Promise<null>((_resolve, reject) => {
        started.resolve(undefined)
        signal.addEventListener('abort', () => {
          cancelled.resolve(undefined)
          reject(new Error('fixture server disposed'))
        }, { once: true })
      }),
    })
    const serverFiber = await ctx.plugin(CliBusServer, { port: 0 })
    const owned = owner(ctx)
    const environment = ctx.shellEnv.collect({ agent: owned.agent })
    const request = fetch(`${environment.DSH_CLI_BUS_URL}/adapters/fixture.dispose-wait/invoke`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${environment.DSH_CLI_BUS_TOKEN}`,
        'content-type': 'application/json',
      },
      body: 'null',
    })

    await started.promise
    const disposal = serverFiber.dispose()
    await cancelled.promise
    await expect(request).rejects.toThrow()
    await disposal
    await owned.dispose()
  })
})
