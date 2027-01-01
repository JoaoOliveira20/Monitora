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

FROM node:22.14-alpine AS web-build

WORKDIR /app/web

COPY web/package*.json ./
RUN npm ci

COPY web ./
RUN npm run build

FROM node:22.14-alpine AS production

WORKDIR /app

ENV NODE_ENV=production
ENV MONITORA_DB_PATH=/app/data/monitora.db
ENV HTTP_HOST=0.0.0.0
ENV MONITORA_ADMIN_ENABLED=true

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/config/targets.example.json ./config/targets.example.json
COPY --from=web-build /app/web/dist ./web/dist

RUN mkdir -p /app/data && chown -R node:node /app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "const p=process.env.HTTP_PORT; if(!p) process.exit(0); fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

USER node

CMD ["node", "dist/index.js"]
