FROM node:24-bookworm AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY *.js dispatch.cc ./
COPY factories ./factories
RUN npm run build && npm test && node check-seat.js && node --test test_craft.js test_defer.js && node --test test_bootstrap.js && node --test test_k185.js test_js_augment.js test_direct_web.js test_native_dispatch.js test_native_graph.js test_self_ext.js && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dispatch.node ./dispatch.node
COPY package.json index.js synthesis.js pilot.js operators.js kimi.js seat.js pipe.js room.js craft.js bootstrap.js k185.js self_ext.js ./
USER node
CMD ["node","room.js"]
