import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { maskId, logOp, withTimeout, createMutex } from './ops.js';
import { createStore, normalizeJid, isGroupJid, publicMessage } from './store.js';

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

// Baileys engine: no browser. Auth state (creds + signal keys) persists on
// the Railway volume so redeploys keep the linked-device session. The old
// whatsapp-web.js profile under .wwebjs_auth is ignored and can be deleted.
const dataPath = process.env.WHATSAPP_DATA_PATH || '/data';
fs.mkdirSync(dataPath, { recursive: true });
const authPath = process.env.WHATSAPP_AUTH_PATH || path.join(dataPath, 'baileys-auth');

// Opt-in session reset: set RESET_WHATSAPP_SESSION=true (legacy alias
// RESET_WWEBJS_SESSION=true also honoured) for one deploy to clear stale or
// corrupt auth state, then unset it. The next start presents a fresh QR.
// Never leave it set, or every restart wipes the session.
if (process.env.RESET_WHATSAPP_SESSION === 'true' || process.env.RESET_WWEBJS_SESSION === 'true') {
  console.error('[MuseWhats] Session reset requested: clearing stored Baileys auth state. Unset the reset variable after re-pairing.');
  fs.rmSync(authPath, { recursive: true, force: true });
}
fs.mkdirSync(authPath, { recursive: true });

const store = createStore();
const storePath = path.join(dataPath, 'store.json');
try {
  if (fs.existsSync(storePath)) {
    store.restore(JSON.parse(fs.readFileSync(storePath, 'utf8')));
    console.error('[MuseWhats] Restored store snapshot:', JSON.stringify(store.counts()));
  }
} catch (err) {
  console.error('[MuseWhats] Could not restore store snapshot:', err?.message || err);
}
let saveTimer = null;
function scheduleStoreSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = `${storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store.snapshot()));
      fs.renameSync(tmp, storePath);
    } catch (err) {
      console.error('[MuseWhats] Could not save store snapshot:', err?.message || err);
    }
  }, 5000);
  saveTimer.unref?.();
}
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

let sock = null;
let ready = false;
let connectionState = 'connecting';
let lastError = null;
let initInProgress = false;
let retryTimer = null;
let initAttempt = 0;
let latestQr = null;
let latestQrAt = null;
let waVersion = null;

function scheduleRetry(delayMs) {
  if (retryTimer || ready) return;
  initAttempt += 1;
  const delay = delayMs ?? Math.min(5000 * 2 ** (initAttempt - 1), 300000);
  console.error(`[MuseWhats] Reconnecting WhatsApp in ${Math.round(delay / 1000)}s (attempt ${initAttempt}). MCP endpoint stays up in a degraded state.`);
  retryTimer = setTimeout(() => { retryTimer = null; initializeWhatsApp(); }, delay);
  retryTimer.unref?.();
}

// A failed WhatsApp startup must not take the process down: exiting here made
// Railway restart-loop until its retry limit, taking the MCP endpoint and
// /health with it. Log, close the socket, and retry in-process with backoff.
async function initializeWhatsApp() {
  if (initInProgress || ready) return;
  initInProgress = true;
  try {
    if (sock) {
      try { sock.ev.removeAllListeners(); } catch { /* closing anyway */ }
      try { sock.end(undefined); } catch { /* closing anyway */ }
      sock = null;
    }
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    if (!waVersion) {
      try {
        const { version } = await withTimeout(fetchLatestBaileysVersion(), 15000, 'fetchLatestBaileysVersion');
        waVersion = version;
      } catch (err) {
        console.error('[MuseWhats] Could not fetch latest WA version, using Baileys default:', err?.message || err);
      }
    }
    const current = makeWASocket({
      auth: state,
      logger,
      ...(waVersion ? { version: waVersion } : {}),
      browser: ['MuseWhats', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: true,
      // Answer message-retry requests from the in-memory store when possible.
      getMessage: async key => store.findMessage(key.remoteJid, key.id)?.raw?.message || undefined
    });
    sock = current;

    current.ev.on('creds.update', saveCreds);

    current.ev.on('connection.update', update => {
      if (current !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        latestQr = qr;
        latestQrAt = Date.now();
        connectionState = 'qr';
        console.error('[MuseWhats] QR code ready. Open the protected /qr page and scan it with WhatsApp > Linked devices > Link a device.');
      }
      if (connection === 'open') {
        ready = true;
        connectionState = 'open';
        latestQr = null;
        latestQrAt = null;
        lastError = null;
        initAttempt = 0;
        console.error(`[MuseWhats] WhatsApp session ready (Baileys${waVersion ? `, WA ${waVersion.join('.')}` : ''}, user ${maskId(current.user?.id || '')}).`);
        // Repopulate chats/contacts after a restart so reads and the
        // status audience do not stay empty until people message again.
        (async () => {
          try { await current.resyncAppState(['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'], true); } catch { /* best effort */ }
          try {
            const participating = await current.groupFetchAllParticipating();
            for (const g of Object.values(participating || {})) {
              store.upsertChats([{ id: g.id, name: g.subject }]);
              const contacts = [];
              for (const part of g.participants || []) {
                const jid = normalizeJid(part.phoneNumber || part.id || '');
                if (jid.endsWith('@s.whatsapp.net')) contacts.push({ id: jid });
              }
              store.upsertContacts(contacts);
            }
            scheduleStoreSave();
            console.error('[MuseWhats] Store after repopulate:', JSON.stringify(store.counts()));
          } catch (err) {
            console.error('[MuseWhats] Repopulate failed:', err?.message || err);
          }
        })();
      }
      if (connection === 'close') {
        ready = false;
        connectionState = 'close';
        latestQr = null;
        latestQrAt = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = lastDisconnect?.error?.message || `Connection closed (${statusCode ?? 'unknown'})`;
        console.error('[MuseWhats] Disconnected:', lastError);
        sock = null;
        if (statusCode === DisconnectReason.loggedOut) {
          // The phone unlinked this device or WhatsApp invalidated the
          // session. Stored creds are dead; clear them so the next connect
          // presents a fresh QR instead of looping on a logged-out session.
          console.error('[MuseWhats] Logged out: clearing auth state so a fresh QR can be scanned.');
          fs.rmSync(authPath, { recursive: true, force: true });
          fs.mkdirSync(authPath, { recursive: true });
          scheduleRetry(5000);
        } else if (statusCode === DisconnectReason.restartRequired) {
          // Normal right after pairing: reconnect immediately.
          scheduleRetry(1000);
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          console.error('[MuseWhats] Connection replaced by another session; backing off before reconnecting.');
          scheduleRetry(60000);
        } else {
          scheduleRetry();
        }
      }
    });

    current.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      store.upsertChats(chats || []);
      store.upsertContacts(contacts || []);
      store.addMessages(messages || []); scheduleStoreSave();
    });
    current.ev.on('chats.upsert', chats => { store.upsertChats(chats || []); scheduleStoreSave(); });
    current.ev.on('chats.update', chats => store.updateChats(chats || []));
    current.ev.on('contacts.upsert', contacts => { store.upsertContacts(contacts || []); scheduleStoreSave(); });
    current.ev.on('contacts.update', contacts => store.upsertContacts(contacts || []));
    current.ev.on('messages.upsert', ({ messages }) => { store.addMessages(messages || []); scheduleStoreSave(); });
    current.ev.on('messages.update', updates => store.updateMessages(updates || []));
    current.ev.on('groups.upsert', groups => store.upsertChats((groups || []).map(g => ({ id: g.id, name: g.subject }))));
    current.ev.on('groups.update', groups => store.updateChats((groups || []).map(g => ({ id: g.id, name: g.subject }))));
  } catch (err) {
    ready = false;
    connectionState = 'close';
    lastError = err?.message || String(err);
    console.error('[MuseWhats] Initialization error:', err);
    sock = null;
    initInProgress = false;
    scheduleRetry();
    return;
  }
  initInProgress = false;
}

initializeWhatsApp();

const out = data => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const needReady = () => { if (!ready || !sock) throw new Error('WhatsApp is not connected yet. Open the protected /qr page and link this device in WhatsApp.'); };

// Serialize WhatsApp operations, log every step (numbers masked, bodies
// never logged), and fail the caller fast after 60s naming the step. The
// underlying work stays serialized through the mutex even if the caller
// times out, so operations cannot overlap on the socket.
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

// After an uncertain send (timeout or no message id), check the store for
// our exact body sent at/after startSec before claiming success or failure.
// Never resend blindly: that risks duplicates.
function verifySent(step, chatId, message, startSec) {
  const found = store.getMessages(chatId, 50)
    .find(m => m.fromMe && m.body === message && (m.timestamp || 0) >= startSec - 5);
  step('verify-done', { chat: maskId(chatId), found: Boolean(found) });
  return found || null;
}

async function resolveRecipient(step, chatId) {
  const jid = normalizeJid(chatId);
  if (isGroupJid(jid) || jid.endsWith('@lid') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) {
    return jid;
  }
  step('onWhatsApp', { chat: maskId(jid) });
  const results = await withTimeout(sock.onWhatsApp(jid), 20000, 'send:onWhatsApp');
  const hit = Array.isArray(results) ? results.find(r => r?.exists) : null;
  if (!hit) throw new Error(`Number ${maskId(jid)} is not registered on WhatsApp`);
  const resolved = hit.jid || jid;
  step('resolved', { chat: maskId(chatId), resolved: maskId(resolved) });
  return resolved;
}

async function sendWhatsAppMessage(step, chatId, message, quotedRaw = null) {
  const startSec = Math.floor(Date.now() / 1000);
  const resolvedId = await resolveRecipient(step, chatId);
  step('sendMessage', { resolved: maskId(resolvedId) });
  let sent;
  try {
    sent = await withTimeout(
      sock.sendMessage(resolvedId, { text: message }, quotedRaw ? { quoted: quotedRaw } : {}),
      45000, 'send:sendMessage');
  } catch (err) {
    const found = verifySent(step, resolvedId, message, startSec);
    if (found) return { sent: true, verified: true, messageId: found.id, chatId: resolvedId, timestamp: found.timestamp };
    throw new Error(`Send outcome uncertain (${err.message}); message not found in recent chat history. Do not resend without checking WhatsApp first.`);
  }
  const messageId = sent?.key?.id || null;
  if (sent) store.addMessages([sent]);
  if (!messageId) {
    const found = verifySent(step, resolvedId, message, startSec);
    if (found) return { sent: true, verified: true, messageId: found.id, chatId: resolvedId, timestamp: found.timestamp };
    throw new Error('Send returned no message id and the message was not found in recent chat history. Outcome uncertain; check WhatsApp before resending.');
  }
  return {
    sent: true,
    messageId,
    chatId: resolvedId,
    timestamp: Number(sent.messageTimestamp) || startSec
  };
}

// Read-only diagnostics that can never hang: no page probes anymore, just
// connection state and store counts. Bypasses the operation mutex.
function whatsappDiagnostics() {
  return {
    ready,
    connected: ready,
    engine: 'baileys',
    connectionState,
    lastError,
    initAttempt,
    qrPending: Boolean(latestQr),
    qrAgeMs: latestQrAt ? Date.now() - latestQrAt : null,
    queuedOperations: waMutex.queued,
    user: sock?.user?.id ? maskId(sock.user.id) : null,
    waVersion: waVersion ? waVersion.join('.') : null,
    store: store.counts(),
    // Kept for response-shape compatibility with the whatsapp-web.js engine.
    pageUrl: null,
    browserVersion: null,
    state: { ok: true, value: connectionState },
    page: null
  };
}

function chatSummary(c) {
  return {
    id: c.id,
    name: c.name || c.subject || null,
    isGroup: isGroupJid(c.id),
    unreadCount: c.unreadCount ?? null,
    timestamp: c.conversationTimestamp || null,
    archived: Boolean(c.archived)
  };
}

async function postWhatsAppStatus(step, { text, caption, imageUrl, videoUrl, mediaBase64, mediaType, backgroundColor, font, audienceJids }) {
  const kinds = [text, imageUrl, videoUrl, mediaBase64].filter(Boolean).length;
  if (kinds !== 1) throw new Error('Provide exactly one of: text, imageUrl, videoUrl, mediaBase64');
  let content;
  if (text) {
    content = { text, ...(backgroundColor ? { backgroundColor } : {}), ...(font !== undefined ? { font } : {}) };
  } else if (imageUrl || (mediaBase64 && mediaType === 'image')) {
    content = { image: imageUrl ? { url: imageUrl } : Buffer.from(mediaBase64, 'base64'), ...(caption ? { caption } : {}) };
  } else if (videoUrl || (mediaBase64 && mediaType === 'video')) {
    content = { video: videoUrl ? { url: videoUrl } : Buffer.from(mediaBase64, 'base64'), ...(caption ? { caption } : {}) };
  } else {
    throw new Error('mediaBase64 requires mediaType image or video');
  }
  let audience = Array.isArray(audienceJids) && audienceJids.length
    ? audienceJids.map(normalizeJid)
    : store.statusAudience();
  if (!audienceJids?.length && audience.length < 10) {
    // Store was reset by a redeploy: rebuild the audience from group
    // participants, which WhatsApp will always list for this account.
    try {
      step('rebuildAudience');
      const participating = await withTimeout(sock.groupFetchAllParticipating(), 30000, 'postStatus:groupFetchAllParticipating');
      const found = new Set(audience);
      for (const g of Object.values(participating || {})) {
        store.upsertChats([{ id: g.id, name: g.subject }]);
        for (const part of g.participants || []) {
          for (const cand of [part.phoneNumber, part.id]) {
            if (!cand) continue;
            const jid = normalizeJid(cand);
            if (jid.endsWith('@s.whatsapp.net')) found.add(jid);
          }
        }
      }
      audience = [...found];
      store.upsertContacts(audience.map(id => ({ id })));
      scheduleStoreSave();
      step('audienceRebuilt', { audience: audience.length });
    } catch (err) {
      step('audienceRebuildFailed', { error: err?.message || String(err) });
    }
  }
  const own = sock?.user?.id ? normalizeJid(sock.user.id) : null;
  if (own && !audience.includes(own)) audience.push(own);
  audience = [...new Set(audience)].slice(0, 1000);
  step('postStatus', { kind: text ? 'text' : (imageUrl || mediaType === 'image') ? 'image' : 'video', audience: audience.length });
  const sent = await withTimeout(
    sock.sendMessage('status@broadcast', content, { statusJidList: audience }),
    90000, 'postStatus:sendMessage');
  if (sent) { store.addMessages([sent]); scheduleStoreSave(); }
  return {
    posted: Boolean(sent?.key?.id),
    messageId: sent?.key?.id || null,
    audienceCount: audience.length,
    timestamp: Number(sent?.messageTimestamp) || Math.floor(Date.now() / 1000)
  };
}

function createMcpServer() {
  const server = new McpServer({ name: 'musewhats-remote', version: '0.4.0' });
  server.tool('whatsapp_status', 'Check whether the personal WhatsApp session is connected.', {}, async () => out({ connected: ready, lastError, initAttempt }));
  server.tool('whatsapp_diagnostics', 'Read-only diagnostics: connection state, QR pending, store counts. Never hangs.', {}, async () => out(whatsappDiagnostics()));
  server.tool('whatsapp_list_chats', 'List recent WhatsApp chats with names, IDs and unread counts, from synced/live store data.', { limit: z.number().int().min(1).max(100).default(20) }, async ({ limit }) =>
    runWaOp('whatsapp_list_chats', { limit }, async step => {
      needReady(); step('store-listChats');
      return out(store.listChats(limit).map(chatSummary));
    }));
  server.tool('whatsapp_get_messages', 'Read messages currently in the store for a WhatsApp chat (synced history plus live messages). This is not a complete cloud archive. Accepts @c.us, @s.whatsapp.net, @g.us and @lid ids.', { chatId: z.string(), limit: z.number().int().min(1).max(100).default(30) }, async ({ chatId, limit }) =>
    runWaOp('whatsapp_get_messages', { chat: maskId(chatId), limit }, async step => {
      needReady(); step('store-getMessages');
      const jid = normalizeJid(chatId);
      const msgs = store.getMessages(jid, limit);
      return out(msgs.map(publicMessage));
    }));
  server.tool('whatsapp_search_messages', 'Search text in messages currently in the store. This is not a full account archive search.', { query: z.string().min(1), chatLimit: z.number().int().min(1).max(50).default(20), messagesPerChat: z.number().int().min(1).max(100).default(40) }, async ({ query, chatLimit, messagesPerChat }) =>
    runWaOp('whatsapp_search_messages', { chatLimit, messagesPerChat }, async step => {
      needReady(); step('store-search');
      return out(store.searchMessages(query, chatLimit, messagesPerChat));
    }));
  server.tool('whatsapp_list_contacts', 'List WhatsApp contacts visible to the linked client, from synced/live store data.', { limit: z.number().int().min(1).max(100).default(50) }, async ({ limit }) =>
    runWaOp('whatsapp_list_contacts', { limit }, async step => {
      needReady(); step('store-listContacts');
      return out(store.listContacts(limit).map(c => ({
        id: c.id,
        name: c.name || null,
        pushname: c.notify || c.verifiedName || null,
        number: String(c.id || '').split('@')[0].split(':')[0] || null,
        isBusiness: Boolean(c.verifiedName)
      })));
    }));
  server.tool('whatsapp_list_groups', 'List WhatsApp groups visible to the linked client.', { limit: z.number().int().min(1).max(100).default(50) }, async ({ limit }) =>
    runWaOp('whatsapp_list_groups', { limit }, async step => {
      needReady(); step('groupFetchAllParticipating');
      let groups = [];
      try {
        const participating = await withTimeout(sock.groupFetchAllParticipating(), 20000, 'listGroups:groupFetchAllParticipating');
        groups = Object.values(participating || {}).map(g => ({
          id: g.id,
          name: g.subject || null,
          unreadCount: store.getChat(g.id)?.unreadCount ?? null,
          participantCount: Array.isArray(g.participants) ? g.participants.length : null
        }));
        store.upsertChats(groups.map(g => ({ id: g.id, name: g.name })));
      } catch (err) {
        step('groupFetch-failed-store-fallback', { error: err?.message || String(err) });
        groups = store.listGroups(limit).map(c => ({
          id: c.id,
          name: c.name || null,
          unreadCount: c.unreadCount ?? null,
          participantCount: null
        }));
      }
      return out(groups.slice(0, limit));
    }));
  server.tool('whatsapp_send_message', 'Send a text message. Use only after the user explicitly approves the exact recipient and exact message text.', { chatId: z.string(), message: z.string().min(1).max(4096) }, async ({ chatId, message }) =>
    runWaOp('whatsapp_send_message', { chat: maskId(chatId), messageLength: message.length }, async step => {
      needReady();
      return out(await sendWhatsAppMessage(step, chatId, message));
    }));
  server.tool('whatsapp_reply_message', 'Reply to a specific message. Use only after the user explicitly approves the exact recipient and exact reply text.', { chatId: z.string(), messageId: z.string(), message: z.string().min(1).max(4096) }, async ({ chatId, messageId, message }) =>
    runWaOp('whatsapp_reply_message', { chat: maskId(chatId), messageLength: message.length }, async step => {
      needReady(); step('store-findMessage');
      const jid = normalizeJid(chatId);
      const target = store.findMessage(jid, messageId);
      if (!target) throw new Error('Target message not found in currently available messages');
      step('reply');
      const result = await sendWhatsAppMessage(step, jid, message, target.raw);
      return out({ ...result, inReplyTo: messageId });
    }));
  server.tool('whatsapp_post_status', 'Post a WhatsApp Status (text, image or video). Use only after the user explicitly approves the exact status content. Media can be an https imageUrl/videoUrl or mediaBase64 with mediaType. Audience defaults to known contacts.', {
    text: z.string().min(1).max(700).optional(),
    caption: z.string().max(1024).optional(),
    imageUrl: z.string().url().optional(),
    videoUrl: z.string().url().optional(),
    mediaBase64: z.string().optional(),
    mediaType: z.enum(['image', 'video']).optional(),
    backgroundColor: z.string().optional(),
    font: z.number().int().min(0).max(9).optional(),
    audienceJids: z.array(z.string()).max(1000).optional()
  }, async (args) =>
    runWaOp('whatsapp_post_status', { kind: args.text ? 'text' : args.imageUrl || args.mediaType === 'image' ? 'image' : 'video' }, async step => {
      needReady();
      return out(await postWhatsAppStatus(step, args));
    }));
  server.tool('whatsapp_list_status', 'List WhatsApp Status posts currently in the store (synced/live), newest first, with poster name and caption.', { limit: z.number().int().min(1).max(100).default(50) }, async ({ limit }) =>
    runWaOp('whatsapp_list_status', { limit }, async step => {
      needReady(); step('store-listStatus');
      const msgs = store.getMessages('status@broadcast', limit)
        .sort((a, b) => b.timestamp - a.timestamp)
        .map(m => ({ id: m.id, poster: m.pushName || null, author: m.author, caption: m.body, type: m.type, hasMedia: m.hasMedia, timestamp: m.timestamp, fromMe: m.fromMe }));
      return out(msgs);
    }));
  server.tool('whatsapp_delete_status', 'Delete one of your own WhatsApp Status posts by messageId (from whatsapp_post_status or whatsapp_list_status). Use only after the user explicitly approves deleting that status.', { messageId: z.string().min(1) }, async ({ messageId }) =>
    runWaOp('whatsapp_delete_status', {}, async step => {
      needReady(); step('deleteStatus');
      const own = sock?.user?.id ? normalizeJid(sock.user.id) : null;
      const key = { remoteJid: 'status@broadcast', fromMe: true, id: messageId, participant: own };
      await withTimeout(sock.sendMessage('status@broadcast', { delete: key }), 30000, 'deleteStatus:sendMessage');
      return out({ deleted: true, messageId });
    }));
  server.tool('whatsapp_save_contact', 'Save a contact name in WhatsApp (syncs to the phone) for a number/chat id. Use only with a name the person gave or the user approved.', { chatId: z.string(), name: z.string().min(1).max(100) }, async ({ chatId, name }) =>
    runWaOp('whatsapp_save_contact', { chat: maskId(chatId) }, async step => {
      needReady(); step('saveContact');
      const jid = normalizeJid(chatId);
      if (!jid.endsWith('@s.whatsapp.net')) throw new Error('Contact saving needs a phone-number chat id (@s.whatsapp.net), not a group or privacy id');
      const parts = name.trim().split(/\s+/);
      await withTimeout(sock.addOrEditContact(jid, {
        fullName: name.trim(),
        firstName: parts[0],
        saveOnPrimaryAddressbook: true
      }), 30000, 'saveContact:addOrEditContact');
      store.upsertContacts([{ id: jid, name: name.trim() }]);
      scheduleStoreSave();
      return out({ saved: true, chatId: jid, name: name.trim() });
    }));
  return server;
}

const app = express();
app.use(express.json({ limit: '25mb' }));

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
