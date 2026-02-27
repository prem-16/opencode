# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Basics

- Default branch is `dev` (not `main`). Local `main` ref may not exist; use `dev` or `origin/dev` for diffs.
- Package manager: Bun 1.3.10. Use `bun` instead of `npm`/`pnpm`/`yarn`.
- Monorepo orchestrated by Turborepo.

## Commands

### Development

```bash
bun dev                        # Run OpenCode TUI against current directory
bun dev:desktop                # Run Tauri desktop app
bun dev:web                    # Run web UI dev server
```

### Build

```bash
bun turbo build                          # Build all packages
bun run --cwd packages/opencode build    # Build core package only
# Standalone CLI binary:
./packages/opencode/script/build.ts --single
```

### Type Checking

```bash
bun run typecheck              # Type-check all packages via turbo
```

### Testing

**Tests cannot run from the repo root.** Run from specific package directories:

```bash
bun test --cwd packages/opencode --timeout 30000    # Unit tests
bun run --cwd packages/app test:e2e                 # E2E tests (Playwright)
bun run --cwd packages/app test:e2e:local           # E2E tests locally
```

### SDK Regeneration

After changing the OpenCode API/server:

```bash
./packages/sdk/js/script/build.ts    # Regenerate JavaScript SDK
./script/generate.ts                  # Regenerate all generated files
```

## Architecture

OpenCode is an AI-powered coding agent with a client/server architecture:

```
packages/
├── opencode/     # Core: CLI entrypoint, TUI, HTTP server, agent engine
├── app/          # Web UI (SolidJS) served by opencode web command
├── desktop/      # Tauri wrapper around the web UI
├── sdk/js/       # TypeScript SDK (auto-generated from server API)
├── plugin/       # Plugin system
├── ui/           # Shared UI component library (SolidJS + Kobalte + Tailwind)
├── console/      # Enterprise console (SolidStart SSR app)
├── util/         # Shared utility functions
└── containers/   # Dockerfiles for various build environments
```

### Core Package (`packages/opencode/src/`)

The CLI (`index.ts`) uses yargs and wires up these subsystems:

- **`agent/`** — Agent execution loop; two built-in agents: `build` (full access) and `plan` (read-only)
- **`provider/`** — LLM provider integrations via Vercel AI SDK (20+ providers supported)
- **`lsp/`** — Language Server Protocol client for editor-quality diagnostics/completions
- **`mcp/`** — Model Context Protocol support
- **`storage/`** — SQLite persistence via Drizzle ORM
- **`cli/cmd/`** — CLI subcommands: `run`, `serve`, `web`, `tui`, `auth`, `models`
- **`bus/`** — Internal event bus
- **`config/`** — Configuration management
- **`permission/`** — Permission gating for tool calls

The server exposes an HTTP API (default port 4096) consumed by both the TUI and the web UI. In server mode, set `OPENCODE_SERVER_PASSWORD` for HTTP Basic Auth.

### Tech Stack

- **Frontend:** SolidJS 1.9.10, TailwindCSS 4, Kobalte (headless UI)
- **Backend:** Hono 4 (HTTP), Drizzle ORM (SQLite), Zod 4 (validation)
- **AI:** Vercel AI SDK 5 (`ai` package) with pluggable provider adapters
- **Desktop:** Tauri v2 (Rust)
- **Infrastructure:** SST on Cloudflare (Workers/Pages/KV), PlanetScale

## Style Guide

From `AGENTS.md` — follow these consistently:

- **Keep functions focused.** Only split into composable pieces when logic is reused.
- **Avoid `try`/`catch`.** Prefer `.catch()` chaining.
- **Avoid `any`.** Rely on type inference; skip explicit annotations unless needed for exports.
- **Single-word names preferred.** `const foo`, not `const fooBar`; `function journal()`, not `function prepareJournal()`.
- **Inline single-use values.** Avoid intermediate variables that are only used once.
- **No unnecessary destructuring.** Use `obj.a` instead of `const { a } = obj`.
- **Prefer `const`.** Use ternaries or early returns instead of `let` with reassignment.
- **No `else` after `return`.** Use early returns.
- **Functional array methods** over `for` loops; use type guards on `filter` to preserve inference.
- **Drizzle schema:** snake_case field names so column names don't need string overrides.
- **Use Bun APIs** (`Bun.file()`, etc.) instead of Node equivalents where available.

## Testing Notes

- Avoid mocks; test actual implementation.
- Tests do not duplicate production logic — test behavior, not internals.
- The `bunfig.toml` root guard (`do-not-run-tests-from-root`) will cause `bun test` at repo root to fail intentionally.
