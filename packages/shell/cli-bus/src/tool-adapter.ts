/** Generic explicit bridge from an existing private ctx.tools registry to dshx. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { CLI_BUS_API_VERSION, CliAdapterError } from './index.ts'

/** Stable Cordis plugin name. */
export const name = 'cli-bus-tool-adapter'
/** The bridge consumes an existing tool registry but registers only on cliBus. */
export const inject = ['cliBus', 'tools']

/** One explicit native-tool to CLI-adapter mapping. */
export interface ToolAdapterEntry {
  readonly tool: string
  readonly name?: string
  /** Explicit non-empty policy ids; generic bridges never infer authorization. */
  readonly permissions: string[]
  readonly timeoutMs?: number
}

/** Generic bridge configuration. */
export interface Config {
  readonly tools?: ToolAdapterEntry[]
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  tools: z.array(z.object({
    tool: z.string().required(),
    name: z.string(),
    permissions: z.array(String).min(1),
    timeoutMs: z.number(),
  })).default([]),
})

interface ActiveBridge {
  readonly definition: ToolDefinition
  readonly dispose: () => void
}

/**
 * Register explicit mappings and follow dynamic tool registration (including
 * MCP reconnects). Mount this plugin with the source tool plugins inside an
 * isolated `tools` realm so their native schemas never enter an agent catalog.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const mappings = (config.tools ?? []).map((mapping) => {
    const permissions = mapping.permissions as string[] | undefined
    if (permissions === undefined || permissions.length === 0) {
      throw new Error(`cli-bus tool mapping ${JSON.stringify(mapping.tool)} must declare at least one permission`)
    }
    return { ...mapping, permissions }
  })
  const adapterNames = mappings.map(mapping => mapping.name ?? `tool.${mapping.tool}`)
  if (new Set(adapterNames).size !== adapterNames.length) throw new Error('cli-bus tool mappings must have unique adapter names')
  if (new Set(mappings.map(mapping => mapping.tool)).size !== mappings.length) throw new Error('cli-bus tool mappings must name each source tool once')
  const active = new Map<string, ActiveBridge>()

  const synchronize = (): void => {
    for (const mapping of mappings) {
      const definition = ctx.tools.get(mapping.tool)
      const current = active.get(mapping.tool)
      if (current?.definition === definition) continue
      current?.dispose()
      active.delete(mapping.tool)
      if (definition === undefined) continue

      const adapterName = mapping.name ?? `tool.${mapping.tool}`
      const dispose = ctx.cliBus.register({
        manifest: {
          apiVersion: CLI_BUS_API_VERSION,
          name: adapterName,
          description: `Adapted DSH tool ${JSON.stringify(mapping.tool)}: ${definition.description}`,
          inputSchema: definition.parameters,
          outputSchema: definition.output.schema,
          permissions: mapping.permissions,
          timeoutMs: mapping.timeoutMs ?? definition.timeoutMs ?? 60_000,
        },
        async invoke({ input, agent, signal }) {
          if (ctx.tools.get(mapping.tool) !== definition) {
            throw new CliAdapterError(`source tool "${mapping.tool}" changed; rediscover the adapter and retry`)
          }
          const result = await ctx.tools.execute({
            callId: CallId(`cli-bus-${randomUUID()}`),
            name: mapping.tool,
            arguments: input,
            ...agent === undefined ? {} : { agent },
            signal,
          })
          if (result.isError) {
            throw new CliAdapterError(result.error.message, {
              ...result.error.info === undefined ? {} : { toolError: { ...result.error.info } },
            })
          }
          return result.value
        },
      })
      active.set(mapping.tool, { definition, dispose })
    }
  }

  synchronize()
  ctx.on('tools/change', synchronize)
  ctx.effect(() => () => {
    for (const bridge of active.values()) bridge.dispose()
    active.clear()
  }, 'cliBusToolAdapter.bridges()')
}
