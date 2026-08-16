import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import CliBusService from '@deepseek-ai/dsh-cli-bus'
import * as SkillAdapter from '@deepseek-ai/dsh-cli-bus/skill-adapter'
import * as ToolAdapter from '@deepseek-ai/dsh-cli-bus/tool-adapter'
import * as WebAdapter from '@deepseek-ai/dsh-cli-bus/web-adapter'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'

const contexts: Context[] = []
const signal = new AbortController().signal

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

function context(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}

function agent(ctx: Context): Agent {
  const fiber = ctx.plugin(() => {})
  const id = SessionId(`cli-bus-adapter-${contexts.length}`)
  const session = Session.create(id, [], { version: 0, id, createdAt: 0, cwd: process.cwd() })
  return { id, ctx: fiber.ctx, session } as Agent
}

describe('shipped CLI bus adapters', () => {
  it('adapts ctx.web search without registering a native tool', async () => {
    const ctx = context()
    await ctx.plugin(CliBusService, { permissions: { 'network.read': 'allow' } })
    await ctx.plugin(WebRuntime)
    const search = vi.fn(async ({ query }: { query: string }) => query === 'current answer' ? {
      content: 'answer',
      sources: [
        { url: 'https://example.test', title: 'Example' },
        { url: 'https://second.test', snippet: 'Snippet', publishedAt: '2026-08-16' },
      ],
      truncated: false,
    } : { sources: [], truncated: true })
    ctx.web.registerSearchProvider({ id: 'fixture', available: () => true, search })
    await ctx.plugin(WebAdapter, { maxResults: 3, timeoutMs: 1_000, permissions: ['network.read'] })

    await expect(ctx.cliBus.invoke('web.search', { query: 'current answer', maxResults: 9 }, { signal }))
      .resolves.toEqual({
        content: 'answer',
        sources: [
          { url: 'https://example.test', title: 'Example' },
          { url: 'https://second.test', snippet: 'Snippet', publishedAt: '2026-08-16' },
        ],
        truncated: false,
      })
    expect(search).toHaveBeenCalledWith({ query: 'current answer', maxResults: 3 }, expect.any(AbortSignal))
    await expect(ctx.cliBus.invoke('web.search', { query: 'without content' }, { signal }))
      .resolves.toEqual({ sources: [], truncated: true })
    await expect(ctx.cliBus.invoke('web.search', { query: 'small cap', maxResults: 2 }, { signal }))
      .resolves.toEqual({ sources: [], truncated: true })
    expect(search).toHaveBeenLastCalledWith({ query: 'small cap', maxResults: 2 }, expect.any(AbortSignal))
    await expect(ctx.cliBus.invoke('web.search', { query: '  ' }, { signal }))
      .rejects.toMatchObject({ code: 'ADAPTER_FAILURE' })
    await expect(ctx.cliBus.invoke('web.search', { query: 'invalid cap', maxResults: 0 }, { signal }))
      .rejects.toMatchObject({ code: 'ADAPTER_FAILURE' })
    expect(ctx.get('tools')).toBeUndefined()
  })

  it('uses web adapter defaults and rejects invalid configured caps', async () => {
    const ctx = context()
    await ctx.plugin(CliBusService, { permissions: { 'network.read': 'allow' } })
    await ctx.plugin(WebRuntime)
    ctx.web.registerSearchProvider({
      id: 'fixture',
      available: () => true,
      search: async () => ({ sources: [], truncated: false }),
    })
    WebAdapter.apply(ctx)
    expect(ctx.cliBus.describe('web.search')).toMatchObject({
      permissions: ['network.read'],
      timeoutMs: 60_000,
    })
    await expect(ctx.cliBus.invoke('web.search', { query: 'default cap' }, { signal }))
      .resolves.toEqual({ sources: [], truncated: false })

    expect(() => {
      WebAdapter.apply(ctx, { maxResults: 0 })
    }).toThrow(/positive integer/)
    expect(() => {
      WebAdapter.apply(ctx, { maxResults: 1.5 })
    }).toThrow(/positive integer/)
  })

  it('adapts model-invocable skill list/get and filters user-only skills', async () => {
    const ctx = context()
    await ctx.plugin(CliBusService, { permissions: { 'skills.read': 'allow' } })
    await ctx.plugin(SkillRegistry)
    ctx.skills.register({
      name: 'visible-skill',
      description: 'Visible routing description.',
      content: '# Visible\n\nInstructions.',
      source: 'runtime',
    })
    ctx.skills.register({
      name: 'user-only',
      description: 'Must stay hidden from the model route.',
      content: 'secret route',
      source: 'runtime',
      invocation: { modelInvocable: false, userInvocable: true },
    })
    ctx.skills.register({
      name: 'rich-skill',
      description: 'Skill carrying every optional projection.',
      whenToUse: 'Use for adapter coverage.',
      content: '# Rich',
      path: 'C:/skills/rich/SKILL.md',
      resourceBase: { kind: 'directory', path: 'C:/skills/rich' },
      source: 'runtime',
    })
    await ctx.plugin(SkillAdapter, { timeoutMs: 1_000 })

    const owner = agent(ctx)
    const listed = await ctx.cliBus.invoke('skills.list', {}, { agent: owner, signal }) as { name: string }[]
    expect(listed.map(skill => skill.name)).toEqual(['rich-skill', 'visible-skill'])
    await expect(ctx.cliBus.invoke('skills.get', { name: 'visible-skill' }, { signal }))
      .resolves.toMatchObject({ name: 'visible-skill', content: '# Visible\n\nInstructions.' })
    await expect(ctx.cliBus.invoke('skills.get', { name: 'rich-skill' }, { agent: owner, signal }))
      .resolves.toMatchObject({
        name: 'rich-skill',
        whenToUse: 'Use for adapter coverage.',
        path: 'C:/skills/rich/SKILL.md',
        resourceBase: { kind: 'directory', path: 'C:/skills/rich' },
      })
    await expect(ctx.cliBus.invoke('skills.get', { name: 'user-only' }, { signal })).resolves.toBeNull()
    await expect(ctx.cliBus.invoke('skills.get', { name: 'missing-skill' }, { signal })).resolves.toBeNull()

    const get = vi.spyOn(ctx.skills, 'get')
    get.mockResolvedValueOnce(undefined)
    await expect(ctx.cliBus.invoke('skills.get', { name: 'visible-skill' }, { signal })).resolves.toBeNull()
    get.mockResolvedValueOnce({
      name: 'visible-skill',
      description: 'Changed policy.',
      content: 'hidden',
      source: 'runtime',
      provider: 'runtime',
      invocation: { modelInvocable: false, userInvocable: true },
    })
    await expect(ctx.cliBus.invoke('skills.get', { name: 'visible-skill' }, { signal })).resolves.toBeNull()
  })

  it('uses skill adapter manifest defaults', async () => {
    const ctx = context()
    await ctx.plugin(CliBusService, { permissions: { 'skills.read': 'allow' } })
    await ctx.plugin(SkillRegistry)
    SkillAdapter.apply(ctx)
    expect(ctx.cliBus.describe('skills.list')).toMatchObject({ permissions: ['skills.read'], timeoutMs: 15_000 })
    await expect(ctx.cliBus.invoke('skills.list', {}, { signal })).resolves.toEqual([])
  })

  it('progressively bridges an existing or later MCP-style tool and retracts on disposal', async () => {
    const ctx = context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(CliBusService, { permissions: { 'github.read': 'allow' } })
    const adapterFiber = await ctx.plugin(ToolAdapter, {
      tools: [{
        tool: 'mcp__github__issues_list',
        name: 'github.issues.list',
        permissions: ['github.read'],
        timeoutMs: 1_000,
      }],
    })
    expect(ctx.cliBus.describe('github.issues.list')).toBeUndefined()

    const disposeTool = ctx.tools.register(defineTool({
      name: 'mcp__github__issues_list',
      description: 'List GitHub issues through an MCP server.',
      parameters: { state: { type: 'string', required: true } },
      output: {
        schema: { type: 'array', items: { type: 'string' } },
        render: (_args, value) => [{ type: 'text', text: value.join(',') }],
      },
      async execute(args) { return [`issue:${args.state}`] },
    }))
    expect(ctx.cliBus.describe('github.issues.list')).toMatchObject({
      name: 'github.issues.list',
      permissions: ['github.read'],
    })
    await expect(ctx.cliBus.invoke('github.issues.list', { state: 'open' }, { signal }))
      .resolves.toEqual(['issue:open'])

    disposeTool()
    expect(ctx.cliBus.describe('github.issues.list')).toBeUndefined()
    ctx.tools.register(defineTool({
      name: 'mcp__github__issues_list',
      description: 'Replacement MCP tool.',
      parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { return null },
    }))
    expect(ctx.cliBus.describe('github.issues.list')).toBeDefined()
    await adapterFiber.dispose()
    expect(ctx.cliBus.describe('github.issues.list')).toBeUndefined()
  })

  it('validates generic mappings and covers default, timed, changed, and failed tools', async () => {
    const ctx = context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(CliBusService, { permissions: { 'tool.read': 'allow' } })

    ToolAdapter.apply(ctx)
    expect(() => {
      ToolAdapter.apply(ctx, {
        tools: [{ tool: 'missing-permission' } as never],
      })
    }).toThrow(/at least one permission/)
    expect(() => {
      ToolAdapter.apply(ctx, {
        tools: [
          { tool: 'one', name: 'duplicate', permissions: ['tool.read'] },
          { tool: 'two', name: 'duplicate', permissions: ['tool.read'] },
        ],
      })
    }).toThrow(/unique adapter names/)
    expect(() => {
      ToolAdapter.apply(ctx, {
        tools: [
          { tool: 'one', name: 'first', permissions: ['tool.read'] },
          { tool: 'one', name: 'second', permissions: ['tool.read'] },
        ],
      })
    }).toThrow(/source tool once/)

    const defaultTool = defineTool({
      name: 'default_tool',
      description: 'Default mapped tool.',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      async execute() { return 'ok' },
    })
    const timedTool = defineTool({
      name: 'timed_tool',
      description: 'Definition-timed mapped tool.',
      timeoutMs: 1_234,
      parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { return null },
    })
    const plainFailure = defineTool({
      name: 'plain_failure',
      description: 'Throw a plain Error.',
      parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { throw new Error('plain tool failure') },
    })
    const structuredFailure = defineTool({
      name: 'structured_failure',
      description: 'Throw a structured HarnessError.',
      parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { throw new HarnessError('structured tool failure', 'FIXTURE_FAILURE') },
    })
    for (const definition of [defaultTool, timedTool, plainFailure, structuredFailure]) ctx.tools.register(definition)

    await ctx.plugin(ToolAdapter, {
      tools: [defaultTool, timedTool, plainFailure, structuredFailure].map(definition => ({
        tool: definition.name,
        permissions: ['tool.read'],
      })),
    })
    expect(ctx.cliBus.describe('tool.default_tool')).toMatchObject({ timeoutMs: 60_000 })
    expect(ctx.cliBus.describe('tool.timed_tool')).toMatchObject({ timeoutMs: 1_234 })
    ctx.emit('tools/change')
    await expect(ctx.cliBus.invoke('tool.default_tool', {}, { agent: agent(ctx), signal })).resolves.toBe('ok')

    const replacement = { ...defaultTool } as ToolDefinition
    vi.spyOn(ctx.tools, 'get').mockReturnValueOnce(replacement)
    const changed = ctx.cliBus.invoke('tool.default_tool', {}, { signal })
    await expect(changed).rejects.toMatchObject({ code: 'ADAPTER_FAILURE' })
    await expect(changed).rejects.toThrow('changed')
    vi.restoreAllMocks()

    await expect(ctx.cliBus.invoke('tool.plain_failure', {}, { signal }))
      .rejects.toMatchObject({ code: 'ADAPTER_FAILURE', details: {} })
    await expect(ctx.cliBus.invoke('tool.structured_failure', {}, { signal }))
      .rejects.toMatchObject({
        code: 'ADAPTER_FAILURE',
        details: { toolError: { name: 'HarnessError', code: 'FIXTURE_FAILURE' } },
      })
  })
})
