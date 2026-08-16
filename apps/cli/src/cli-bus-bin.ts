#!/usr/bin/env node
/** dshx — JSON stdin/stdout client for the host-side CLI adapter bus. */

/* v8 ignore file -- built-bin acceptance exercises this self-executing entry. */

import { clientFromEnvironment } from '@deepseek-ai/dsh-cli-bus/client'
import type { CliBusEnvelope } from '@deepseek-ai/dsh-cli-bus'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-session'

const MAX_STDIN_BYTES = 1_048_576

function failure(code: string, message: string): CliBusEnvelope {
  return { ok: false, error: { code, message } }
}

function print(envelope: CliBusEnvelope): void {
  process.stdout.write(`${JSON.stringify(envelope)}\n`)
}

async function readStdin(): Promise<JsonValue> {
  const chunks: Uint8Array[] = []
  let seen = 0
  for await (const chunk of process.stdin as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw new Error('stdin must contain bytes')
    const bytes = Buffer.from(chunk)
    seen += bytes.length
    if (seen > MAX_STDIN_BYTES) throw new Error(`stdin exceeds ${MAX_STDIN_BYTES} bytes`)
    chunks.push(bytes)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('stdin must contain one complete JSON value')
  }
  const snapshot = snapshotJsonValue(value) as JsonValue | undefined
  if (snapshot === undefined) throw new Error('stdin must contain lossless JSON')
  return snapshot
}

function usage(): JsonValue {
  return {
    commands: [
      'dshx list',
      'dshx describe <adapter>',
      'printf \'%s\' \'<json>\' | dshx invoke <adapter>',
    ],
    contract: 'stdout is exactly one JSON envelope; invoke reads exactly one JSON value from stdin',
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    print({ ok: true, data: usage() })
    return 0
  }
  const command = args[0]
  if (command !== 'list' && command !== 'describe' && command !== 'invoke') {
    print(failure('USAGE', 'expected: dshx list | describe <adapter> | invoke <adapter>'))
    return 2
  }
  if (command === 'list' && args.length !== 1) {
    print(failure('USAGE', 'dshx list takes no arguments'))
    return 2
  }
  if ((command === 'describe' || command === 'invoke') && (args.length !== 2 || args[1]?.length === 0)) {
    print(failure('USAGE', `dshx ${command} requires exactly one adapter name`))
    return 2
  }

  let client: ReturnType<typeof clientFromEnvironment>
  try {
    client = clientFromEnvironment(process.env)
  } catch (error: unknown) {
    print(failure('BUS_UNAVAILABLE', error instanceof Error ? error.message : String(error)))
    return 3
  }

  let envelope: CliBusEnvelope
  try {
    if (command === 'list') envelope = await client.list()
    else if (command === 'describe') envelope = await client.describe(args[1] as string)
    else envelope = await client.invoke(args[1] as string, await readStdin())
  } catch (error: unknown) {
    const code = command === 'invoke' && error instanceof Error && error.message.startsWith('stdin')
      ? 'INVALID_JSON'
      : 'BUS_UNAVAILABLE'
    print(failure(code, error instanceof Error ? error.message : String(error)))
    return code === 'INVALID_JSON' ? 2 : 3
  }
  print(envelope)
  return envelope.ok ? 0 : 1
}

process.exitCode = await main()
