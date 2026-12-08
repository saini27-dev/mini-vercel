# Mini Vercel

Mini Vercel is a local, self-hosted deployment platform. Connect a GitHub repository, build it in a constrained Docker container, and serve static output from a project subdomain. The Bun-workspaces monorepo contains the Next.js dashboard, Hono API, BullMQ worker, proxy, database, shared validation, encryption helpers, and CLI.

## Requirements

- Bun 1.1+
- Docker Desktop with Compose and a running Docker Engine
- A GitHub OAuth App for sign-in; GitHub webhooks and GitLab webhook/PAT configuration are optional
- Node.js 18+ for the npm CLI and the key-generation command below

## Local setup

1. Copy `.env.example` to `.env`. Replace all `replace-with-...` values. Generate separate 32-byte hex values for `SESSION_SECRET` and `ENCRYPTION_KEY`; also choose a random webhook secret. For each hex key, run:

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Keep `.env` private and out of version control.
2. Create a GitHub OAuth App with callback URL `http://localhost:4000/api/v1/auth/github/callback`, then set its client ID and secret in `.env`.
3. Install dependencies and start local infrastructure:

   ```sh
   bun install
   docker compose up -d
   ```
4. Apply migrations and build the isolated build image:

   ```sh
   bun run db:migrate
   docker build -t mini-vercel-builder:local -f docker/Dockerfile.builder .
   ```
5. Start the dashboard, API, worker, and proxy:

   ```sh
   bun run dev
   ```

The dashboard is at http://localhost:3000, the API at http://localhost:4000, the deployment proxy at http://localhost:8080, and the local S3 API at http://localhost:9000. The Compose object store uses RustFS's S3-compatible API and reads credentials from `MINIO_ACCESS_KEY` and `MINIO_SECRET_KEY`.

For GitHub webhooks in local development, expose port 4000 through a tunnel and configure `https://<your-tunnel>/api/v1/webhooks/github` with `GITHUB_WEBHOOK_SECRET`; subscribe to `push` and `pull_request`. For GitLab, configure `https://<your-tunnel>/api/v1/webhooks/gitlab`, use the same value configured as `GITLAB_WEBHOOK_SECRET`, and subscribe to Push and Merge request events. GitLab public repositories work without credentials; configure `GITLAB_TOKEN` in both the API and worker environments to deploy private repositories.

Preview SSR deployments sleep after 30 minutes idle by default. Override with a positive `PREVIEW_IDLE_MINUTES` value. The runtime health probe requests `/` and requires HTTP 200; set `SSR_HEALTH_PATH` if the app exposes a different health endpoint.

By default, local deployment URLs use `*.127-0-0-1.sslip.io` over HTTP and port 8080. Publicly trusted HTTPS requires a real domain that resolves to this server and is reachable on ports 80 and 443; certificates cannot be issued for the local loopback sslip.io setup.

To serve production deployment URLs over HTTPS, set `DEPLOY_DOMAIN` to a domain you control, set `DEPLOY_PROTOCOL=https`, leave `PROXY_PUBLIC_PORT` empty, and set `NEXT_PUBLIC_DEPLOY_DOMAIN` to the same domain. Then point the domain at the server, start Caddy with `docker compose --profile edge up -d caddy`, and add/verify any custom domains in the dashboard. Caddy redirects HTTP to HTTPS and obtains certificates on demand for verified custom domains and active Mini Vercel deployment hosts. New deployments and dashboard links will then use HTTPS. Verified custom domains are used for production deployment URLs and the project **Visit site** link. Existing deployment links are upgraded in the dashboard when `NEXT_PUBLIC_DEPLOY_PROTOCOL=https`. Do not enable HTTPS mode until DNS, Caddy, and the public ports are configured, or the generated links will not be reachable.

## Features

- GitHub OAuth, repository import, project settings, and signed/idempotent push webhooks.
- GitLab project import by namespace path, token-verified/idempotent push and merge-request webhooks, and preview cleanup when a merge request closes.
- Root `package.json` framework detection (Vite → static, Next.js → SSR), lockfile-keyed npm and Next.js build caches, and sandboxed Docker builds with 512 MiB/1 CPU limits.
- Live SSE build and SSR runtime logs, deployment history/cancellation, atomic active-deployment swaps and instant rollback, and retention of the latest five ready deployments plus the active deployment.
- Per-project AES-256-GCM encrypted environment variables. Values are masked from build logs; forked pull-request previews do not receive project secrets.
- Pull-request/merge-request preview deployments, with unique URLs, preview-only environment variables, and automatic sleep after 30 minutes idle (the next request queues a wake-up and returns a retry page).
- Verified custom domains with optional on-demand TLS through Caddy. Public certificate issuance requires real, publicly reachable DNS; local loopback domains cannot receive publicly trusted certificates.
- Next.js SSR deployments using per-deployment runtime containers; the worker verifies Next.js is present before starting the runtime. Vite and other frontend apps should use static deployment mode.
- Daily request/response-byte/error analytics, status-code groups, and top paths, recorded at the deployment proxy.
- Branded 404/502/503 pages for missing, unavailable, or sleeping deployments.
- Workspace membership and invites, plus a local-folder CLI uploader. After publishing the `mini-vercel` package, run `npx mini-vercel login <token>` once and `npx mini-vercel deploy <project-id> [directory]`; source uploads omit `.env*`, `node_modules`, `.git`, and generated output, and are limited to 100 MiB/10,000 files. Node.js 18+ is required for the npm CLI.

The CLI can also be run in the workspace with `bun apps/cli/src/index.ts login <token>` and `bun apps/cli/src/index.ts deploy <project-id> [directory]`. It uploads source files directly as multipart data rather than creating a local zip.

## Security and scope

Builds run as non-root with resource limits, a read-only root filesystem, and no Docker socket mounted into the build container. The worker itself needs access to the Docker Engine to create build and SSR containers. Outbound build networking is not allow-listed, so this is a learning project and is **not safe to expose as a public multi-tenant service** without further isolation and security work. Protect the Docker daemon, MinIO credentials, GitHub credentials, and `.env`; do not commit secrets. Use strong, unique local credentials rather than the development defaults.

Custom-domain TLS requires a public hostname; DNS verification and TLS cannot be fully exercised on localhost. End-to-end deploys also require Docker, GitHub configuration, and the local Postgres, Redis, and MinIO services.
