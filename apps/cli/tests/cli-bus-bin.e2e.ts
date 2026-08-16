import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execa } from 'execa'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const dshxBin = join(repoRoot, 'apps/cli/lib/cli-bus-bin.js')
const installedDshxBin = join(repoRoot, 'node_modules/.bin', process.platform === 'win32' ? 'dshx.CMD' : 'dshx')
const token = 'built-bin-token'
let endpoint: string
let server: ReturnType<typeof createServer>

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of request as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('request yielded non-byte data')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

beforeAll(async () => {
  server = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } }))
        return
      }
      const pathname = new URL(request.url ?? '/', 'http://fixture').pathname
      let envelope: unknown
      if (pathname === '/v1/adapters') {
        envelope = { ok: true, data: [{ name: 'fixture.echo' }] }
      } else if (pathname === '/v1/adapters/fixture.echo') {
        envelope = { ok: true, data: { name: 'fixture.echo' } }
      } else if (pathname === '/v1/adapters/fixture.echo/invoke') {
        const data: unknown = JSON.parse(await body(request))
        envelope = { ok: true, data }
      } else {
        envelope = { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'missing' } }
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(envelope))
    })().catch((error: unknown) => { response.destroy(error instanceof Error ? error : new Error(String(error))) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})

async function run(args: string[], input = '') {
  const result = await execa(process.execPath, [dshxBin, ...args], {
    input,
    reject: false,
    env: { DSH_CLI_BUS_URL: endpoint, DSH_CLI_BUS_TOKEN: token },
    extendEnv: true,
  })
  return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr }
}

describe('published dshx entry', () => {
  it('is linked into the repository source-run PATH', async () => {
    const result = await execa(installedDshxBin, ['--help'], { reject: false })
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const help = JSON.parse(result.stdout) as {
      readonly ok: boolean
      readonly data: { readonly commands: readonly string[] }
    }
    expect(help.ok).toBe(true)
    expect(help.data.commands).toContain('dshx list')
  })

  it('keeps list, describe, and invoke as one-envelope JSON stdout', async () => {
    await expect(run(['list'])).resolves.toEqual({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: [{ name: 'fixture.echo' }] }),
      stderr: '',
    })
    await expect(run(['describe', 'fixture.echo'])).resolves.toMatchObject({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: { name: 'fixture.echo' } }),
    })
    await expect(run(['invoke', 'fixture.echo'], '{"value":7}')).resolves.toMatchObject({
      code: 0,
      stdout: JSON.stringify({ ok: true, data: { value: 7 } }),
    })
  })

  it('reports invalid stdin as JSON without contacting an adapter', async () => {
    const result = await run(['invoke', 'fixture.echo'], '{broken')
    expect(result.code).toBe(2)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } })
  })
})
