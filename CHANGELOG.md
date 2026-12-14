# Changelog

## 1.0.0 - 2026-12-14

- Shared inbox with tickets, public replies and internal notes.
- Least-loaded auto-assignment with per-agent capacity and teams.
- Automation rules on ticket creation (tag, priority, routing, status).
- Macros: saved replies with `{{requester}}` / `{{subject}}` / `{{ticket}}`
  placeholders plus tag, priority and status actions.
- Knowledge base with ranked search and per-ticket article suggestions.
- SLA targets per priority; the clock pauses while a ticket is pending or
  on hold. Breached and at-risk flags in the CLI, API and web studio.
- CSAT ratings, snoozing, search/filter, CSV export.
- Analytics: counts, median first response and resolution, resolution
  rate, CSAT average, agent load.
- Web studio, REST API, CLI and an MCP stdio server (5 tools).
- Zero dependencies; all state in one JSON file, written atomically.
