/**
 * A minimal real MCP stdio server used as a test fixture. It exposes three
 * tools so the suite can cover a normal call, a tool-reported failure, and a
 * slow call, without depending on any third-party server being installed.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo a message back to the caller',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' }, prefix: { type: 'string' } },
      required: ['message'],
    },
  },
  {
    name: 'boom',
    description: 'Always reports a tool-level failure',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search_issues',
    description: 'Search the issue tracker for matching issues',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
  },
]

const server = new Server({ name: 'fixture', version: '0.0.1' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params
  if (name === 'echo') {
    const prefix = typeof args.prefix === 'string' ? args.prefix : ''
    return { content: [{ type: 'text', text: `${prefix}${args.message}` }] }
  }
  if (name === 'boom') {
    return { content: [{ type: 'text', text: 'the tool refused' }], isError: true }
  }
  if (name === 'search_issues') {
    return { content: [{ type: 'text', text: `0 issues match ${args.query}` }] }
  }
  throw new Error(`unknown tool ${name}`)
})

await server.connect(new StdioServerTransport())
