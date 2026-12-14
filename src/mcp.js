#!/usr/bin/env node
'use strict';
/*
 * Minimal MCP stdio server (newline-delimited JSON-RPC) so an AI agent can
 * work the desk: read the queue, answer from the knowledge base, reply,
 * and check SLA health. Data file: HD6_DATA or ./hd6-data.json.
 */
const readline = require('node:readline');
const desk = require('./desk');
const { dataPath, load, save } = require('./store');

const file = dataPath();
const state = load(file, { demo: process.env.HD6_DEMO === '1' });

const TOOLS = [
  {
    name: 'list_tickets',
    description: 'List support tickets, newest activity first. Filter by status, priority, assigneeId, tag, free text q, or active=true.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: desk.STATUSES },
        priority: { type: 'string', enum: desk.PRIORITIES },
        assigneeId: { type: 'string' },
        tag: { type: 'string' },
        q: { type: 'string' },
        active: { type: 'boolean' },
      },
    },
  },
  {
    name: 'create_ticket',
    description: 'Open a ticket for a customer. Automations and least-loaded auto-assignment run immediately.',
    inputSchema: {
      type: 'object',
      required: ['subject', 'body', 'requesterName', 'requesterEmail'],
      properties: {
        subject: { type: 'string' },
        body: { type: 'string' },
        requesterName: { type: 'string' },
        requesterEmail: { type: 'string' },
        priority: { type: 'string', enum: desk.PRIORITIES },
        channel: { type: 'string', enum: desk.CHANNELS },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'reply_ticket',
    description: 'Reply to a ticket as an agent, or add an internal note with role=note. Optionally move the status in the same call.',
    inputSchema: {
      type: 'object',
      required: ['ticketId', 'body'],
      properties: {
        ticketId: { type: 'string' },
        body: { type: 'string' },
        author: { type: 'string' },
        role: { type: 'string', enum: ['agent', 'note'] },
        status: { type: 'string', enum: desk.STATUSES },
      },
    },
  },
  {
    name: 'search_knowledge_base',
    description: 'Search help-centre articles. Pass ticketId instead of query to get articles suggested for that ticket.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, ticketId: { type: 'string' } },
    },
  },
  {
    name: 'desk_stats',
    description: 'Queue health: counts by status/priority/channel, SLA breached and at-risk, median first response and resolution, CSAT, agent load.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function callTool(name, args = {}) {
  const now = Date.now();
  switch (name) {
    case 'list_tickets':
      return desk.searchTickets(state, args, now)
        .map((t) => ({ ...t, sla: desk.slaStatus(state, t, now) }));
    case 'create_ticket': {
      const ticket = desk.createTicket(state, args, now);
      save(file, state);
      return ticket;
    }
    case 'reply_ticket': {
      const message = desk.reply(state, args.ticketId, {
        body: args.body, author: args.author || 'agent', role: args.role || 'agent',
      }, now);
      let ticket = desk.findTicket(state, args.ticketId);
      if (args.status) ticket = desk.setStatus(state, args.ticketId, args.status, now);
      save(file, state);
      return { message, ticket };
    }
    case 'search_knowledge_base': {
      const hits = args.ticketId
        ? desk.suggestForTicket(state, args.ticketId, 5)
        : desk.searchKb(state, args.query || '', 5);
      return hits.map((h) => ({ ...h.article, score: h.score }));
    }
    case 'desk_stats':
      return desk.analytics(state, now);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function handle(message) {
  const { id, method, params } = message;
  if (id == null) return null; // notification
  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'hd-6', version: '1.0.0' },
        },
      };
    }
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'tools/call') {
      const value = callTool(params.name, params.arguments || {});
      return {
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (err) {
    return {
      jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true },
    };
  }
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const response = handle(message);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
}

module.exports = { TOOLS, handle, callTool };
