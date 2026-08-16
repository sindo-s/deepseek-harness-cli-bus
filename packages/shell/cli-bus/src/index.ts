/**
 * Host-side registry and policy boundary for shell-invoked CLI adapters.
 *
 * @module @deepseek-ai/dsh-cli-bus
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-session'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import {
  assertSupportedJsonSchema,
  validateJsonSchemaValue,
  type JsonSchemaNode,
} from '@deepseek-ai/dsh-tools'
// Type-only: makes the optional approval service visible to ctx.get().
import type {} from '@deepseek-ai/dsh-user-approval'

declare module '@deepseek-ai/cordis' {
  interface Context {
    cliBus: CliBusService
  }

  interface Events {
    /**
     * One adapter was registered or unregistered.
     * @mode emit
     */
    'cli-bus/change'(): void
  }
}

/** Versioned adapter-manifest contract understood by dshx v1. */
export const CLI_BUS_API_VERSION = 'dsh.cli-bus/v1' as const

/** Maximum delay accepted by Node's timer implementation. */
const MAX_TIMEOUT_MS = 2_147_483_647
/** Stable CLI adapter names avoid path separators and shell metacharacters. */
const ADAPTER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** Hierarchical permission identifiers are deployment policy keys. */
const PERMISSION_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/
/** Distinguishes the bus-owned deadline from any upstream timeout. */
const ADAPTER_TIMEOUT_CODE = 'CLI_BUS_ADAPTER_TIMEOUT'

/** One deployment decision for a declared adapter permission. */
export type CliBusPermissionDecision = 'allow' | 'ask' | 'deny'

/** Configuration for the registry-owned permission and timeout boundary. */
export interface Config {
  /** Permission-id decisions. Missing entries fail closed. */
  readonly permissions?: Readonly<Record<string, CliBusPermissionDecision>>
  /** Ceiling applied to every adapter timeout. */
  readonly maxTimeoutMs?: number
}

/** Stable metadata used by discovery, description, validation, and policy. */
export interface CliAdapterManifest {
  /** Manifest contract version. */
  readonly apiVersion: typeof CLI_BUS_API_VERSION
  /** Stable CLI address, e.g. `web.search` or `tool.mcp__github__list_issues`. */
  readonly name: string
  /** Concise purpose and output description. */
  readonly description: string
  /** Canonical JSON Schema for the JSON value read from stdin. */
  readonly inputSchema: JsonSchemaNode
  /** Canonical JSON Schema for successful JSON output. */
  readonly outputSchema: JsonSchemaNode
  /** All permissions required before invocation. */
  readonly permissions: readonly string[]
  /** Cooperative per-invocation timeout budget in milliseconds. */
  readonly timeoutMs: number
}

/** Identity and cancellation forwarded to one adapter invocation. */
export interface CliAdapterInvocation {
  /** Validated, detached input value. */
  readonly input: JsonValue
  /** Exact agent whose shell presented the bus credential, when any. */
  readonly agent?: Agent
  /** Caller cancellation fused with the registry timeout. */
  readonly signal: AbortSignal
}

/** One adapter contribution. Registration is effect-scoped. */
export interface CliAdapter {
  /** Discovery and enforcement contract. */
  readonly manifest: CliAdapterManifest
  /** Execute with a validated input; the registry validates and snapshots output. */
  invoke(invocation: CliAdapterInvocation): Promise<unknown>
}

/** Optional structured cause an adapter can attach to ADAPTER_FAILURE. */
export class CliAdapterError extends Error {
  constructor(message: string, readonly details?: JsonValue) {
    super(message)
    this.name = 'CliAdapterError'
  }
}

/** Stable machine-routable bus failure codes. */
export type CliBusErrorCode =
  | 'ADAPTER_NOT_FOUND'
  | 'INVALID_INPUT'
  | 'PERMISSION_UNCONFIGURED'
  | 'PERMISSION_DENIED'
  | 'APPROVAL_UNAVAILABLE'
  | 'APPROVAL_REJECTED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'ADAPTER_FAILURE'
  | 'INVALID_OUTPUT'

/** Error surfaced by the policy/validation boundary and serialized by the carrier. */
export class CliBusError extends Error {
  constructor(
    readonly code: CliBusErrorCode,
    message: string,
    readonly details?: JsonValue,
  ) {
    super(message)
    this.name = 'CliBusError'
  }
}

/** Wire-safe error object emitted by a carrier. */
export interface CliBusWireError {
  readonly code: string
  readonly message: string
  readonly details?: JsonValue
}

/** Description of a bounded success whose complete value was omitted. */
export interface CliBusTruncation {
  readonly truncated: true
  readonly originalBytes: number
  readonly omittedBytes: number
  /** UTF-8-safe prefix of the serialized data; it is not necessarily complete JSON. */
  readonly preview: string
}

/** JSON stdout and HTTP response envelope shared by the server and dshx. */
export type CliBusEnvelope =
  | { readonly ok: true; readonly data: JsonValue }
  | { readonly ok: true; readonly truncation: CliBusTruncation }
  | { readonly ok: false; readonly error: CliBusWireError }

/** Adapter invocation options supplied by authenticated carriers. */
export interface CliBusInvokeOptions {
  readonly agent?: Agent
  readonly signal: AbortSignal
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

function assertPositiveTimeout(label: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new Error(`${label} must be an integer between 1 and ${MAX_TIMEOUT_MS}`)
  }
}

function snapshotSchema(schema: JsonSchemaNode, label: string): JsonSchemaNode {
  const detached = snapshotJsonValue(schema)
  if (detached === undefined) throw new Error(`${label} must be lossless JSON`)
  assertSupportedJsonSchema(detached)
  return detached
}

function normalizeManifest(manifest: CliAdapterManifest): CliAdapterManifest {
  const apiVersion: string = manifest.apiVersion
  if (apiVersion !== CLI_BUS_API_VERSION) {
    throw new Error(`CLI adapter "${manifest.name}" uses unsupported apiVersion ${JSON.stringify(manifest.apiVersion)}`)
  }
  if (!ADAPTER_NAME_PATTERN.test(manifest.name)) {
    throw new Error(`CLI adapter name ${JSON.stringify(manifest.name)} must match ${ADAPTER_NAME_PATTERN}`)
  }
  if (manifest.description.trim().length === 0) {
    throw new Error(`CLI adapter "${manifest.name}" must have a non-empty description`)
  }
  assertPositiveTimeout(`CLI adapter "${manifest.name}" timeoutMs`, manifest.timeoutMs)
  const permissions = [...manifest.permissions]
  if (new Set(permissions).size !== permissions.length) {
    throw new Error(`CLI adapter "${manifest.name}" declares duplicate permissions`)
  }
  for (const permission of permissions) {
    if (!PERMISSION_PATTERN.test(permission)) {
      throw new Error(`CLI adapter "${manifest.name}" declares invalid permission ${JSON.stringify(permission)}`)
    }
  }
  return Object.freeze({
    apiVersion: CLI_BUS_API_VERSION,
    name: manifest.name,
    description: manifest.description,
    inputSchema: snapshotSchema(manifest.inputSchema, `CLI adapter "${manifest.name}" inputSchema`),
    outputSchema: snapshotSchema(manifest.outputSchema, `CLI adapter "${manifest.name}" outputSchema`),
    permissions: Object.freeze(permissions),
    timeoutMs: manifest.timeoutMs,
  })
}

function snapshotManifest(manifest: CliAdapterManifest): CliAdapterManifest {
  return normalizeManifest(manifest)
}

/** Host-side adapter registry, validation boundary, permission gate, and deadline owner. */
export class CliBusService extends Service {
  static Config: z<Config> = z.object({
    permissions: z.dict(z.union(['allow', 'ask', 'deny'] as const)).default({}),
    maxTimeoutMs: z.number().default(120_000),
  })

  private readonly adapters = new Map<string, CliAdapter>()
  private readonly permissions: Readonly<Record<string, CliBusPermissionDecision>>
  private readonly maxTimeoutMs: number

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'cliBus')
    const permissions: Record<string, unknown> = { ...(config.permissions ?? {}) }
    this.maxTimeoutMs = config.maxTimeoutMs ?? 120_000
    assertPositiveTimeout('cli-bus maxTimeoutMs', this.maxTimeoutMs)
    for (const [permission, decision] of Object.entries(permissions)) {
      if (!PERMISSION_PATTERN.test(permission)) {
        throw new Error(`cli-bus permission key ${JSON.stringify(permission)} is invalid`)
      }
      if (decision !== 'allow' && decision !== 'ask' && decision !== 'deny') {
        throw new Error(`cli-bus permission ${JSON.stringify(permission)} has invalid decision ${JSON.stringify(decision)}`)
      }
    }
    this.permissions = Object.freeze(permissions as Record<string, CliBusPermissionDecision>)
  }

  /**
   * Register one adapter until the calling fiber or explicit disposer unloads it.
   * @param adapter - manifest and invocation implementation owned by the calling fiber.
   * @returns a disposer that unregisters this exact adapter contribution.
   */
  register(adapter: CliAdapter): () => void {
    if (typeof adapter.invoke !== 'function') throw new TypeError('CLI adapter invoke must be a function')
    const manifest = normalizeManifest(adapter.manifest)
    if (this.adapters.has(manifest.name)) {
      throw new Error(`CLI adapter "${manifest.name}" is already registered`)
    }
    const owned: CliAdapter = { manifest, invoke: invocation => adapter.invoke(invocation) }
    const dispose = this.ctx.effect(() => {
      this.adapters.set(manifest.name, owned)
      this.ctx.emit('cli-bus/change')
      return () => {
        /* v8 ignore next -- duplicate exclusion and effect ownership prevent a
         * different adapter from occupying this name before its disposer runs. */
        if (this.adapters.get(manifest.name) !== owned) return
        this.adapters.delete(manifest.name)
        this.ctx.emit('cli-bus/change')
      }
    }, 'cliBus.register()')
    return () => { void dispose() }
  }

  /**
   * List detached manifests in stable name order.
   * @returns snapshots of every currently registered adapter manifest.
   */
  list(): CliAdapterManifest[] {
    return [...this.adapters.values()]
      .map(adapter => snapshotManifest(adapter.manifest))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  /**
   * Describe one adapter, or return undefined when it is not registered.
   * @param name - exact registered adapter address.
   * @returns a detached manifest snapshot, or undefined when absent.
   */
  describe(name: string): CliAdapterManifest | undefined {
    const manifest = this.adapters.get(name)?.manifest
    return manifest === undefined ? undefined : snapshotManifest(manifest)
  }

  /**
   * Validate, authorize, cooperatively time-bound, execute, and validate one adapter call.
   * @param name - exact registered adapter address.
   * @param input - JSON value to validate against the adapter input schema.
   * @param options - authenticated agent identity and carrier cancellation.
   * @returns the validated, detached JSON result.
   */
  async invoke(name: string, input: JsonValue, options: CliBusInvokeOptions): Promise<JsonValue> {
    const adapter = this.adapters.get(name)
    if (adapter === undefined) throw new CliBusError('ADAPTER_NOT_FOUND', `CLI adapter "${name}" is not registered`)

    const detachedInput = snapshotJsonValue(input)
    if (detachedInput === undefined) {
      throw new CliBusError('INVALID_INPUT', 'adapter input must be lossless JSON')
    }
    const inputViolations = validateJsonSchemaValue(adapter.manifest.inputSchema, detachedInput, 'input')
    if (inputViolations.length > 0) {
      throw new CliBusError('INVALID_INPUT', `input does not match adapter "${name}"`, { violations: inputViolations })
    }

    const timeoutMs = Math.min(adapter.manifest.timeoutMs, this.maxTimeoutMs)
    using invocationDeadline = deadline(options.signal, timeoutMs, ADAPTER_TIMEOUT_CODE)
    try {
      await this.authorize(adapter.manifest, { ...options, signal: invocationDeadline.signal })
    } catch (error: unknown) {
      const interruption = this.interruption(name, invocationDeadline.signal, timeoutMs)
      if (interruption !== undefined) throw interruption
      throw error
    }
    const beforeInvocation = this.interruption(name, invocationDeadline.signal, timeoutMs)
    if (beforeInvocation !== undefined) throw beforeInvocation

    let candidate: unknown
    try {
      candidate = await adapter.invoke({
        input: detachedInput,
        ...options.agent === undefined ? {} : { agent: options.agent },
        signal: invocationDeadline.signal,
      })
    } catch (error: unknown) {
      const interruption = this.interruption(name, invocationDeadline.signal, timeoutMs)
      if (interruption !== undefined) throw interruption
      const details = error instanceof CliAdapterError ? error.details : undefined
      throw new CliBusError('ADAPTER_FAILURE', `CLI adapter "${name}" failed: ${errorMessage(error)}`, details)
    }
    const interruption = this.interruption(name, invocationDeadline.signal, timeoutMs)
    if (interruption !== undefined) throw interruption

    const output = snapshotJsonValue(candidate) as JsonValue | undefined
    if (output === undefined) {
      throw new CliBusError('INVALID_OUTPUT', `CLI adapter "${name}" returned non-lossless JSON`)
    }
    const outputViolations = validateJsonSchemaValue(adapter.manifest.outputSchema, output, 'output')
    if (outputViolations.length > 0) {
      throw new CliBusError('INVALID_OUTPUT', `output does not match adapter "${name}"`, { violations: outputViolations })
    }
    return output
  }

  private interruption(name: string, signal: AbortSignal, timeoutMs: number): CliBusError | undefined {
    if (timeoutOf(signal, ADAPTER_TIMEOUT_CODE) !== undefined) {
      return new CliBusError('TIMEOUT', `CLI adapter "${name}" timed out after ${timeoutMs}ms`)
    }
    return signal.aborted ? new CliBusError('ABORTED', `CLI adapter "${name}" was cancelled`) : undefined
  }

  private async authorize(manifest: CliAdapterManifest, options: CliBusInvokeOptions): Promise<void> {
    const asks: string[] = []
    for (const permission of manifest.permissions) {
      const decision = this.permissions[permission]
      if (decision === undefined) {
        throw new CliBusError(
          'PERMISSION_UNCONFIGURED',
          `CLI adapter "${manifest.name}" requires unconfigured permission "${permission}"`,
        )
      }
      if (decision === 'deny') {
        throw new CliBusError('PERMISSION_DENIED', `CLI adapter "${manifest.name}" is denied permission "${permission}"`)
      }
      if (decision === 'ask') asks.push(permission)
    }
    if (asks.length === 0) return

    const approval = this.ctx.get('approval')
    if (approval === undefined || options.agent === undefined) {
      throw new CliBusError(
        'APPROVAL_UNAVAILABLE',
        `CLI adapter "${manifest.name}" requires approval for ${asks.join(', ')}, but no agent approval channel is available`,
      )
    }
    let outcome: Awaited<ReturnType<typeof approval.request>>
    try {
      outcome = await approval.request({
        agent: options.agent,
        toolName: `dshx:${manifest.name}`,
        reason: `CLI adapter permissions: ${asks.join(', ')}`,
        signal: options.signal,
      })
    } catch (error: unknown) {
      throw new CliBusError('APPROVAL_UNAVAILABLE', `CLI adapter approval failed: ${errorMessage(error)}`)
    }
    if (outcome !== 'allowed-once') {
      throw new CliBusError('APPROVAL_REJECTED', `CLI adapter "${manifest.name}" approval was ${outcome}`)
    }
  }
}

export default CliBusService
