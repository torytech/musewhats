import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import whatsappWeb from 'whatsapp-web.js';
const { Client, LocalAuth } = whatsappWeb;
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { maskId, logOp, withTimeout, createMutex } from './ops.js';

import { createRemoteJWKSet, jwtVerify } from 'jose';

const PORT = Number(process.env.PORT || 3000);

const AUTH0_DOMAIN = process.env.AUTH0_DOMAIN;
const AUTH0_AUDIENCE = process.env.AUTH0_AUDIENCE;

if (!AUTH0_DOMAIN || !AUTH0_AUDIENCE) {
  console.error('[MuseWhats] AUTH0_DOMAIN and AUTH0_AUDIENCE must be configured.');
  process.exit(1);
}

const AUTH0_ISSUER = `https://${AUTH0_DOMAIN}/`;
const AUTH0_JWKS = createRemoteJWKSet(
  new URL(`${AUTH0_ISSUER}.well-known/jwks.json`)
);

const dataPath = process.env.WHATSAPP_DATA_PATH || '/data';
fs.mkdirSync(dataPath, { recursive: true });
const authPath = path.join(dataPath, '.wwebjs_auth');

// Chromium locks its profile to one hostname. Every new container has a new one, so a lock left
// on the volume by the previous container would stop the browser from launching.
for (const file of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
  fs.rmSync(path.join(authPath, 'session-musewhats-personal', file), { force: true });
}



// Opt-in session reset: set RESET_WWEBJS_SESSION=true for one deploy to clear a stale or
// corrupt LocalAuth session on the volume, then unset it. The next start prints a fresh QR
// code to re-pair. Never leave it set, or every restart wipes the session.
if (process.env.RESET_WWEBJS_SESSION === 'true') {
  console.error('[MuseWhats] RESET_WWEBJS_SESSION=true: clearing stored WhatsApp session. Unset this variable after re-pairing.');
  fs.rmSync(authPath, { recursive: true, force: true });
}

let client;
let ready = false;
let lastError = null;
let initInProgress = false;
let retryTimer = null;
let initAttempt = 0;
let latestQr = null;
let latestQrAt = null;

function createClient() {
  const c = new Client({
    authStrategy: new LocalAuth({ clientId: 'musewhats-personal', dataPath: authPath }),
    // WhatsApp Web can take well over a minute to reach the state inject() waits for,
    // especially on a cold container. The old 60s value timed out and crash-looped.
    authTimeoutMs: 180000,
    puppeteer: {
      headless: true,
      // WhatsApp Web operations (e.g. sending) can run long on a small container;
      // Puppeteer's default protocol timeout killed sends with
      // "Runtime.callFunctionOn timed out" after ~3 minutes.
      protocolTimeout: 300000,
      // Ignore a stale executable path (e.g. /usr/bin/chromium from the old
      // Debian image) so Puppeteer falls back to its bundled Chrome.
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)
        ? process.env.PUPPETEER_EXECUTABLE_PATH
        : undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    },
    takeoverOnConflict: false,
    restartOnAuthFail: true
  });
  c.on('qr', qr => {
    latestQr = qr;
    latestQrAt = Date.now();
    console.error('\n[MuseWhats] Scan this QR with WhatsApp > Linked devices > Link a device:');
    qrcode.generate(qr, { small: true });
  });
  c.on('authenticated', () => { latestQr = null; latestQrAt = null; console.error('[MuseWhats] WhatsApp authenticated.'); });
  c.on('ready', () => {
    ready = true; latestQr = null; latestQrAt = null; lastError = null; initAttempt = 0;
    console.error('[MuseWhats] WhatsApp session ready.');
    c.pupBrowser?.version()
      .then(v => console.error('[MuseWhats] Browser version:', v))
      .catch(() => { /* diagnostics only */ });
  });
  c.on('auth_failure', msg => { ready = false; latestQr = null; latestQrAt = null; lastError = String(msg); console.error('[MuseWhats] Authentication failed:', msg); });
  c.on('disconnected', reason => {
    ready = false;
    latestQr = null;
    latestQrAt = null;
    console.error('[MuseWhats] Disconnected:', reason);
    if (c === client && !initInProgress) scheduleRetry();
  });
  return c;
}

function scheduleRetry() {
  if (retryTimer || ready) return;
  initAttempt += 1;
  const delayMs = Math.min(30000 * 2 ** (initAttempt - 1), 300000);
  console.error(`[MuseWhats] Retrying WhatsApp initialization in ${Math.round(delayMs / 1000)}s (attempt ${initAttempt}). MCP endpoint stays up in a degraded state.`);
  retryTimer = setTimeout(() => { retryTimer = null; initializeWhatsApp(); }, delayMs);
  retryTimer.unref?.();
}

// A failed WhatsApp startup must not take the process down: exiting here made Railway
// restart-loop until its retry limit, taking the MCP endpoint and /health with it.
// Log diagnostics, tear the browser down, and retry in-process with backoff instead.
async function initializeWhatsApp() {
  if (initInProgress || ready) return;
  initInProgress = true;
  let current;
  try {
    if (client) await client.destroy().catch(() => {});
    current = createClient();
    client = current;
    await current.initialize();
  } catch (err) {
    ready = false;
    lastError = err?.message || String(err);
    console.error('[MuseWhats] Initialization error:', err);
    try {
      const pageUrl = current?.pupPage?.url();
      if (pageUrl) console.error('[MuseWhats] WhatsApp page URL at failure:', pageUrl);
    } catch { /* diagnostics only */ }
    if (current) await current.destroy().catch(() => {});
    initInProgress = false;
    scheduleRetry();
    return;
  }
  initInProgress = false;
}

initializeWhatsApp();

const out = data => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const needReady = () => { if (!ready) throw new Error('WhatsApp is not connected yet. Check server logs for the QR code, then link this device in WhatsApp.'); };

// WhatsApp Web operations can hang indefinitely when an in-page promise never
// resolves (observed: send/list hanging until the Puppeteer protocolTimeout,
// with zero app logs, while status/auth stayed healthy and container CPU/RAM
// were idle). So: log every operation step, fail the caller fast after 60s
// naming the step, and serialize the underlying work through a mutex so a
// timed-out-but-still-running evaluate cannot overlap the next operation.
const OP_TIMEOUT_MS = 60000;
const waMutex = createMutex();

function runWaOp(name, meta, fn) {
  const queuedAt = Date.now();
  logOp('start', { op: name, ...meta, queued: waMutex.queued });
  const underlying = waMutex.run(async () => {
    const startedAt = Date.now();
    const step = (stepName, extra = {}) =>
      logOp('step', { op: name, step: stepName, elapsedMs: Date.now() - startedAt, ...meta, ...extra });
    step('acquired', { queueWaitMs: startedAt - queuedAt });
    try {
      const result = await fn(step);
      logOp('ok', { op: name, durationMs: Date.now() - startedAt, ...meta });
      return result;
    } catch (err) {
      logOp('error', { op: name, durationMs: Date.now() - startedAt, error: err?.message || String(err), ...meta });
      throw err;
    }
  });
  return withTimeout(underlying, OP_TIMEOUT_MS, name).catch(err => {
    if (err?.name === 'OpTimeoutError') {
      logOp('timeout', { op: name, timeoutMs: OP_TIMEOUT_MS, note: 'caller failed fast; underlying work may still be running and holds the mutex until it settles', ...meta });
    }
    throw err;
  });
}

// After an uncertain send (evaluate timed out or returned nothing), check the
// chat's recent messages for our exact body sent at/after startSec before
// claiming success or failure. Never resend blindly: that risks duplicates.
async function verifySent(step, chatId, message, startSec) {
  try {
    step('verify-start', { chat: maskId(chatId) });
    const chat = await withTimeout(client.getChatById(chatId), 15000, 'verify:getChatById');
    if (!chat) return null;
    const msgs = await withTimeout(chat.fetchMessages({ limit: 20 }), 15000, 'verify:fetchMessages');
    const found = msgs.find(m => m.fromMe && m.body === message && (m.timestamp || 0) >= startSec - 5);
    step('verify-done', { found: Boolean(found) });
    return found || null;
  } catch (err) {
    step('verify-error', { error: err?.message || String(err) });
    return null;
  }
}

async function sendWhatsAppMessage(step, chatId, message) {
  const startSec = Math.floor(Date.now() / 1000);
  const isGroup = String(chatId).endsWith('@g.us');
  let resolvedId = String(chatId);

  // Resolve the number first. With WhatsApp Web's @lid migration, sending to a
  // raw <number>@c.us can stall/fail lookup; getNumberId returns the current
  // serialized id (@lid or @c.us) for a registered number.
  if (!isGroup) {
    const digits = String(chatId).replace(/\D/g, '');
    step('getNumberId', { chat: maskId(chatId) });
    const numberId = await withTimeout(client.getNumberId(digits), 20000, 'send:getNumberId');
    if (!numberId) throw new Error(`Number ${maskId(digits)} is not registered on WhatsApp`);
    resolvedId = numberId._serialized || String(numberId);
    step('resolved', { chat: maskId(chatId), resolved: maskId(resolvedId) });
  }

  // Preferred path: in-page WWebJS helper with waitUntilMsgSent, which is the
  // reported workaround for @lid send lookup stalls. Falls back to
  // client.sendMessage when the helper is unavailable.
  let sent = null;
  let sendError = null;
  try {
    step('wwebjs-send', { resolved: maskId(resolvedId) });
    const result = await withTimeout(
      client.pupPage.evaluate(async (id, body) => {
        if (!window.WWebJS || typeof window.WWebJS.sendMessage !== 'function') {
          return { available: false };
        }
        const chat = await window.WWebJS.getChat(id, { getAsModel: false });
        const msg = await window.WWebJS.sendMessage(chat, body, { waitUntilMsgSent: true });
        return {
          available: true,
          messageId: msg?.id?._serialized || msg?.id || null,
          timestamp: msg?.t || msg?.timestamp || null
        };
      }, resolvedId, message),
      45000, 'send:wwebjs');
    if (result?.available) {
      sent = result;
      step('wwebjs-send-done', { hasMessageId: Boolean(result.messageId) });
    } else {
      step('wwebjs-unavailable', {});
    }
  } catch (err) {
    sendError = err;
    step('wwebjs-send-error', { error: err?.message || String(err) });
  }

  if (!sent) {
    if (sendError) {
      // The in-page send may still have delivered; verify before any retry.
      const found = await verifySent(step, resolvedId, message, startSec);
      if (found) return { sent: true, verified: true, messageId: found.id._serialized, chatId: resolvedId, timestamp: found.timestamp };
      throw new Error(`Send outcome uncertain (${sendError.message}); message not found in recent chat history. Do not resend without checking WhatsApp first.`);
    }
    step('client-sendMessage', { resolved: maskId(resolvedId) });
    const msg = await withTimeout(client.sendMessage(resolvedId, message), 45000, 'send:clientSendMessage')
      .catch(async err => {
        const found = await verifySent(step, resolvedId, message, startSec);
        if (found) return found;
        throw new Error(`Send outcome uncertain (${err.message}); message not found in recent chat history. Do not resend without checking WhatsApp first.`);
      });
    sent = { messageId: msg?.id?._serialized || null, timestamp: msg?.timestamp || null };
  }

  if (!sent.messageId) {
    const found = await verifySent(step, resolvedId, message, startSec);
    if (found) return { sent: true, verified: true, messageId: found.id._serialized, chatId: resolvedId, timestamp: found.timestamp };
    throw new Error('Send returned no message id and the message was not found in recent chat history. Outcome uncertain; check WhatsApp before resending.');
  }
  return { sent: true, messageId: sent.messageId, chatId: resolvedId, timestamp: sent.timestamp };
}

// Read-only diagnostics that can never hang: each probe has its own 10-15s
// timeout and reports its own error. Deliberately bypasses the operation
// mutex so it can inspect the page while another operation is hung.
async function whatsappDiagnostics() {
  const probe = async (name, ms, fn) => {
    const startedAt = Date.now();
    try {
      const value = await withTimeout(fn, ms, `diagnostics:${name}`);
      return { ok: true, value, durationMs: Date.now() - startedAt };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), timedOut: err?.name === 'OpTimeoutError', durationMs: Date.now() - startedAt };
    }
  };
  let pageUrl = null;
  try { pageUrl = client?.pupPage?.url() || null; } catch { /* diagnostics only */ }
  const [state, browserVersion, page] = await Promise.all([
    probe('getState', 10000, () => client.getState()),
    probe('browserVersion', 10000, () => client.pupBrowser.version()),
    probe('page', 15000, () => client.pupPage.evaluate(() => ({
      hasWWebJS: Boolean(window.WWebJS),
      hasWWebJSSendMessage: typeof window.WWebJS?.sendMessage === 'function',
      hasStore: Boolean(window.Store),
      href: location.href
    })))
  ]);
  return {
    ready,
    connected: ready,
    lastError,
    initAttempt,
    qrPending: Boolean(latestQr),
    queuedOperations: waMutex.queued,
    pageUrl,
    browserVersion,
    state,
    page
  };
}

function createMcpServer() {
  const server = new McpServer({ name: 'musewhats-remote', version: '0.2.0' });
  server.tool('whatsapp_status', 'Check whether the personal WhatsApp session is connected.', {}, async () => out({ connected: ready, lastError, initAttempt }));
  server.tool('whatsapp_diagnostics', 'Read-only diagnostics for a hung WhatsApp session: client state, page URL, in-page WWebJS helper availability. Each probe times out individually so this never hangs.', {}, async () => out(await whatsappDiagnostics()));
  server.tool('whatsapp_list_chats', 'List recent WhatsApp chats with names, IDs and unread counts.', { limit: z.number().int().min(1).max(100).default(20) }, async ({ limit }) =>
    runWaOp('whatsapp_list_chats', { limit }, async step => {
      needReady(); step('getChats');
      const chats = await client.getChats();
      return out(chats.slice(0, limit).map(c => ({ id: c.id._serialized, name: c.name, isGroup: c.isGroup, unreadCount: c.unreadCount, timestamp: c.timestamp, archived: c.archived })));
    }));
  server.tool('whatsapp_get_messages', 'Read messages currently available in a WhatsApp chat. WhatsApp Web does not expose a complete cloud archive.', { chatId: z.string(), limit: z.number().int().min(1).max(100).default(30) }, async ({ chatId, limit }) =>
    runWaOp('whatsapp_get_messages', { chat: maskId(chatId), limit }, async step => {
      needReady(); step('getChatById');
      const chat = await client.getChatById(chatId); if (!chat) throw new Error('Chat not found');
      step('fetchMessages');
      const msgs = await chat.fetchMessages({ limit });
      return out(msgs.map(m => ({ id: m.id._serialized, from: m.from, to: m.to, author: m.author, body: m.body, type: m.type, timestamp: m.timestamp, fromMe: m.fromMe, hasMedia: m.hasMedia, quotedMessageId: m.hasQuotedMsg ? 'available' : null })));
    }));
  server.tool('whatsapp_search_messages', 'Search text in the recent messages currently available in loaded chats. This is not a full account archive search.', { query: z.string().min(1), chatLimit: z.number().int().min(1).max(50).default(20), messagesPerChat: z.number().int().min(1).max(100).default(40) }, async ({ query, chatLimit, messagesPerChat }) =>
    runWaOp('whatsapp_search_messages', { chatLimit, messagesPerChat }, async step => {
      needReady(); step('getChats');
      const chats = (await client.getChats()).slice(0, chatLimit); const hits = [];
      for (const chat of chats) { const msgs = await chat.fetchMessages({ limit: messagesPerChat }); for (const m of msgs) if ((m.body || '').toLowerCase().includes(query.toLowerCase())) hits.push({ chatId: chat.id._serialized, chatName: chat.name, id: m.id._serialized, body: m.body, timestamp: m.timestamp, fromMe: m.fromMe }); }
      return out(hits.slice(0, 100));
    }));
  server.tool('whatsapp_list_contacts', 'List saved WhatsApp contacts visible to the linked client.', { limit: z.number().int().min(1).max(100).default(50) }, async ({ limit }) =>
    runWaOp('whatsapp_list_contacts', { limit }, async step => {
      needReady(); step('getContacts');
      const contacts = await client.getContacts();
      return out(contacts.filter(c => c.isMyContact).slice(0, limit).map(c => ({ id: c.id._serialized, name: c.name, pushname: c.pushname, number: c.number, isBusiness: c.isBusiness })));
    }));
  server.tool('whatsapp_list_groups', 'List WhatsApp groups visible to the linked client.', { limit: z.number().int().min(1).max(100).default(50) }, async ({ limit }) =>
    runWaOp('whatsapp_list_groups', { limit }, async step => {
      needReady(); step('getChats');
      const chats = await client.getChats();
      return out(chats.filter(c => c.isGroup).slice(0, limit).map(c => ({ id: c.id._serialized, name: c.name, unreadCount: c.unreadCount, participantCount: c.participants?.length ?? null })));
    }));
  server.tool('whatsapp_send_message', 'Send a text message. Use only after the user explicitly approves the exact recipient and exact message text.', { chatId: z.string(), message: z.string().min(1).max(4096) }, async ({ chatId, message }) =>
    runWaOp('whatsapp_send_message', { chat: maskId(chatId), messageLength: message.length }, async step => {
      needReady();
      return out(await sendWhatsAppMessage(step, chatId, message));
    }));
  server.tool('whatsapp_reply_message', 'Reply to a specific message. Use only after the user explicitly approves the exact recipient and exact reply text.', { chatId: z.string(), messageId: z.string(), message: z.string().min(1).max(4096) }, async ({ chatId, messageId, message }) =>
    runWaOp('whatsapp_reply_message', { chat: maskId(chatId), messageLength: message.length }, async step => {
      needReady(); step('getChatById');
      const chat = await client.getChatById(chatId); if (!chat) throw new Error('Chat not found');
      step('fetchMessages');
      const msgs = await chat.fetchMessages({ limit: 100 }); const target = msgs.find(m => m.id._serialized === messageId);
      if (!target) throw new Error('Target message not found in currently available messages');
      step('reply');
      const sent = await target.reply(message);
      return out({ sent: true, messageId: sent.id._serialized, inReplyTo: messageId, chatId, body: sent.body });
    }));
  return server;
}

const app = express();
app.use(express.json({ limit: '1mb' }));

// QR pairing page. The QR code is a pairing credential, so both routes require the
// MUSEWHATS_API_KEY (query ?key= for browser use, or x-api-key / Bearer header).
// Never log the key or the QR string, and never cache these responses.
// Constant-time check of a presented value against MUSEWHATS_API_KEY. Returns
// false when the key is not configured, so callers fall back to their other
// auth (or reject) instead of ever matching an empty key. Never log the key.
function apiKeyMatches(provided) {
  const expected = process.env.MUSEWHATS_API_KEY || '';
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function qrAuthorized(req) {
  const auth = req.get('authorization') || '';
  const provided = String(req.query.key || req.get('x-api-key') || (auth.startsWith('Bearer ') ? auth.slice(7) : ''));
  return apiKeyMatches(provided);
}
function requireQrAuth(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!process.env.MUSEWHATS_API_KEY) return res.status(503).send('MUSEWHATS_API_KEY is not configured on the server.');
  if (!qrAuthorized(req)) return res.status(401).send('Unauthorized. Open this page with ?key=<MUSEWHATS_API_KEY>.');
  next();
}
app.get('/qr.png', requireQrAuth, async (_req, res) => {
  if (ready) return res.status(410).send('WhatsApp is already connected.');
  if (!latestQr) return res.status(404).send('No QR code yet. Wait a few seconds and refresh.');
  try {
    const png = await QRCode.toBuffer(latestQr, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M' });
    res.type('png').send(png);
  } catch (err) {
    console.error('[MuseWhats] QR render failed:', err?.message || err);
    res.status(500).send('Could not render QR code.');
  }
});
app.get('/qr', requireQrAuth, (req, res) => {
  const key = encodeURIComponent(String(req.query.key || ''));
  const status = ready ? 'Connected. WhatsApp is linked, you can close this page.'
    : latestQr ? 'Waiting for scan. The QR refreshes automatically, scan the newest one.'
    : 'No QR code yet. Wait a few seconds, this page refreshes automatically.';
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MuseWhats QR</title>
<style>body{font-family:system-ui,sans-serif;text-align:center;padding:24px}img{width:min(88vw,520px);height:auto;image-rendering:pixelated}</style>
</head><body>
<h1>Link MuseWhats</h1>
<p>${status}</p>
${ready ? '' : `<img id="qr" alt="WhatsApp QR code" src="/qr.png?key=${key}&t=${Date.now()}">`}
<p>On your phone: WhatsApp &gt; Linked devices &gt; Link a device, then scan the QR above.</p>
<script>
setInterval(() => {
  const img = document.getElementById('qr');
  if (img) img.src = '/qr.png?key=${key}&t=' + Date.now();
  else location.reload();
}, 5000);
</script>
</body></html>`);
});

app.get('/health', (_req, res) => res.json({ ok: true, whatsappConnected: ready, lastError }));
app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
  res.json({
    resource: 'https://musewhats-production.up.railway.app/mcp',
    authorization_servers: [
      AUTH0_ISSUER
    ],
    bearer_methods_supported: ['header'],
    scopes_supported: ['whatsapp:read', 'whatsapp:write']
  });
});
app.use('/mcp', async (req, res, next) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';

  // Dual auth: a valid Auth0 JWT (checked below, with scope checks) OR the
  // MUSEWHATS_API_KEY as a bearer token. The API key grants full read/write
  // access to every tool, so treat it like a password. When the key is not
  // configured this never matches and auth stays JWT-only.
  if (apiKeyMatches(token)) return next();

  if (!token) {
    return res.status(401)
     .set('WWW-Authenticate', 'Bearer resource_metadata="https://musewhats-production.up.railway.app/.well-known/oauth-protected-resource/mcp"')
      .json({ error: 'Missing access token' });
  }

  try {
    const { payload } = await jwtVerify(token, AUTH0_JWKS, {
      issuer: AUTH0_ISSUER,
      audience: AUTH0_AUDIENCE,
      algorithms: ['RS256']
    });

    const permissions = payload.permissions || [];
    const scopes = typeof payload.scope === 'string'
      ? payload.scope.split(' ')
      : [];

    const requests = Array.isArray(req.body) ? req.body : [req.body];

    const writeTools = [
      'whatsapp_send_message',
      'whatsapp_reply_message'
    ];

    const needsWrite = requests.some(request =>
      request?.method === 'tools/call' &&
      writeTools.includes(request?.params?.name)
    );

    const hasPermission = permission =>
  permissions.includes(permission) || scopes.includes(permission);

if (!hasPermission('whatsapp:read')) {
  return res.status(403).json({
    error: 'Insufficient permissions',
    required: 'whatsapp:read'
  });
}

if (needsWrite && !hasPermission('whatsapp:write')) {
  return res.status(403).json({
    error: 'Insufficient permissions',
    required: 'whatsapp:write'
  });
}

    next();
  } catch (error) {
    console.error(
      '[MuseWhats] Token verification failed:',
      error.code || error.message
    );

    return res.status(401)
      .set('WWW-Authenticate', 'Bearer error="invalid_token"')
      .json({ error: 'Invalid or expired access token' });
  }
});


const transports = new Map();
app.post('/mcp', async (req, res) => {
  try {
    const sessionId = req.get('mcp-session-id');
    let transport;
    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId);
    } else if (!sessionId && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: id => transports.set(id, transport),
        onsessionclosed: id => transports.delete(id)
      });
      transport.onclose = () => { if (transport.sessionId) transports.delete(transport.sessionId); };
      await createMcpServer().connect(transport);
    } else {
      return res.status(400).json({ error: 'Bad Request: missing or invalid MCP session' });
    }
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('[MuseWhats] MCP POST error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' });
  }
});
app.get('/mcp', async (req, res) => {
  const transport = transports.get(req.get('mcp-session-id'));
  if (!transport) return res.status(400).send('Unknown MCP session');
  await transport.handleRequest(req, res);
});
app.delete('/mcp', async (req, res) => {
  const transport = transports.get(req.get('mcp-session-id'));
  if (!transport) return res.status(400).send('Unknown MCP session');
  await transport.handleRequest(req, res);
});
app.listen(PORT, '0.0.0.0', () => console.error(`[MuseWhats] Remote MCP endpoint listening on port ${PORT}`));

