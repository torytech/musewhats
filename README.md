# MuseWhats

**New here? Use the simple setup page: https://torytech.github.io/musewhats/**

It walks you through creating GitHub and Railway accounts, deploying your own copy, scanning the WhatsApp QR code, and connecting it to Muse, step by step.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template?template=https%3A%2F%2Fgithub.com%2Ftorytech%2Fmusewhats&envs=MUSEWHATS_API_KEY%2CWHATSAPP_DATA_PATH&MUSEWHATS_API_KEYDesc=Paste%20a%20random%20secret%20of%20at%20least%2032%20characters&WHATSAPP_DATA_PATHDesc=Type%20%2Fdata%20exactly&WHATSAPP_DATA_PATHDefault=%2Fdata)

After deploying, add a Railway Volume mounted at `/data` and generate a public domain under Settings, Networking. Then open `https://YOUR-RAILWAY-DOMAIN/qr?key=<MUSEWHATS_API_KEY>` and scan it with WhatsApp, Linked devices.

---

## About

MuseWhats is a self-hostable remote MCP server that lets Meta Muse or another compatible MCP client inspect a personal WhatsApp account through a linked-device session.



## What changed in 0.3.0



- **Engine replaced: Baileys instead of whatsapp-web.js.** The old stack drove a real WhatsApp Web page in headless Chrome; it authenticated and reached ready, but every in-page operation (send, list, diagnostics probes) hung until timeout while the container sat idle. Baileys speaks the WhatsApp multi-device protocol directly over WebSocket: no browser, no Chromium, far lighter.

- Same external contract: remote MCP over Streamable HTTP at `/mcp`, dual authentication (Auth0 OAuth token with `whatsapp:read` / `whatsapp:write` scopes, or `MUSEWHATS_API_KEY` as a bearer token), `/health`, and the protected `/qr` + `/qr.png` pairing page. The API key grants full read/write access to every tool, so treat it like a password and use a random secret of at least 32 characters.

- Same tool names and schemas. Chat ids are now Baileys JIDs (`<number>@s.whatsapp.net`, `<id>@g.us`, `<id>@lid`); legacy `<number>@c.us` and bare numbers are still accepted as input and converted.

- Persistent Baileys auth state under `/data/baileys-auth` (override with `WHATSAPP_AUTH_PATH`). The old `/data/.wwebjs_auth` browser profile is ignored and can be deleted. **Upgrading requires one fresh QR pairing.**

- Chats, contacts and messages are kept in a capped in-memory store fed by history sync and live events (max 2,000 chats, 5,000 contacts, 200 messages per chat, 20,000 messages total).



## Deploy to Railway



1. Put this project in a private GitHub repository. Keep `.env` files and credentials out of Git.

2. Create a Railway project from that repository. The included `Dockerfile` and `railway.json` configure the service.

3. Add a Railway Volume mounted at `/data`. This is essential. Without it, a redeploy can erase the WhatsApp linked-device session.

4. Add variable `MUSEWHATS_API_KEY` with a random secret of at least 32 characters. Set `WHATSAPP_DATA_PATH=/data`.

5. Deploy. Wait for `/health` to return JSON.

6. Open `https://YOUR-RAILWAY-DOMAIN/qr?key=<MUSEWHATS_API_KEY>` in a browser and scan the QR image using WhatsApp > Linked devices > Link a device. The page refreshes the QR automatically. Do not share the QR code, that link, or the API key; anyone with the link can link a device while a QR is active.

7. Your MCP endpoint is `https://YOUR-RAILWAY-DOMAIN/mcp`.



If the session is ever logged out from the phone, the server clears the dead auth state and presents a fresh QR automatically. To force a reset, set `RESET_WHATSAPP_SESSION=true` for one deploy, then unset it.



## Connect Meta Muse



In Muse, ask it to create a Custom Connector with:



- Name: MuseWhats

- Transport: remote Streamable HTTP

- URL: `https://YOUR-RAILWAY-DOMAIN/mcp`

- Authentication: Bearer token / Authorization header

- Header: `Authorization: Bearer <MUSEWHATS_API_KEY>`



If Muse offers a secure credentials field, enter the token there. Do not paste it into an ordinary chat. If the Muse custom-connector flow in your account does not support bearer tokens, this deployment cannot authenticate to it as configured; do not remove authentication to work around that.



After connecting, ask Muse to list the available tools, then test with `whatsapp_status` and a read-only chat listing before enabling any write actions.



## Tools



- `whatsapp_status`

- `whatsapp_diagnostics` (read-only; connection state, QR pending, store counts, never hangs)

- `whatsapp_list_chats`

- `whatsapp_get_messages`

- `whatsapp_search_messages`

- `whatsapp_list_contacts`

- `whatsapp_list_groups`

- `whatsapp_send_message`

- `whatsapp_reply_message`
- `whatsapp_post_status` (text, image or video status; media by https URL or base64)
- `whatsapp_list_status`
- `whatsapp_delete_status`



Sending and replying must happen only after you approve the exact recipient and exact message text. The server itself does not infer consent from a vague request.



WhatsApp operations are serialized, logged step-by-step (numbers masked, bodies never logged), and fail fast after 60 seconds naming the hung step. If a send outcome is uncertain, the server verifies against recent messages in the store before reporting, and says so explicitly rather than claiming success or failure. When operations misbehave while status shows connected, run `whatsapp_diagnostics` first and check the `[MuseWhats][op]` log lines.



## Status posting and scheduling

`whatsapp_post_status` posts a text, image or video status to your known contacts (or an explicit `audienceJids` list). To schedule a status, have your MCP client call it at the chosen time, for example with a Muse scheduled task: give Muse the exact text/media and time, and it posts then. Chats, contacts and recent messages are snapshotted to the volume (`store.json`) so a redeploy does not wipe the store or the status audience.

## Important limitations and risks



This uses Baileys (`@whiskeysockets/baileys`), an unofficial WhatsApp multi-device protocol library. It is not Meta's official WhatsApp Business Platform API. WhatsApp protocol changes can break it, and use may carry account or terms-of-service risk. Consider a secondary account rather than your primary account.



Read tools serve the in-memory store: history WhatsApp syncs to this linked device plus messages seen live since startup, within the caps above. This is not a complete searchable cloud archive, and a restart re-syncs rather than restoring the store from disk. Use a persistent host and persistent volume. Protect the endpoint and token as you would a password. Anyone with the token can access the tools exposed by this server.



This release does not implement editing or deleting messages, publishing WhatsApp Status, media sending, or group administration. Those actions should be added separately with explicit confirmation safeguards.
