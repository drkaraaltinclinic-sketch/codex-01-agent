/**
 * CODEX-01 — The Strategy Librarian
 * A permanent, curated archive of external trading strategies (TradingView
 * Pine Script, QuantConnect Python/C#, prose playbooks), normalized by Claude
 * into structured STRATEGY CARDS the rest of the network can read:
 *   ingest    (Dr K pastes source via dashboard or POST /strategy)
 *   → archive (raw source preserved verbatim on the /data volume, forever)
 *   → distill (Claude → card: type, logic, params, regimes, red flags)
 *   → serve   (/codex for STRATEGOS inspiration and the future ALLOCATOR)
 * CONSTITUTION: the librarian archives and understands; it never executes.
 * A card is knowledge, not an order — nothing trades until a human (or a
 * future evidence-gated ALLOCATOR) deliberately builds a sleeve from it.
 */

const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const fetch = require('node-fetch');
const http = require('http');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3030;
const GECKO_URL = process.env.GECKO_URL || 'wss://gecko-01-agent-production.up.railway.app/?agent=CODEX-01';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';
const STATE_DIR = process.env.STATE_DIR || (fs.existsSync('/data') ? '/data' : './data');
const CODEX_FILE = path.join(STATE_DIR, 'codex.json');
const MAX_SOURCE_CHARS = parseInt(process.env.MAX_SOURCE_CHARS || '60000');

const state = {
  startTime: Date.now(), geckoConnected: false,
  strategies: [],   // cards: {id, name, platform, source, notes, tags, card|null, normalized, createdAt, updatedAt}
  seq: 0, dirty: false, normalizing: 0,
  errors: [], lastError: null,
};

function reportError(msg) {
  if (state.lastError === msg) return;
  state.lastError = msg;
  state.errors.push({ time: new Date().toISOString(), message: msg });
  state.errors = state.errors.slice(-10);
  emit('ERROR', 'codex.error', { message: msg }, 'HIGH');
}

// ─── Persistence: the library lives on the volume ─────────────────────────────
function load() {
  try {
    if (fs.existsSync(CODEX_FILE)) {
      const j = JSON.parse(fs.readFileSync(CODEX_FILE, 'utf8'));
      if (Array.isArray(j.strategies)) state.strategies = j.strategies;
      if (Number.isFinite(j.seq)) state.seq = j.seq;
      emit('SYS', 'codex.loaded', { strategies: state.strategies.length });
    }
  } catch (e) { reportError('load: ' + e.message); }
}
function save() {
  if (!state.dirty) return;
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(CODEX_FILE, JSON.stringify({ savedAt: new Date().toISOString(), seq: state.seq, strategies: state.strategies }));
    state.dirty = false;
  } catch (e) { reportError('save: ' + e.message); }
}

// ─── Distill: Claude turns raw source into a structured strategy card ─────────
function extractJson(text) {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('no JSON in response');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') inStr = !inStr;
    if (inStr) continue;
    if (ch === '{') depth++;
    if (ch === '}') { depth--; if (depth === 0) return JSON.parse(text.slice(start, i + 1)); }
  }
  throw new Error('unbalanced JSON');
}

async function distill(s) {
  if (!ANTHROPIC_API_KEY) { s.card = null; s.normalized = false; s.normNote = 'no ANTHROPIC_API_KEY — stored raw, distill later'; return; }
  state.normalizing++;
  try {
    const prompt = `You are CODEX-01, strategy librarian of an autonomous crypto trading network. Distill this externally-sourced trading strategy into an honest structured card. Be skeptical: public strategies commonly repaint, use lookahead, or are overfit.

PLATFORM: ${s.platform || 'unknown'}
NAME GIVEN: ${s.name || 'none'}
USER NOTES: ${s.notes || 'none'}
SOURCE (verbatim, may be Pine Script, QuantConnect Python/C#, or prose):
---
${String(s.source).slice(0, MAX_SOURCE_CHARS)}
---

Return ONLY JSON, no fences:
{
 "name": "<clean short name>",
 "type": "TREND|MEAN_REVERSION|BREAKOUT|MOMENTUM|CARRY|ARBITRAGE|MARKET_MAKING|MIXED|OTHER",
 "timeframes": ["<e.g. 1h, 4h, 1d>"],
 "markets": "<what it was built for and whether it suits crypto perps>",
 "entryLogic": "<plain-language entry conditions, max 60 words>",
 "exitLogic": "<plain-language exit/stop/target logic, max 60 words>",
 "riskRules": "<position sizing / risk rules stated or implied, max 40 words>",
 "params": [{"name": "<param>", "value": "<default>", "role": "<what it controls>"}],
 "regimeSuitability": "<which market regimes it should thrive/die in, max 40 words>",
 "redFlags": ["<repainting/lookahead/overfit/small-sample/fee-blindness concerns — be specific, empty array only if genuinely clean>"],
 "feeViability": "<given ~1.7% round-trip cost on the network's book: viable / marginal / unviable at which timeframes, max 30 words>",
 "networkTranslation": "<how this could be expressed with the network's existing signals (ENGINE score, ATR stops, thesis tags, liquidity gates), max 60 words>",
 "summary": "<max 30 words>"
}`;
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: 3000, messages: [{ role: 'user', content: prompt }] }),
      timeout: 90000,
    });
    if (!res.ok) throw new Error(`Anthropic ${res.status}`);
    const j = await res.json();
    const card = extractJson((j.content || []).map(c => c.text || '').join(''));
    s.card = card; s.normalized = true; s.normNote = null;
    if (!s.name && card.name) s.name = card.name;
    s.updatedAt = new Date().toISOString();
    emit('SYS', 'codex.distilled', { id: s.id, name: s.name, type: card.type, redFlags: (card.redFlags || []).length });
  } catch (e) {
    s.normalized = false; s.normNote = 'distill failed: ' + e.message;
    reportError('distill #' + s.id + ': ' + e.message);
  } finally {
    state.normalizing--;
    state.dirty = true; save();
  }
}

const pub = (s, full) => ({
  id: s.id, name: s.name, platform: s.platform, tags: s.tags || [],
  normalized: !!s.normalized, normNote: s.normNote || null, card: s.card || null,
  notes: s.notes || null, createdAt: s.createdAt, updatedAt: s.updatedAt,
  sourceChars: (s.source || '').length, ...(full ? { source: s.source } : {}),
});

// ─── App / Bus / GECKO (standard pattern) ─────────────────────────────────────
const app = express(); app.use(cors()); app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
function broadcast(e) { const p = JSON.stringify({ ...e, agentId: 'CODEX-01', timestamp: new Date().toISOString() }); wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(p); }); }
function emit(type, topic, data, severity = 'INFO') { broadcast({ type, topic, data, severity }); console.log(`[${new Date().toISOString()}] [${type}] [${topic}] ${JSON.stringify(data).substring(0, 120)}`); }

let geckoWs = null;
function connectGecko() {
  geckoWs = new WebSocket(GECKO_URL);
  geckoWs.on('open', () => { state.geckoConnected = true; emit('SYS', 'codex.gecko.connected', {}); });
  geckoWs.on('close', () => { state.geckoConnected = false; setTimeout(connectGecko, 5000); });
  geckoWs.on('error', () => {});
  geckoWs.on('message', raw => { try { const m = JSON.parse(raw.toString()); if (m.type === 'PING' && geckoWs.readyState === WebSocket.OPEN) geckoWs.send(JSON.stringify({ type: 'PONG', agentId: 'CODEX-01' })); } catch (e) {} });
}
connectGecko();
setInterval(() => {
  if (geckoWs?.readyState === WebSocket.OPEN) {
    geckoWs.send(JSON.stringify({ type: 'PING' }));
    geckoWs.send(JSON.stringify({ type: 'STATUS', agentId: 'CODEX-01', stats: { strategies: state.strategies.length, distilled: state.strategies.filter(s => s.normalized).length, mode: 'librarian' } }));
  }
}, 15000);

wss.on('connection', ws => {
  ws.send(JSON.stringify({
    type: 'SYS', topic: 'codex.handshake', agentId: 'CODEX-01', timestamp: new Date().toISOString(),
    data: { geckoConnected: state.geckoConnected, strategies: state.strategies.map(s => pub(s)), stats: { uptime: Date.now() - state.startTime } },
  }));
  ws.on('message', raw => { try { const m = JSON.parse(raw.toString()); if (m.type === 'PING') ws.send(JSON.stringify({ type: 'PONG', agentId: 'CODEX-01' })); } catch (e) {} });
});

app.get('/health', (_, res) => res.json({
  agent: 'CODEX-01', status: 'LIVE', role: 'STRATEGY-LIBRARIAN', geckoConnected: state.geckoConnected,
  uptime: Date.now() - state.startTime, strategies: state.strategies.length,
  distilled: state.strategies.filter(s => s.normalized).length, normalizing: state.normalizing,
  volume: fs.existsSync('/data'), errors: state.errors.slice(-3),
}));
app.get('/codex', (_, res) => res.json({ agent: 'CODEX-01', strategies: state.strategies.map(s => pub(s)) }));
app.get('/codex/:id', (req, res) => {
  const s = state.strategies.find(x => x.id === parseInt(req.params.id));
  if (!s) return res.status(404).json({ error: 'not found' });
  res.json(pub(s, true));
});
// Shared ingestion body — used by POST /strategy and the GET trigger below.
function ingestStrategy({ name, platform, source, notes, tags }, res) {
  if (!source || String(source).trim().length < 20) return res.status(400).json({ error: 'source required (min 20 chars)' });
  if (String(source).length > MAX_SOURCE_CHARS) return res.status(400).json({ error: `source too large (max ${MAX_SOURCE_CHARS} chars)` });
  state.seq++;
  const s = {
    id: state.seq, name: (name || '').slice(0, 120) || null,
    platform: (platform || 'OTHER').toUpperCase().slice(0, 30),
    source: String(source), notes: (notes || '').slice(0, 2000) || null,
    tags: Array.isArray(tags) ? tags.slice(0, 10).map(t => String(t).slice(0, 30)) : [],
    card: null, normalized: false, normNote: 'distilling…',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  state.strategies.unshift(s);
  state.dirty = true; save();
  emit('SYS', 'codex.ingested', { id: s.id, name: s.name, platform: s.platform, chars: s.source.length });
  distill(s); // async — card fills in when ready
  res.json(pub(s));
}

// GET trigger for environments that cannot POST (e.g. the Sultan's Review fetch
// channel). Source arrives URL-encoded (optionally base64 via enc=b64); tags
// comma-separated. Same validation, same distillation, same archive.
app.get('/strategy/trigger', (req, res) => {
  const q = req.query || {};
  let source = String(q.source || '');
  if (q.enc === 'b64') {
    try { source = Buffer.from(source, 'base64').toString('utf8'); }
    catch (e) { return res.status(400).json({ error: 'bad base64 source' }); }
  }
  const tags = q.tags ? String(q.tags).split(',').map(t => t.trim()).filter(Boolean) : [];
  ingestStrategy({ name: q.name, platform: q.platform, source, notes: q.notes, tags }, res);
});

app.post('/strategy', (req, res) => ingestStrategy(req.body || {}, res));
app.post('/strategy/:id/redistill', (req, res) => {
  const s = state.strategies.find(x => x.id === parseInt(req.params.id));
  if (!s) return res.status(404).json({ error: 'not found' });
  s.normNote = 'distilling…'; distill(s);
  res.json({ ok: true });
});
app.post('/strategy/:id/tags', (req, res) => {
  const s = state.strategies.find(x => x.id === parseInt(req.params.id));
  if (!s) return res.status(404).json({ error: 'not found' });
  s.tags = Array.isArray(req.body?.tags) ? req.body.tags.slice(0, 10).map(t => String(t).slice(0, 30)) : s.tags;
  s.updatedAt = new Date().toISOString(); state.dirty = true; save();
  res.json(pub(s));
});
app.delete('/strategy/:id', (req, res) => {
  const i = state.strategies.findIndex(x => x.id === parseInt(req.params.id));
  if (i < 0) return res.status(404).json({ error: 'not found' });
  const [gone] = state.strategies.splice(i, 1);
  state.dirty = true; save();
  emit('SYS', 'codex.removed', { id: gone.id, name: gone.name });
  res.json({ ok: true });
});

server.listen(PORT, () => {
  console.log('\n╔════════════════════════════════════════════════╗');
  console.log('║   CODEX-01 — The Strategy Librarian            ║');
  console.log('║   ingest → archive → distill → serve           ║');
  console.log('╚════════════════════════════════════════════════╝\n');
  console.log(`  HTTP →  http://localhost:${PORT}  ·  /codex /strategy /health`);
  console.log(`  Vault →  ${CODEX_FILE} ${fs.existsSync('/data') ? '(volume)' : '(EPHEMERAL — attach a /data volume!)'}`);
  console.log(`  Law  →  The librarian archives and understands; it never executes\n`);
  load();
  setInterval(save, 60000);
});
process.on('SIGTERM', () => { save(); process.exit(0); }); process.on('SIGINT', () => { save(); process.exit(0); });
