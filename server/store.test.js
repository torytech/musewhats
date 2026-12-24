import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeJid, extractText, createStore } from './store.js';
import { maskId } from './ops.js';

test('normalizeJid converts legacy and bare numbers', () => {
  assert.equal(normalizeJid('2348078142812@c.us'), '2348078142812@s.whatsapp.net');
  assert.equal(normalizeJid('2348078142812'), '2348078142812@s.whatsapp.net');
  assert.equal(normalizeJid('+234 807 814 2812'), '2348078142812@s.whatsapp.net');
  assert.equal(normalizeJid('2348078142812:5@s.whatsapp.net'), '2348078142812@s.whatsapp.net');
});

test('normalizeJid passes through group, lid and newsletter ids', () => {
  assert.equal(normalizeJid('120363012345678901@g.us'), '120363012345678901@g.us');
  assert.equal(normalizeJid('123456789012345@lid'), '123456789012345@lid');
  assert.equal(normalizeJid('120363012345678901@newsletter'), '120363012345678901@newsletter');
});

test('maskId keeps only last 4 digits and domain', () => {
  assert.equal(maskId('2348078142812@s.whatsapp.net'), '***2812@s.whatsapp.net');
  assert.equal(maskId('120363012345678901@g.us'), '***8901@g.us');
});

test('extractText handles conversation, extended and captions', () => {
  assert.equal(extractText({ conversation: 'hi' }), 'hi');
  assert.equal(extractText({ extendedTextMessage: { text: 'yo' } }), 'yo');
  assert.equal(extractText({ imageMessage: { caption: 'pic' } }), 'pic');
  assert.equal(extractText({ ephemeralMessage: { message: { conversation: 'temp' } } }), 'temp');
  assert.equal(extractText(null), '');
});

function msg(chatId, id, body, ts, fromMe = false) {
  return {
    key: { remoteJid: chatId, id, fromMe },
    message: { conversation: body },
    messageTimestamp: ts
  };
}

test('store caps messages per chat and total', () => {
  const store = createStore({ maxMessagesPerChat: 3, maxMessagesTotal: 5 });
  const chat = '2348000000001@s.whatsapp.net';
  store.addMessages([1, 2, 3, 4, 5].map(i => msg(chat, `m${i}`, `b${i}`, i)));
  assert.equal(store.getMessages(chat, 10).length, 3);
  assert.equal(store.getMessages(chat, 10)[0].id, 'm3');
  const chat2 = '2348000000002@s.whatsapp.net';
  store.addMessages([6, 7, 8].map(i => msg(chat2, `m${i}`, `b${i}`, i)));
  assert.equal(store.counts().messages, 5);
});

test('store search and findMessage', () => {
  const store = createStore();
  const chat = '2348000000001@s.whatsapp.net';
  store.upsertChats([{ id: chat, name: 'Ada', conversationTimestamp: 10 }]);
  store.addMessages([msg(chat, 'a1', 'Hello Lagos', 10), msg(chat, 'a2', 'bye', 11, true)]);
  const hits = store.searchMessages('lagos', 20, 40);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].chatName, 'Ada');
  assert.equal(hits[0].raw, undefined);
  assert.equal(store.findMessage(chat, 'a2').fromMe, true);
  assert.equal(store.listChats(10)[0].name, 'Ada');
});
