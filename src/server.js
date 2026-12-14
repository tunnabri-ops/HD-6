'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const desk = require('./desk');
const { load, save } = require('./store');

const INDEX = path.join(__dirname, '..', 'public', 'index.html');
const MAX_BODY = 256 * 1024;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/*
 * One process, one JSON file. That is the whole deployment story: run it on
 * a small server or a laptop. Set HD6_TOKEN to require a shared token on
 * every API call (header `x-hd6-token`); without it, treat the port as
 * trusted-network only. There are no user accounts by design.
 */
function createServer({ file, token = process.env.HD6_TOKEN || '', demo = false } = {}) {
  const state = load(file, { demo });
  const persist = () => save(file, state);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    try {
      if (route === '/' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(INDEX));
      }
      if (!route.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
      if (token && req.headers['x-hd6-token'] !== token) {
        return sendJson(res, 401, { error: 'missing or wrong x-hd6-token header' });
      }
      const now = Date.now();
      const ticketMatch = route.match(/^\/api\/tickets\/([^/]+)(?:\/(reply|status|assign|macro|snooze|csat|suggest))?$/);

      if (route === '/api/stats' && req.method === 'GET') {
        return sendJson(res, 200, desk.analytics(state, now));
      }
      if (route === '/api/agents' && req.method === 'GET') return sendJson(res, 200, state.agents);
      if (route === '/api/agents' && req.method === 'POST') {
        const agent = desk.addAgent(state, await readBody(req));
        persist();
        return sendJson(res, 201, agent);
      }
      if (route === '/api/macros' && req.method === 'GET') return sendJson(res, 200, state.macros);
      if (route === '/api/macros' && req.method === 'POST') {
        const macro = desk.addMacro(state, await readBody(req));
        persist();
        return sendJson(res, 201, macro);
      }
      if (route === '/api/kb' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const hits = q ? desk.searchKb(state, q, 10).map((h) => ({ ...h.article, score: h.score })) : state.articles;
        return sendJson(res, 200, hits);
      }
      if (route === '/api/kb' && req.method === 'POST') {
        const article = desk.addArticle(state, await readBody(req), now);
        persist();
        return sendJson(res, 201, article);
      }
      if (route === '/api/export.csv' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        return res.end(desk.exportCsv(state));
      }
      if (route === '/api/tickets' && req.method === 'GET') {
        const filter = Object.fromEntries(url.searchParams);
        if (filter.active != null) filter.active = filter.active === 'true';
        if (filter.unassigned != null) filter.unassigned = filter.unassigned === 'true';
        const tickets = desk.searchTickets(state, filter, now)
          .map((t) => ({ ...t, sla: desk.slaStatus(state, t, now) }));
        return sendJson(res, 200, tickets);
      }
      if (route === '/api/tickets' && req.method === 'POST') {
        const ticket = desk.createTicket(state, await readBody(req), now);
        persist();
        return sendJson(res, 201, ticket);
      }
      if (ticketMatch) {
        const [, id, action] = ticketMatch;
        if (!action && req.method === 'GET') {
          const ticket = desk.findTicket(state, id);
          return sendJson(res, 200, { ...ticket, sla: desk.slaStatus(state, ticket, now) });
        }
        if (action === 'suggest' && req.method === 'GET') {
          return sendJson(res, 200, desk.suggestForTicket(state, id).map((h) => ({ ...h.article, score: h.score })));
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          let result;
          if (action === 'reply') result = desk.reply(state, id, body, now);
          else if (action === 'status') result = desk.setStatus(state, id, body.status, now);
          else if (action === 'assign') result = desk.assign(state, id, body.agentId || null, now);
          else if (action === 'macro') result = desk.applyMacro(state, id, body.macroId, body.author, now);
          else if (action === 'snooze') result = desk.snooze(state, id, Number(body.until), now);
          else if (action === 'csat') result = desk.rateCsat(state, id, Number(body.score), now);
          else return sendJson(res, 404, { error: 'not found' });
          persist();
          return sendJson(res, 200, result);
        }
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.code === 'HD6_INVALID' ? 400 : 500;
      return sendJson(res, status, { error: err.message });
    }
  });
}

module.exports = { createServer };
