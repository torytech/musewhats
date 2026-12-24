# Baileys engine: direct WhatsApp protocol over WebSocket, no browser.
# The previous whatsapp-web.js + Puppeteer/Chrome stack authenticated and
# reached ready, but every in-page operation hung until timeout while the
# container sat idle, so the browser is gone entirely.
FROM node:22-bookworm-slim

# Railway mounts the session volume at /data root-owned, and the app must
# write Baileys auth state there. Run as root, as before.
USER root

WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
# Every local module imported by index.js must be copied explicitly
# (PR #6 lesson: a missing ops.js crash-looped the deployment).
COPY server/index.js server/ops.js server/store.js ./
EXPOSE 3000
CMD ["npm", "start"]
