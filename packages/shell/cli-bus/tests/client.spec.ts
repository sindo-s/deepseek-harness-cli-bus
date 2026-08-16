import { describe, expect, it, vi } from 'vitest'
import { CliBusClient, clientFromEnvironment } from '../src/client.ts'

function fetchEnvelope(value: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
  }))
}

function client(value: unknown, endpoint = 'http://127.0.0.1:1234/v1/'): CliBusClient {
  return new CliBusClient(endpoint, 'secret', fetchEnvelope(value))
}

describe('CliBusClient', () => {
  it('accepts complete, bounded, and error envelopes', async () => {
    await expect(client({ ok: true, data: null }).list()).resolves.toEqual({ ok: true, data: null })
    await expect(client({
      ok: true,
      truncation: { truncated: true, originalBytes: 12, omittedBytes: 4, preview: 'data' },
    }).describe('fixture name')).resolves.toMatchObject({ ok: true, truncation: { preview: 'data' } })
    await expect(client({ ok: false, error: { code: 'DENIED', message: 'no' } }).invoke('fixture', null))
      .resolves.toEqual({ ok: false, error: { code: 'DENIED', message: 'no' } })
  })

  it.each([
    undefined,
    null,
    [],
    'value',
    {},
    { ok: true },
    { ok: true, data: null, truncation: {} },
    { ok: true, truncation: null },
    { ok: true, truncation: { truncated: false, originalBytes: 1, omittedBytes: 0, preview: '' } },
    { ok: true, truncation: { truncated: true, originalBytes: -1, omittedBytes: 0, preview: '' } },
    { ok: true, truncation: { truncated: true, originalBytes: 1, omittedBytes: -1, preview: '' } },
    { ok: true, truncation: { truncated: true, originalBytes: 1, omittedBytes: 0, preview: 1 } },
    { ok: false, error: null },
    { ok: false, error: { code: 1, message: 'no' } },
    { ok: false, error: { code: 'DENIED', message: 1 } },
  ])('rejects malformed carrier response %#', async (envelope) => {
    await expect(client(envelope).list()).rejects.toThrow()
  })

  it('encodes paths, auth, JSON stdin, and caller cancellation', async () => {
    const request = vi.fn<typeof fetch>(fetchEnvelope({ ok: true, data: null }))
    const api = new CliBusClient('http://127.0.0.1:1234/v1/', 'secret', request)
    const signal = new AbortController().signal

    await api.list(signal)
    await api.describe('fixture/name', signal)
    await api.invoke('fixture/name', { value: 1 }, signal)

    expect(request).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:1234/v1/adapters', {
      method: 'GET', headers: { authorization: 'Bearer secret' }, signal,
    })
    expect(request).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:1234/v1/adapters/fixture%2Fname', {
      method: 'GET', headers: { authorization: 'Bearer secret' }, signal,
    })
    expect(request).toHaveBeenNthCalledWith(3, 'http://127.0.0.1:1234/v1/adapters/fixture%2Fname/invoke', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: '{"value":1}',
      signal,
    })
  })

  it('requires the complete managed-shell environment contract', () => {
    expect(() => clientFromEnvironment({})).toThrow(/requires DSH_CLI_BUS_URL/)
    expect(() => clientFromEnvironment({ DSH_CLI_BUS_URL: '' })).toThrow(/requires DSH_CLI_BUS_URL/)
    expect(() => clientFromEnvironment({ DSH_CLI_BUS_URL: 'http://bus' })).toThrow(/requires DSH_CLI_BUS_URL/)
    expect(() => clientFromEnvironment({ DSH_CLI_BUS_URL: 'http://bus', DSH_CLI_BUS_TOKEN: '' }))
      .toThrow(/requires DSH_CLI_BUS_URL/)
    expect(clientFromEnvironment({ DSH_CLI_BUS_URL: 'http://bus', DSH_CLI_BUS_TOKEN: 'token' }))
      .toBeInstanceOf(CliBusClient)
  })
})
