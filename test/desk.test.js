'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const desk = require('../src/desk');
const { createServer } = require('../src/server');

const T0 = Date.parse('2026-12-14T09:00:00Z');
const MIN = 60000;
const customer = { requesterName: 'Priya Nair', requesterEmail: 'priya@example.com' };

function withAgents() {
  const state = desk.createState();
  desk.addAgent(state, { name: 'Maya Chen', email: 'maya@example.com', capacity: 2 });
  desk.addAgent(state, { name: 'Jonas Berg', email: 'jonas@example.com', team: 'billing', capacity: 2 });
  return state;
}

test('creating a ticket auto-assigns the least loaded agent', () => {
  const state = withAgents();
  const a = desk.createTicket(state, { subject: 'One', body: 'help', ...customer }, T0);
  const b = desk.createTicket(state, { subject: 'Two', body: 'help', ...customer }, T0);
  const c = desk.createTicket(state, { subject: 'Three', body: 'help', ...customer }, T0);
  assert.equal(a.assigneeId, 'A-1');
  assert.equal(b.assigneeId, 'A-2');
  assert.equal(c.assigneeId, 'A-1');
});

test('auto-assign respects capacity and offline agents', () => {
  const state = desk.createState();
  desk.addAgent(state, { name: 'Solo', email: 'solo@example.com', capacity: 1 });
  desk.addAgent(state, { name: 'Away', email: 'away@example.com', online: false });
  desk.createTicket(state, { subject: 'One', body: 'x', ...customer }, T0);
  const second = desk.createTicket(state, { subject: 'Two', body: 'x', ...customer }, T0);
  assert.equal(second.assigneeId, null);
  assert.throws(() => desk.assign(state, second.id, null, T0), /no online agent/);
});

test('ticket input is validated', () => {
  const state = desk.createState();
  assert.throws(() => desk.createTicket(state, { subject: '', body: 'x', ...customer }, T0), /subject/);
  assert.throws(
    () => desk.createTicket(state, { subject: 'S', body: 'x', requesterName: 'A', requesterEmail: 'nope' }, T0),
    /valid email/,
  );
  assert.throws(
    () => desk.createTicket(state, { subject: 'S', body: 'x', priority: 'whenever', ...customer }, T0),
    /priority/,
  );
  assert.throws(() => desk.addAgent(state, { name: 'A', email: 'bad' }), /valid email/);
});

test('duplicate agent emails are rejected', () => {
  const state = withAgents();
  assert.throws(
    () => desk.addAgent(state, { name: 'Maya 2', email: 'MAYA@example.com' }),
    /already exists/,
  );
});

test('automation rules tag, prioritise and route on creation', () => {
  const state = withAgents();
  state.rules.push({
    name: 'Billing',
    when: { field: 'subject', op: 'contains', value: 'invoice' },
    then: { tag: 'billing', priority: 'high', assignTo: 'A-2' },
  });
  const ticket = desk.createTicket(state, { subject: 'Invoice question', body: 'x', ...customer }, T0);
  assert.deepEqual(ticket.tags, ['billing']);
  assert.equal(ticket.priority, 'high');
  assert.equal(ticket.assigneeId, 'A-2');
  assert.ok(ticket.history.some((h) => h.event === 'automation'));
});

test('first agent reply stamps first response; notes do not', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  desk.reply(state, ticket.id, { role: 'note', author: 'Maya', body: 'checking' }, T0 + 5 * MIN);
  assert.equal(ticket.firstResponseAt, null);
  desk.reply(state, ticket.id, { author: 'Maya', body: 'on it' }, T0 + 10 * MIN);
  assert.equal(ticket.firstResponseAt, T0 + 10 * MIN);
});

test('status transitions are enforced and closed is final', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  desk.setStatus(state, ticket.id, 'solved', T0 + MIN);
  assert.equal(ticket.solvedAt, T0 + MIN);
  desk.setStatus(state, ticket.id, 'closed', T0 + 2 * MIN);
  assert.throws(() => desk.setStatus(state, ticket.id, 'open', T0), /cannot move/);
  assert.throws(() => desk.reply(state, ticket.id, { body: 'hi' }, T0), /closed/);
});

test('a customer reply reopens a solved ticket', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  desk.setStatus(state, ticket.id, 'solved', T0 + MIN);
  desk.reply(state, ticket.id, { role: 'customer', body: 'still broken' }, T0 + 2 * MIN);
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.solvedAt, null);
});

test('SLA clock pauses while pending', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', priority: 'urgent', ...customer }, T0);
  desk.setStatus(state, ticket.id, 'pending', T0 + 10 * MIN);
  // 2 hours later only 10 SLA minutes have passed: not breached (target 15).
  let sla = desk.slaStatus(state, ticket, T0 + 130 * MIN);
  assert.equal(sla.elapsedMinutes, 10);
  assert.equal(sla.first.breached, false);
  desk.setStatus(state, ticket.id, 'open', T0 + 130 * MIN);
  sla = desk.slaStatus(state, ticket, T0 + 140 * MIN);
  assert.equal(sla.elapsedMinutes, 20);
  assert.equal(sla.first.breached, true);
});

test('SLA at-risk fires inside the last 20 percent', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', priority: 'urgent', ...customer }, T0);
  const sla = desk.slaStatus(state, ticket, T0 + 13 * MIN);
  assert.equal(sla.first.atRisk, true);
  assert.equal(sla.first.breached, false);
});

test('macros insert a templated reply and apply their actions', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'Login', body: 'x', ...customer }, T0);
  const macro = desk.addMacro(state, {
    name: 'Reset', body: 'Hi {{requester}}, reset link sent for {{ticket}}.',
    tags: ['account'], status: 'pending',
  });
  desk.applyMacro(state, ticket.id, macro.id, 'Maya', T0 + MIN);
  assert.equal(ticket.status, 'pending');
  assert.deepEqual(ticket.tags, ['account']);
  assert.match(ticket.messages.at(-1).body, /Hi Priya Nair, reset link sent for T-1\./);
  assert.equal(ticket.firstResponseAt, T0 + MIN);
});

test('knowledge base search ranks title matches first', () => {
  const state = desk.createState();
  desk.addArticle(state, { title: 'Reset your password', body: 'Steps for a new password.' }, T0);
  desk.addArticle(state, { title: 'Billing overview', body: 'Your password is not needed for invoices.' }, T0);
  const hits = desk.searchKb(state, 'password reset');
  assert.equal(hits[0].article.title, 'Reset your password');
  assert.ok(hits[0].score > hits[1].score);
});

test('suggestions match the ticket text', () => {
  const state = desk.seedDemo(desk.createState(), T0);
  const hits = desk.suggestForTicket(state, 'T-1');
  assert.equal(hits[0].article.title, 'Reset your password');
});

test('search filters combine', () => {
  const state = desk.seedDemo(desk.createState(), T0);
  assert.equal(desk.searchTickets(state, { tag: 'billing' }, T0).length, 1);
  assert.equal(desk.searchTickets(state, { priority: 'urgent' }, T0).length, 1);
  assert.equal(desk.searchTickets(state, { q: 'priya' }, T0).length, 1);
  assert.equal(desk.searchTickets(state, { active: true }, T0).length, 3);
  assert.equal(desk.searchTickets(state, { status: 'closed' }, T0).length, 0);
});

test('snooze requires an active ticket and a future time', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  desk.snooze(state, ticket.id, T0 + 3600000, T0);
  assert.equal(desk.searchTickets(state, { snoozed: true }, T0).length, 1);
  assert.throws(() => desk.snooze(state, ticket.id, T0 - 1, T0), /future/);
});

test('CSAT only on solved tickets, 1-5', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  assert.throws(() => desk.rateCsat(state, ticket.id, 5, T0), /solved/);
  desk.setStatus(state, ticket.id, 'solved', T0 + MIN);
  assert.throws(() => desk.rateCsat(state, ticket.id, 9, T0), /1-5/);
  desk.rateCsat(state, ticket.id, 4, T0 + 2 * MIN);
  assert.equal(desk.analytics(state, T0).csatAverage, 4);
});

test('analytics reports medians, rates and agent load', () => {
  const state = withAgents();
  const a = desk.createTicket(state, { subject: 'A', body: 'x', ...customer }, T0);
  const b = desk.createTicket(state, { subject: 'B', body: 'x', ...customer }, T0);
  desk.reply(state, a.id, { author: 'Maya', body: 'hi' }, T0 + 10 * MIN);
  desk.reply(state, b.id, { author: 'Jonas', body: 'hi' }, T0 + 30 * MIN);
  desk.setStatus(state, a.id, 'solved', T0 + 60 * MIN);
  const stats = desk.analytics(state, T0 + 60 * MIN);
  assert.equal(stats.total, 2);
  assert.equal(stats.medianFirstResponseMinutes, 20);
  assert.equal(stats.medianResolutionMinutes, 60);
  assert.equal(stats.resolutionRate, 0.5);
  assert.equal(stats.agents.find((x) => x.id === 'A-2').open, 1);
});

test('CSV export escapes commas and quotes', () => {
  const state = desk.createState();
  desk.createTicket(state, { subject: 'Hello, "world"', body: 'x', autoAssign: false, ...customer }, T0);
  const csv = desk.exportCsv(state);
  assert.match(csv, /"Hello, ""world"""/);
  assert.equal(csv.trim().split('\n').length, 2);
});

test('demo seed is valid and exercises rules', () => {
  const state = desk.seedDemo(desk.createState(), T0);
  assert.deepEqual(desk.validateState(state), []);
  assert.equal(state.tickets.length, 3);
  assert.equal(state.tickets[1].assigneeId, 'A-2'); // invoice -> billing
  assert.equal(state.tickets[2].priority, 'urgent'); // outage rule
  assert.ok(state.tickets[2].firstResponseAt != null);
});

test('validateState catches broken references', () => {
  const state = withAgents();
  const ticket = desk.createTicket(state, { subject: 'S', body: 'x', ...customer }, T0);
  ticket.assigneeId = 'A-99';
  assert.match(desk.validateState(state).join(' '), /does not exist/);
});

test('HTTP API serves the studio and the ticket flow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd6-'));
  const server = createServer({ file: path.join(dir, 'data.json'), demo: true });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /HD-6 Support Desk/);

    const created = await fetch(base + '/api/tickets', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'Cannot export', body: 'Export button spins', ...customer }),
    });
    assert.equal(created.status, 201);
    const ticket = await created.json();
    assert.ok(ticket.assigneeId);

    const reply = await fetch(`${base}/api/tickets/${ticket.id}/reply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: 'Maya Chen', body: 'Looking into it.' }),
    });
    assert.equal(reply.status, 200);

    const bad = await fetch(base + '/api/tickets', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'x' }),
    });
    assert.equal(bad.status, 400);

    const stats = await (await fetch(base + '/api/stats')).json();
    assert.equal(stats.total, 4);
    const kb = await (await fetch(base + '/api/kb?q=password')).json();
    assert.equal(kb[0].title, 'Reset your password');
  } finally {
    server.close();
  }
});

test('HTTP API enforces the shared token when configured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd6-'));
  const server = createServer({ file: path.join(dir, 'data.json'), token: 'secret-token' });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/stats')).status, 401);
    const ok = await fetch(base + '/api/stats', { headers: { 'x-hd6-token': 'secret-token' } });
    assert.equal(ok.status, 200);
  } finally {
    server.close();
  }
});
