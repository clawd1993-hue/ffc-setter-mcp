// FFC Setter — READ-ONLY MCP connector (sidecar)
// ------------------------------------------------
// Turns a setter's Claude app into a setter-coach that can SEE the inbox:
//   - names + status of every conversation
//   - the full message thread of a conversation
//   - where the lead sits in the script tree (the "brain")
//   - the whole script tree / flow (brand + playbook)
//
// SAFETY: there is NO write tool in here. The server only ever issues GET
// requests to the dashboard's read endpoints. Nothing it exposes can change
// a conversation, the tree, code, or anything else. It also does NOT modify
// the live setter dashboard — it just reads from it over localhost.
//
// Each setter gets their own URL: https://<host>/mcp/<SETTER_TOKEN>
// The token is validated per request and maps to a setter label (for logging
// and future per-setter scoping).

import express from 'express';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// minimal .env loader (no dep) — first '=' splits key/value, rest kept verbatim
try {
  readFileSync(new URL('./.env', import.meta.url), 'utf8').split('\n').forEach(line => {
    const s = line.trim();
    if (!s || s.startsWith('#')) return;
    const i = s.indexOf('=');
    if (i < 0) return;
    const k = s.slice(0, i).trim();
    if (process.env[k] === undefined) process.env[k] = s.slice(i + 1);
  });
} catch {}
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const PORT = process.env.PORT || 3470;
const DASH_BASE = process.env.DASH_BASE || 'http://localhost:3461';
const DASH_PASS = process.env.DASH_PASS || ''; // set via env (dashboard gate pass) — never hardcode

// Token -> setter label. Set via SETTER_TOKENS env (JSON). Falls back to a
// single dev token so the server still boots for local testing.
let TOKENS = {};
try { TOKENS = JSON.parse(process.env.SETTER_TOKENS || '{}'); } catch { TOKENS = {}; }
if (!Object.keys(TOKENS).length) TOKENS = { 'dev-token': 'Dev' };

// ---- dashboard read helpers (Basic-auth gated, GET only) --------------------
const AUTH = 'Basic ' + Buffer.from('mcp:' + DASH_PASS).toString('base64');
async function dash(pathname) {
  const r = await fetch(DASH_BASE + pathname, { headers: { Authorization: AUTH } });
  if (!r.ok) throw new Error(`dashboard ${pathname} -> ${r.status}`);
  return r.json();
}

// ---- tree helpers -----------------------------------------------------------
async function loadTree() {
  const t = (await dash('/api/sim-tree')).tree || {};
  const nodes = t.nodes || [];
  const edges = t.edges || [];
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const outgoing = {};
  edges.forEach(e => { (outgoing[e.from] = outgoing[e.from] || []).push(e); });
  return { nodes, edges, byId, outgoing };
}
function nodeTitle(tree, id) { const n = tree.byId[id]; return n ? (n.title || n.id) : (id || '(none)'); }
function nextBranches(tree, id) {
  return (tree.outgoing[id] || []).map(e => ({
    label: (e.label || '').trim() || '(continue)',
    to: e.to,
    toTitle: nodeTitle(tree, e.to),
  }));
}

// ---- MCP server (fresh instance per request = stateless) --------------------
function buildServer(setter) {
  const server = new McpServer(
    { name: 'leila-setter-copilot', version: '0.1.0' },
    {
      instructions:
        'You are Leila, the FFC setter copilot. Use these READ-ONLY tools to see the ' +
        'setter inbox: the conversations, each lead\'s name and status, the ' +
        'full message threads, and where each lead sits in the script tree ' +
        '("the brain"). You cannot change anything — only look and advise. ' +
        'When coaching, ground every suggestion in the lead\'s actual messages ' +
        'and their current tree position + the next available branches.',
    }
  );

  server.tool(
    'list_conversations',
    'List every conversation in the setter inbox: lead name, status tags ' +
      '(replied / call booked / closed / won / long-term follow-up), last ' +
      'message preview, and last-updated time. Start here to see the inbox.',
    {},
    async () => {
      const rows = await dash('/api/conversations');
      const list = rows
        .sort((a, b) => (b.updated || 0) - (a.updated || 0))
        .map(c => {
          const flags = [c.closed && 'closed', c.won && 'won', c.callBooked && 'call-booked', c.booked && 'booked', c.ltfu && 'ltfu']
            .filter(Boolean).join(', ');
          const when = c.updated ? new Date(c.updated).toISOString() : '';
          return `• ${c.name} [${c.id}] — ${c.tag || 'new'}${flags ? ' (' + flags + ')' : ''}\n   last: ${String(c.preview || '').replace(/\s+/g, ' ').slice(0, 140)}\n   updated: ${when} · channel: ${c.channel || '-'}`;
        });
      return { content: [{ type: 'text', text: `${rows.length} conversation(s):\n\n${list.join('\n\n')}` }] };
    }
  );

  server.tool(
    'get_conversation',
    'Get the full message thread for one conversation by its id (from ' +
      'list_conversations). Returns the lead\'s name, email, status, the ' +
      'current script-tree position, and every message in order.',
    { id: z.string().describe('conversation id, e.g. mc-1263644840') },
    async ({ id }) => {
      const [c, tree] = await Promise.all([dash('/api/conversation/' + encodeURIComponent(id)), loadTree()]);
      const msgs = (c.messages || []).map(m => {
        const who = m.dir === 'in' ? c.name || 'Lead' : 'Setter';
        const t = m.t ? new Date(m.t).toISOString().slice(11, 16) : '';
        return `[${t}] ${who}: ${String(m.text || '').replace(/\s+/g, ' ')}`;
      }).join('\n');
      const pos = c.nodeId ? `${nodeTitle(tree, c.nodeId)} (${c.nodeId})` : '(not placed yet)';
      const flags = [c.closed && 'closed', c.won && 'won', c.callBooked && 'call-booked', c.booked && 'booked', c.ltfu && 'ltfu'].filter(Boolean).join(', ') || 'active';
      const header =
        `Name: ${c.realName || c.name}\nEmail: ${c.email || '(unknown)'}\n` +
        `Status: ${flags}\nTree position: ${pos}\nChannel: ${c.channel || '-'}`;
      return { content: [{ type: 'text', text: `${header}\n\n--- thread ---\n${msgs || '(no messages)'}` }] };
    }
  );

  server.tool(
    'where_in_tree',
    'For one conversation, show where the lead currently sits in the script ' +
      'tree and which branches / next steps come next. Use this to coach the ' +
      'setter on the right next move.',
    { id: z.string().describe('conversation id') },
    async ({ id }) => {
      const [c, tree] = await Promise.all([dash('/api/conversation/' + encodeURIComponent(id)), loadTree()]);
      if (!c.nodeId) return { content: [{ type: 'text', text: `${c.name}: not placed on the tree yet (conversation likely just started).` }] };
      const branches = nextBranches(tree, c.nodeId);
      const b = branches.length
        ? branches.map(x => `   → "${x.label}" → ${x.toTitle} (${x.to})`).join('\n')
        : '   (end of a branch — no further steps)';
      return { content: [{ type: 'text', text: `${c.name} is at:\n   ${nodeTitle(tree, c.nodeId)} (${c.nodeId})\n\nNext branches:\n${b}` }] };
    }
  );

  server.tool(
    'get_script_tree',
    'Return the whole setter script tree ("the brain"): every step/node and ' +
      'the labelled branches between them. Use this to understand the full ' +
      'brand voice and playbook the setter follows.',
    {},
    async () => {
      const tree = await loadTree();
      const lines = tree.nodes.map(n => {
        const outs = (tree.outgoing[n.id] || []).map(e => `      → "${(e.label || '').trim() || '(continue)'}" → ${e.to}`).join('\n');
        return `[${n.id}] ${n.title || ''}${outs ? '\n' + outs : ''}`;
      });
      return { content: [{ type: 'text', text: `Script tree — ${tree.nodes.length} nodes:\n\n${lines.join('\n')}` }] };
    }
  );

  server.tool(
    'search_conversations',
    'Find conversations whose lead name or last-message preview matches a ' +
      'query. Use when the setter mentions a lead by name.',
    { query: z.string().describe('name or keyword to search for') },
    async ({ query }) => {
      const q = query.toLowerCase();
      const rows = await dash('/api/conversations');
      const hits = rows.filter(c => `${c.name} ${c.preview}`.toLowerCase().includes(q));
      if (!hits.length) return { content: [{ type: 'text', text: `No conversations match "${query}".` }] };
      const list = hits.map(c => `• ${c.name} [${c.id}] — ${c.tag || 'new'}\n   last: ${String(c.preview || '').replace(/\s+/g, ' ').slice(0, 140)}`);
      return { content: [{ type: 'text', text: `${hits.length} match(es):\n\n${list.join('\n\n')}` }] };
    }
  );

  return server;
}

// ---- HTTP (stateless Streamable HTTP, per-setter token in the path) ---------
const app = express();
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, dash: DASH_BASE, setters: Object.keys(TOKENS).length }));

// session id -> live transport (persists across the setter's requests)
const transports = {};

async function handle(req, res) {
  const setter = TOKENS[req.params.token];
  if (!setter) return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'invalid setter token' }, id: null });
  try {
    const sid = req.headers['mcp-session-id'];
    let transport = sid ? transports[sid] : undefined;
    if (!transport) {
      if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
        // Unknown/expired session (e.g. after a redeploy or idle sleep). Per the MCP
        // spec, answer 404 so the client silently re-initializes instead of hard-failing.
        return res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session expired — reinitialize' }, id: (req.body && req.body.id) || null });
      }
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => { transports[id] = transport; },
      });
      transport.onclose = () => { if (transport.sessionId) delete transports[transport.sessionId]; };
      await buildServer(setter).connect(transport);
    }
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: String(e.message || e) }, id: null });
  }
}
app.post('/mcp/:token', handle);
app.get('/mcp/:token', handle);
app.delete('/mcp/:token', handle);

app.listen(PORT, () => {
  console.log(`[ffc-setter-mcp] listening on :${PORT} → dashboard ${DASH_BASE} · ${Object.keys(TOKENS).length} setter token(s)`);
});
