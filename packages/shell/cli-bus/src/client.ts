/** Typed HTTP client used by the dshx executable. */

import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-session'
import type { CliBusEnvelope } from './index.ts'

/** Environment variables injected into a managed agent shell. */
export interface CliBusClientEnvironment {
  readonly DSH_CLI_BUS_URL?: string
  readonly DSH_CLI_BUS_TOKEN?: string
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function assertEnvelope(value: unknown): CliBusEnvelope {
  const snapshot = snapshotJsonValue(value)
  if (snapshot === undefined || typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
    throw new Error('CLI bus returned a non-JSON envelope')
  }
  const record = snapshot as Record<string, unknown>
  if (record.ok === true) {
    const hasData = Object.hasOwn(record, 'data')
    const truncation = record.truncation
    const hasTruncation = typeof truncation === 'object' && truncation !== null && !Array.isArray(truncation)
    if (hasData === hasTruncation) throw new Error('CLI bus returned an invalid success envelope')
    if (hasTruncation) {
      const bounded = truncation as Record<string, unknown>
      if (bounded.truncated !== true
        || !isNonNegativeSafeInteger(bounded.originalBytes)
        || !isNonNegativeSafeInteger(bounded.omittedBytes)
        || typeof bounded.preview !== 'string') {
        throw new Error('CLI bus returned invalid truncation metadata')
      }
    }
    return snapshot as CliBusEnvelope
  }
  if (record.ok === false) {
    const error = record.error
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      throw new Error('CLI bus returned an invalid error envelope')
    }
    const failure = error as Record<string, unknown>
    if (typeof failure.code !== 'string' || typeof failure.message !== 'string') {
      throw new Error('CLI bus returned an invalid error envelope')
    }
    return snapshot as CliBusEnvelope
  }
  throw new Error('CLI bus returned an invalid envelope')
}

/** Authenticated client for list, describe, and invoke. */
export class CliBusClient {
  private readonly endpoint: string

  constructor(
    endpoint: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.endpoint = endpoint.replace(/\/$/, '')
  }

  /**
   * Discover all registered adapters.
   * @param signal - optional caller cancellation for the HTTP request.
   * @returns the carrier's structured adapter-list envelope.
   */
  list(signal?: AbortSignal): Promise<CliBusEnvelope> {
    return this.request('/adapters', { method: 'GET', ...signal === undefined ? {} : { signal } })
  }

  /**
   * Describe one adapter manifest.
   * @param name - exact adapter address to encode into the request path.
   * @param signal - optional caller cancellation for the HTTP request.
   * @returns the carrier's structured manifest or error envelope.
   */
  describe(name: string, signal?: AbortSignal): Promise<CliBusEnvelope> {
    return this.request(`/adapters/${encodeURIComponent(name)}`, {
      method: 'GET',
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Invoke one adapter with one JSON stdin value.
   * @param name - exact adapter address to encode into the request path.
   * @param input - lossless JSON value supplied to the adapter.
   * @param signal - optional caller cancellation for the HTTP request.
   * @returns the carrier's structured success, truncation, or error envelope.
   */
  invoke(name: string, input: JsonValue, signal?: AbortSignal): Promise<CliBusEnvelope> {
    return this.request(`/adapters/${encodeURIComponent(name)}/invoke`, {
      method: 'POST',
      body: JSON.stringify(input),
      ...signal === undefined ? {} : { signal },
    })
  }

  private async request(path: string, init: { method: 'GET' | 'POST'; body?: string; signal?: AbortSignal }): Promise<CliBusEnvelope> {
    const response = await this.fetchImpl(`${this.endpoint}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...init.body === undefined ? {} : { 'content-type': 'application/json' },
      },
      ...init.body === undefined ? {} : { body: init.body },
      ...init.signal === undefined ? {} : { signal: init.signal },
    })
    return assertEnvelope(await response.json())
  }
}

/**
 * Build a client from the exact managed-shell environment contract.
 * @param environment - managed endpoint and bearer variables inherited by dshx.
 * @returns an authenticated client bound to that endpoint.
 */
export function clientFromEnvironment(environment: CliBusClientEnvironment): CliBusClient {
  const endpoint = environment.DSH_CLI_BUS_URL
  const token = environment.DSH_CLI_BUS_TOKEN
  if (endpoint === undefined || endpoint.length === 0 || token === undefined || token.length === 0) {
    throw new Error('dshx requires DSH_CLI_BUS_URL and DSH_CLI_BUS_TOKEN from a managed dsh shell')
  }
  return new CliBusClient(endpoint, token)
}
