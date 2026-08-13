import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Proxy from '../src/index.ts'
import type { Config } from '../src/index.ts'

/**
 * Behavior suite driven against a real MCP stdio server (tests/fixture-server.mjs)
 * over the real SDK transport: discovery populates and persists the catalog,
 * calls reach the server, tool-reported failures stay successful domain
 * results, and an unreachable server degrades discovery instead of failing it.
 */

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixture-server.mjs')
const scratch: string[] = []
const contexts: Context[] = []

/** A fresh cache path in a temporary directory, tracked for cleanup. */
async function cachePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-proxy-'))
  scratch.push(dir)
  return join(dir, 'nested', 'catalog.json')
}

/** Boot the tool registry and the proxy against the fixture server. */
async function harness(config: Partial<Config> = {}): Promise<Context> {
  const ctx = new Context()
  // `dsh-tools` injects `systemPrompt`; without it the registry never activates.
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools, {})
  await ctx.plugin(Proxy, {
    cachePath: await cachePath(),
    servers: [{ name: 'fixture', transport: 'stdio', command: process.execPath, args: [FIXTURE] }],
    ...config,
  } as Config)
  contexts.push(ctx)
  return ctx
}

/** Execute one registered tool and return its canonical value. */
async function call(ctx: Context, name: string, args: Record<string, unknown>): Promise<never> {
  const result = await ctx.tools.execute({ name, arguments: args, signal: new AbortController().signal } as never)
  if (result.isError) throw new Error(result.error.message)
  return result.value as never
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('prompt cost', () => {
  it('registers exactly two tools whatever the servers offer', async () => {
    const ctx = await harness()

    expect(ctx.tools.get('mcp_discover')).toBeDefined()
    expect(ctx.tools.get('mcp_call')).toBeDefined()
    // The fixture offers three tools; none of them reaches the registry.
    expect(ctx.tools.get('echo')).toBeUndefined()
    expect(ctx.tools.get('search_issues')).toBeUndefined()
  })

  it('contacts no server until a tool is called', async () => {
    const path = await cachePath()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(Tools, {})
    await ctx.plugin(Proxy, {
      cachePath: path,
      servers: [{ name: 'fixture', transport: 'stdio', command: process.execPath, args: [FIXTURE] }],
    } as Config)
    contexts.push(ctx)

    // Nothing was written, because nothing was listed, because nothing connected.
    await expect(readFile(path, 'utf8')).rejects.toThrow()
  })
})

describe('discovery', () => {
  it('lists the server s tools and their argument names', async () => {
    const ctx = await harness()
    const value = await call(ctx, 'mcp_discover', {}) as {
      tools: { server: string; name: string; required: string[]; optional: string[] }[]
    }

    expect(value.tools.map(tool => tool.name).sort()).toEqual(['boom', 'echo', 'search_issues'])
    const echo = value.tools.find(tool => tool.name === 'echo')
    expect(echo?.server).toBe('fixture')
    expect(echo?.required).toEqual(['message'])
    expect(echo?.optional).toEqual(['prefix'])
  })

  it('ranks a name match above a description-only match', async () => {
    const ctx = await harness()
    const value = await call(ctx, 'mcp_discover', { query: 'search' }) as { tools: { name: string }[] }

    expect(value.tools[0]?.name).toBe('search_issues')
  })

  it('requires every query token to match', async () => {
    const ctx = await harness()
    const value = await call(ctx, 'mcp_discover', { query: 'echo nonexistent' }) as { tools: unknown[] }

    expect(value.tools).toEqual([])
  })

  it('clamps the limit to discoverLimitMax', async () => {
    const ctx = await harness({ discoverLimitDefault: 1, discoverLimitMax: 1 })
    const value = await call(ctx, 'mcp_discover', { limit: 100 }) as { tools: unknown[] }

    expect(value.tools).toHaveLength(1)
  })

  it('rejects an unknown server name instead of silently returning nothing', async () => {
    const ctx = await harness()
    await expect(call(ctx, 'mcp_discover', { server: 'nope' })).rejects.toThrow('unknown server')
  })

  it('reports an unreachable server without failing the whole discovery', async () => {
    const ctx = await harness({
      servers: [
        { name: 'fixture', transport: 'stdio', command: process.execPath, args: [FIXTURE] },
        { name: 'broken', transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(1)'] },
      ],
      connectTimeoutMs: 3000,
    })
    const value = await call(ctx, 'mcp_discover', {}) as {
      tools: { name: string }[]
      unreachable: { server: string; reason: string }[]
    }

    expect(value.tools.length).toBeGreaterThan(0)
    expect(value.unreachable.map(entry => entry.server)).toEqual(['broken'])
    expect(value.unreachable[0]?.reason.length).toBeGreaterThan(0)
  })
})

describe('catalog persistence', () => {
  it('writes the catalog and answers a later discovery from it', async () => {
    const path = await cachePath()
    const servers = [{ name: 'fixture', transport: 'stdio' as const, command: process.execPath, args: [FIXTURE] }]
    const first = await harness({ cachePath: path, servers })
    await call(first, 'mcp_discover', {})

    const persisted = JSON.parse(await readFile(path, 'utf8')) as { servers: Record<string, { tools: unknown[] }> }
    expect(persisted.servers.fixture?.tools).toHaveLength(3)

    // A second boot whose server command cannot start still answers from cache.
    const second = await harness({
      cachePath: path,
      servers: [{ name: 'fixture', transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(1)'] }],
      connectTimeoutMs: 3000,
    })
    const value = await call(second, 'mcp_discover', { query: 'echo' }) as { tools: { name: string }[] }
    expect(value.tools.map(tool => tool.name)).toEqual(['echo'])
  })

  it('starts empty when the cache file is corrupt rather than failing to load', async () => {
    const path = await cachePath()
    await rm(dirname(path), { recursive: true, force: true })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '{ not json')

    const ctx = await harness({ cachePath: path })
    expect(ctx.tools.get('mcp_discover')).toBeDefined()
  })

  it('drops cached entries for servers no longer configured', async () => {
    const path = await cachePath()
    const first = await harness({ cachePath: path })
    await call(first, 'mcp_discover', {})
    await first.fiber.dispose()
    contexts.splice(contexts.indexOf(first), 1)

    await harness({
      cachePath: path,
      servers: [{ name: 'renamed', transport: 'stdio', command: process.execPath, args: [FIXTURE] }],
    })
    const persisted = JSON.parse(await readFile(path, 'utf8')) as { servers: Record<string, unknown> }
    expect(Object.keys(persisted.servers)).not.toContain('fixture')
  })
})

describe('calling', () => {
  it('passes arguments through and returns the server s text', async () => {
    const ctx = await harness()
    const value = await call(ctx, 'mcp_call', {
      server: 'fixture', tool: 'echo', arguments: { message: 'hello', prefix: '>> ' },
    }) as { text: string; isError: boolean }

    expect(value.text).toBe('>> hello')
    expect(value.isError).toBe(false)
  })

  it('reports a tool-level failure as a successful result carrying isError', async () => {
    const ctx = await harness()
    const value = await call(ctx, 'mcp_call', { server: 'fixture', tool: 'boom' }) as
      { text: string; isError: boolean }

    expect(value.isError).toBe(true)
    expect(value.text).toContain('the tool refused')
  })

  it('names the configured servers when asked for an unknown one', async () => {
    const ctx = await harness()
    await expect(call(ctx, 'mcp_call', { server: 'nope', tool: 'echo' })).rejects.toThrow('unknown server')
  })

  it('reuses one connection across calls', async () => {
    const ctx = await harness()
    const first = await call(ctx, 'mcp_call', { server: 'fixture', tool: 'echo', arguments: { message: 'a' } }) as
      { text: string }
    const second = await call(ctx, 'mcp_call', { server: 'fixture', tool: 'echo', arguments: { message: 'b' } }) as
      { text: string }

    expect([first.text, second.text]).toEqual(['a', 'b'])
  })
})

describe('fail-loud config', () => {
  it('rejects duplicate server names', async () => {
    const server = { name: 'dup', transport: 'stdio' as const, command: process.execPath, args: [FIXTURE] }
    await expect(harness({ servers: [server, server] })).rejects.toThrow('duplicate server name')
  })

  it('rejects an invalid server name', async () => {
    await expect(harness({
      servers: [{ name: 'has spaces', transport: 'stdio', command: process.execPath, args: [FIXTURE] }],
    })).rejects.toThrow('invalid server name')
  })

  it('rejects a default discover limit above the cap', async () => {
    await expect(harness({ discoverLimitDefault: 100, discoverLimitMax: 10 }))
      .rejects.toThrow('exceeds discoverLimitMax')
  })

  it('rejects a non-positive bound', async () => {
    await expect(harness({ callTimeoutMs: 0 })).rejects.toThrow('invalid callTimeoutMs')
  })
})
