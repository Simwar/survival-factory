FROM oven/bun:1-alpine

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production PORT=80

# The platform runs containers as uid 1000, which is the image's `bun` user.
USER bun
EXPOSE 80
CMD ["bun", "src/server.ts"]
