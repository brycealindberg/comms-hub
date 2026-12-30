# The contractor's app. The hub serves this folder on its contractor listener.
FROM node:24-alpine AS web
WORKDIR /app
COPY packages/web/package.json packages/web/package-lock.json ./packages/web/
RUN npm --prefix packages/web ci
COPY tsconfig.json ./
COPY packages ./packages
RUN npm --prefix packages/web run build:contractor

FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY packages ./packages
COPY ops ./ops
COPY --from=web /app/packages/web/dist-contractor ./packages/web/dist-contractor

ENV NODE_ENV=production
ENV COMMS_HUB_CONFIG=/data/comms.config.json
EXPOSE 4740

CMD ["node", "src/main.ts"]
