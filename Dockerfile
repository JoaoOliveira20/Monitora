FROM node:22.14-alpine AS development

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY config/targets.example.json ./config/targets.example.json

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

CMD ["npm", "run", "dev"]

FROM node:22.14-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY config/targets.example.json ./config/targets.example.json

RUN npm run build

FROM node:22.14-alpine AS production

WORKDIR /app

ENV NODE_ENV=production
ENV MONITORA_DB_PATH=/app/data/monitora.db

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/config/targets.example.json ./config/targets.example.json

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

CMD ["node", "dist/index.js"]
