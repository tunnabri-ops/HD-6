#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const desk = require('./desk');
const { dataPath, load, save } = require('./store');
const { createServer } = require('./server');

const USAGE = `HD-6 - a small self-hosted support desk (zero dependencies)

Usage: hd6 <command> [options]        Data file: --data <path> or HD6_DATA

  serve [--port 4173] [--demo]        Web studio + REST API
  init [--demo]                       Create the data file (optionally seeded)
  agent add --name N --email E [--team T] [--capacity N]
  agent list
  ticket add --subject S --body B --name N --email E [--priority P] [--channel C] [--tags a,b]
  ticket list [--status S] [--priority P] [--q text] [--active] [--unassigned]
  ticket show <id>
  ticket reply <id> --body B [--author A] [--note]
  ticket status <id> <open|pending|on-hold|solved|closed>
  ticket assign <id> [agentId]        No agentId = least-loaded auto-assign
  ticket macro <id> <macroId> [--author A]
  ticket snooze <id> --hours N
  ticket csat <id> <1-5>
  macro add --name N --body B [--tags a,b] [--status S] [--priority P]
  macro list
  kb add --title T --body B [--tags a,b]
  kb search <words...>                Ranked knowledge-base search
  kb suggest <ticketId>               Articles that may answer a ticket
  stats                               Counts, SLA, medians, CSAT, agent load
  export [--out tickets.csv]          CSV export (stdout without --out)
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else positional.push(arg);
  }
  return { positional, flags };
}

function printTicket(state, ticket, now = Date.now()) {
  const sla = desk.slaStatus(state, ticket, now);
  const flags = [
    sla.first.breached || sla.resolution.breached ? 'SLA BREACHED' : null,
    sla.first.atRisk || sla.resolution.atRisk ? 'SLA at risk' : null,
    ticket.snoozedUntil && ticket.snoozedUntil > now ? 'snoozed' : null,
  ].filter(Boolean).join(' ');
  console.log(
    `${ticket.id}  [${ticket.status}/${ticket.priority}]  ${ticket.subject}` +
    `  (${ticket.requester.name}, ${ticket.channel}, assignee ${ticket.assigneeId || '-'})` +
    (flags ? `  ${flags}` : ''),
  );
}

function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const [command, sub, ...rest] = positional;
  const file = dataPath(flags.data);

  if (!command || command === 'help' || flags.help) {
    console.log(USAGE);
    return;
  }
  if (command === 'serve') {
    const port = Number(flags.port || 4173);
    const server = createServer({ file, demo: Boolean(flags.demo) });
    server.listen(port, () => {
      console.log(`HD-6 listening on http://localhost:${port}  (data: ${file})`);
      if (!process.env.HD6_TOKEN) {
        console.log('No HD6_TOKEN set: keep this port on a trusted network.');
      }
    });
    return;
  }

  const state = load(file, { demo: Boolean(flags.demo) });
  const now = Date.now();
  const done = (value) => { save(file, state); return value; };

  if (command === 'init') {
    save(file, state);
    console.log(`Data file ready: ${file} (${state.tickets.length} tickets, ${state.agents.length} agents)`);
  } else if (command === 'agent' && sub === 'add') {
    const agent = done(desk.addAgent(state, {
      name: flags.name, email: flags.email, team: flags.team,
      capacity: flags.capacity ? Number(flags.capacity) : undefined,
    }));
    console.log(`${agent.id}  ${agent.name} <${agent.email}>  team ${agent.team}, capacity ${agent.capacity}`);
  } else if (command === 'agent' && sub === 'list') {
    for (const a of state.agents) {
      console.log(`${a.id}  ${a.name} <${a.email}>  ${a.team}  ${a.online ? 'online' : 'offline'}  open ${desk.openCount(state, a.id)}/${a.capacity}`);
    }
  } else if (command === 'ticket' && sub === 'add') {
    const ticket = done(desk.createTicket(state, {
      subject: flags.subject, body: flags.body, requesterName: flags.name,
      requesterEmail: flags.email, priority: flags.priority, channel: flags.channel,
      tags: flags.tags ? String(flags.tags).split(',') : undefined,
    }, now));
    printTicket(state, ticket, now);
  } else if (command === 'ticket' && sub === 'list') {
    const tickets = desk.searchTickets(state, {
      status: flags.status, priority: flags.priority, q: flags.q,
      active: flags.active ? true : undefined,
      unassigned: flags.unassigned ? true : undefined,
    }, now);
    if (!tickets.length) console.log('No tickets match.');
    tickets.forEach((t) => printTicket(state, t, now));
  } else if (command === 'ticket' && sub === 'show') {
    const ticket = desk.findTicket(state, rest[0]);
    printTicket(state, ticket, now);
    console.log(`Tags: ${ticket.tags.join(', ') || '-'}   Created: ${new Date(ticket.createdAt).toISOString()}`);
    for (const m of ticket.messages) {
      console.log(`\n[${m.role}] ${m.author} - ${new Date(m.at).toISOString()}\n${m.body}`);
    }
    const suggestions = desk.suggestForTicket(state, ticket.id);
    if (suggestions.length) {
      console.log('\nSuggested articles:');
      suggestions.forEach((h) => console.log(`  ${h.article.id}  ${h.article.title}  (score ${h.score})`));
    }
  } else if (command === 'ticket' && sub === 'reply') {
    const message = done(desk.reply(state, rest[0], {
      body: flags.body, author: flags.author, role: flags.note ? 'note' : 'agent',
    }, now));
    console.log(`Reply ${message.id} added to ${rest[0]}.`);
  } else if (command === 'ticket' && sub === 'status') {
    printTicket(state, done(desk.setStatus(state, rest[0], rest[1], now)), now);
  } else if (command === 'ticket' && sub === 'assign') {
    printTicket(state, done(desk.assign(state, rest[0], rest[1] || null, now)), now);
  } else if (command === 'ticket' && sub === 'macro') {
    printTicket(state, done(desk.applyMacro(state, rest[0], rest[1], flags.author, now)), now);
  } else if (command === 'ticket' && sub === 'snooze') {
    const hours = Number(flags.hours || 24);
    printTicket(state, done(desk.snooze(state, rest[0], now + hours * 3600000, now)), now);
  } else if (command === 'ticket' && sub === 'csat') {
    printTicket(state, done(desk.rateCsat(state, rest[0], Number(rest[1]), now)), now);
  } else if (command === 'macro' && sub === 'add') {
    const macro = done(desk.addMacro(state, {
      name: flags.name, body: flags.body, status: flags.status, priority: flags.priority,
      tags: flags.tags ? String(flags.tags).split(',') : undefined,
    }));
    console.log(`${macro.id}  ${macro.name}`);
  } else if (command === 'macro' && sub === 'list') {
    for (const m of state.macros) console.log(`${m.id}  ${m.name}${m.status ? `  -> ${m.status}` : ''}`);
  } else if (command === 'kb' && sub === 'add') {
    const article = done(desk.addArticle(state, {
      title: flags.title, body: flags.body,
      tags: flags.tags ? String(flags.tags).split(',') : undefined,
    }, now));
    console.log(`${article.id}  ${article.title}`);
  } else if (command === 'kb' && sub === 'search') {
    const hits = desk.searchKb(state, rest.join(' '), 10);
    if (!hits.length) console.log('No articles match.');
    hits.forEach((h) => console.log(`${h.article.id}  ${h.article.title}  (score ${h.score})`));
  } else if (command === 'kb' && sub === 'suggest') {
    const hits = desk.suggestForTicket(state, rest[0]);
    if (!hits.length) console.log('No suggested articles.');
    hits.forEach((h) => console.log(`${h.article.id}  ${h.article.title}  (score ${h.score})`));
  } else if (command === 'stats') {
    console.log(JSON.stringify(desk.analytics(state, now), null, 2));
  } else if (command === 'export') {
    const csv = desk.exportCsv(state);
    if (flags.out) { fs.writeFileSync(String(flags.out), csv); console.log(`Wrote ${flags.out}`); }
    else process.stdout.write(csv);
  } else {
    console.error(`Unknown command: ${positional.join(' ')}\n`);
    console.log(USAGE);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs };
