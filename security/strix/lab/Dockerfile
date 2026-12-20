ARG LAB_NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
FROM ${LAB_NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY docs ./docs
COPY migrations ./migrations
COPY test/fixtures/exchange-schema.sql ./test/fixtures/exchange-schema.sql
COPY security/strix/lab ./security/strix/lab
ENV NODE_ENV=production
USER node
CMD ["node", "src/server.js"]
