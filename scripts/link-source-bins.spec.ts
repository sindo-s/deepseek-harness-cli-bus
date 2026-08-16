import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { execa } from 'execa'
import { linkSourceBins } from './link-source-bins.ts'

const fixtures: string[] = []

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async fixture => rm(fixture, { recursive: true, force: true })))
})

async function fixture(includeDshx = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-source-bins-'))
  fixtures.push(root)
  const cliDirectory = join(root, 'apps', 'cli', 'lib')
  await mkdir(cliDirectory, { recursive: true })
  const executable = `let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input }))
})
`
  await writeFile(join(cliDirectory, 'bin.js'), executable)
  if (includeDshx) await writeFile(join(cliDirectory, 'cli-bus-bin.js'), executable)
  return root
}

describe('linkSourceBins', () => {
  it('creates portable shims that preserve arguments and stdin', async () => {
    const root = await fixture()
    await expect(linkSourceBins(root)).resolves.toEqual(['dsh', 'dshx'])

    const binDirectory = join(root, 'node_modules', '.bin')
    const shellShim = join(binDirectory, 'dshx')
    expect(await readFile(shellShim, 'utf8')).toContain('../../apps/cli/lib/cli-bus-bin.js')
    if (process.platform !== 'win32') expect((await stat(shellShim)).mode & 0o111).not.toBe(0)

    const command = join(binDirectory, process.platform === 'win32' ? 'dshx.CMD' : 'dshx')
    const result = await execa(command, ['list', 'two words'], { input: '{"value":7}' })
    expect(JSON.parse(result.stdout)).toEqual({ argv: ['list', 'two words'], input: '{"value":7}' })
  })

  it('fails before installing shims when a compiled entry is missing', async () => {
    const root = await fixture(false)
    await expect(linkSourceBins(root)).rejects.toThrow('missing built CLI entry')
    await expect(stat(join(root, 'node_modules', '.bin'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
