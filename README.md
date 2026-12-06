# FFC Setter — Read-Only MCP Connector (sidecar)

Turns a setter's **Claude app** into a setter-coach that can SEE the inbox —
never edit. A sidecar: it does **not** modify the live setter dashboard, it only
reads from it over localhost.

## What it exposes (all READ-ONLY, no write tool exists)
- `list_conversations` — every convo: name, status, last preview, updated
- `get_conversation` — full thread + lead name/email + current tree position
- `where_in_tree` — where the lead sits in the script tree + next branches
- `get_script_tree` — the whole brain/flow (114 nodes) for brand/playbook context
- `search_conversations` — find a lead by name/keyword

## Architecture
```
Claude app (setter phone)
   └─ https://<tunnel>/mcp/<SETTER_TOKEN>   (Streamable HTTP MCP)
        └─ ffc-setter-mcp  :3470            (this server — GET-only to dash)
             └─ ffc-setter-dashboard :3461  (live inbox, Basic-auth gated)
```

## Run
```bash
node server.js          # reads ./.env
# public URL:
cloudflared tunnel --url http://localhost:3470
```
Connector URL for a setter = `https://<tunnel>/mcp/<their-token>`.

## .env
- `PORT` (3470), `DASH_BASE` (http://localhost:3461), `DASH_PASS` (dashboard gate)
- `SETTER_TOKENS` — JSON `{ "<token>": "<Setter label>" }`. One token per setter.
  Generate: `openssl rand -hex 16`.

## Safety
- Only GET calls to the dashboard. No endpoint here can write/edit/delete.
- Per-setter token in the URL path → revoke by deleting it from `SETTER_TOKENS`.
- Invalid/removed token → 401.

## TODO before rolling to setters
- Stable public URL (named cloudflare tunnel on an FFC domain, not a quick tunnel)
- Daemonize (launchd) so it survives a Mac restart
- Per-setter data scoping (currently a shared inbox view)
