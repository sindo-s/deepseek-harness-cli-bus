/** Example adapter exposing the existing ctx.web search seam through dshx. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-web'
import { CLI_BUS_API_VERSION, CliAdapterError } from './index.ts'

/** Stable Cordis plugin name. */
export const name = 'cli-bus-web-adapter'
/** Existing web capability and the bus registry are required. */
export const inject = ['cliBus', 'web']

/** Web-search adapter policy and result bound. */
export interface Config {
  readonly maxResults?: number
  readonly timeoutMs?: number
  readonly permissions?: string[]
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  maxResults: z.number().default(8),
  timeoutMs: z.number().default(60_000),
  permissions: z.array(String).default(['network.read']),
})

const inputSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string', description: 'Search query.' },
    maxResults: { type: 'integer', description: 'Optional result cap, bounded by the adapter config.' },
  },
  required: ['query'],
}

const sourceSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string' },
    title: { type: 'string' },
    snippet: { type: 'string' },
    publishedAt: { type: 'string' },
  },
  required: ['url'],
}

const outputSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'string' },
    sources: { type: 'array', items: sourceSchema },
    truncated: { type: 'boolean' },
  },
  required: ['sources', 'truncated'],
}

/** Register `web.search` without registering a model-native tool. */
export function apply(ctx: Context, config: Config = {}): void {
  const maxResults = config.maxResults ?? 8
  const timeoutMs = config.timeoutMs ?? 60_000
  const permissions = config.permissions ?? ['network.read']
  if (!Number.isInteger(maxResults) || maxResults < 1) throw new Error('cli-bus web maxResults must be a positive integer')

  ctx.cliBus.register({
    manifest: {
      apiVersion: CLI_BUS_API_VERSION,
      name: 'web.search',
      description: 'Search the configured DSH web provider. Input is {query,maxResults?}; output contains sources and optional provider content.',
      inputSchema,
      outputSchema,
      permissions,
      timeoutMs,
    },
    async invoke({ input, signal }) {
      const { query, maxResults: requested } = input as { query: string; maxResults?: number }
      if (query.trim().length === 0) throw new CliAdapterError('query must be a non-empty string')
      if (requested !== undefined && requested < 1) throw new CliAdapterError('maxResults must be a positive integer')
      const result = await ctx.web.search({ query, maxResults: Math.min(requested ?? maxResults, maxResults) }, signal)
      return {
        ...result.content === undefined ? {} : { content: result.content },
        sources: result.sources.map(source => ({
          url: source.url,
          ...source.title === undefined ? {} : { title: source.title },
          ...source.snippet === undefined ? {} : { snippet: source.snippet },
          ...source.publishedAt === undefined ? {} : { publishedAt: source.publishedAt },
        })),
        truncated: result.truncated,
      }
    },
  })
}
