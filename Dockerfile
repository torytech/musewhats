# Official Puppeteer image matching puppeteer 24.38.0, the exact version
# whatsapp-web.js 1.34.8 pins. It ships the Chrome for Testing build that
# Puppeteer 24.38.0 was tested against, plus its system dependencies and
# Node. The previous node:22-bookworm-slim + apt chromium pairing gave
# Puppeteer a much older Chromium than its CDP protocol expects: WhatsApp
# authenticated and reached ready, but every page evaluate (getState,
# getNumberId, send) hung until timeout while the container sat idle.
FROM ghcr.io/puppeteer/puppeteer:24.38.0

# Railway mounts the session volume at /data root-owned, and the app must
# write the WhatsApp session there; the image default user (pptruser)
# cannot. Run as root (the app already launches Chrome with --no-sandbox).
USER root

# Chrome bundled in the image lives in pptruser's cache. Running as root
# changes HOME to /root, so Puppeteer otherwise looks in
# /root/.cache/puppeteer and fails with "Could not find Chrome ...
# cache path is incorrectly configured". Pin the cache dir explicitly.
ENV PUPPETEER_CACHE_DIR=/home/pptruser/.cache/puppeteer

# Use the Chrome bundled in the image; do not download another browser
# during npm install, and do not point at /usr/bin/chromium (does not exist
# in this image).
ENV PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm install --omit=dev
COPY server/index.js server/ops.js ./
EXPOSE 3000
CMD ["npm", "start"]
