# Vinxa Live

Browser-based AI meeting notetaker built for **Escape Velocity Hackathon 2.0**.

> Phase 0 scaffold: monorepo workspaces, shared zod protocol/types, Fastify server with mock STT/LLM providers, and minimal Next.js frontend checking `/api/health`.

## Prerequisites

- **Node.js** 22+ (tested on Node `v24.13.1`)
- **npm** 10+

## Setup

1. Install dependencies from the repository root:

   ```bash
   npm install
   ```

2. Create a local environment file from `.env.example`:

   **PowerShell:**

   ```powershell
   Copy-Item .env.example .env
   ```

   **cmd / bash:**

   ```bash
   cp .env.example .env
   ```

   By default `STT_PROVIDER=mock` and `LLM_PROVIDER=mock`, so no external API keys are required.

## Run

Start both the Fastify server (`http://localhost:4000`) and Next.js web app (`http://localhost:3000`):

```bash
npm run dev
```

- Server health check: `http://localhost:4000/api/health` → `{"status":"ok"}`
- Web app: `http://localhost:3000` (displays `Server connected` when the API is reachable)

## Workspace Scripts

| Script              | Description                                                |
| ------------------- | ---------------------------------------------------------- |
| `npm run dev`       | Build `@vinxa/shared` and start server + web in watch mode |
| `npm run typecheck` | Typecheck `packages/shared`, `apps/server`, and `apps/web` |
| `npm run lint`      | Run ESLint across the monorepo                             |
| `npm test`          | Run Vitest across all workspace projects                   |
| `npm run build`     | Build `packages/shared`, `apps/server`, and `apps/web`     |
| `npm run sim`       | Placeholder (`not implemented yet`, Phase 2)               |
| `npm run seed`      | Placeholder (`not implemented yet`, Phase 6)               |

## Repository Layout

- `apps/web` — Next.js App Router + TypeScript + Tailwind CSS
- `apps/server` — Fastify + `@fastify/websocket` + provider adapters
- `apps/stt-sidecar` — Placeholder for optional local Whisper sidecar (Phase 3b)
- `packages/shared` — Shared zod schemas and TypeScript types (`@vinxa/shared`)
- `fixtures/` — Sample conversation transcript for the mock STT provider
- `docs/` — Project documentation (`DEPENDENCIES.md`)
