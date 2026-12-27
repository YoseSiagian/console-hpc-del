FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY test ./test

ENV NODE_ENV=production
ENV NODE_NO_WARNINGS=1
ENV PORT=3000

EXPOSE 3000

CMD ["node", "src/server.js"]
