FROM node:24-bookworm-slim AS verified
WORKDIR /app
COPY --chmod=0444 package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
# A private installation may have mode 0600 files. Grant the runtime read
# access inside the image without relaxing permissions on the host.
COPY --chmod=0444 report.mjs queue.mjs http.mjs screenshot.mjs server.mjs feedback.test.mjs ./
USER node
RUN --network=none node --test feedback.test.mjs

FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir -p /data/queue && chown node:node /data/queue && chmod 700 /data/queue
COPY --from=verified /app/node_modules ./node_modules
COPY --from=verified --chmod=0444 /app/report.mjs /app/queue.mjs /app/http.mjs /app/screenshot.mjs /app/server.mjs ./
USER node
ENV FEEDBACK_BIND=0.0.0.0 FEEDBACK_DB=/data/queue/feedback.sqlite BEHIND_PROXY=1
CMD ["node", "server.mjs"]
