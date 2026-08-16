/** Example adapters exposing scoped skill discovery/loading through dshx. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill'
import type { SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { CLI_BUS_API_VERSION } from './index.ts'

/** Stable Cordis plugin name. */
export const name = 'cli-bus-skill-adapter'
/** Existing skill registry and the bus registry are required. */
export const inject = ['cliBus', 'skills']

/** Skill adapter timeout and permission declarations. */
export interface Config {
  readonly timeoutMs?: number
  readonly permissions?: string[]
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(15_000),
  permissions: z.array(String).default(['skills.read']),
})

const emptyInputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const invocationSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelInvocable: { type: 'boolean' },
    userInvocable: { type: 'boolean' },
  },
  required: ['modelInvocable', 'userInvocable'],
}

const resourceBaseSchema: JsonSchemaNode = {
  oneOf: [
    {
      type: 'object', additionalProperties: false,
      properties: { kind: { type: 'string', const: 'directory' }, path: { type: 'string' } },
      required: ['kind', 'path'],
    },
    {
      type: 'object', additionalProperties: false,
      properties: { kind: { type: 'string', const: 'url' }, url: { type: 'string' } },
      required: ['kind', 'url'],
    },
    {
      type: 'object', additionalProperties: false,
      properties: { kind: { type: 'string', const: 'opaque' }, description: { type: 'string' } },
      required: ['kind', 'description'],
    },
  ],
}

const summaryProperties: Record<string, JsonSchemaNode> = {
  name: { type: 'string' },
  description: { type: 'string' },
  whenToUse: { type: 'string' },
  invocation: invocationSchema,
  source: { type: 'string' },
  provider: { type: 'string' },
  resourceBase: resourceBaseSchema,
}

const summarySchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: summaryProperties,
  required: ['name', 'description', 'invocation', 'source', 'provider'],
}

const definitionSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...summaryProperties,
    content: { type: 'string' },
    path: { type: 'string' },
  },
  required: ['name', 'description', 'invocation', 'source', 'provider', 'content'],
}

const getInputSchema: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: { name: { type: 'string', description: 'Kebab-case skill name.' } },
  required: ['name'],
}

function projectSummary(skill: SkillSummary) {
  return {
    name: skill.name,
    description: skill.description,
    ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
    invocation: { ...skill.invocation },
    source: skill.source,
    provider: skill.provider,
    ...skill.resourceBase === undefined ? {} : { resourceBase: { ...skill.resourceBase } },
  }
}

function projectDefinition(skill: SkillDefinition) {
  return {
    ...projectSummary(skill),
    content: skill.content,
    ...skill.path === undefined ? {} : { path: skill.path },
  }
}

/** Register `skills.list` and `skills.get` over the existing scoped registry. */
export function apply(ctx: Context, config: Config = {}): void {
  const timeoutMs = config.timeoutMs ?? 15_000
  const permissions = config.permissions ?? ['skills.read']
  const options = (agent: Agent | undefined, signal: AbortSignal): SkillViewOptions => {
    const scoped = agent
    return {
      signal,
      ...scoped === undefined ? {} : { scope: scoped, cwd: scoped.session.header.cwd },
    }
  }

  ctx.cliBus.register({
    manifest: {
      apiVersion: CLI_BUS_API_VERSION,
      name: 'skills.list',
      description: 'List model-invocable skills visible to the calling agent and workspace.',
      inputSchema: emptyInputSchema,
      outputSchema: { type: 'array', items: summarySchema },
      permissions,
      timeoutMs,
    },
    async invoke({ agent, signal }) {
      const skills = await ctx.skills.list(options(agent, signal))
      return skills.filter(skill => skill.invocation.modelInvocable).map(projectSummary)
    },
  })

  ctx.cliBus.register({
    manifest: {
      apiVersion: CLI_BUS_API_VERSION,
      name: 'skills.get',
      description: 'Load one model-invocable skill visible to the calling agent; returns null when absent or not model-invocable.',
      inputSchema: getInputSchema,
      outputSchema: { oneOf: [{ type: 'null' }, definitionSchema] },
      permissions,
      timeoutMs,
    },
    async invoke({ input, agent, signal }) {
      const skillName = (input as { name: string }).name
      const lookup = options(agent, signal)
      const visible = (await ctx.skills.list(lookup)).find(skill => skill.name === skillName)
      if (visible === undefined || !visible.invocation.modelInvocable) return null
      const skill = await ctx.skills.get(skillName, lookup)
      if (skill === undefined || !skill.invocation.modelInvocable) return null
      return projectDefinition(skill)
    },
  })
}
