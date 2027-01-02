# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:26-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY bin ./bin
RUN npm ci
COPY . .
RUN npm run build
RUN mkdir -p /tmp/pkg && npm pack --pack-destination /tmp/pkg

FROM ${NODE_IMAGE} AS installer
WORKDIR /install
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /tmp/pkg/keel-agent-*.tgz /tmp/app.tgz
RUN npm install -g /tmp/app.tgz && rm -f /tmp/app.tgz

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY --from=installer /usr/local /usr/local
ENV KEEL_PORT=8787
ENV KEEL_HOST=0.0.0.0
ENV KEEL_DATA_DIR=/app/.pi-web
RUN mkdir -p /app/.pi-web && chown -R node:node /app
EXPOSE 8787
VOLUME ["/app/.pi-web"]
USER node
ENTRYPOINT ["pi-web-ui"]
CMD ["--no-browser"]
