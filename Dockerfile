FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY packages ./packages
COPY ops ./ops

ENV NODE_ENV=production
ENV COMMS_HUB_CONFIG=/data/comms.config.json
EXPOSE 4740

CMD ["node", "src/main.ts"]
