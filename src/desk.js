'use strict';
/*
 * HD-6 core: a small, self-hosted customer support desk.
 * Pure state transitions over a plain JSON object, so the CLI, the web
 * studio, the MCP server and the tests all share one implementation.
 * No dependencies. Times are milliseconds since the epoch; every mutating
 * function takes `now` so behaviour is deterministic under test.
 */

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STATUSES = ['open', 'pending', 'on-hold', 'solved', 'closed'];
const CHANNELS = ['email', 'chat', 'web', 'phone', 'api'];

// Minutes. `first` = first agent response, `resolution` = solved.
const DEFAULT_SLA = {
  urgent: { first: 15, resolution: 240 },
  high: { first: 60, resolution: 480 },
  normal: { first: 240, resolution: 1440 },
  low: { first: 480, resolution: 4320 },
};

// Which status moves are allowed. Reopening a solved ticket is normal in
// support work; a closed ticket is final and a new one should be opened.
const TRANSITIONS = {
  open: ['pending', 'on-hold', 'solved', 'closed'],
  pending: ['open', 'on-hold', 'solved', 'closed'],
  'on-hold': ['open', 'pending', 'solved', 'closed'],
  solved: ['open', 'closed'],
  closed: [],
};

function createState() {
  return {
    version: 1,
    seq: { ticket: 0, agent: 0, macro: 0, article: 0, message: 0 },
    agents: [],
    tickets: [],
    macros: [],
    articles: [],
    rules: [],
    sla: JSON.parse(JSON.stringify(DEFAULT_SLA)),
  };
}

function fail(message) {
  const err = new Error(message);
  err.code = 'HD6_INVALID';
  throw err;
}

function cleanText(value, field, max = 5000) {
  if (typeof value !== 'string' || !value.trim()) fail(`${field} is required`);
  const text = value.trim();
  if (text.length > max) fail(`${field} is too long (max ${max} characters)`);
  return text;
}

function cleanTags(tags) {
  if (tags == null) return [];
  if (!Array.isArray(tags)) fail('tags must be an array');
  const out = [];
  for (const tag of tags) {
    const t = String(tag).trim().toLowerCase().replace(/\s+/g, '-');
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 20);
}

function isEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function log(ticket, now, event, detail) {
  ticket.history.push({ at: now, event, detail: detail || '' });
  ticket.updatedAt = now;
}

function findTicket(state, id) {
  const ticket = state.tickets.find((t) => t.id === id);
  if (!ticket) fail(`ticket not found: ${id}`);
  return ticket;
}

function findAgent(state, id) {
  const agent = state.agents.find((a) => a.id === id);
  if (!agent) fail(`agent not found: ${id}`);
  return agent;
}

function addAgent(state, input = {}) {
  const name = cleanText(input.name, 'agent name', 120);
  const email = cleanText(input.email, 'agent email', 200).toLowerCase();
  if (!isEmail(email)) fail('agent email is not a valid email address');
  if (state.agents.some((a) => a.email === email)) fail(`agent already exists: ${email}`);
  const capacity = input.capacity == null ? 10 : Number(input.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 500) {
    fail('capacity must be an integer between 1 and 500');
  }
  const agent = {
    id: `A-${++state.seq.agent}`,
    name,
    email,
    team: typeof input.team === 'string' && input.team.trim() ? input.team.trim() : 'support',
    online: input.online !== false,
    capacity,
  };
  state.agents.push(agent);
  return agent;
}

function openCount(state, agentId) {
  return state.tickets.filter(
    (t) => t.assigneeId === agentId && t.status !== 'solved' && t.status !== 'closed',
  ).length;
}

/*
 * Least-loaded assignment: among online agents under capacity, pick the one
 * with the fewest open tickets; ties break by agent order so the result is
 * stable and testable. Returns the agent or null when nobody can take it.
 */
function pickAgent(state, team) {
  const eligible = state.agents.filter(
    (a) => a.online && openCount(state, a.id) < a.capacity && (!team || a.team === team),
  );
  if (!eligible.length) return null;
  eligible.sort((a, b) => openCount(state, a.id) - openCount(state, b.id));
  return eligible[0];
}

function assign(state, ticketId, agentId, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  if (ticket.status === 'closed') fail('a closed ticket cannot be assigned');
  const agent = agentId ? findAgent(state, agentId) : pickAgent(state);
  if (!agent) fail('no online agent under capacity is available');
  ticket.assigneeId = agent.id;
  log(ticket, now, 'assigned', agent.id);
  return ticket;
}

function ruleMatches(rule, ticket) {
  const when = rule && rule.when;
  if (!when || !['subject', 'body', 'channel', 'priority'].includes(when.field)) return false;
  const hay = String(ticket[when.field] || '').toLowerCase();
  const needle = String(when.value || '').toLowerCase();
  if (!needle) return false;
  return when.op === 'equals' ? hay === needle : hay.includes(needle);
}

/* Automations run once, at creation, in rule order. */
function applyRules(state, ticket, now) {
  const applied = [];
  for (const rule of state.rules) {
    if (!ruleMatches(rule, ticket)) continue;
    const then = rule.then || {};
    if (then.tag) ticket.tags = cleanTags([...ticket.tags, then.tag]);
    if (PRIORITIES.includes(then.priority)) ticket.priority = then.priority;
    if (then.assignTo && state.agents.some((a) => a.id === then.assignTo)) {
      ticket.assigneeId = then.assignTo;
    }
    if (STATUSES.includes(then.status) && then.status !== 'closed') {
      ticket.status = then.status;
      if (then.status === 'pending' || then.status === 'on-hold') ticket.pausedSince = now;
    }
    applied.push(rule.name || 'unnamed rule');
    log(ticket, now, 'automation', rule.name || 'unnamed rule');
  }
  return applied;
}

function createTicket(state, input = {}, now = Date.now()) {
  const subject = cleanText(input.subject, 'subject', 200);
  const body = cleanText(input.body, 'body');
  const requesterName = cleanText(input.requesterName || input.name, 'requester name', 120);
  const requesterEmail = cleanText(input.requesterEmail || input.email, 'requester email', 200).toLowerCase();
  if (!isEmail(requesterEmail)) fail('requester email is not a valid email address');
  const priority = input.priority == null ? 'normal' : input.priority;
  if (!PRIORITIES.includes(priority)) fail(`priority must be one of: ${PRIORITIES.join(', ')}`);
  const channel = input.channel == null ? 'web' : input.channel;
  if (!CHANNELS.includes(channel)) fail(`channel must be one of: ${CHANNELS.join(', ')}`);

  const ticket = {
    id: `T-${++state.seq.ticket}`,
    subject,
    body,
    requester: { name: requesterName, email: requesterEmail },
    channel,
    priority,
    status: 'open',
    assigneeId: null,
    tags: cleanTags(input.tags),
    messages: [
      { id: `M-${++state.seq.message}`, role: 'customer', author: requesterName, body, at: now },
    ],
    createdAt: now,
    updatedAt: now,
    firstResponseAt: null,
    solvedAt: null,
    csat: null,
    snoozedUntil: null,
    pausedSince: null,
    pausedMs: 0,
    history: [{ at: now, event: 'created', detail: channel }],
  };
  state.tickets.push(ticket);
  applyRules(state, ticket, now);
  if (!ticket.assigneeId && input.autoAssign !== false) {
    const agent = pickAgent(state, input.team);
    if (agent) {
      ticket.assigneeId = agent.id;
      log(ticket, now, 'assigned', `${agent.id} (auto)`);
    }
  }
  return ticket;
}

/*
 * role: 'agent' (visible to the customer, counts as a response),
 * 'note' (internal, never counts), 'customer' (a follow-up; reopens a
 * solved ticket, which is how real desks behave).
 */
function reply(state, ticketId, input = {}, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  if (ticket.status === 'closed') fail('a closed ticket cannot receive replies');
  const role = input.role == null ? 'agent' : input.role;
  if (!['agent', 'note', 'customer'].includes(role)) fail('role must be agent, note or customer');
  const body = cleanText(input.body, 'reply body');
  const author = cleanText(
    input.author || (role === 'customer' ? ticket.requester.name : 'agent'),
    'author',
    120,
  );
  const message = { id: `M-${++state.seq.message}`, role, author, body, at: now };
  ticket.messages.push(message);
  if (role === 'agent' && ticket.firstResponseAt == null) ticket.firstResponseAt = now;
  if (role === 'customer' && ticket.status === 'solved') {
    ticket.status = 'open';
    ticket.solvedAt = null;
    log(ticket, now, 'reopened', 'customer replied');
  }
  log(ticket, now, role === 'note' ? 'note' : 'reply', author);
  return message;
}

function setStatus(state, ticketId, status, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  if (!STATUSES.includes(status)) fail(`status must be one of: ${STATUSES.join(', ')}`);
  if (status === ticket.status) return ticket;
  if (!TRANSITIONS[ticket.status].includes(status)) {
    fail(`cannot move a ${ticket.status} ticket to ${status}`);
  }
  const wasPaused = ticket.status === 'pending' || ticket.status === 'on-hold';
  const willPause = status === 'pending' || status === 'on-hold';
  if (wasPaused && ticket.pausedSince != null) {
    ticket.pausedMs += Math.max(0, now - ticket.pausedSince);
    ticket.pausedSince = null;
  }
  if (willPause) ticket.pausedSince = now;
  ticket.status = status;
  if (status === 'solved') ticket.solvedAt = now;
  if (status === 'open') ticket.solvedAt = null;
  log(ticket, now, 'status', status);
  return ticket;
}

function snooze(state, ticketId, until, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  if (ticket.status === 'closed' || ticket.status === 'solved') {
    fail('only an active ticket can be snoozed');
  }
  if (!Number.isFinite(until) || until <= now) fail('snooze time must be in the future');
  ticket.snoozedUntil = until;
  log(ticket, now, 'snoozed', new Date(until).toISOString());
  return ticket;
}

function rateCsat(state, ticketId, score, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  if (ticket.status !== 'solved' && ticket.status !== 'closed') {
    fail('only a solved ticket can be rated');
  }
  if (!Number.isInteger(score) || score < 1 || score > 5) fail('csat score must be 1-5');
  ticket.csat = score;
  log(ticket, now, 'csat', String(score));
  return ticket;
}

function addMacro(state, input = {}) {
  const macro = {
    id: `MC-${++state.seq.macro}`,
    name: cleanText(input.name, 'macro name', 120),
    body: cleanText(input.body, 'macro body'),
    tags: cleanTags(input.tags),
    priority: PRIORITIES.includes(input.priority) ? input.priority : null,
    status: STATUSES.includes(input.status) && input.status !== 'closed' ? input.status : null,
  };
  state.macros.push(macro);
  return macro;
}

/* A macro is a saved reply plus the ticket changes that go with it. */
function applyMacro(state, ticketId, macroId, author, now = Date.now()) {
  const ticket = findTicket(state, ticketId);
  const macro = state.macros.find((m) => m.id === macroId);
  if (!macro) fail(`macro not found: ${macroId}`);
  const body = macro.body
    .replaceAll('{{requester}}', ticket.requester.name)
    .replaceAll('{{subject}}', ticket.subject)
    .replaceAll('{{ticket}}', ticket.id);
  reply(state, ticketId, { role: 'agent', author: author || 'agent', body }, now);
  if (macro.tags.length) ticket.tags = cleanTags([...ticket.tags, ...macro.tags]);
  if (macro.priority) ticket.priority = macro.priority;
  log(ticket, now, 'macro', macro.name);
  if (macro.status && macro.status !== ticket.status) setStatus(state, ticketId, macro.status, now);
  return ticket;
}

function addArticle(state, input = {}, now = Date.now()) {
  const article = {
    id: `KB-${++state.seq.article}`,
    title: cleanText(input.title, 'article title', 200),
    body: cleanText(input.body, 'article body', 20000),
    tags: cleanTags(input.tags),
    updatedAt: now,
  };
  state.articles.push(article);
  return article;
}

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);
}

/* Small transparent ranking: title hits weigh most, then tags, then body. */
function searchKb(state, query, limit = 5) {
  const terms = [...new Set(tokens(query))];
  if (!terms.length) return [];
  const scored = [];
  for (const article of state.articles) {
    const title = tokens(article.title);
    const body = tokens(article.body);
    let score = 0;
    for (const term of terms) {
      score += title.filter((t) => t === term).length * 5;
      score += article.tags.includes(term) ? 4 : 0;
      score += Math.min(3, body.filter((t) => t === term).length);
    }
    if (score > 0) scored.push({ article, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

function suggestForTicket(state, ticketId, limit = 3) {
  const ticket = findTicket(state, ticketId);
  return searchKb(state, `${ticket.subject} ${ticket.body}`, limit);
}

/* SLA clock excludes time spent pending / on-hold (waiting on someone else). */
function elapsedMinutes(ticket, now) {
  let paused = ticket.pausedMs || 0;
  if (ticket.pausedSince != null) paused += Math.max(0, now - ticket.pausedSince);
  return Math.max(0, (now - ticket.createdAt - paused) / 60000);
}

function slaStatus(state, ticket, now = Date.now()) {
  const policy = (state.sla && state.sla[ticket.priority]) || DEFAULT_SLA[ticket.priority];
  const elapsed = elapsedMinutes(ticket, now);
  const first = {
    targetMinutes: policy.first,
    done: ticket.firstResponseAt != null,
    breached:
      ticket.firstResponseAt != null
        ? (ticket.firstResponseAt - ticket.createdAt) / 60000 > policy.first
        : elapsed > policy.first,
    atRisk: ticket.firstResponseAt == null && elapsed >= policy.first * 0.8 && elapsed <= policy.first,
  };
  const resolution = {
    targetMinutes: policy.resolution,
    done: ticket.solvedAt != null,
    breached:
      ticket.solvedAt != null
        ? elapsedMinutes({ ...ticket, pausedSince: null }, ticket.solvedAt) > policy.resolution
        : ticket.status !== 'closed' && elapsed > policy.resolution,
    atRisk:
      ticket.solvedAt == null &&
      ticket.status !== 'closed' &&
      elapsed >= policy.resolution * 0.8 &&
      elapsed <= policy.resolution,
  };
  return { priority: ticket.priority, elapsedMinutes: Math.round(elapsed), first, resolution };
}

function searchTickets(state, filter = {}, now = Date.now()) {
  const q = filter.q ? String(filter.q).toLowerCase() : null;
  return state.tickets
    .filter((t) => {
      if (filter.status && t.status !== filter.status) return false;
      if (filter.priority && t.priority !== filter.priority) return false;
      if (filter.assigneeId && t.assigneeId !== filter.assigneeId) return false;
      if (filter.tag && !t.tags.includes(String(filter.tag).toLowerCase())) return false;
      if (filter.unassigned && t.assigneeId) return false;
      if (filter.active && (t.status === 'solved' || t.status === 'closed')) return false;
      if (filter.snoozed === true && !(t.snoozedUntil && t.snoozedUntil > now)) return false;
      if (q) {
        const hay = `${t.id} ${t.subject} ${t.body} ${t.requester.name} ${t.requester.email} ${t.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function analytics(state, now = Date.now()) {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, 0]));
  const byChannel = Object.fromEntries(CHANNELS.map((c) => [c, 0]));
  let breached = 0;
  let atRisk = 0;
  const firstResponses = [];
  const resolutions = [];
  const csat = [];
  for (const ticket of state.tickets) {
    byStatus[ticket.status] += 1;
    byPriority[ticket.priority] += 1;
    byChannel[ticket.channel] += 1;
    const sla = slaStatus(state, ticket, now);
    if (sla.first.breached || sla.resolution.breached) breached += 1;
    else if (sla.first.atRisk || sla.resolution.atRisk) atRisk += 1;
    if (ticket.firstResponseAt != null) {
      firstResponses.push((ticket.firstResponseAt - ticket.createdAt) / 60000);
    }
    if (ticket.solvedAt != null) {
      resolutions.push(elapsedMinutes({ ...ticket, pausedSince: null }, ticket.solvedAt));
    }
    if (ticket.csat != null) csat.push(ticket.csat);
  }
  const solved = byStatus.solved + byStatus.closed;
  return {
    total: state.tickets.length,
    byStatus,
    byPriority,
    byChannel,
    unassigned: state.tickets.filter((t) => !t.assigneeId && t.status !== 'closed').length,
    slaBreached: breached,
    slaAtRisk: atRisk,
    medianFirstResponseMinutes: median(firstResponses),
    medianResolutionMinutes: median(resolutions),
    resolutionRate: state.tickets.length ? solved / state.tickets.length : 0,
    csatAverage: csat.length ? csat.reduce((a, b) => a + b, 0) / csat.length : null,
    csatCount: csat.length,
    agents: state.agents.map((a) => ({
      id: a.id,
      name: a.name,
      team: a.team,
      online: a.online,
      open: openCount(state, a.id),
      capacity: a.capacity,
    })),
  };
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function exportCsv(state) {
  const rows = [
    ['id', 'subject', 'requester', 'email', 'channel', 'priority', 'status', 'assignee', 'tags', 'created', 'first_response', 'solved', 'csat'],
  ];
  for (const t of state.tickets) {
    rows.push([
      t.id, t.subject, t.requester.name, t.requester.email, t.channel, t.priority, t.status,
      t.assigneeId || '', t.tags.join(';'), new Date(t.createdAt).toISOString(),
      t.firstResponseAt ? new Date(t.firstResponseAt).toISOString() : '',
      t.solvedAt ? new Date(t.solvedAt).toISOString() : '',
      t.csat == null ? '' : t.csat,
    ]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

function validateState(state) {
  const problems = [];
  if (!state || typeof state !== 'object') return ['state is not an object'];
  for (const key of ['agents', 'tickets', 'macros', 'articles', 'rules']) {
    if (!Array.isArray(state[key])) problems.push(`${key} must be an array`);
  }
  if (problems.length) return problems;
  const ids = new Set();
  for (const t of state.tickets) {
    if (ids.has(t.id)) problems.push(`duplicate ticket id ${t.id}`);
    ids.add(t.id);
    if (!STATUSES.includes(t.status)) problems.push(`${t.id}: bad status ${t.status}`);
    if (!PRIORITIES.includes(t.priority)) problems.push(`${t.id}: bad priority ${t.priority}`);
    if (t.assigneeId && !state.agents.some((a) => a.id === t.assigneeId)) {
      problems.push(`${t.id}: assignee ${t.assigneeId} does not exist`);
    }
  }
  return problems;
}

/* A small worked example so a fresh install is not an empty screen. */
function seedDemo(state, now = Date.now()) {
  const hour = 3600000;
  addAgent(state, { name: 'Maya Chen', email: 'maya@example.com', team: 'support', capacity: 8 });
  addAgent(state, { name: 'Jonas Berg', email: 'jonas@example.com', team: 'billing', capacity: 8 });
  state.rules.push(
    { name: 'Billing goes to billing', when: { field: 'subject', op: 'contains', value: 'invoice' }, then: { tag: 'billing', assignTo: 'A-2' } },
    { name: 'Outage is urgent', when: { field: 'body', op: 'contains', value: 'down for everyone' }, then: { tag: 'outage', priority: 'urgent' } },
  );
  addMacro(state, {
    name: 'Password reset steps',
    body: 'Hi {{requester}}, you can reset your password from Settings > Security > Reset password. The link stays valid for 30 minutes. Tell us if it does not arrive.',
    tags: ['account'],
    status: 'pending',
  });
  addMacro(state, {
    name: 'Solved, please confirm',
    body: 'Hi {{requester}}, this should be fixed now. Reply here if anything still looks wrong and the ticket will reopen.',
    status: 'solved',
  });
  addArticle(state, {
    title: 'Reset your password',
    body: 'Open Settings, choose Security, then Reset password. We email a link that works for 30 minutes. Check spam if it does not arrive, then ask support to resend.',
    tags: ['password', 'account', 'login'],
  }, now);
  addArticle(state, {
    title: 'Download an invoice',
    body: 'Invoices live under Settings, Billing, Invoices. Each invoice can be downloaded as a PDF. The billing email on file receives a copy every month.',
    tags: ['invoice', 'billing'],
  }, now);
  addArticle(state, {
    title: 'Export your data',
    body: 'Workspace owners can export all data as JSON or CSV from Settings, Data, Export. Large exports are prepared in the background and emailed when ready.',
    tags: ['export', 'data'],
  }, now);
  createTicket(state, {
    subject: 'Password reset email never arrives',
    body: 'I requested a password reset three times and no email arrived, not even in spam.',
    requesterName: 'Priya Nair', requesterEmail: 'priya@example.com', channel: 'email', priority: 'high',
  }, now - 2 * hour);
  createTicket(state, {
    subject: 'Invoice for March has the wrong company name',
    body: 'Our March invoice shows the old company name. Can you reissue it?',
    requesterName: 'Tom Alvarez', requesterEmail: 'tom@example.com', channel: 'web',
  }, now - 5 * hour);
  const outage = createTicket(state, {
    subject: 'Dashboard blank',
    body: 'The dashboard is down for everyone on our team since this morning.',
    requesterName: 'Sara Lind', requesterEmail: 'sara@example.com', channel: 'chat',
  }, now - 30 * 60000);
  reply(state, outage.id, { author: 'Maya Chen', body: 'Thanks for flagging this, we are looking into it now.' }, now - 20 * 60000);
  return state;
}

module.exports = {
  PRIORITIES, STATUSES, CHANNELS, DEFAULT_SLA, TRANSITIONS,
  createState, addAgent, openCount, pickAgent, assign, applyRules,
  createTicket, reply, setStatus, snooze, rateCsat,
  addMacro, applyMacro, addArticle, searchKb, suggestForTicket,
  elapsedMinutes, slaStatus, searchTickets, analytics, exportCsv,
  validateState, seedDemo, findTicket,
};
