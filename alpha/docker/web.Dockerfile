# Agents Anywhere Alpha Web workbench (`alpha/web-alpha`) container image.
# Build context MUST be the repository root (`.` / `../..` from `alpha/docker/compose.alpha.yml`)
# matching `.github/workflows/alpha-release.yml`.
FROM node:22-alpine AS builder
WORKDIR /repo
RUN corepack enable

ARG NEXT_PUBLIC_AA_CHANNEL=alpha
ARG NEXT_PUBLIC_AA_CLOUD_URL=https://alpha.agents-anywhere.com/api/control
ARG NEXT_PUBLIC_AA_CONTROL_URL=/api/control
ARG YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org
ARG COREPACK_NPM_REGISTRY=https://registry.npmjs.org
ENV NEXT_PUBLIC_AA_CHANNEL=$NEXT_PUBLIC_AA_CHANNEL
ENV NEXT_PUBLIC_AA_CLOUD_URL=$NEXT_PUBLIC_AA_CLOUD_URL
ENV NEXT_PUBLIC_AA_CONTROL_URL=$NEXT_PUBLIC_AA_CONTROL_URL
ENV YARN_NPM_REGISTRY_SERVER=$YARN_NPM_REGISTRY_SERVER
ENV YARN_REGISTRY=$YARN_NPM_REGISTRY_SERVER
ENV COREPACK_NPM_REGISTRY=$COREPACK_NPM_REGISTRY
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV NEXT_TELEMETRY_DISABLED=1

COPY alpha/vendor/aap ./alpha/vendor/aap
WORKDIR /repo/alpha/vendor/aap
RUN --mount=type=cache,target=/usr/local/share/.cache/yarn \
    --mount=type=cache,target=/root/.cache/node/corepack \
    corepack yarn install --non-interactive --ignore-scripts --no-lockfile \
    && corepack yarn --cwd packages/aap-ts build

WORKDIR /repo
COPY alpha/web-alpha/package.json alpha/web-alpha/.yarnrc.yml ./alpha/web-alpha/

WORKDIR /repo/alpha/web-alpha
RUN --mount=type=cache,target=/root/.yarn/berry/cache \
    --mount=type=cache,target=/root/.cache/node/corepack \
    rm -f /root/.yarn/berry/cache/@anywhere-labs-aap*.zip \
    && yarn install --no-immutable

WORKDIR /repo
COPY changelog ./changelog
COPY alpha/contracts ./alpha/contracts
COPY alpha/web-alpha ./alpha/web-alpha
WORKDIR /repo/alpha/web-alpha
RUN yarn build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=builder /repo/alpha/web-alpha/.next/standalone ./
COPY --from=builder /repo/alpha/web-alpha/.next/static ./.next/static
COPY --from=builder /repo/alpha/web-alpha/public ./public

EXPOSE 3000
CMD ["node", "server.js"]
