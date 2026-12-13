# Stage 1: Build TypeScript backend
FROM node:22-alpine AS builder
WORKDIR /app/backend

COPY backend/package*.json ./
RUN npm ci

COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build

# Stage 2: Production runtime (Backend + Static Frontend)
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV TZ=America/Belem

COPY backend/package*.json ./backend/
RUN cd backend && npm ci --omit=dev

COPY --from=builder /app/backend/dist ./backend/dist
COPY frontend ./frontend

EXPOSE 3000

CMD ["node", "backend/dist/server.js"]
