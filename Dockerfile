FROM node:24-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright HOST=0.0.0.0 PORT=3000 DATA_DIR=/data REMOTE_BROWSER=1
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund && npm run build \
    && ./node_modules/.bin/playwright install --with-deps --no-shell chromium \
    && apt-get update && apt-get install -y --no-install-recommends xvfb xauth x11vnc \
    && rm -rf /var/lib/apt/lists/* && mkdir -p /tmp/.X11-unix /data \
    && chmod 1777 /tmp/.X11-unix && chown node:node /data
COPY *.js ./
COPY public/ public/
COPY test/ test/
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1))"
CMD ["xvfb-run","-a","-s","-screen 0 1152x850x24 -nolisten tcp","node","server.js"]
