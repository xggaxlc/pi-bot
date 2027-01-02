<div align="center">

# Pi-Bot

A self-hosted platform for running a long-lived team of AI agents on your own machine — persistent Bots, durable SQLite runtime, Swarm orchestration, ACP coding agents, and Cordis kernel plugins.

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/xggaxlc/pi-bot)](https://github.com/xggaxlc/pi-bot/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick Start](#quick-start) · [Features](#features) · [Kernel Plugins](#kernel-plugins) · [Architecture](#architecture) · [Security](#security) · [Configuration](#configuration) · [Development](#development) · [FAQ](#faq)

</div>

---

Pi-Bot runs a small team of persistent AI agents (**Bots**) locally on Node.js, backed by the [Pi agent ecosystem](https://github.com/earendil-works/pi) (`@earendil-works/pi-*`), [Hono](https://hono.dev), [Cordis](https://github.com/cordiverse/cordis), and SQLite. All state lives in a single local data directory, with a mobile-first React web UI and a lightweight operations CLI.

![Pi-Bot chat interface](docs/images/chat.png)

*Screenshots are captured from a clean demo workspace.*

## Why Pi-Bot

Most AI chat interfaces wrap a single assistant around disposable threads. Pi-Bot models agents that persist, keep separate context, and collaborate over structured work items.

- **Bots are first-class, not chat threads.** Each Bot owns its persona (`SOUL.md`), isolated workspace (`home/`), memory, skills, primary/fallback model, and security policy.
- **Work scales from 1-on-1 chat to Swarms.** Use direct chat for quick questions, `assign_task` to delegate asynchronous work to a live board, `spawn_subagent` for private background workers, or **Swarm** for multi-member collaboration over a shared message board with `@member` direct handoffs.
- **Durable runtime by design.** Sessions, turns, tool calls, approvals, schedules, and delivery receipts are persisted in WAL-mode SQLite (`@earendil-works/pi-durable`). Process restarts reconcile in-flight work instead of dropping it.
- **Native models and external coding agents (ACP) in one place.** Run API, OAuth, or local OpenAI-compatible models alongside external ACP agents (Codex, Claude Code / `cc-remote`, Google Antigravity, CodeBuddy, or custom ACP CLIs) under one UI, task board, and security model.
- **Extensible without forking core.** In-process Cordis full-stack kernel plugins add backend services, tools, HTTP/WebSocket routes, channels, and React UI slots — paired with a Chrome/Chromium browser extension and a standard `/mcp` server.

## Quick Start

### Prerequisites

| Requirement | Notes |
| --- | --- |
| **Node.js 24 (LTS)+** | Recommended; CI and releases run on 24.x (`npm run bot doctor` enforces `>= 22.19.0` for `node:sqlite`). |
| **npm** | Bundled with Node.js. |
| **git** | Required for cloning and CLI self-updates. |
| **ripgrep (`rg >= 14`)** | Recommended for fast `.gitignore`-aware `grep`/`glob` (falls back to pure JS search without `.gitignore` parsing if absent); required for `npm run check:static` and CI. |
| **OS** | macOS, Linux, or Windows. CI tests run on Ubuntu Linux; on Windows, Git for Windows is recommended for shell and git operations. |
| **Model or Agent access** | An API key, a local OpenAI-compatible server (Ollama, vLLM), a supported OAuth/subscription account, or an external ACP coding agent CLI. |

`sharp` (image processing) downloads a prebuilt binary during installation. If no prebuilt binary exists for your platform, npm falls back to compiling from source, which requires a C++ toolchain.

### Install and Run

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
npm ci
npm --prefix web ci
npm run build:web
npm start
```

> **Do not pass `--ignore-scripts` to root `npm ci`.** The `postinstall` script applies and verifies required patches to `@earendil-works/pi-durable` and `@earendil-works/pi-env`. If `postinstall` fails, the installation is incomplete.

Open **http://localhost:3210**. On first launch, Pi-Bot initializes `~/.pi-bot` and creates a default **Pi Bot**.

### Configure a Provider or ACP Agent

- **Via Web UI (recommended):** Open **Settings → Providers** to pick a built-in preset, sign in via OAuth where supported, or add a custom OpenAI-compatible/Ollama endpoint. Changes hot-reload without restarting. To connect an external coding agent CLI instead, open **Settings → ACP Agents**.

<details>
<summary>Manual provider configuration (<code>models.json</code>)</summary>

Pi-Bot reads `~/.pi/agent/models.json` (override with `PI_MODELS_PATH`). Minimal OpenAI and Anthropic example:

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "$OPENAI_API_KEY",
      "baseUrl": "https://api.openai.com/v1",
      "models": [
        { "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }
      ]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "baseUrl": "https://api.anthropic.com",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

- You can reference environment variables such as `"$OPENAI_API_KEY"` or paste keys directly.
- For OpenAI-compatible gateways or local servers (Ollama, vLLM, OneAPI), point `baseUrl` at your server and set `"api": "openai-completions"`.
- `thinkingLevels` is optional; omit it to use the capabilities reported by the provider.

</details>

<details>
<summary>Running as a background daemon</summary>

`npm run bot start|stop|restart|status|logs` wraps your OS service manager:

- **macOS:** `launchd` (`com.pibot.live`). Run `bash scripts/setup-live-worktree.sh --print-plist` to print a plist template you can adapt.
- **Linux:** `systemd --user` (`pi-bot`), once the unit is registered.
- **Windows:** Managed background process launched via the CLI.

For initial evaluation, `npm start` runs in the foreground and streams logs directly to the terminal.

</details>

### First Five Minutes

1. **Send a message.** Pick a configured model in the composer for **Pi Bot**, type a prompt, and press Enter. Replies stream live while the right panel tracks context usage, active tasks, and runtime state.
2. **Create a second Bot and delegate.** Click `+` in the sidebar footer, optionally start from one of the 7 built-in templates, give the Bot a name and persona (`SOUL.md`), and ask **Pi Bot** to delegate a job — for example: *"Ask Ops Bot to audit the backup coverage and report back."* A task card tracks progress on the board and delivers a receipt when done.

![Delegated task card with receipt](docs/images/tasks.png)

## Features

### Multi-Agent Collaboration and Swarm

| Mode | Best for | Key behavior |
| --- | --- | --- |
| **Direct Chat** | 1-on-1 Q&A and iterative work | SSE streaming, session todos (`todo_*`), follow-up reminders, file delivery (`send_file`), and workspace cards (`share_workspace`). |
| **Task Delegation** (`assign_task`) | Asynchronous handoffs between Bots | Creates a card on the live board, runs in the target Bot's own session, accepts mid-flight notes (`message_task`), supports interrupt/stop, delivers automatic receipts, and can surface decision/credential cards (`report_to_user`, `request_secret`). |
| **Private Subagents** (`spawn_subagent`) | Independent parallel subtasks | Forks background workers with independent model and thinking level; resumable across restarts. |
| **Swarm** | Larger multi-role or parallel workflows | Dedicated coordinator session, shared message board, `@member` direct handoffs, pass/fail review verdicts, live collaboration flow diagram, controlled sub-splitting, member reuse, circuit-breaker guardrails, and mixed native + ACP members. |

Additional Bot management features:

- Per-Bot `SOUL.md`, isolated `home/` workspace, memory, skills, and security overrides.
- 7 built-in Bot templates: `assistant`, `dev`, `ops`, `pm`, `researcher`, `reviewer`, `tester`.
- Sidebar groups, pinning, and an **All / Activity** switcher (Pending / Running / Recently Active).
- Bot cloning and batch ZIP export/import for migrating Bots across instances.

### Models and External Coding Agents (ACP)

- **Native providers:** 40+ built-in provider presets (Anthropic, OpenAI, OpenAI Codex, Google Gemini, Vertex AI, Amazon Bedrock, Azure OpenAI, DeepSeek, OpenRouter, xAI, Groq, Mistral, Moonshot/Kimi, Qwen, MiniMax, GitHub Copilot, and more), plus any OpenAI-compatible or Ollama endpoint. Supports OAuth/subscription sign-in where offered by the provider, model catalog refresh, per-model thinking levels, and automatic fallback to a secondary model after repeated failures.
- **External ACP agents:** Bind external coding agents directly as Bot backends (direct chat, tasks, subagents, schedules, and Swarm) or invoke them via `acp_run`. Built-in presets cover **Google Antigravity** (`agy`), **OpenAI Codex** (bundled `@agentclientprotocol/codex-acp`), and **CodeBuddy Code** (`codebuddy`); **Claude Code** is supported via `claude-agent-acp` or the built-in `cc-remote` plugin, and custom ACP CLIs can be added in `acp.json`.
- **Unified integration:** ACP Bots share the 4-tier security model, approval cards, subscription quota display (where exposed by the ACP agent), and a platform tool bridge covering background jobs, todos, browser tools, remote file tools, memory, platform management, and MCP.

### Tools, Remote Machines, Browser, and MCP

- **Local coding and shell:** `read`, `write`, `edit`, `list_dir`, `glob`, `grep` (ripgrep fast path with pure JS fallback), `bash` (retains head + tail on truncation and spills full output to a temp file), managed background shell jobs (`bg_job_*`), `web_fetch`, and session todos.
- **Remote SSH machine pool:** Shared `environments.yaml`, `remote_bash`, and remote file tools (`remote_read`, `remote_edit`, `remote_write`, `remote_grep`, `remote_glob`), with an isolated `ssh/known_hosts` store requiring manual host-key fingerprint confirmation.
- **Browser automation extension:** A Chrome/Chromium MV3 extension ([tools/browser-extension/README.md](tools/browser-extension/README.md)) paired over WebSocket. Isolates work into per-conversation `pi-bot` tab groups and supports snapshots, semantic `browser_find`, click/fill/select/upload, console/network capture, HAR export, viewport/device emulation, and opt-in `browser_eval`.
- **MCP client, Codemode, and deferred tools:** Connect external MCP servers (including OAuth and stateless `2026-07-28` compatibility), batch multi-step tool scripting inside a QuickJS `codemode` sandbox, and discover low-frequency tools on demand via `tool_search`.
- **External MCP server (`/mcp`):** Expose Pi-Bot to Claude Code, Codex, and other MCP clients ([docs/external-mcp.md](docs/external-mcp.md)) with OAuth 2.1 (PKCE `S256`, DCR, CIMD) and the MCP Tasks extension to list Bots, send messages, and manage delegated tasks.

### Three-Tier Memory and Durable Runtime

- **L1 facts:** Shared `USER.md` across all Bots plus per-Bot `MEMORY.md`.
- **L2 recall:** SQLite FTS5 full-text search across past conversations with entry-level expansion.
- **L3 topics and journal:** `topics/*.md` notes and append-only `journal/YYYY-MM-DD.md` logs, with automatic background distillation (after tasks, compaction, or resets) and manual UI editing with undo.
- **Durable execution:** WAL-mode SQLite persistence via `pi-durable`, SSE live streaming with clean state replay on refresh, cron-style scheduled routines (with optional per-routine model and thinking level), and follow-up reminders.

### Web UI, Themes, and Mobile PWA

- Built with React 18, Vite (Rolldown), Tailwind CSS, and Radix UI.
- Trilingual interface: **English**, **简体中文**, and **繁體中文**.
- Command palette, token usage analytics, and backup management UI.
- Mobile-first responsive layout installable as a PWA.

<img src="docs/images/mobile.png" alt="Pi-Bot on a phone" width="360">

## Kernel Plugins

Pi-Bot uses an in-process **Cordis** full-stack kernel plugin system (replacing legacy subprocess extensions). Backend entries (`pi-bot/kernel`) compose platform services, dual-use native/ACP tools, HTTP/WebSocket routes, and channel adapters; frontend entries (`pi-bot/client`) register React UI slots.

### Built-in Kernel Plugins

| Plugin ID | Default | What it provides |
| --- | --- | --- |
| `app-skins` | Enabled | Theme & Appearance Center: 8 curated skins + Light/Dark/Auto, avatar styles and motion, zero-flash startup. |
| `feishu` | Enabled | Feishu/Lark group chat integration: QR app setup, group binding, member access control, image send/receive, quotes, and `feishu_send`. |
| `desktop` | Enabled | Built-in remote desktop viewer (Linux Xvnc/x11vnc, macOS screen sharing) streaming WebP dirty rectangles over WebSocket with keyboard/mouse input. |
| `perf-metrics` | Enabled | Runtime performance metric cards (cache hit rate, TTFT, TPS) and optional per-message footer badges. |
| `webhooks` | Disabled | Per-Bot webhook inbox with GitHub HMAC signature verification, event filtering, and generic JSON push. |
| `external-mcp-tools` | Disabled | Exposes configurable read/write platform tools (browser, skills, memory, history, files, shell) over `/mcp` with per-tool toggles and directory allowlists. |
| `cc-remote` | Disabled | Managed installation, configuration, and doctor checks for running remote Claude Code over SSH via ACP while executing files and commands locally. |

### Installing and Authoring Plugins

- **Install from Settings → Extensions:** Upload a plugin ZIP or import from a public **GitHub URL** (repository root, branch/tag/commit, or subdirectory). GitHub-sourced plugins check the latest tag for updates and support one-click backup/rollback updates.
- **Author with Bots (Creator Mode):** Bots can inspect services/slots, draft, statically validate, dry-run mount, hot-apply, and roll back kernel plugins via `ext_inspect`, `ext_save`, `ext_test`, `ext_apply`, and `ext_manage`. See [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md).

## Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients and Channels"]
        UI["Web UI / PWA"]
        Feishu["Feishu / Lark"]
        ExtMCP["External MCP Clients"]
        BrowserExt["Browser Extension"]
    end

    Server["Hono Server (HTTP / SSE / WebSocket)"]

    subgraph Core["Platform Core"]
        Runtime["Durable Runtime (pi-durable)"]
        Kernel["Cordis Kernel Plugins"]
        Security["Unified Security Gate"]
    end

    subgraph Backends["State, Models, and Execution"]
        SQLite["SQLite (WAL + FTS5)"]
        Models["Model Providers and ACP Agents"]
        Tools["Local / SSH / MCP / Codemode Tools"]
    end

    UI --> Server
    Feishu --> Server
    ExtMCP --> Server
    BrowserExt --> Server
    Server --> Runtime
    Server --> Kernel
    Runtime --> Security
    Kernel --> Security
    Runtime --> SQLite
    Security --> Models
    Security --> Tools
```

```text
pi-bot/
├── bin/                      # CLI entry point (pi-bot.mjs)
├── src/
│   ├── cli/                  # CLI subcommands, daemon control, doctor, update/upgrade
│   ├── contracts/            # DTOs shared with the frontend (no Node/Hono imports)
│   ├── db/  domain/          # SQLite repositories and domain models
│   ├── kernel/               # Cordis plugin host, manifest, creator mode, services
│   ├── media/                # Image and media processing helpers
│   ├── memory/               # Memory engine, journal, distillation, FTS5 recall index
│   ├── ops/                  # Service control, backup, and upgrade pipeline
│   ├── plugins/              # Built-in agent tools and runtime extensions
│   ├── prompts/              # Prompt manifest and template rendering
│   ├── routes/               # Domain-scoped Hono HTTP/SSE/WS routes
│   ├── runtime/              # Durable runtime, work items, Swarm, ACP bridge, scheduler
│   ├── security/             # SSRF guard, external-content wrapping, path checks
│   ├── server/               # App assembly, middleware, route registration
│   └── server.ts             # Process entry point
├── kernel-plugins/           # 7 built-in Cordis full-stack plugins
├── prompts/                  # Prompt sources and capability registry
├── skills/  templates/       # Built-in skills and 7 Bot templates
├── tools/browser-extension/  # Chrome/Chromium MV3 browser automation extension
├── web/                      # React 18 + Vite (Rolldown) + Tailwind CSS + Radix UI
├── public/                   # Generated web assets (git-ignored, built by npm run build:web)
├── test/  scripts/           # node:test suites, build scripts, and architecture guards
├── docs/  examples/          # Design docs and sample kernel plugins
└── .github/workflows/        # CI workflows
```

## Security

> **Pi-Bot is not an OS sandbox.** It runs under your launching OS user with that user's file, command, and network permissions. Built-in guardrails reduce accidents (unintended deletes, leaks, unattended auto-approvals) — they do not isolate hostile code. For OS-level isolation, run Pi-Bot inside a container, dedicated OS user, or VM.

- **Unified 4-tier security modes:** `Readonly`, `Strict`, `Standard` (default), and `YOLO` (`open`), switchable beside the composer and aligned across native and ACP Bots.
- **Background session policy (`backgroundApproval`):** Three states (`auto_allow` default, `ask`, `deny`) govern `ask`-level calls in tasks, subagents, and Swarms. Scheduled routines always deny `ask`-level actions.
- **Transparent approvals and auditing:** File write/edit approval cards render line-by-line diffs. Every automatic allow and deny writes an audit entry to SQLite.
- **Secrets protection:** Per-Bot vaults use `0700` directories and `0600` files outside SQLite and exports. Platform-checked local tools hard-block `${PI_BOT_DATA}/secrets/**` and `auth.password` even in `YOLO` mode (see [docs/trust-model.md](docs/trust-model.md) for external ACP engine caveats).
- **Untrusted inputs and network boundaries:** Web pages, MCP responses, and remote command outputs are wrapped in untrusted-data envelopes. Platform-initiated HTTP fetches enforce an SSRF guard, and SSH connections require manual host-key fingerprint confirmation.
- **Optional access password:** Configure in **Settings → Security** (stored as a scrypt hash in `<data-dir>/auth.password`) or via `PI_BOT_PASSWORD`. Setting or changing a password invalidates all active browser sessions. Login attempts are rate-limited per client IP, honoring `X-Forwarded-For` only from loopback proxies.

Read the full threat boundaries and developer red lines in [docs/trust-model.md](docs/trust-model.md). To report a vulnerability, open a private GitHub Security Advisory rather than a public issue.

## Configuration

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PI_BOT_DATA` | `~/.pi-bot` | Root data directory for databases, Bots, memory, plugins, uploads, backups, and trash. |
| `PI_BOT_PORT` | `3210` | HTTP listen port for the web UI and API. |
| `PI_BOT_HOST` | unset (all interfaces) | Listen address. Also honored by `pi-bot` CLI health probes. |
| `PI_BOT_PASSWORD` | unset | Access password protecting the UI and `/api/*`. Read-only in the UI when set via env. |
| `PI_BOT_ALLOWED_HOSTS` | unset | Extra allowed `Host` values when running behind a reverse proxy. |
| `PI_BOT_ALLOWED_ORIGINS` | unset | Extra allowed `Origin` values when cross-origin checks see a proxy hostname. |
| `PI_BOT_PUBLIC_ORIGIN` | unset | Explicit public origin override for OAuth discovery and consent URLs behind proxies. |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | Path to the provider and model catalog file. |
| `PI_BOT_SAFE_MODE` | unset | Set to `1` to skip loading all kernel plugins and block dry-run plugin mounts. |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### CLI and Operations

Run commands via `npm run bot <command>` (or `pi-bot` if installed globally):

| Command | Description |
| --- | --- |
| `start` / `stop` / `restart` | Control the OS daemon (`launchd` on macOS, `systemd --user` on Linux, background process on Windows). |
| `status` | Print runtime lock status, data directory, and `/health` probe result. |
| `logs [-f] [-n <N>] [--work <id>]` | Inspect or follow runtime logs, optionally filtered by task or conversation ID. |
| `doctor` | Check Node.js version, `sharp`, data directory permissions, core databases, and port availability. |
| `update [--target latest\|master\|vX.Y.Z]` | Check for a newer stable release tag (default) or an explicit target ref. |
| `upgrade [--detach] [--target ...]` | Rollback-safe upgrade pipeline: disk-space backup guard → fetch → install/build → restart → `/health` probe, auto-rolling back on failure. |
| `bot list \| create <name>` | List existing Bots or create a new Bot from the CLI. |

In the web UI, **Settings → Data** manages daily/upgrade backup retention and cleanup; deleted Bots, plugins, and expired uploads go through two-stage trash retention.

<details>
<summary>Data directory layout (<code>~/.pi-bot/</code>)</summary>

```text
~/.pi-bot/
├── bot.db  runtime.db  memory.db  kernel-plugins.db  entry-telemetry.db
├── USER.md  settings.yaml  groups.yaml  security.yaml
├── environments.yaml           # remote SSH machine pool (0600)
├── mcp.json  acp.json          # external MCP servers and ACP agents
├── plugins.json                # plugin registry settings
├── browser-ext-tokens.json     # hashed browser extension tokens
├── external-mcp-oauth.json     # OAuth 2.1 clients, grants, and tokens for /mcp
├── secrets/                    # per-Bot credential vaults (0700)
├── ssh/known_hosts             # isolated SSH host-key trust store
├── bots/<id>/                  # SOUL.md, bot.yaml, memory/, skills/, uploads/, home/
├── kernel-plugins/             # installed third-party Cordis plugins
├── plugin-data/                # isolated per-plugin persistent data
├── backups/  trash/            # daily/upgrade archives and staged deletions
└── skills/  templates/         # instance-wide skills and Bot templates
```

</details>

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the backend in watch mode (`tsx watch`). |
| `npm run dev:web` | Start the Vite dev server for `web/`. |
| `npm run build:web` | Build production frontend assets into `public/`. |
| `npm run check:fast` | Run all static checks plus the affected test subset (fast local gate). |
| `npm run check:static` | Run typecheck, `check:web`, `oxlint`, `check:arch`, `check:deploy-facts`, `check:docs-links`, `check:rg`, patch checks, and extension version guard. |
| `npm run check:web` | Run frontend typecheck, isolated temp-dir Vite build, and precompression check without modifying `public/`. |
| `npm run test:unit` / `test:integration` / `test` | Run unit, integration, or full `node:test` suites in isolated temp data directories. |
| `npm run prompt:snapshot` | Verify prompt golden snapshot and token budget (`-- --update` to regenerate). |
| `npm run db:schema-snapshot` | Verify `bot.db` schema snapshot (`-- --update` to regenerate). |

`.github/workflows/ci.yml` runs `static-checks` and a 6-shard `test-gate` in an isolated temporary `HOME` and `PI_BOT_DATA` on Ubuntu Linux.

### Contributing

1. Keep each pull request focused on a single change.
2. Run `npm run check:fast` before opening a PR (and update snapshots via `npm run prompt:snapshot -- --update` or `npm run db:schema-snapshot -- --update` when changing prompts or `bot.db` schema).
3. If you modify runtime code under `tools/browser-extension/`, bump `version` in `tools/browser-extension/manifest.json` (checked by `check:browser-ext-version`).
4. Attach screenshots or a short recording for UI changes.

### Documentation

| Document | Topic |
| --- | --- |
| [docs/trust-model.md](docs/trust-model.md) | Security boundaries, what is and isn't protected, approval chain, and developer red lines |
| [docs/external-mcp.md](docs/external-mcp.md) | Exposing Pi-Bot over `/mcp` with OAuth 2.1, MCP Tasks, and outbound MCP boundaries |
| [docs/primitives.md](docs/primitives.md) | Extension primitives and how new capabilities map onto existing hooks/tools/tasks |
| [tools/browser-extension/README.md](tools/browser-extension/README.md) | Chrome/Chromium MV3 extension install, pairing, isolation, and tool constraints |
| [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md) | Authoring, testing, and deploying Cordis full-stack kernel plugins |
| [CHANGELOG.md](CHANGELOG.md) | Release notes and version-specific upgrade/migration details |

## FAQ

<details>
<summary>The port is already in use (<code>EADDRINUSE</code>).</summary>

Start on another port with `PI_BOT_PORT=3300 npm start`. If running as a daemon, set `PI_BOT_PORT` in your service definition (`launchd` plist or `systemd` unit) and run `npm run bot restart`.

</details>

<details>
<summary><code>npm ci</code> fails during <code>postinstall</code> or building <code>sharp</code>.</summary>

Confirm `node -v` is `v24.x` (or `>= 22.19.0`) and do not pass `--ignore-scripts`. `postinstall` applies required patches to `@earendil-works/pi-durable` and `@earendil-works/pi-env`. If `sharp` has no prebuilt binary for your OS/CPU, install a C++ toolchain (`xcode-select --install` on macOS, or `build-essential` and Python on Linux) and rerun `npm ci`.

</details>

<details>
<summary>The UI is blank after <code>git pull</code> or on first launch.</summary>

The frontend is served from `public/`. Run `npm run build:web` and reload the page (`npm run bot upgrade` does this automatically).

</details>

<details>
<summary>Providers fail to connect or no models appear.</summary>

Open **Settings → Providers** and click **Test** on the provider, or check `~/.pi/agent/models.json` (or `PI_MODELS_PATH`). Anthropic uses `https://api.anthropic.com` (without `/v1`); OpenAI-compatible servers (Ollama, vLLM, OneAPI) should use `"api": "openai-completions"`.

</details>

<details>
<summary>I forgot the access password.</summary>

There is no reset flow. On the host, delete `<data-dir>/auth.password` (or unset `PI_BOT_PASSWORD`) and restart the server. Passwords set via the UI are stored as scrypt hashes and cannot be recovered by editing the file.

</details>

<details>
<summary>Can I run Pi-Bot behind a reverse proxy?</summary>

Yes. Terminate TLS at a local proxy on the same host and forward to `PI_BOT_PORT`. Add custom hostnames to `PI_BOT_ALLOWED_HOSTS` (and set `PI_BOT_ALLOWED_ORIGINS` / `PI_BOT_PUBLIC_ORIGIN` if the `Origin` header or external OAuth URL differs). `X-Forwarded-For` is honored only from loopback connections, using the rightmost non-loopback address; if another proxy or CDN sits in front, restore the real client IP on your local proxy.

</details>

<details>
<summary>Where can I find migration notes when upgrading from older versions?</summary>

See [CHANGELOG.md](CHANGELOG.md) for version-specific migration notes — for example, moving the legacy Webhook Inbox into the default-disabled built-in `webhooks` kernel plugin (including endpoint/secret/pending-event migration and the `/api/webhooks/p/webhooks/in/<id>` ingress path).

</details>

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) 2026 xggaxlc.
