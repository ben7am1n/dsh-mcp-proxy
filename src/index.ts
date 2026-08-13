/**
 * Context-cheap MCP access. `dsh-mcp-client` registers every tool of every
 * configured server, so a handful of servers puts hundreds of JSON schemas in
 * the system prompt of every request. This plugin registers exactly two tools
 * — a catalog search and a call proxy — and reaches servers lazily, so the
 * standing prompt cost is constant in the number of MCP tools available.
 * @module dsh-mcp-proxy
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Catalog, summarizeSchema } from './catalog.ts'
import type { CatalogTool } from './catalog.ts'
import { ConnectionPool } from './connections.ts'
import type { ServerConfig } from './connections.ts'

export type * from './catalog.ts'
export type * from './connections.ts'

export const name = 'mcp-proxy'
export const inject = ['tools']

/** Plugin config. Every bound is a field; nothing here is safe to fix in code across deployments. */
export interface Config {
  /** The MCP servers this deployment can reach. Contacted lazily, never at boot. */
  servers: ServerConfig[]
  /** JSON file caching each server's tool list, so discovery answers from a cold start. */
  cachePath: string
  /** Age at which a cached server catalog is refetched on the next discovery. */
  catalogTtlMs: number
  /** Idle period after which a warm connection is closed. */
  idleDisconnectMs: number
  /** Bound on one MCP handshake. */
  connectTimeoutMs: number
  /** Bound on one `callTool` request. */
  callTimeoutMs: number
  /** Default number of `mcp_discover` hits. */
  discoverLimitDefault: number
  /** Hard cap on `mcp_discover` hits, whatever the model asks for. */
  discoverLimitMax: number
}

const StdioServer = z.object({
  name: z.string().required(),
  transport: z.const('stdio').required(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  env: z.dict(z.string()).default({}),
  cwd: z.string(),
})

const HttpServer = z.object({
  name: z.string().required(),
  transport: z.const('streamable-http').required(),
  url: z.string().required(),
  headers: z.dict(z.string()).default({}),
})

export const Config: z<Config> = z.object({
  servers: z.array(z.union([StdioServer, HttpServer])).default([]),
  cachePath: z.string().required(),
  catalogTtlMs: z.number().default(86400000),
  idleDisconnectMs: z.number().default(300000),
  connectTimeoutMs: z.number().default(30000),
  callTimeoutMs: z.number().default(60000),
  discoverLimitDefault: z.number().default(15),
  discoverLimitMax: z.number().default(50),
}) as z<Config>

const DISCOVER_DESCRIPTION =
  'Find MCP tools available through connected servers. Returns each tool\'s server, name, '
  + 'description, and argument names. Call this BEFORE mcp_call when you do not already know '
  + 'the exact server and tool name. An empty query lists everything available.'

const CALL_DESCRIPTION =
  'Invoke one MCP tool by server and name. Get the exact names and arguments from mcp_discover first. '
  + 'Arguments are passed through to the server unchanged.'

/**
 * One-line human-readable signature for a catalog tool.
 * @param tool - the catalog entry.
 * @returns the signature, e.g. `create_issue(repo, title, [body])`.
 */
function signature(tool: CatalogTool): string {
  const parts = [...tool.required, ...tool.optional.map(argument => `[${argument}]`)]
  return `${tool.name}(${parts.join(', ')})`
}

/**
 * Flatten an MCP tool result's content blocks into text for the model.
 * Non-text blocks are named rather than dropped, so a model is never told an
 * image-returning tool produced nothing.
 * @param content - the server's content blocks, of unvalidated shape.
 * @returns the joined text.
 */
function flattenContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return ''
      const typed = block as { type?: unknown; text?: unknown }
      if (typed.type === 'text' && typeof typed.text === 'string') return typed.text
      return `[${typeof typed.type === 'string' ? typed.type : 'unknown'} content]`
    })
    .join('\n')
}

/**
 * Validate the invariants the schema cannot express, so an unusable
 * configuration fails at plugin load.
 * @param config - the schema-validated config.
 * @throws on a duplicate server name, an empty name, or a non-positive bound.
 */
function validateConfig(config: Config): void {
  const seen = new Set<string>()
  for (const server of config.servers) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(server.name)) {
      throw new Error(`mcp-proxy: invalid server name ${JSON.stringify(server.name)} — use 1-32 chars of [A-Za-z0-9_-]`)
    }
    if (seen.has(server.name)) throw new Error(`mcp-proxy: duplicate server name ${server.name}`)
    seen.add(server.name)
  }
  const bounds = [
    ['catalogTtlMs', config.catalogTtlMs], ['idleDisconnectMs', config.idleDisconnectMs],
    ['connectTimeoutMs', config.connectTimeoutMs], ['callTimeoutMs', config.callTimeoutMs],
    ['discoverLimitDefault', config.discoverLimitDefault], ['discoverLimitMax', config.discoverLimitMax],
  ] as const
  for (const [field, value] of bounds) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`mcp-proxy: invalid ${field} ${value} — must be an integer >= 1`)
    }
  }
  if (config.discoverLimitDefault > config.discoverLimitMax) {
    throw new Error(
      `mcp-proxy: discoverLimitDefault ${config.discoverLimitDefault} exceeds discoverLimitMax ${config.discoverLimitMax}`)
  }
  if (config.cachePath.length === 0) throw new Error('mcp-proxy: `cachePath` must not be empty')
}

/**
 * Open the catalog and connection pool and register the two proxy tools.
 * @param ctx - plugin context; connections, timers, and tools are disposed with it.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  validateConfig(config)

  const catalog = new Catalog(config.cachePath)
  catalog.prune(config.servers.map(server => server.name))
  const pool = new ConnectionPool(config.servers, config.idleDisconnectMs, config.connectTimeoutMs)
  ctx.effect(() => () => pool.closeAll())

  /**
   * Ensure one server's catalog is fresh, connecting when it is missing or stale.
   * @param server - configured server name.
   * @returns undefined on success, or the reason discovery could not reach this server.
   */
  async function refresh(server: string): Promise<string | undefined> {
    if (!catalog.isStale(server, config.catalogTtlMs, Date.now())) return undefined
    try {
      const client = await pool.acquire(server)
      const listed = await client.listTools()
      catalog.set(server, listed.tools.map((tool): CatalogTool => ({
        name: tool.name,
        description: tool.description ?? '',
        ...summarizeSchema(tool.inputSchema),
      })), Date.now())
      return undefined
    } catch (error) {
      // One unreachable server must not fail discovery across the others: the
      // model gets the servers that answered plus a named reason for the rest.
      return error instanceof Error ? error.message : String(error)
    }
  }

  ctx.tools.register(defineTool({
    name: 'mcp_discover',
    description: DISCOVER_DESCRIPTION,
    parameters: {
      query: { type: 'string', description: 'Keywords to match against tool names and descriptions. Omit to list everything.' },
      server: { type: 'string', description: 'Restrict to one configured server.' },
      limit: { type: 'number', description: `Maximum results. Defaults to ${config.discoverLimitDefault}.` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tools: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                server: { type: 'string', required: true },
                name: { type: 'string', required: true },
                description: { type: 'string', required: true },
                required: { type: 'array', required: true, items: { type: 'string' } },
                optional: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
          unreachable: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                server: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = value.tools.map(tool =>
          `${tool.server}/${signature({ name: tool.name, description: tool.description, required: [...tool.required], optional: [...tool.optional] })}`
          + (tool.description.length > 0 ? `\n    ${tool.description}` : ''))
        const problems = value.unreachable.map(entry => `${entry.server}: ${entry.reason}`)
        const body = lines.length > 0 ? lines.join('\n') : 'No matching MCP tools.'
        return [{
          type: 'text',
          text: problems.length > 0 ? `${body}\n\nUnreachable servers:\n${problems.join('\n')}` : body,
        }]
      },
    },
    presentCall: args => ({
      card: 'generic',
      title: args.query ? `mcp_discover ${args.query}` : 'mcp_discover',
      kind: 'search',
    }),
    async execute(args) {
      const requested = args.limit ?? config.discoverLimitDefault
      if (!Number.isInteger(requested) || requested < 1) {
        throw new Error(`mcp_discover: \`limit\` must be an integer >= 1 (got ${requested})`)
      }
      const scope = args.server === undefined ? pool.names : [args.server]
      if (args.server !== undefined && !pool.names.includes(args.server)) {
        throw new Error(`mcp_discover: unknown server ${JSON.stringify(args.server)}; configured: ${pool.names.join(', ') || '(none)'}`)
      }
      const unreachable: { server: string; reason: string }[] = []
      for (const [index, reason] of (await Promise.all(scope.map(refresh))).entries()) {
        if (reason !== undefined) unreachable.push({ server: scope[index] as string, reason })
      }
      const hits = catalog.search(args.query ?? '', scope, Math.min(requested, config.discoverLimitMax))
      return {
        tools: hits.map(hit => ({
          server: hit.server,
          name: hit.tool.name,
          description: hit.tool.description,
          required: hit.tool.required,
          optional: hit.tool.optional,
        })),
        unreachable,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mcp_call',
    description: CALL_DESCRIPTION,
    parameters: {
      server: { type: 'string', required: true, description: 'Configured server name, from mcp_discover.' },
      tool: { type: 'string', required: true, description: 'Tool name on that server, from mcp_discover.' },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'Arguments for the tool, matching the argument names mcp_discover reported.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: { type: 'string', required: true },
          tool: { type: 'string', required: true },
          text: { type: 'string', required: true },
          isError: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => ({ server: value.server, tool: value.tool, isError: value.isError }),
    },
    presentCall: args => ({ card: 'generic', title: `${args.server}/${args.tool}`, kind: 'execute', rawInput: args }),
    async execute(args, exec) {
      const client = await pool.acquire(args.server)
      const result = await client.callTool(
        { name: args.tool, arguments: args.arguments ?? {} },
        undefined,
        { timeout: config.callTimeoutMs, signal: exec.signal })
      const text = flattenContent(result.content)
      // A tool-reported failure is a domain result, not an infrastructure
      // failure: the canonical value carries the flag so a Code Mode caller
      // can branch on it instead of parsing prose.
      return {
        server: args.server,
        tool: args.tool,
        text: text.length > 0 ? text : '(the tool returned no content)',
        isError: result.isError === true,
      }
    },
  }))
}
