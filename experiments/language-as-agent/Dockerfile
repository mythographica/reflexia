FROM node:24-bookworm AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY *.js dispatch.cc ./
RUN npm run build && npm test && node check-seat.js && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json index.js synthesis.js pilot.js operators.js kimi.js seat.js pipe.js room.js ./
USER node
CMD ["node","room.js"]
