// In-memory store for Baileys events. Baileys has no built-in persistent
// store in v7, so chats/contacts/messages are kept here, capped so a large
// account cannot exhaust the container's memory. History therefore covers
// what WhatsApp syncs to this linked device plus everything seen live since
// startup; it is not a complete cloud archive.

export const MAX_CHATS = 2000;
export const MAX_CONTACTS = 5000;
export const MAX_MESSAGES_PER_CHAT = 200;
export const MAX_MESSAGES_TOTAL = 20000;

// Accept the ids callers already use and convert to Baileys JIDs:
//   2348078142812@c.us        -> 2348078142812@s.whatsapp.net
//   2348078142812             -> 2348078142812@s.whatsapp.net
//   120363...@g.us            -> unchanged (group)
//   123456789@lid             -> unchanged (privacy id)
//   x@s.whatsapp.net          -> unchanged (device suffix stripped)
export function normalizeJid(input) {
  const s = String(input ?? '').trim();
  if (!s) return s;
  if (s.endsWith('@g.us') || s.endsWith('@lid') || s.endsWith('@newsletter') || s.endsWith('@broadcast')) return s;
  if (s.endsWith('@c.us')) return `${s.slice(0, -5).replace(/\D/g, '')}@s.whatsapp.net`;
  if (s.endsWith('@s.whatsapp.net')) {
    const user = s.slice(0, -'@s.whatsapp.net'.length).split(':')[0].replace(/\D/g, '');
    return `${user}@s.whatsapp.net`;
  }
  const digits = s.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : s;
}

export function isGroupJid(jid) {
  return String(jid || '').endsWith('@g.us');
}

// Extract plain text from a Baileys message content object.
export function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  const m = message.ephemeralMessage?.message || message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message || message.documentWithCaptionMessage?.message || message;
  return m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    '';
}

export function messageType(message) {
  if (!message || typeof message !== 'object') return 'unknown';
  const m = message.ephemeralMessage?.message || message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message || message;
  const key = Object.keys(m).find(k => k !== 'messageContextInfo');
  return key || 'unknown';
}

const MEDIA_TYPES = new Set(['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']);

export function normalizeMessage(raw) {
  if (!raw?.key?.remoteJid || !raw?.key?.id) return null;
  const type = messageType(raw.message);
  const context = raw.message?.extendedTextMessage?.contextInfo ||
    raw.message?.imageMessage?.contextInfo || raw.message?.videoMessage?.contextInfo || null;
  return {
    id: raw.key.id,
    chatId: raw.key.remoteJid,
    from: raw.key.fromMe ? 'me' : (raw.key.participant || raw.key.remoteJid),
    to: raw.key.remoteJid,
    author: raw.key.participant || null,
    body: extractText(raw.message),
    type,
    timestamp: Number(raw.messageTimestamp) || 0,
    fromMe: Boolean(raw.key.fromMe),
    hasMedia: MEDIA_TYPES.has(type),
    quotedMessageId: context?.stanzaId || null,
    pushName: raw.pushName || null,
    raw
  };
}

export function createStore(caps = {}) {
  const maxChats = caps.maxChats ?? MAX_CHATS;
  const maxContacts = caps.maxContacts ?? MAX_CONTACTS;
  const maxPerChat = caps.maxMessagesPerChat ?? MAX_MESSAGES_PER_CHAT;
  const maxTotal = caps.maxMessagesTotal ?? MAX_MESSAGES_TOTAL;

  const chats = new Map(); // jid -> chat
  const contacts = new Map(); // jid -> contact
  const messages = new Map(); // chatJid -> Map(id -> normalized)
  let messageTotal = 0;

  function trimChats() {
    if (chats.size <= maxChats) return;
    const sorted = [...chats.values()].sort((a, b) => (a.conversationTimestamp || 0) - (b.conversationTimestamp || 0));
    for (const chat of sorted.slice(0, chats.size - maxChats)) chats.delete(chat.id);
  }

  function trimMessages() {
    while (messageTotal > maxTotal) {
      // Evict the oldest message overall (first entry of the oldest chat list).
      let oldestChat = null;
      let oldestTs = Infinity;
      for (const [chatId, byId] of messages) {
        const first = byId.values().next().value;
        if (first && first.timestamp < oldestTs) { oldestTs = first.timestamp; oldestChat = chatId; }
      }
      if (!oldestChat) break;
      const byId = messages.get(oldestChat);
      byId.delete(byId.keys().next().value);
      messageTotal -= 1;
      if (byId.size === 0) messages.delete(oldestChat);
    }
  }

  return {
    upsertChats(list = []) {
      for (const chat of list) {
        if (!chat?.id) continue;
        const prev = chats.get(chat.id) || {};
        chats.set(chat.id, { ...prev, ...chat });
      }
      trimChats();
    },
    updateChats(list = []) {
      for (const chat of list) {
        if (!chat?.id) continue;
        const prev = chats.get(chat.id) || { id: chat.id };
        chats.set(chat.id, { ...prev, ...chat });
      }
      trimChats();
    },
    upsertContacts(list = []) {
      for (const contact of list) {
        if (!contact?.id) continue;
        const prev = contacts.get(contact.id) || {};
        contacts.set(contact.id, { ...prev, ...contact });
        if (contacts.size > maxContacts) contacts.delete(contacts.keys().next().value);
      }
    },
    addMessages(list = []) {
      for (const raw of list) {
        const msg = normalizeMessage(raw);
        if (!msg) continue;
        let byId = messages.get(msg.chatId);
        if (!byId) { byId = new Map(); messages.set(msg.chatId, byId); }
        if (!byId.has(msg.id)) messageTotal += 1;
        byId.set(msg.id, msg);
        while (byId.size > maxPerChat) {
          byId.delete(byId.keys().next().value);
          messageTotal -= 1;
        }
        // Keep the chat's recency roughly current even before chats.update.
        const chat = chats.get(msg.chatId);
        if (chat && msg.timestamp > (chat.conversationTimestamp || 0)) {
          chat.conversationTimestamp = msg.timestamp;
        }
      }
      trimMessages();
    },
    updateMessages(list = []) {
      for (const { key, update } of list) {
        if (!key?.remoteJid || !key?.id || !update) continue;
        const existing = messages.get(key.remoteJid)?.get(key.id);
        if (existing && update.message) {
          const merged = normalizeMessage({ ...existing.raw, message: update.message });
          if (merged) messages.get(key.remoteJid).set(key.id, merged);
        }
      }
    },
    listChats(limit = 20) {
      return [...chats.values()]
        .sort((a, b) => (b.conversationTimestamp || 0) - (a.conversationTimestamp || 0))
        .slice(0, limit);
    },
    getChat(jid) {
      return chats.get(jid) || null;
    },
    getMessages(chatId, limit = 30) {
      const byId = messages.get(chatId);
      if (!byId) return [];
      return [...byId.values()]
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-limit);
    },
    findMessage(chatId, messageId) {
      return messages.get(chatId)?.get(messageId) || null;
    },
    searchMessages(query, chatLimit = 20, messagesPerChat = 40) {
      const q = String(query).toLowerCase();
      const hits = [];
      for (const chat of this.listChats(chatLimit)) {
        for (const msg of this.getMessages(chat.id, messagesPerChat)) {
          if (msg.body && msg.body.toLowerCase().includes(q)) {
            hits.push({ chatId: chat.id, chatName: chat.name || null, ...publicMessage(msg) });
          }
        }
      }
      return hits.slice(0, 100);
    },
    listContacts(limit = 50) {
      return [...contacts.values()].slice(0, limit);
    },
    listGroups(limit = 50) {
      return [...chats.values()]
        .filter(c => isGroupJid(c.id))
        .sort((a, b) => (b.conversationTimestamp || 0) - (a.conversationTimestamp || 0))
        .slice(0, limit);
    },
    counts() {
      return { chats: chats.size, contacts: contacts.size, messages: messageTotal };
    },
    // Persist across redeploys so chats/contacts (and the status audience)
    // survive a restart instead of resetting to empty.
    snapshot() {
      return {
        chats: [...chats.values()],
        contacts: [...contacts.values()],
        messages: [...messages.values()].flatMap(byId => [...byId.values()].map(m => m.raw))
      };
    },
    restore(snap) {
      if (!snap || typeof snap !== 'object') return;
      this.upsertChats(snap.chats || []);
      this.upsertContacts(snap.contacts || []);
      this.addMessages(snap.messages || []);
    },
    statusAudience() {
      const set = new Set();
      for (const c of contacts.values()) {
        const jid = normalizeJid(c.id);
        if (jid.endsWith('@s.whatsapp.net')) set.add(jid);
      }
      for (const c of chats.values()) {
        const jid = normalizeJid(c.id);
        if (jid.endsWith('@s.whatsapp.net')) set.add(jid);
      }
      return [...set];
    }
  };
}

export function publicMessage(msg) {
  const { raw, ...rest } = msg;
  return rest;
}
