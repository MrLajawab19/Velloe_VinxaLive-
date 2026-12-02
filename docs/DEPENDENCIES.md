# Dependencies

Every package installed in the Vinxa Live monorepo and why it exists.

## Root (`package.json` `devDependencies`)

- `typescript`: Static typechecking and compilation across all TypeScript workspaces.
- `vitest`: Fast unit and integration test runner configured across workspaces via `test.projects`.
- `eslint`: Linter catching code quality, React, Next.js, and TypeScript issues.
- `prettier`: Consistent code formatting across the repository.
- `@eslint/js`: Core JavaScript recommended ESLint ruleset for flat config.
- `typescript-eslint`: TypeScript parser and recommended ESLint rules for flat config.
- `eslint-config-next`: Official Next.js flat-config ESLint ruleset (`core-web-vitals`).
- `eslint-config-prettier`: Disables ESLint formatting rules that conflict with Prettier.
- `@types/node`: TypeScript type definitions for Node.js built-in APIs.
- `concurrently`: Runs the Fastify server and Next.js frontend concurrently in `npm run dev` across Windows (PowerShell/cmd) and POSIX shells.

## `packages/shared`

- `zod`: Runtime schema validation and inferred TypeScript types shared between server and web.

## `apps/server`

- `better-sqlite3`: Synchronous SQLite3 driver with built-in FTS5 support for local meeting storage and search.
- `@types/better-sqlite3` (`devDependencies`): TypeScript type definitions for `better-sqlite3`.
- `fastify`: Fast, low-overhead HTTP server for REST endpoints and WebSocket upgrades.
- `@fastify/websocket`: Official Fastify plugin for long-lived WebSocket connections.
- `@fastify/cors`: Restricts browser CORS access to the configured `WEB_ORIGIN`.
- `dotenv`: Loads `.env` variables from the repository root before zod validation.
- `zod`: Validates server environment variables and fixture/provider schemas.
- `@vinxa/shared`: Internal workspace package containing shared schemas and types.
- `tsx` (`devDependencies`): Runs the TypeScript server with watch mode during local development.

## `apps/web`

- `next`: React framework (App Router) powering the web application.
- `react`: UI component library required by Next.js.
- `react-dom`: DOM renderer for React required by Next.js.
- `@vinxa/shared`: Internal workspace package containing shared schemas and types.
- `tailwindcss`: Utility-first CSS framework for styling.
- `@tailwindcss/postcss` (`devDependencies`): Tailwind CSS v4 PostCSS plugin for Next.js.
- `postcss` (`devDependencies`): CSS processor required by `@tailwindcss/postcss`.
- `@types/react` (`devDependencies`): TypeScript type definitions for React.
- `@types/react-dom` (`devDependencies`): TypeScript type definitions for React DOM.
