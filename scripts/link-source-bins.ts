import { chmod, mkdir, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface SourceBin {
  readonly name: string
  readonly target: string
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const sourceBins: readonly SourceBin[] = [
  { name: 'dsh', target: 'apps/cli/lib/bin.js' },
  { name: 'dshx', target: 'apps/cli/lib/cli-bus-bin.js' },
]

function slashPath(path: string): string {
  return path.split(sep).join('/')
}

function cmdPath(path: string): string {
  return slashPath(path).replaceAll('/', '\\')
}

function posixShim(target: string): string {
  return `#!/bin/sh
basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$basedir/${target}" "$@"
`
}

function cmdShim(target: string): string {
  return `@ECHO off\r\nnode "%~dp0${target}" %*\r\n`
}

function powerShellShim(target: string): string {
  return `#!/usr/bin/env pwsh\r
$target = Join-Path $PSScriptRoot '${target}'\r
if ($MyInvocation.ExpectingInput) {\r
  $input | & node $target @args\r
} else {\r
  & node $target @args\r
}\r
exit $LASTEXITCODE\r
`
}

/** Create source-checkout command shims after the compiled CLI entries exist. */
export async function linkSourceBins(root = repoRoot): Promise<readonly string[]> {
  const binDirectory = join(root, 'node_modules', '.bin')
  const entries = sourceBins.map(entry => ({
    ...entry,
    absoluteTarget: resolve(root, entry.target),
  }))

  for (const entry of entries) {
    const targetStat = await stat(entry.absoluteTarget).catch(() => undefined)
    if (targetStat === undefined || !targetStat.isFile()) {
      throw new Error(`missing built CLI entry: ${entry.absoluteTarget}`)
    }
  }

  await mkdir(binDirectory, { recursive: true })
  const installed: string[] = []
  for (const entry of entries) {
    const relativeTarget = relative(binDirectory, entry.absoluteTarget)
    const shellTarget = slashPath(relativeTarget)
    const windowsTarget = cmdPath(relativeTarget)
    const shellPath = join(binDirectory, entry.name)
    await writeFile(shellPath, posixShim(shellTarget), { mode: 0o755 })
    await chmod(shellPath, 0o755)
    await writeFile(join(binDirectory, `${entry.name}.CMD`), cmdShim(windowsTarget))
    await writeFile(join(binDirectory, `${entry.name}.ps1`), powerShellShim(windowsTarget))
    installed.push(entry.name)
  }
  return installed
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href
if (isMain) {
  try {
    const installed = await linkSourceBins()
    console.log(`link-source-bins: installed ${installed.join(', ')} in node_modules/.bin`)
  } catch (error) {
    console.error(`link-source-bins: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
