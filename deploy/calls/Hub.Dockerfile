FROM node:24-alpine AS web
WORKDIR /app
COPY packages/contracts packages/contracts
COPY packages/react packages/react
COPY packages/web packages/web
RUN npm --prefix packages/web ci && npm --prefix packages/web run build

FROM node:24-alpine AS hub
WORKDIR /app
COPY package*.json ./
COPY packages packages
COPY src src
COPY ops ops
COPY deploy/calls/server.ts deploy/calls/server.ts
RUN npm ci --omit=dev
CMD ["node", "--import", "./deploy/calls/server.ts", "src/main.ts"]

FROM node:24-alpine AS phone
WORKDIR /app
COPY packages/dashboard packages/dashboard
COPY --from=web /app/packages/web/dist public
CMD ["node", "packages/dashboard/src/main.ts", "--public-dir", "public", "--spa"]
