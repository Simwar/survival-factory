FROM oven/bun:1-alpine

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY public ./public

ENV NODE_ENV=production PORT=80

# The platform runs containers as uid 1000, which is the image's `bun` user.
USER bun
EXPOSE 80
CMD ["bun", "src/server.ts"]
