# MuseWhats 0.2.0

MuseWhats is a self-hostable remote MCP server that lets Meta Muse or another compatible MCP client inspect a personal WhatsApp account through a linked-device session.

## What changed in 0.2.0

- Remote MCP over Streamable HTTP at `/mcp`, suitable for a cloud-hosted Muse custom connector.
- Dual authentication on `/mcp`: an Auth0 OAuth access token (with `whatsapp:read` / `whatsapp:write` scopes), or `MUSEWHATS_API_KEY` as a bearer token. The API key grants full read/write access to every tool, so treat it like a password and use a random secret of at least 32 characters.
- Persistent WhatsApp Web session storage under `/data/.wwebjs_auth`.
- `/health` endpoint for deployment health checks.
- Existing read/search/list and send/reply tools retained.

## Deploy to Railway

1. Put this project in a private GitHub repository. Keep `.env` files and credentials out of Git.
2. Create a Railway project from that repository. The included `Dockerfile` and `railway.json` configure the service.
3. Add a Railway Volume mounted at `/data`. This is essential. Without it, a redeploy can erase the WhatsApp linked-device session.
4. Add variable `MUSEWHATS_API_KEY` with a random secret of at least 32 characters. Set `WHATSAPP_DATA_PATH=/data`.
5. Deploy. Wait for `/health` to return JSON.
6. Open `https://YOUR-RAILWAY-DOMAIN/qr?key=<MUSEWHATS_API_KEY>` in a browser and scan the QR image using WhatsApp > Linked devices > Link a device. The page refreshes the QR automatically. (The QR also still prints in the deployment logs.) Do not share the QR code, that link, or the API key; anyone with the link can link a device while a QR is active.
7. Your MCP endpoint is `https://YOUR-RAILWAY-DOMAIN/mcp`.

## Connect Meta Muse

In Muse, ask it to create a Custom Connector with:

- Name: MuseWhats
- Transport: remote Streamable HTTP
- URL: `https://YOUR-RAILWAY-DOMAIN/mcp`
- Authentication: Bearer token / Authorization header
- Header: `Authorization: Bearer YOUR_MUSEWHATS_API_KEY`

If Muse offers a secure credentials field, enter the token there. Do not paste it into an ordinary chat. If the Muse custom-connector flow in your account does not support bearer headers, this deployment cannot authenticate to it as configured; do not remove authentication to work around that.

After connecting, ask Muse to list the available tools, then test with `whatsapp_status` and a read-only chat listing before enabling any write actions.

## Tools

- `whatsapp_status`
- `whatsapp_diagnostics` (read-only; per-probe timeouts, never hangs)
- `whatsapp_list_chats`
- `whatsapp_get_messages`
- `whatsapp_search_messages`
- `whatsapp_list_contacts`
- `whatsapp_list_groups`
- `whatsapp_send_message`
- `whatsapp_reply_message`

Sending and replying must happen only after you approve the exact recipient and exact message text. The server itself does not infer consent from a vague request.

WhatsApp operations are serialized, logged step-by-step (numbers masked, bodies never logged), and fail fast after 60 seconds naming the hung step instead of hanging until the Puppeteer protocol timeout. If a send outcome is uncertain, the server verifies against recent chat history before reporting, and says so explicitly rather than claiming success or failure. When operations hang while status shows connected, run `whatsapp_diagnostics` first and check the `[MuseWhats][op]` log lines.

## Important limitations and risks

This uses `whatsapp-web.js`, an unofficial WhatsApp Web automation library. It is not Meta's official WhatsApp Business Platform API. WhatsApp Web changes can break it, and use may carry account or terms-of-service risk. Consider a secondary account rather than your primary account.

WhatsApp Web exposes only the chats and message history it makes available to the linked client. This is not a complete searchable cloud archive. The server keeps a live browser session running, so use a persistent host and persistent volume. Protect the endpoint and token as you would a password. Anyone with the token can access the tools exposed by this server.

This release does not implement editing or deleting messages, publishing WhatsApp Status, media sending, or group administration. Those actions should be added separately with explicit confirmation safeguards.
