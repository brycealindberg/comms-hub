FROM node:24-alpine AS web
WORKDIR /app
COPY packages/web/package*.json ./packages/web/
RUN npm --prefix packages/web ci
COPY package.json tsconfig.json ./
COPY packages ./packages
RUN npm run web:build

FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json comms.config.example.json ./
COPY packages ./packages
RUN npm ci --omit=dev
COPY src ./src
COPY ops ./ops
COPY --from=web /app/packages/web/dist ./packages/web/dist
COPY --from=web /app/packages/web/dist-contractor ./packages/web/dist-contractor

ENV NODE_ENV=production \
    COMMS_HUB_CONFIG=/app/comms.config.json \
    COMMS_HUB_HOST=0.0.0.0 \
    COMMS_HUB_PORT=4740 \
    COMMS_HUB_DB_PATH=/data/comms-hub.sqlite \
    COMMS_HUB_MEDIA_DIR=/data/media
EXPOSE 4740 4741
CMD ["node", "src/main.ts"]
