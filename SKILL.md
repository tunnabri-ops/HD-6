# HD-6 support desk skill

Use HD-6 when a small team needs a self-hosted support desk without a
database or SaaS account: tickets, replies, internal notes, macros,
automation routing, a knowledge base, SLA flags and CSAT in one
zero-dependency Node.js folder.

## Fastest path

```bash
node src/cli.js serve --demo        # web studio on http://localhost:4173
node src/cli.js ticket list --active
node src/cli.js stats
```

## Working the queue as an agent

Prefer the MCP server (`node src/mcp.js`, data file via `HD6_DATA`):
`list_tickets` to see the queue and SLA state, `search_knowledge_base`
with a `ticketId` to find the likely answer, `reply_ticket` to answer
(role `note` for internal notes), `desk_stats` for queue health.

Before replying, check the ticket's SLA flags and the suggested articles.
Never mark a ticket solved in the same call unless the reply actually
resolves it; use `pending` when waiting on the customer, which also
pauses the SLA clock.

## Rules of the desk

- Statuses move open -> pending/on-hold -> solved -> closed; closed is
  final, and a customer reply reopens a solved ticket.
- New tickets auto-assign to the least-loaded online agent under
  capacity; automation rules (in the data file) can tag, reprioritise
  and route first.
- Macros are saved replies with `{{requester}}`, `{{subject}}` and
  `{{ticket}}` placeholders plus tag/priority/status actions.
- There are no user accounts. Keep the port trusted, or set `HD6_TOKEN`
  for API clients and put real auth in a reverse proxy.
