FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && npm install --global bun@1.2.4 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
ENV HOME=/tmp
USER node
