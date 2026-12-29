import express from 'express';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ADMIN_KEY = process.env.ADMIN_KEY;
const CURRENCY = process.env.CURRENCY || 'INR';

// ---------- Database ----------
const db = new Database(process.env.DB_PATH || 'quoteflow.db');
db.exec(`CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  project_title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  deliverables TEXT NOT NULL DEFAULT '[]',
  line_items TEXT NOT NULL DEFAULT '[]',
  timeline TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Draft',
  approved_at TEXT
)`);

const parse = (r) => r && { ...r, deliverables: JSON.parse(r.deliverables), line_items: JSON.parse(r.line_items) };
const getOne = (id) => parse(db.prepare('SELECT * FROM proposals WHERE id = ?').get(id));
const getAll = () => db.prepare('SELECT * FROM proposals ORDER BY rowid DESC').all().map(parse);
const total = (p) => p.line_items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
const money = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: CURRENCY }).format(n);
const links = (id) => ({ edit_url: `${BASE_URL}/edit/${id}`, public_url: `${BASE_URL}/p/${id}` });

// ---------- MCP ----------
function buildMcpServer() {
  const server = new McpServer({ name: 'quoteflow', version: '1.0.0' });
  const reply = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });

  server.registerTool('create_proposal', {
    title: 'Create proposal',
    description: `Save a new client proposal and return its Edit URL and Public Client URL. Prices are in ${CURRENCY}.`,
    inputSchema: {
      client_name: z.string().min(1),
      project_title: z.string().min(1),
      summary: z.string(),
      deliverables: z.array(z.string()),
      line_items: z.array(z.object({
        description: z.string().min(1),
        quantity: z.number().positive().default(1),
        unit_price: z.number().nonnegative()
      })).min(1),
      timeline: z.string()
    }
  }, async (a) => {
    const id = randomUUID();
    db.prepare(`INSERT INTO proposals (id, client_name, project_title, summary, deliverables, line_items, timeline)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, a.client_name, a.project_title, a.summary,
      JSON.stringify(a.deliverables), JSON.stringify(a.line_items), a.timeline);
    return reply({ id, status: 'Draft', ...links(id) });
  });

  server.registerTool('list_proposals', {
    title: 'List proposals',
    description: 'List all proposals with status, total and links.',
    inputSchema: {}
  }, async () => reply(getAll().map((p) => ({
    id: p.id, client_name: p.client_name, project_title: p.project_title,
    status: p.status, approved_at: p.approved_at, total: total(p), currency: CURRENCY, ...links(p.id)
  }))));

  return server;
}

// ---------- App ----------
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Protects freelancer pages and MCP when ADMIN_KEY is set
function admin(req, res, next) {
  if (!ADMIN_KEY) return next();
  const [scheme, value = ''] = (req.headers.authorization || '').split(' ');
  const basicPass = scheme === 'Basic' ? Buffer.from(value, 'base64').toString().split(':').slice(1).join(':') : '';
  if (basicPass === ADMIN_KEY || (scheme === 'Bearer' && value === ADMIN_KEY) || req.query.key === ADMIN_KEY) return next();
  res.set('WWW-Authenticate', 'Basic realm="QuoteFlow"').status(401).send('Login required');
}

// Stateless Streamable HTTP: a fresh server and transport per request
app.post('/mcp', admin, async (req, res) => {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
app.all('/mcp', (req, res) => res.status(405).set('Allow', 'POST').end());
app.get('/health', (req, res) => res.send('ok'));

// ---------- Views ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const layout = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<script src="https://cdn.tailwindcss.com/3.4.17"></script>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;600&family=Newsreader:opsz,wght@6..72,500&display=swap" rel="stylesheet">
<style>body{font-family:'Instrument Sans',sans-serif}h1,h2{font-family:Newsreader,serif}</style></head>
<body class="bg-slate-100 text-slate-900 min-h-screen"><main class="max-w-3xl mx-auto p-4 sm:py-10">${body}</main></body></html>`;
const badge = (s) => `<span class="rounded-full px-3 py-1 text-sm font-semibold ${s === 'Approved' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">${esc(s)}</span>`;
const field = 'w-full rounded-md border border-slate-300 p-2 bg-white focus:outline-none focus:ring-2 focus:ring-teal-600';
const button = 'rounded-md bg-teal-800 px-5 py-3 font-semibold text-white hover:bg-teal-900';
const when = (iso) => new Date(iso).toLocaleString('en-IN', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST';
const notFound = (res) => res.status(404).send(layout('Not found', '<p>Proposal not found.</p>'));

app.get('/', admin, (req, res) => {
  const rows = getAll().map((p) => `<li class="flex flex-wrap items-center justify-between gap-3 p-4">
    <div><p class="font-semibold">${esc(p.project_title)}</p><p class="text-slate-600">${esc(p.client_name)}, ${money(total(p))}</p></div>
    <div class="flex items-center gap-4">${badge(p.status)}<a class="text-teal-800 underline" href="/edit/${p.id}">Edit</a><a class="text-teal-800 underline" href="/p/${p.id}">View</a></div></li>`).join('');
  res.send(layout('QuoteFlow', `<h1 class="text-4xl mb-6">Proposals</h1>
    <ul class="bg-white rounded-lg divide-y">${rows || '<li class="p-6">No proposals yet. Create one with the create_proposal MCP tool.</li>'}</ul>`));
});

app.get('/edit/:id', admin, (req, res) => {
  const p = getOne(req.params.id);
  if (!p) return notFound(res);
  const locked = p.status === 'Approved';
  const item = (i = {}) => `<div class="item grid grid-cols-[1fr_5rem_8rem] gap-2">
    <input class="${field}" name="item_desc" placeholder="Item" aria-label="Item" value="${esc(i.description)}">
    <input class="${field}" name="item_qty" type="number" min="0.01" step="any" aria-label="Quantity" value="${i.quantity ?? 1}">
    <input class="${field}" name="item_price" type="number" min="0" step="any" aria-label="Unit price" value="${i.unit_price ?? 0}"></div>`;
  res.send(layout('Edit proposal', `<p class="mb-4"><a class="underline" href="/">All proposals</a> | <a class="underline" href="/p/${p.id}">Client view</a></p>
  <h1 class="text-3xl mb-2">Edit proposal for ${esc(p.client_name)}</h1>
  ${req.query.saved ? '<p class="text-emerald-700 mb-2">Changes saved.</p>' : ''}
  ${locked ? '<p class="mb-2">This proposal is approved, so it can no longer be changed.</p>' : ''}
  <form method="post" action="/edit/${p.id}"><fieldset ${locked ? 'disabled' : ''} class="space-y-4 bg-white rounded-lg p-5">
    <label class="block">Project title<input class="${field}" name="project_title" required value="${esc(p.project_title)}"></label>
    <label class="block">Summary<textarea class="${field}" name="summary" rows="4">${esc(p.summary)}</textarea></label>
    <label class="block">Deliverables, one per line<textarea class="${field}" name="deliverables" rows="5">${esc(p.deliverables.join('\n'))}</textarea></label>
    <label class="block">Timeline<input class="${field}" name="timeline" value="${esc(p.timeline)}"></label>
    <div><p class="mb-1">Line items: description, quantity, unit price (${esc(CURRENCY)}). Clear a description to remove the row.</p>
      <div id="items" class="space-y-2">${p.line_items.map(item).join('')}</div>
      <template id="row">${item()}</template>
      <button type="button" class="mt-2 underline" onclick="document.getElementById('items').append(document.getElementById('row').content.cloneNode(true))">Add line item</button></div>
    <button class="${button}">Save changes</button>
  </fieldset></form>`));
});

app.post('/edit/:id', admin, (req, res) => {
  const p = getOne(req.params.id);
  if (!p) return notFound(res);
  if (p.status === 'Approved') return res.status(409).send('Approved proposals cannot be edited.');
  const b = req.body;
  const list = (v) => [].concat(v ?? []);
  const qty = list(b.item_qty), price = list(b.item_price);
  const items = list(b.item_desc).map((d, n) => ({ description: d.trim(), quantity: Number(qty[n]), unit_price: Number(price[n]) }))
    .filter((i) => i.description);
  if (!b.project_title?.trim() || items.some((i) => !(i.quantity > 0) || !(i.unit_price >= 0))) {
    return res.status(400).send('Add a title, and use a quantity above 0 and a price of 0 or more. Go back to fix it.');
  }
  const deliverables = String(b.deliverables || '').split('\n').map((s) => s.trim()).filter(Boolean);
  db.prepare('UPDATE proposals SET project_title=?, summary=?, deliverables=?, line_items=?, timeline=? WHERE id=?')
    .run(b.project_title.trim(), b.summary || '', JSON.stringify(deliverables), JSON.stringify(items), b.timeline || '', p.id);
  res.redirect(303, `/edit/${p.id}?saved=1`);
});

app.get('/p/:id', (req, res) => {
  const p = getOne(req.params.id);
  if (!p) return notFound(res);
  const rows = p.line_items.map((i) => `<tr class="border-b"><td class="py-2 pr-2">${esc(i.description)}</td><td class="px-2 text-right">${i.quantity} × ${money(i.unit_price)}</td><td class="pl-2 text-right">${money(i.quantity * i.unit_price)}</td></tr>`).join('');
  res.send(layout(p.project_title, `<article class="bg-white rounded-lg border-t-8 border-teal-800 p-6 sm:p-10 space-y-6">
    <header><p class="text-slate-600">Prepared for ${esc(p.client_name)}</p><h1 class="text-4xl">${esc(p.project_title)}</h1></header>
    <p class="whitespace-pre-line">${esc(p.summary)}</p>
    <section><h2 class="text-2xl mb-2">Deliverables</h2><ul class="list-disc pl-5">${p.deliverables.map((d) => `<li>${esc(d)}</li>`).join('')}</ul></section>
    <section><h2 class="text-2xl mb-2">Timeline</h2><p class="whitespace-pre-line">${esc(p.timeline)}</p></section>
    <section class="overflow-x-auto"><h2 class="text-2xl mb-2">Pricing</h2><table class="w-full">${rows}</table>
      <p class="mt-4 flex justify-between text-2xl font-semibold"><span>Total</span><span>${money(total(p))}</span></p></section>
    ${p.status === 'Approved'
      ? `<p class="rounded-md bg-emerald-100 p-4 font-semibold text-emerald-900">Approved on ${when(p.approved_at)}</p>`
      : `<form method="post" action="/p/${p.id}/approve"><button class="${button} w-full">Approve Proposal</button></form>`}
  </article>`));
});

app.post('/p/:id/approve', (req, res) => {
  db.prepare("UPDATE proposals SET status='Approved', approved_at=? WHERE id=? AND status!='Approved'")
    .run(new Date().toISOString(), req.params.id);
  res.redirect(303, `/p/${encodeURIComponent(req.params.id)}`);
});

app.listen(PORT, () => {
  console.log(`QuoteFlow running at ${BASE_URL}`);
  if (!ADMIN_KEY) console.warn('ADMIN_KEY is not set: dashboard, editing and MCP are open to anyone.');
});
