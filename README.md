# HD-6

A small self-hosted customer support desk in one zero-dependency Node.js
folder: a shared inbox, a knowledge base, macros, automation rules, SLA
tracking and CSAT — without a database server, a build step, or a SaaS bill.

Inspired by [abhinavxd/libredesk](https://github.com/abhinavxd/libredesk),
the open-source helpdesk trending on GitHub. HD-6 is an original, much
smaller take on the same idea: everything a tiny team needs to answer
customers, and nothing it does not.

## Quick start

Requires Node.js 18 or newer. There is nothing to install.

```bash
git clone https://github.com/tunnabri-ops/HD-6.git
cd HD-6
node src/cli.js serve --demo     # web studio at http://localhost:4173
```

`--demo` seeds two agents, three tickets, two macros, three help articles
and two automation rules the first time the data file is created, so the
inbox is not empty. Drop `--demo` to start clean.

## What it does

- **Shared inbox** — tickets with public replies and internal notes,
  statuses (`open`, `pending`, `on-hold`, `solved`, `closed`) with enforced
  transitions, priorities, tags, channels and snoozing. A customer reply
  reopens a solved ticket.
- **Auto-assignment** — new tickets go to the least-loaded online agent
  under their capacity; teams can be routed separately.
- **Automations** — rules that run at creation: match subject, body,
  channel or priority, then tag, reprioritise, route to an agent, or set a
  status. An "invoice" ticket can land with billing, an outage can become
  urgent before a human sees it.
- **Macros** — saved replies with `{{requester}}`, `{{subject}}` and
  `{{ticket}}` placeholders, plus the tag, priority and status changes that
  go with them, applied in one step.
- **Knowledge base** — help articles with ranked search (title and tag
  matches weigh most) and per-ticket suggestions, so the likely answer is
  next to the question.
- **SLA tracking** — first-response and resolution targets per priority.
  The clock pauses while a ticket is pending or on hold, because waiting on
  the customer is not the agent's delay. Breached and at-risk (last 20%)
  tickets are flagged everywhere.
- **CSAT and analytics** — 1–5 ratings on solved tickets, counts by status,
  priority and channel, median first response and resolution, resolution
  rate, SLA health and per-agent load.
- **Four ways in** — a web studio, a REST API, a CLI, and an MCP server so
  an AI agent can work the queue. CSV export for spreadsheets.

All state lives in one JSON file (`hd6-data.json` by default, or
`--data <path>` / `HD6_DATA`), written atomically. Back it up by copying
the file.

## CLI

```bash
node src/cli.js init --demo
node src/cli.js agent add --name "Maya Chen" --email maya@example.com --capacity 8
node src/cli.js ticket add --subject "Cannot log in" --body "Reset link expired" \
  --name "Priya Nair" --email priya@example.com --priority high
node src/cli.js ticket list --active
node src/cli.js ticket show T-1            # conversation + suggested articles
node src/cli.js ticket reply T-1 --author "Maya Chen" --body "New link sent."
node src/cli.js ticket macro T-1 MC-1
node src/cli.js ticket status T-1 solved
node src/cli.js kb search password reset
node src/cli.js stats
node src/cli.js export --out tickets.csv
node src/cli.js serve --port 4173
```

Run `node src/cli.js help` for the full list.

## REST API

| Route | What it does |
|---|---|
| `GET /api/tickets?status=open&q=login&active=true` | Search/filter, each with its SLA state |
| `POST /api/tickets` | Open a ticket (automations + auto-assign run) |
| `GET /api/tickets/:id` | One ticket with SLA state |
| `POST /api/tickets/:id/reply` | `{ body, author, role: "agent" \| "note" \| "customer" }` |
| `POST /api/tickets/:id/status` | `{ status }` |
| `POST /api/tickets/:id/assign` | `{ agentId }`, or `null` for least-loaded |
| `POST /api/tickets/:id/macro` | `{ macroId, author }` |
| `POST /api/tickets/:id/snooze` / `/csat` | `{ until }` (epoch ms) / `{ score }` |
| `GET /api/tickets/:id/suggest` | Knowledge-base articles for this ticket |
| `GET` / `POST /api/agents`, `/api/macros`, `/api/kb` | Manage agents, macros, articles |
| `GET /api/kb?q=password` | Ranked article search |
| `GET /api/stats` | Queue health and analytics |
| `GET /api/export.csv` | All tickets as CSV |

## MCP server

For AI agents that should triage or answer tickets:

```json
{
  "mcpServers": {
    "hd-6": {
      "command": "node",
      "args": ["src/mcp.js"],
      "env": { "HD6_DATA": "/path/to/hd6-data.json" }
    }
  }
}
```

Tools: `list_tickets`, `create_ticket`, `reply_ticket`,
`search_knowledge_base`, `desk_stats`.

## Security and limits, stated plainly

- There are **no user accounts**. Anyone who can reach the port can use the
  desk. Set `HD6_TOKEN` to require a shared token (`x-hd6-token` header) on
  every API call, and put it behind your own reverse proxy with real
  authentication before exposing it to the internet. The web studio does
  not send the token, so use the token with API clients, or keep the studio
  on a trusted network.
- It does not send or receive email, and there is no live-chat widget,
  WhatsApp, or SSO. Channels are labels on tickets; bring tickets in
  through the API, CLI, or the web form.
- One process, one JSON file: right for a small team (hundreds to a few
  thousand tickets), not a clustered helpdesk. Concurrent writers are
  last-write-wins.
- SLA targets are clock minutes, not business hours, and are editable in
  the data file under `sla`.

## Development

```bash
npm test    # 22 tests, Node's built-in runner, no dependencies
```

Layout: `src/desk.js` is the pure core (state transitions, SLA math,
ranking, analytics) shared by `src/cli.js`, `src/server.js` and
`src/mcp.js`; `public/index.html` is the web studio; `examples/` holds a
sample automation-rule set.

## License

MIT. See [LICENSE](LICENSE).
