/**
 * Lazy MCP connections. A server is contacted on first use, kept warm while
 * calls keep arriving, and closed after an idle period — so a deployment can
 * configure many servers without paying a process or socket for each at boot.
 * @module dsh-mcp-proxy/connections
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

/** One configured server. The two transports are a closed union — a new arm must be handled here. */
export type ServerConfig =
  | {
    name: string
    transport: 'stdio'
    command: string
    args?: string[]
    env?: Record<string, string>
    cwd?: string
  }
  | {
    name: string
    transport: 'streamable-http'
    url: string
    headers?: Record<string, string>
  }

/** Client identity sent in the MCP handshake. */
const CLIENT_INFO = { name: 'dsh-mcp-proxy', version: '0.1.0' }

/**
 * Build the transport for one server.
 * @param server - the configured server.
 * @returns the transport to connect with.
 */
function createTransport(server: ServerConfig): Transport {
  switch (server.transport) {
    case 'stdio':
      return new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        ...server.env ? { env: { ...process.env as Record<string, string>, ...server.env } } : {},
        ...server.cwd ? { cwd: server.cwd } : {},
      })
    case 'streamable-http':
      // The SDK types this transport's optional properties without
      // `| undefined`, which `exactOptionalPropertyTypes` rejects against the
      // `Transport` interface. The SDK constructed the object; the cast
      // records only that widening.
      return new StreamableHTTPClientTransport(
        new URL(server.url),
        server.headers ? { requestInit: { headers: server.headers } } : undefined) as Transport
    default: {
      // Closed union: a new transport arm must be handled, not defaulted.
      const unreachable: never = server
      throw new Error(`mcp-proxy: unsupported transport ${JSON.stringify(unreachable)}`)
    }
  }
}

/** One live connection plus the timer that will retire it. */
interface Live {
  client: Client
  idleTimer: NodeJS.Timeout | undefined
}

/**
 * The connection pool. All state is owned by one instance; `closeAll()` runs
 * from the plugin's disposer and leaves no timer or child process behind.
 */
export class ConnectionPool {
  readonly #servers: Map<string, ServerConfig>
  readonly #idleDisconnectMs: number
  readonly #connectTimeoutMs: number
  readonly #live = new Map<string, Live>()
  /** In-flight connects, so concurrent tool calls share one handshake per server. */
  readonly #pending = new Map<string, Promise<Client>>()
  #closed = false

  /**
   * @param servers - the configured servers, keyed by name.
   * @param idleDisconnectMs - idle period after which a warm connection is closed.
   * @param connectTimeoutMs - bound on one handshake.
   */
  constructor(servers: readonly ServerConfig[], idleDisconnectMs: number, connectTimeoutMs: number) {
    this.#servers = new Map(servers.map(server => [server.name, server]))
    this.#idleDisconnectMs = idleDisconnectMs
    this.#connectTimeoutMs = connectTimeoutMs
  }

  /** The configured server names, in configuration order. */
  get names(): string[] {
    return [...this.#servers.keys()]
  }

  /**
   * Whether a server is currently connected — the fact the `mcp_discover`
   * result reports so a reader can tell a cached answer from a live one.
   * @param server - configured server name.
   * @returns true when a warm connection exists.
   */
  isLive(server: string): boolean {
    return this.#live.has(server)
  }

  /**
   * Get a connected client for `server`, connecting on first use. Concurrent
   * callers share one handshake.
   * @param server - configured server name.
   * @returns the connected client.
   * @throws when the server is not configured, the pool is closed, or the handshake fails.
   */
  async acquire(server: string): Promise<Client> {
    if (this.#closed) throw new Error('mcp-proxy: connection pool is closed')
    const config = this.#servers.get(server)
    if (!config) {
      throw new Error(`mcp-proxy: unknown server ${JSON.stringify(server)}; configured: ${this.names.join(', ') || '(none)'}`)
    }
    const existing = this.#live.get(server)
    if (existing) {
      this.#touch(server, existing)
      return existing.client
    }
    const inFlight = this.#pending.get(server)
    if (inFlight) return inFlight

    const connecting = this.#connect(config)
    this.#pending.set(server, connecting)
    try {
      return await connecting
    } finally {
      this.#pending.delete(server)
    }
  }

  /**
   * Perform one handshake and register the resulting connection.
   * @param config - the server to connect to.
   * @returns the connected client.
   */
  async #connect(config: ServerConfig): Promise<Client> {
    const client = new Client(CLIENT_INFO, { capabilities: {} })
    const timeout = AbortSignal.timeout(this.#connectTimeoutMs)
    const abort = new Promise<never>((_, reject) => {
      timeout.addEventListener('abort', () => {
        reject(new Error(`mcp-proxy: ${config.name} did not complete its handshake within ${this.#connectTimeoutMs}ms`))
      }, { once: true })
    })
    try {
      await Promise.race([client.connect(createTransport(config)), abort])
    } catch (error) {
      // A failed handshake must leave no half-open transport behind.
      await client.close().catch(() => {})
      throw error
    }
    if (this.#closed) {
      await client.close().catch(() => {})
      throw new Error('mcp-proxy: connection pool is closed')
    }
    const live: Live = { client, idleTimer: undefined }
    this.#live.set(config.name, live)
    this.#touch(config.name, live)
    return client
  }

  /**
   * Restart one connection's idle countdown.
   * @param server - configured server name.
   * @param live - its live entry.
   */
  #touch(server: string, live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer)
    live.idleTimer = setTimeout(() => { void this.#retire(server) }, this.#idleDisconnectMs)
    // An idle timer must not hold the process open by itself.
    live.idleTimer.unref?.()
  }

  /**
   * Close and forget one idle connection.
   * @param server - configured server name.
   */
  async #retire(server: string): Promise<void> {
    const live = this.#live.get(server)
    if (!live) return
    this.#live.delete(server)
    if (live.idleTimer) clearTimeout(live.idleTimer)
    await live.client.close().catch(() => {})
  }

  /** Close every connection and clear every timer. Idempotent. */
  async closeAll(): Promise<void> {
    this.#closed = true
    const servers = [...this.#live.keys()]
    await Promise.all(servers.map(server => this.#retire(server)))
  }
}
