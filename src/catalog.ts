/**
 * The tool catalog: what each configured MCP server offers, cached on disk so
 * `mcp_discover` can answer from a cold start without connecting to anything.
 * @module dsh-mcp-proxy/catalog
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Monotonic on-disk format version; an older or unreadable file is discarded, not migrated. */
export const CATALOG_VERSION = 1

/** One tool as the catalog records it — enough to rank it and to describe it to the model. */
export interface CatalogTool {
  name: string
  description: string
  /** Names of the tool's top-level required arguments, for a one-line signature. */
  required: string[]
  /** Names of its top-level optional arguments. */
  optional: string[]
}

/** One server's catalog entry. */
export interface CatalogEntry {
  tools: CatalogTool[]
  fetchedAt: number
}

/** The persisted file shape. */
interface CatalogFile {
  version: number
  servers: Record<string, CatalogEntry>
}

/**
 * Summarize an MCP `inputSchema` into required/optional top-level argument
 * names. Only the top level is kept: the catalog exists to help the model
 * choose a tool, and the server returns the authoritative schema on call.
 * @param schema - the tool's raw JSON Schema, of unknown shape.
 * @returns the two name lists, both empty when the schema declares no properties.
 */
export function summarizeSchema(schema: unknown): { required: string[]; optional: string[] } {
  if (typeof schema !== 'object' || schema === null) return { required: [], optional: [] }
  const properties = (schema as { properties?: unknown }).properties
  if (typeof properties !== 'object' || properties === null) return { required: [], optional: [] }
  const rawRequired = (schema as { required?: unknown }).required
  const required = new Set(
    Array.isArray(rawRequired) ? rawRequired.filter((key): key is string => typeof key === 'string') : [])
  const names = Object.keys(properties as Record<string, unknown>)
  return {
    required: names.filter(name => required.has(name)),
    optional: names.filter(name => !required.has(name)),
  }
}

/**
 * Score one tool against a free-text query. Name matches outrank description
 * matches, and every query token must appear somewhere, so a two-word query
 * narrows instead of widening.
 * @param tool - the catalog entry to score.
 * @param tokens - lowercase query tokens; an empty list matches everything at score 0.
 * @returns the score, or undefined when the tool does not match.
 */
export function scoreTool(tool: CatalogTool, tokens: readonly string[]): number | undefined {
  if (tokens.length === 0) return 0
  const name = tool.name.toLowerCase()
  const description = tool.description.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (name.includes(token)) score += 2
    else if (description.includes(token)) score += 1
    else return undefined
  }
  return score
}

/** Split a query into lowercase word tokens. */
export function tokenize(query: string): string[] {
  return query.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(token => token.length > 0)
}

/**
 * The catalog, backed by one JSON file. Reads tolerate a missing, unreadable,
 * or version-mismatched file by starting empty — a derived cache must never
 * stop the harness from booting.
 */
export class Catalog {
  readonly #path: string
  readonly #servers = new Map<string, CatalogEntry>()

  /**
   * Load the catalog at `path`, or start empty when it is absent or unusable.
   * @param path - JSON file backing this catalog.
   */
  constructor(path: string) {
    this.#path = path
    let parsed: CatalogFile
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8')) as CatalogFile
    } catch {
      // Absent, unreadable, or malformed: all three mean "no cache yet", and
      // the next successful connection rewrites the file.
      return
    }
    if (parsed.version !== CATALOG_VERSION || typeof parsed.servers !== 'object' || parsed.servers === null) return
    for (const [server, entry] of Object.entries(parsed.servers)) {
      if (Array.isArray(entry?.tools)) this.#servers.set(server, entry)
    }
  }

  /**
   * The cached entry for one server.
   * @param server - configured server name.
   * @returns the entry, or undefined when nothing is cached.
   */
  get(server: string): CatalogEntry | undefined {
    return this.#servers.get(server)
  }

  /**
   * Whether a server's cache is missing or older than `ttlMs`.
   * @param server - configured server name.
   * @param ttlMs - freshness window.
   * @param now - current epoch milliseconds.
   * @returns true when the catalog must be refetched before answering.
   */
  isStale(server: string, ttlMs: number, now: number): boolean {
    const entry = this.#servers.get(server)
    return entry === undefined || now - entry.fetchedAt >= ttlMs
  }

  /**
   * Replace one server's entry and persist the whole file.
   * @param server - configured server name.
   * @param tools - the freshly listed tools.
   * @param now - current epoch milliseconds.
   */
  set(server: string, tools: CatalogTool[], now: number): void {
    this.#servers.set(server, { tools, fetchedAt: now })
    this.#persist()
  }

  /**
   * Drop entries for servers no longer configured, so a renamed server does
   * not keep advertising tools nothing can call.
   * @param configured - the currently configured server names.
   */
  prune(configured: readonly string[]): void {
    const keep = new Set(configured)
    let changed = false
    for (const server of [...this.#servers.keys()]) {
      if (!keep.has(server)) { this.#servers.delete(server); changed = true }
    }
    if (changed) this.#persist()
  }

  /**
   * Rank cached tools across servers against a query.
   * @param query - free text; empty matches every cached tool.
   * @param servers - restrict to these server names, or every cached server when empty.
   * @param limit - maximum hits.
   * @returns the ranked hits, best first.
   */
  search(query: string, servers: readonly string[], limit: number): { server: string; tool: CatalogTool; score: number }[] {
    const tokens = tokenize(query)
    const scope = servers.length > 0 ? new Set(servers) : undefined
    const hits: { server: string; tool: CatalogTool; score: number }[] = []
    for (const [server, entry] of this.#servers) {
      if (scope && !scope.has(server)) continue
      for (const tool of entry.tools) {
        const score = scoreTool(tool, tokens)
        if (score !== undefined) hits.push({ server, tool, score })
      }
    }
    hits.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.tool.name.localeCompare(b.tool.name))
    return hits.slice(0, limit)
  }

  /** Write the current state to disk, creating parent directories. */
  #persist(): void {
    const file: CatalogFile = { version: CATALOG_VERSION, servers: Object.fromEntries(this.#servers) }
    mkdirSync(dirname(this.#path), { recursive: true })
    writeFileSync(this.#path, JSON.stringify(file, null, 2))
  }
}
