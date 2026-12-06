FROM node:22-alpine AS builder
WORKDIR /repo
RUN corepack enable

ARG NEXT_PUBLIC_AA_CONTROL_URL=/api/control
ENV NEXT_PUBLIC_AA_CONTROL_URL=$NEXT_PUBLIC_AA_CONTROL_URL
ENV NEXT_TELEMETRY_DISABLED=1

COPY vendor/aap ./vendor/aap
COPY web-v3 ./web-v3

WORKDIR /repo/web-v3
RUN yarn install --no-immutable
RUN yarn build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=builder /repo/web-v3/.next/standalone ./
COPY --from=builder /repo/web-v3/.next/static ./.next/static
COPY --from=builder /repo/web-v3/public ./public

EXPOSE 3000
CMD ["node", "server.js"]
