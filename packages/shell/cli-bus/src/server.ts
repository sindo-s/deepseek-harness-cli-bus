/** Loopback HTTP carrier and per-agent shell credential injection for dshx. */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-shell-env'
import {
  CliBusError,
  type CliBusEnvelope,
  type CliBusErrorCode,
  type CliBusWireError,
} from './index.ts'

/** Stable Cordis plugin name. */
export const name = 'cli-bus-server'
/** The carrier needs the bus registry and managed shell environment. */
export const inject = ['cliBus', 'shellEnv']

const DSH_CLI_BUS_URL = 'DSH_CLI_BUS_URL' as const
const DSH_CLI_BUS_TOKEN = 'DSH_CLI_BUS_TOKEN' as const
const DSH_CLI_BUS_COMMAND = 'DSH_CLI_BUS_COMMAND' as const
const LOOPBACK = '127.0.0.1'
const API_PREFIX = '/v1/adapters'

/** Loopback carrier limits. */
export interface Config {
  /** Listen port; zero asks the OS for an ephemeral port. */
  readonly port?: number
  /** Maximum complete JSON request body in bytes. */
  readonly maxRequestBytes?: number
  /** Maximum complete JSON response envelope in bytes. */
  readonly maxOutputBytes?: number
}

/** Runtime configuration schema for the loopback carrier. */
export const Config: z<Config> = z.object({
  port: z.natural().max(65535).default(0),
  maxRequestBytes: z.natural().min(1).default(1_048_576),
  maxOutputBytes: z.natural().min(512).default(65_536),
})

interface TransportErrorOptions {
  readonly status: number
  readonly code: string
  readonly message: string
}

class TransportError extends Error {
  readonly status: number
  readonly code: string

  constructor(options: TransportErrorOptions) {
    super(options.message)
    this.name = 'TransportError'
    this.status = options.status
    this.code = options.code
  }
}

function exactOmitted(value: ReturnType<TextRetainer['finish']>): number {
  /* v8 ignore next -- a complete oversized string passed through the head
   * retainer always reports an exact omission; this is a defensive union arm. */
  return value.omittedBytes.kind === 'exact' ? value.omittedBytes.count : 0
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Serialize a success and replace oversized data with a bounded UTF-8 preview.
 * @param data - validated adapter result to place in the success envelope.
 * @param maxOutputBytes - maximum UTF-8 byte size of the complete envelope.
 * @returns one complete JSON envelope within the supplied byte budget.
 */
export function serializeSuccess(data: JsonValue, maxOutputBytes: number): string {
  const complete = JSON.stringify({ ok: true, data } satisfies CliBusEnvelope)
  if (byteLength(complete) <= maxOutputBytes) return complete

  const serializedData = JSON.stringify(data)
  const originalBytes = byteLength(serializedData)
  let previewBudget = Math.max(0, maxOutputBytes - 192)
  while (true) {
    const retainer = new TextRetainer({ kind: 'head', maxBytes: previewBudget })
    retainer.push(serializedData)
    const retained = retainer.finish()
    const bounded = JSON.stringify({
      ok: true,
      truncation: {
        truncated: true,
        originalBytes,
        omittedBytes: exactOmitted(retained),
        preview: retained.text,
      },
    } satisfies CliBusEnvelope)
    const size = byteLength(bounded)
    if (size <= maxOutputBytes) return bounded
    if (previewBudget === 0) {
      throw new Error(`cli-bus maxOutputBytes ${maxOutputBytes} cannot hold its truncation envelope`)
    }
    previewBudget = Math.max(0, previewBudget - (size - maxOutputBytes) - 16)
  }
}

function serializeError(error: CliBusWireError, maxOutputBytes: number): string {
  const complete = JSON.stringify({ ok: false, error } satisfies CliBusEnvelope)
  if (byteLength(complete) <= maxOutputBytes) return complete

  let messageBudget = Math.max(0, maxOutputBytes - 128)
  while (true) {
    const retainer = new TextRetainer({ kind: 'head', maxBytes: messageBudget })
    retainer.push(error.message)
    const retained = retainer.finish()
    const message = retained.truncated ? `${retained.text}…` : retained.text
    const bounded = JSON.stringify({
      ok: false,
      error: { code: error.code, message },
    } satisfies CliBusEnvelope)
    const size = byteLength(bounded)
    if (size <= maxOutputBytes) return bounded
    /* v8 ignore next -- validated server budgets are at least 512 bytes, which
     * always holds the bounded envelope even after JSON escaping. */
    if (messageBudget === 0) throw new Error('cli-bus error envelope exceeds maxOutputBytes')
    messageBudget = Math.max(0, messageBudget - (size - maxOutputBytes) - 8)
  }
}

function writeJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(byteLength(body)),
    'cache-control': 'no-store',
  })
  response.end(body)
}

const cliErrorStatus: Readonly<Record<CliBusErrorCode, number>> = {
  ADAPTER_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  PERMISSION_DENIED: 403,
  PERMISSION_UNCONFIGURED: 403,
  APPROVAL_REJECTED: 403,
  APPROVAL_UNAVAILABLE: 403,
  TIMEOUT: 504,
  ABORTED: 499,
  ADAPTER_FAILURE: 500,
  INVALID_OUTPUT: 500,
}

function wireError(error: unknown): { status: number; error: CliBusWireError } {
  if (error instanceof TransportError) {
    return { status: error.status, error: { code: error.code, message: error.message } }
  }
  if (error instanceof CliBusError) {
    return {
      status: cliErrorStatus[error.code],
      error: {
        code: error.code,
        message: error.message,
        ...error.details === undefined ? {} : { details: error.details },
      },
    }
  }
  return { status: 500, error: { code: 'INTERNAL_ERROR', message: 'CLI bus request failed internally' } }
}

async function readJson(request: IncomingMessage, maxRequestBytes: number): Promise<JsonValue> {
  const declared = request.headers['content-length']
  if (typeof declared === 'string' && Number(declared) > maxRequestBytes) {
    throw new TransportError({ status: 413, code: 'REQUEST_TOO_LARGE', message: `request exceeds ${maxRequestBytes} bytes` })
  }
  const chunks: Uint8Array[] = []
  let seen = 0
  for await (const chunk of request as AsyncIterable<unknown>) {
    /* v8 ignore start -- node:http IncomingMessage always yields Buffer
     * instances; the check protects alternate or monkey-patched transports. */
    if (!(chunk instanceof Uint8Array)) {
      throw new TransportError({ status: 400, code: 'INVALID_JSON', message: 'request body must contain bytes' })
    }
    /* v8 ignore stop */
    const bytes = Buffer.from(chunk)
    seen += bytes.length
    if (seen > maxRequestBytes) {
      throw new TransportError({ status: 413, code: 'REQUEST_TOO_LARGE', message: `request exceeds ${maxRequestBytes} bytes` })
    }
    chunks.push(bytes)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new TransportError({ status: 400, code: 'INVALID_JSON', message: 'request body must be one complete JSON value' })
  }
  const snapshot = snapshotJsonValue(parsed) as JsonValue | undefined
  if (snapshot === undefined) {
    throw new TransportError({ status: 400, code: 'INVALID_JSON', message: 'request body must be lossless JSON' })
  }
  return snapshot
}

function expectMethod(request: IncomingMessage, method: 'GET' | 'POST'): void {
  if (request.method !== method) {
    throw new TransportError({ status: 405, code: 'METHOD_NOT_ALLOWED', message: `route requires ${method}` })
  }
}

function adapterPath(pathname: string): { name: string; invoke: boolean } | undefined {
  const segments = pathname.split('/').filter(Boolean)
  if (segments[0] !== 'v1' || segments[1] !== 'adapters' || segments.length < 3) return undefined
  if (segments.length !== 3 && !(segments.length === 4 && segments[3] === 'invoke')) return undefined
  try {
    return { name: decodeURIComponent(segments[2] as string), invoke: segments.length === 4 }
  } catch {
    throw new TransportError({ status: 400, code: 'INVALID_PATH', message: 'adapter name has invalid percent encoding' })
  }
}

/** Start the authenticated loopback carrier and publish per-agent shell facts. */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const port = config.port ?? 0
  const maxRequestBytes = config.maxRequestBytes ?? 1_048_576
  const maxOutputBytes = config.maxOutputBytes ?? 65_536
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('cli-bus server port must be an integer from 0 to 65535')
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes < 1) throw new Error('cli-bus maxRequestBytes must be a positive integer')
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 512) throw new Error('cli-bus maxOutputBytes must be an integer of at least 512')

  const agentsByToken = new Map<string, Agent>()
  const credentialsByAgent = new WeakMap<Agent, string>()
  const active = new Set<AbortController>()

  const server: Server = createServer((request, response) => {
    const controller = new AbortController()
    active.add(controller)
    const abort = (): void => {
      if (response.writableEnded || controller.signal.aborted) return
      controller.abort(new Error('CLI bus HTTP client disconnected'))
    }
    request.once('aborted', abort)
    response.once('close', abort)

    const handle = async (): Promise<void> => {
      const authorization = request.headers.authorization
      const token = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : undefined
      const agent = token === undefined ? undefined : agentsByToken.get(token)
      if (agent === undefined) {
        throw new TransportError({ status: 401, code: 'UNAUTHORIZED', message: 'missing or invalid CLI bus credential' })
      }
      /* v8 ignore next -- node:http always sets url on parsed server requests. */
      const pathname = new URL(request.url ?? '/', 'http://cli-bus.local').pathname
      if (pathname === API_PREFIX) {
        expectMethod(request, 'GET')
        const listed = snapshotJsonValue(ctx.cliBus.list()) as JsonValue | undefined
        if (listed === undefined) throw new Error('CLI bus manifest list is not lossless JSON')
        writeJson(response, 200, serializeSuccess(listed, maxOutputBytes))
        return
      }
      const route = adapterPath(pathname)
      if (route === undefined) {
        throw new TransportError({ status: 404, code: 'ROUTE_NOT_FOUND', message: 'CLI bus route not found' })
      }
      if (!route.invoke) {
        expectMethod(request, 'GET')
        const manifest = ctx.cliBus.describe(route.name)
        if (manifest === undefined) throw new CliBusError('ADAPTER_NOT_FOUND', `CLI adapter "${route.name}" is not registered`)
        const described = snapshotJsonValue(manifest) as JsonValue | undefined
        if (described === undefined) throw new Error('CLI bus manifest is not lossless JSON')
        writeJson(response, 200, serializeSuccess(described, maxOutputBytes))
        return
      }
      expectMethod(request, 'POST')
      const input = await readJson(request, maxRequestBytes)
      const output = await ctx.cliBus.invoke(route.name, input, { agent, signal: controller.signal })
      writeJson(response, 200, serializeSuccess(output, maxOutputBytes))
    }

    void handle().catch((error: unknown) => {
      if (!(error instanceof CliBusError) && !(error instanceof TransportError)) {
        ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
      }
      if (response.headersSent || response.destroyed) {
        response.destroy()
        return
      }
      const failure = wireError(error)
      writeJson(response, failure.status, serializeError(failure.error, maxOutputBytes))
    }).finally(() => {
      request.off('aborted', abort)
      response.off('close', abort)
      active.delete(controller)
    })
  })
  server.on('clientError', (_error, socket) => { socket.destroy() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject)
      /* v8 ignore next -- after a successful loopback bind, operational server
       * errors are emitted only by the Node runtime and cannot be induced safely. */
      server.on('error', (error) => { ctx.logger.error(error) })
      resolve()
    })
  })

  ctx.effect(() => async () => {
    for (const controller of active) controller.abort(new Error('CLI bus server disposed'))
    agentsByToken.clear()
    const closed = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    server.closeAllConnections()
    await closed
  }, 'cliBusServer.listen()')

  const address = server.address() as AddressInfo
  const endpoint = `http://${LOOPBACK}:${address.port}/v1`
  const credentialFor = (agent: Agent): string => {
    const existing = credentialsByAgent.get(agent)
    if (existing !== undefined) return existing
    const token = randomBytes(32).toString('base64url')
    credentialsByAgent.set(agent, token)
    agentsByToken.set(token, agent)
    agent.ctx.effect(() => () => {
      /* v8 ignore next -- one agent owns one immutable token until this exact
       * disposer removes it, so a different credential cannot replace it. */
      if (credentialsByAgent.get(agent) !== token) return
      credentialsByAgent.delete(agent)
      agentsByToken.delete(token)
    }, 'cliBusServer.agentCredential()')
    return token
  }

  ctx.shellEnv.register({
    name: 'cli-bus',
    variables: {
      [DSH_CLI_BUS_COMMAND]: { description: 'CLI plugin bus command installed beside dsh.' },
      [DSH_CLI_BUS_TOKEN]: { description: 'Agent-scoped bearer credential for the local CLI plugin bus.' },
      [DSH_CLI_BUS_URL]: { description: 'Loopback endpoint for the local CLI plugin bus.' },
    },
    resolve: execution => execution.agent === undefined ? {} : {
      [DSH_CLI_BUS_COMMAND]: 'dshx',
      [DSH_CLI_BUS_TOKEN]: credentialFor(execution.agent),
      [DSH_CLI_BUS_URL]: endpoint,
    },
  })
}
