# Offview cloud renderer: headless Chromium with the unpacked extension, driven by server.mjs.
FROM node:24.12.0-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers NODE_ENV=production
WORKDIR /opt/offview/render
COPY cloud/render/package.json cloud/render/package-lock.json ./
RUN npm ci --omit=dev && npx playwright-core install --with-deps chromium \
  && apt-get update && apt-get install -y --no-install-recommends fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/* /root/.npm \
  && useradd --create-home --uid 1001 render
COPY extension /opt/offview/extension
COPY cloud/render/server.mjs ./
USER render
EXPOSE 8080
CMD ["node", "server.mjs"]
