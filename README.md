<div align="center">

# Pi-Bot

A self-hosted platform for running a long-lived team of AI agents on your own machine — persistent Bots, durable SQLite runtime, Swarm orchestration, external ACP agents, and Cordis plugins.

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/xggaxlc/pi-bot)](https://github.com/xggaxlc/pi-bot/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick Start](#quick-start) · [Highlights](#highlights) · [Security](#security) · [Configuration](#configuration) · [Development](#development)

</div>

---

Pi-Bot runs persistent AI agents (**Bots**) locally on Node.js, built on the [Pi agent ecosystem](https://github.com/earendil-works/pi), [Hono](https://hono.dev), [Cordis](https://github.com/cordiverse/cordis), and SQLite. All state stays in a single local data directory.

![Pi-Bot chat interface](docs/images/chat.png)

*Captured from a clean demo workspace.*

## Highlights

- **Persistent multi-agent team:** Each Bot owns its persona (`SOUL.md`), isolated workspace, memory, skills, models, and security policy. Work scales from direct chat to asynchronous task delegation on a live board, private subagents, and **Swarm** orchestration with a shared message board, `@member` direct handoffs, and review verdicts.
- **Native models and external coding agents (ACP):** Connect major model APIs, OAuth/subscription logins, or local OpenAI-compatible servers (Ollama, vLLM) alongside external ACP coding agents (Codex, Claude Code, Google Antigravity, CodeBuddy, or custom ACP CLIs) under one UI and permission model.
- **Durable runtime and three-tier memory:** Sessions, tool calls, approvals, schedules, and receipts persist in WAL SQLite (`@earendil-works/pi-durable`) and reconcile across restarts. Memory combines shared/per-Bot facts (`USER.md` / `MEMORY.md`), SQLite FTS5 conversation recall, and topic notes with daily journals.
- **Tools beyond chat:** Local coding and shell tools, a shared SSH remote machine pool (shell and remote files), a Chrome/Chromium browser automation extension, an MCP client with a QuickJS `codemode` sandbox, and a standard `/mcp` server (OAuth 2.1) for external clients.
- **Full-stack Cordis plugins:** In-process plugins extend both backend and React UI. Built-ins cover themes, Feishu, remote desktop, performance metrics, webhooks, external MCP tools, and `cc-remote`; third-party plugins install from ZIP or public GitHub URLs, or can be authored directly with Bots.
- **Mobile-first Web UI and CLI:** Trilingual React interface (English, 简体中文, 繁體中文) installable as a PWA, paired with a daemon and rollback-safe upgrade CLI.

![Delegated task card with receipt](docs/images/tasks.png)

<img src="docs/images/mobile.png" alt="Pi-Bot on a phone" width="360">

## Quick Start

**Prerequisites**

- **Node.js 24 (LTS)+** recommended (`npm run bot doctor` checks `>= 22.19.0` for `node:sqlite`).
- **git** for cloning and CLI self-updates; **`sharp`** downloads a prebuilt binary (falls back to C++ compilation if unavailable).
- **ripgrep (`rg >= 14`)** recommended for fast `.gitignore`-aware search and required by CI.
- **macOS, Linux, or Windows** (CI runs on Ubuntu Linux; Git for Windows is recommended on Windows).
- **Model or agent access:** an API key, OAuth/subscription login, local OpenAI-compatible endpoint, or external ACP CLI.

**Install and run**

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
npm ci
npm --prefix web ci
npm run build:web
npm start
```

> Do not pass `--ignore-scripts` to root `npm ci`: `postinstall` applies required patches to `@earendil-works/pi-durable` and `@earendil-works/pi-env`.

Open **http://localhost:3210** (initializes `~/.pi-bot` and a default **Pi Bot**), then configure a provider in **Settings → Providers** or an ACP CLI in **Settings → ACP Agents**.

<details>
<summary>Manual <code>models.json</code> and background daemon</summary>

Pi-Bot reads `~/.pi/agent/models.json` (or `PI_MODELS_PATH`). Minimal OpenAI / Anthropic example:

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "$OPENAI_API_KEY",
      "baseUrl": "https://api.openai.com/v1",
      "models": [{ "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "baseUrl": "https://api.anthropic.com",
      "models": [{ "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }]
    }
  }
}
```

For Ollama, vLLM, or other OpenAI-compatible gateways, set `"api": "openai-completions"`.

To run as a background service, use `npm run bot start|stop|restart|status|logs` (macOS `launchd` — `bash scripts/setup-live-worktree.sh --print-plist` prints a template; Linux `systemd --user`; Windows background process).

</details>

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PI_BOT_DATA` | `~/.pi-bot` | Data directory for databases, Bots, memory, plugins, backups, and trash. |
| `PI_BOT_PORT` | `3210` | HTTP port for the web UI and API. |
| `PI_BOT_HOST` | unset | Listen address (also honored by CLI health probes). |
| `PI_BOT_PASSWORD` | unset | Access password for the UI and `/api/*` (read-only in UI when set via env). |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | Provider and model catalog file path. |

Behind a reverse proxy, set `PI_BOT_ALLOWED_HOSTS`, `PI_BOT_ALLOWED_ORIGINS`, and `PI_BOT_PUBLIC_ORIGIN` as needed; set `PI_BOT_SAFE_MODE=1` to skip loading kernel plugins.

```bash
npm run bot status        # runtime lock, data dir, and /health check
npm run bot doctor        # check Node.js, sharp, data dir, and port
npm run bot logs -f       # follow runtime logs (filter with --work <id>)
npm run bot upgrade       # check, back up, build, restart, and auto-rollback on failure
```

## Security

> **Pi-Bot is not an OS sandbox.** It runs as your local OS user with your permissions. Built-in guardrails reduce accidents, not hostile code — use a container, dedicated user, or VM for OS-level isolation.

- Unified 4-tier security modes (`Readonly`, `Strict`, `Standard`, `YOLO`) switchable beside the composer and synced across native and ACP Bots, plus 3-state `backgroundApproval` for background work (scheduled routines always deny `ask`-level actions).
- Line-by-line file diffs in approval cards, SQLite audit logs, and hard-blocked local access to `${PI_BOT_DATA}/secrets/**` and `auth.password` for platform-checked tools.
- Untrusted-content envelopes, outbound SSRF guard, manual SSH host-key verification, and optional scrypt access password (`PI_BOT_PASSWORD` or **Settings → Security**).

See [docs/trust-model.md](docs/trust-model.md) for the full threat model. Report vulnerabilities via a private GitHub Security Advisory rather than a public issue.

## Development

```bash
npm run dev               # backend watch mode (tsx watch)
npm run dev:web           # Vite dev server for web/
npm run build:web         # production frontend build into public/
npm run check:fast        # static checks + affected tests
npm run bot doctor        # verify local runtime environment
```

Keep PRs focused and pass `npm run check:fast`. Update snapshots when editing `prompts/` (`npm run prompt:snapshot -- --update`) or `bot.db` schema (`npm run db:schema-snapshot -- --update`), and bump `tools/browser-extension/manifest.json` when changing extension runtime code.

**Documentation**

- [docs/trust-model.md](docs/trust-model.md) — Security boundaries, approval chain, and developer red lines
- [docs/external-mcp.md](docs/external-mcp.md) — Exposing Pi-Bot over `/mcp` (OAuth 2.1, MCP Tasks) and outbound MCP boundaries
- [docs/primitives.md](docs/primitives.md) — Extension primitives and design rules
- [tools/browser-extension/README.md](tools/browser-extension/README.md) — Chrome/Chromium MV3 extension setup and constraints
- [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md) — Writing, testing, and deploying Cordis kernel plugins
- [CHANGELOG.md](CHANGELOG.md) — Release notes and version-specific migration guides

## License

MIT — see [LICENSE](LICENSE).
