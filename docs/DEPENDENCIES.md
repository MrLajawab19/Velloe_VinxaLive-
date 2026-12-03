# Dependencies

Every package installed in the Vinxa Live monorepo and why it exists.

Vinxa Live source code is licensed under the **MIT License** ([LICENSE](../LICENSE), copyright 2026 Ayush Bardhani, Kaushal Sharma, Md. Faiz, Wishwa Pratap Chauhan).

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
- `pdfkit`: Server-side PDF document generator for meeting exports (`GET /api/meetings/:id/export.pdf`).
- `@types/pdfkit` (`devDependencies`): TypeScript type definitions for `pdfkit`.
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

## Bundled PDF Fonts (`apps/server/assets/fonts/`)

Static TTF fonts bundled with `apps/server` for PDF export (`SIL Open Font License, Version 1.1`, stored in `apps/server/assets/fonts/OFL.txt`, `4,396` bytes, SHA-256 `CEE9892F9F0CC8FE882C9E9537EE6A89621D86EE7CEAF70B02E2B2B1C25C061A`):

- **`NotoSans-Regular.ttf`** (`431,364` bytes)
  - License: SIL Open Font License 1.1 (`OFL.txt`)
  - Release / Archive path: `NotoSans-v2.015` (`NotoSans/unhinted/ttf/NotoSans-Regular.ttf`)
  - Source URL: `https://github.com/notofonts/latin-greek-cyrillic/releases/download/NotoSans-v2.015/NotoSans-v2.015.zip`
  - SHA-256: `F3961A9CDE016D41A4879AECDA1474D3A36D6BF54FA0E4643DE029CC2248B0E8`
- **`NotoSans-Bold.ttf`** (`432,376` bytes)
  - License: SIL Open Font License 1.1 (`OFL.txt`)
  - Release / Archive path: `NotoSans-v2.015` (`NotoSans/unhinted/ttf/NotoSans-Bold.ttf`)
  - Source URL: `https://github.com/notofonts/latin-greek-cyrillic/releases/download/NotoSans-v2.015/NotoSans-v2.015.zip`
  - SHA-256: `87CB2D84472A7D66DA659EE47B6CDB9552326E8C128245231F191B6AC72529D9`
- **`NotoSansDevanagari-Regular.ttf`** (`243,520` bytes)
  - License: SIL Open Font License 1.1 (`OFL.txt`)
  - Release / Archive path: `NotoSansDevanagari-v2.007` (`NotoSansDevanagari/hinted/ttf/NotoSansDevanagari-Regular.ttf`)
  - Source URL: `https://github.com/notofonts/devanagari/releases/download/NotoSansDevanagari-v2.007/NotoSansDevanagari-v2.007.zip`
  - SHA-256: `4E3C66638958C3E2AB5D37F47A8DEB89FFFEB7BE9985C665A519BBC7BA762313`
- **`NotoSansDevanagari-Bold.ttf`** (`250,176` bytes)
  - License: SIL Open Font License 1.1 (`OFL.txt`)
  - Release / Archive path: `NotoSansDevanagari-v2.007` (`NotoSansDevanagari/hinted/ttf/NotoSansDevanagari-Bold.ttf`)
  - Source URL: `https://github.com/notofonts/devanagari/releases/download/NotoSansDevanagari-v2.007/NotoSansDevanagari-v2.007.zip`
  - SHA-256: `6A09C8D797CFC803D32CDC731E809424D74CBAFF59F503DE34ADE421A08E5BC2`

## Tracked Sample Fixtures (`fixtures/`)

- **`fixtures/sample.wav`** (`320,044` bytes): Synthetic 10-second 16 kHz mono PCM16LE 440 Hz test tone generated in-repo by [scripts/generate-sample-wav.ts](file:///D:/Velloe/scripts/generate-sample-wav.ts) (no third-party audio asset).
- **`fixtures/sample-transcript.json`**: Authored in-repo sample utterances for offline `MockSttProvider` playback and tests.
