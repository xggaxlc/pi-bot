# Pi-Bot

**English** · [简体中文](README.zh-CN.md)

A self-hosted platform for running a small team of long-lived AI agents on your own machine.

Pi-Bot is not another chat window wrapped around a single system prompt. Every agent — a **Bot** — has its own persona, memory, skills, model, and workspace, and you can put several of them to work in parallel: delegate a task to one Bot, fork a long job into a subagent, or talk to another Bot while the first is still thinking. Everything runs on a durable runtime, so a process restart does not lose a running task, a pending approval, or a mid-flight tool call.

Built on the [Pi agent ecosystem](https://github.com/earendil-works/pi) (`@earendil-works/pi-*`), [Hono](https://hono.dev), and SQLite. It runs on Node.js, stores all state in a single local data directory, and provides a mobile-first web UI alongside a lightweight CLI.

![Pi-Bot chat interface: bot list on the left, a conversation in the middle](docs/images/chat.png)

*Screenshots are captured from a clean demo workspace.*

---

## Why another agent UI

Most "AI chat" projects model one assistant with many conversations. Pi-Bot is built around persistent agents that keep state and hand work off to one another.

- **Bots are first-class, not chat threads.** Each Bot owns its persona (`SOUL.md`), memory, skills, primary and optional fallback models, and an isolated workspace directory. Bots can be grouped, pinned, and each maintains its own conversation with you.
- **Work leaves the chat window.** `assign_task` delegates a job to another Bot and returns immediately; the task runs in its own session, appears as a card on the board, and reports back when done. You can add notes mid-flight, interrupt, or stop individual tasks. `spawn_subagent` forks the current Bot into a private subagent with its own model and thinking level.
- **Durability lives in the runtime, not as an afterthought.** Messages, turns, tool calls, approvals, schedules, and delivery receipts are stored as rows in SQLite and managed by the `pi-durable` runtime. After a restart, in-flight work reconciles from the database instead of vanishing.
- **Memory has three tiers.** Long-term facts (`USER.md`, `MEMORY.md`), full-text search across every past conversation (SQLite FTS5), and topic notes plus a daily journal (`journal/YYYY-MM-DD.md`) that Bots write and distill in the background.
- **Tools reach outside the browser.** A shared pool of remote machines over SSH, MCP servers, a QuickJS sandbox (`codemode`) for scripted orchestration, external coding agents over ACP, and an extension system for custom tools and UI cards.

---

## Quick start

### 1. Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js 24 (LTS) or newer** | Recommended (`v24.x`+); CI and releases run on 24.x (`npm run bot doctor` checks `>= 22.19.0`; older versions are untested). |
| **npm** | Bundled with Node.js (`npm -v`). |
| **git** | Needed for cloning and CLI self-updates (`git --version`). |
| **macOS or Linux** | `x64` or `arm64`. Windows is untested. |
| **Model access** | An API key (OpenAI, Anthropic, DeepSeek, Gemini, etc.), a local OpenAI-compatible server (Ollama, vLLM), or a supported subscription/OAuth account. |

```bash
node -v      # v24.x or newer recommended
git --version
```

Everything else is installed via npm. `sharp` (image processing) downloads a prebuilt binary; if none is available for your platform, npm falls back to compiling from source and requires a C++ toolchain.

### 2. Clone the repository

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
```

### 3. Install dependencies

Install the root package first, then the frontend (`web/` has its own `package-lock.json`):

```bash
npm ci
npm --prefix web ci
```

The root `npm ci` runs a `postinstall` script that patches two Pi packages (`@earendil-works/pi-durable` and `@earendil-works/pi-env`) and verifies the patches. Do not pass `--ignore-scripts`; if `postinstall` fails, the installation is incomplete.

### 4. Build the web UI

```bash
npm run build:web
```

This writes the production frontend assets to `public/`, which the backend serves directly. Run this before your first launch and whenever you pull updates touching `web/`.

### 5. Start the server

```bash
# Foreground — logs stream to the terminal, Ctrl-C to stop
npm start
```

Open **http://localhost:3210** in your browser. On first launch, Pi-Bot initializes `~/.pi-bot` and creates a default **Pi Bot** so you can get started right away.

> **Background daemon:** `npm run bot start|stop|restart|status|logs` wraps your OS service manager (`launchd` on macOS as `com.pibot.live`, or `systemd --user` on Linux as `pi-bot`). It expects the service unit to be registered beforehand (on macOS, `bash scripts/setup-live-worktree.sh --print-plist` prints a `launchd` plist template you can adapt). For a quick start or local evaluation, `npm start` is all you need.

If port `3210` is already in use, see the [FAQ](#faq).

### 6. Configure a model provider

A Bot needs at least one configured model before it can reply.

**Through the UI (recommended):**

1. Open **Settings → Providers** in the web UI.
2. Click **Add Provider**, choose a preset (OpenAI, Anthropic, DeepSeek, Gemini, etc.) or **Custom Endpoint / Ollama**, paste your API key, and save. Supported subscription/OAuth providers can also sign in at the top of the same tab.
3. Built-in presets include a model catalog automatically; click **Refresh Models** on a provider card (or **Fetch Models** inside a custom endpoint) to query available models from the endpoint. Changes hot-reload without restarting.

**By hand (`models.json`):**

Pi-Bot reads `~/.pi/agent/models.json` (or `$PI_MODELS_PATH`). Minimal OpenAI and Anthropic entries:

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "sk-...",
      "baseUrl": "https://api.openai.com/v1",
      "models": [
        { "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }
      ]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "sk-ant-...",
      "baseUrl": "https://api.anthropic.com",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

- API keys are available from [platform.openai.com](https://platform.openai.com/api-keys) and [console.anthropic.com](https://console.anthropic.com/settings/keys), or you can reference an environment variable such as `"apiKey": "$OPENAI_API_KEY"`.
- For OpenAI-compatible gateways or local servers (Ollama, vLLM, OneAPI), point `baseUrl` at your server and set `"api": "openai-completions"`.
- `thinkingLevels` is optional; omit it to use the capabilities reported by the provider.

### 7. First five minutes

1. **Send a message.** Select your model in the composer for **Pi Bot**, type a prompt, and press Enter. Replies stream live, while the right-hand inspector panel displays context usage, active tasks, and runtime state.
2. **Create a second Bot and delegate.** Click `+` (**New Bot**) in the sidebar footer, optionally choose a template, enter a name (e.g., `Ops Bot`) and persona (`SOUL.md`), and create it. Each Bot gets `~/.pi-bot/bots/<id>/` with `SOUL.md`, `bot.yaml`, and an isolated workspace (`home/`). Then ask the first Bot to delegate work — for example: *"Ask Ops Bot to audit the backup coverage and report back"*. A task card appears in the conversation and finishes on its own while the sidebar marks the target Bot as busy.

![A delegated task card with its receipt](docs/images/tasks.png)

---

## Features

### Multiple agents

- Per-Bot persona (`SOUL.md`), memory, skills, primary model, fallback model, and isolated workspace.
- Sidebar groups, pinning, and unread activity badges.
- Task delegation with a live board: assign, add follow-up notes, interrupt, or stop one task or all active work.
- Private subagents with independent model and thinking-level settings, resumable across restarts.
- Decision cards and credential cards (`report_to_user`, `request_secret`) so background tasks can ask for user input.

### Durable runtime

- Persistent sessions, turns, tool calls, approvals, and schedules in SQLite (WAL mode).
- Server-sent events (SSE) for streaming replies, token usage, tool traces, and activity badges.
- Cron-style scheduled routines, follow-up reminders, and managed background shell jobs.
- Layered system prompts with a token budget and snapshot tests to prevent prompt drift.

### Three-tier memory

- **L1 facts:** `USER.md` shared across all Bots, plus per-Bot `MEMORY.md`.
- **L2 recall:** SQLite FTS5 full-text search across conversation history, expandable entry by entry.
- **L3 topics and journal:** `topics/*.md` and append-only `journal/YYYY-MM-DD.md`.
- Automatic background distillation (after tasks, compaction, or session resets) and manual editing with undo.

### Models and providers

- Built-in presets for Anthropic, OpenAI, Google, Bedrock, Azure, DeepSeek, and more, plus any OpenAI-compatible endpoint.
- Model catalog sync/refresh, per-model context windows, and configurable thinking levels.
- OAuth/subscription sign-in for supported providers and API key auth for the rest; keys stay out of SQLite databases.
- Automatic fallback to a secondary model when the primary model keeps failing.

### Tools and integrations

- Built-in coding and file tools (`read`, `write`, `edit`, `list_dir`, `glob`, `grep`), shell execution, background jobs, and `web_fetch`.
- Remote machines: a shared SSH pool, `remote_bash`, session-scoped remote execution, explicit SSH host-key verification, and a remote desktop viewer (RFB/VNC).
- MCP servers (including OAuth; stateless-only servers can set `protocol: "2026-07-28"` in `mcp.json` or the settings UI, while default `auto` also retries stateless on `-32601`) and a QuickJS `codemode` sandbox for multi-step tool scripting.
- External coding agents via ACP, plus an extension system for custom tools, UI cards, and inspector panels.
- External access over MCP: expose the platform as a standard MCP server (`/mcp`, OAuth 2.1 with PKCE, DCR, and CIMD) for Claude Code, Codex, and other clients with only `list_bots`, `get_bot`, `send_message`, `assign_task`, `get_task`, `wait_task`, `cancel_task`, and `message_task`, including the MCP Tasks extension (see [docs/external-mcp.md](docs/external-mcp.md)).
- Deferred tool loading: low-frequency tools are discovered on demand via `tool_search` instead of bloating every prompt.

### Files and data

- Image and document uploads; `send_file` delivers files from a Bot's workspace back to the chat.
- Daily backups and two-stage trash retention for deleted Bots, extensions, and expired uploads.
- Optional scrypt-hashed access password, per-Bot secret vaults, audit logs, and automated retention sweeps.

### Operations

- Built-in CLI (`npm run bot ...`): `start`, `stop`, `restart`, `status`, `logs`, `doctor`, `update`, `upgrade`.
- Safe self-upgrade pipeline: check in-flight work → fetch → build → restart → `/health` probe, with automatic rollback on failure.
- Content-hashed frontend bundles so browsers pick up updates without manual cache clearing.

### On a phone

The web UI is mobile-first and installable as a PWA: the same Bots and task board adapt cleanly to small screens, folding the sidebar into a drawer and keeping the composer within thumb reach.

<img src="docs/images/mobile.png" alt="Pi-Bot on a phone" width="360">

---

## Configuration

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PI_BOT_DATA` | `~/.pi-bot` | Data directory storing databases, Bots, memory, uploads, backups, and trash. |
| `PI_BOT_PORT` | `3210` | HTTP port for the web UI and API. |
| `PI_BOT_HOST` | unset (all interfaces) | Listen address. Set it in the shell that runs `pi-bot` CLI commands too, so health probes reach the service. |
| `PI_BOT_PASSWORD` | unset | Access password protecting the UI and `/api/*`. Read-only from the UI when set via env. |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | Path to the provider and model catalog file. |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### Data directory layout

```
~/.pi-bot/
├── bot.db  runtime.db  memory.db  kernel-plugins.db  entry-telemetry.db   # task board, durable runtime, memory index, kernel plugins, telemetry
├── USER.md  settings.yaml  groups.yaml  plugins.json
├── environments.yaml    # remote machine pool (0600)
├── mcp.json  acp.json   # MCP servers and external ACP agents
├── security.yaml        # global security preset
├── secrets/             # per-Bot credential vaults (0700)
├── ssh/known_hosts      # SSH host-key trust store, separate from ~/.ssh
├── bots/<id>/           # SOUL.md, bot.yaml, memory/, skills/, uploads/, home/
├── backups/  trash/     # daily/upgrade archives, deleted Bots, extensions, and expired uploads
└── skills/  templates/  # instance-wide skills and Bot templates
```

### Access password

Disabled by default. Configure a password in **Settings → Security**, or pass `PI_BOT_PASSWORD` at startup.

Passwords set through the UI are stored as a scrypt hash in `<data-dir>/auth.password` — never in plain text. Setting or changing a password invalidates all active browser sessions, including your own. Passwords must be 8–200 characters without leading or trailing whitespace and cannot start with `scrypt$` (reserved for the hash format). There is no UI toggle to turn password auth off: unset `PI_BOT_PASSWORD` or delete `<data-dir>/auth.password` on the host and restart. Login attempts are rate-limited per client IP, and `X-Forwarded-For` is only honored from loopback connections.

---

## Architecture

```
pi-bot/
├── bin/                 # CLI entry point (pi-bot start|stop|status|logs|doctor|update|upgrade)
├── prompts/             # prompt sources: kernel, thread, tools, events, security, memory, budget
├── public/              # generated web assets (git-ignored, created by npm run build:web)
├── src/
│   ├── cli/             # CLI subcommands, daemon control, update/upgrade pipeline, doctor
│   ├── contracts/       # DTOs shared with the frontend (no node/hono imports)
│   ├── db/  domain/     # SQLite repositories and domain models: bots, groups, settings, security
│   ├── memory/          # memory engine, journal, distillation, FTS5 recall index
│   ├── plugins/         # agent tools: bot-comm, shell, coding, mcp, codemode, skills, remote, schedule…
│   ├── prompts/         # prompt manifest and template rendering
│   ├── routes/          # Hono routes by domain (bots, threads, tasks, memory, providers…)
│   ├── runtime/         # durable runtime: platform, threads, work, receipts, scheduler, desktop
│   ├── security/        # network guard, path boundaries, risk classifier
│   └── server.ts        # HTTP API, SSE stream, process entry
├── web/                 # React 18 + Vite (rolldown) + Tailwind + Radix UI
├── test/                # node:test suites, including real-browser CDP helpers
├── scripts/             # build and gate scripts
├── kernel-plugins/  skills/  templates/   # bundled kernel plugins, skills, and Bot templates
└── .github/workflows/   # CI workflows
```

HTTP requests enter through Hono routes and pass into the durable runtime layer, which owns all persisted session state. The frontend subscribes to one SSE stream per conversation and rebuilds the view from stored entries, so refreshing the page replays state cleanly.

---

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Start the backend in watch mode (`tsx watch`). |
| `npm run dev:web` | Start the Vite dev server for the frontend. |
| `npm run build:web` | Build production frontend assets into `public/`. |
| `npm test` | Run the full `node:test` suite against an isolated temp data directory. |
| `npm run test:unit` / `test:integration` | Run unit or integration test tiers. |
| `npm run typecheck` | Run TypeScript typechecking on `src/` and `test/` (excludes `web/`). |
| `npm run check:web` | Run frontend typecheck, isolated temp-dir Vite build, and precompression check (never modifies `public/`). |
| `npm run lint` | Run `oxlint` across the repository. |
| `npm run check:arch` | Run architecture guards: value import cycles, cross-layer imports, and file-size ratchets. |
| `npm run check:deploy-facts` | Fail if real hostnames, personal home paths, or private IPs appear in tracked files. |
| `npm run check` | Run all static checks plus the full test suite. Run this before opening a PR. |

`.github/workflows/ci.yml` runs the same static checks plus a six-shard test matrix (`test (1/6..6/6)`) and a fixed `test-gate` summary job on GitHub Actions. `test-gate` has `if: always()` and fails if any test shard fails, is cancelled, or is skipped; branch protection only needs `static-checks` and `test-gate`. ripgrep (>= 14, pinned version with SHA-256 verification) is cached via `actions/cache` instead of `apt-get` on every run. Test shards run with a fresh empty `HOME` and an isolated `PI_BOT_DATA` (`PI_BOT_TEST=1`). Locally, `npm run check` is the equivalent full gate; `scripts/release-prepare.sh` reuses the baseline `master` push CI by default (judging the whole run's `conclusion`) and only runs the full local gates with `--full-gate`.

Other useful commands:

```bash
npm run prompt:snapshot                 # verify prompt golden snapshot and token budget
npm run prompt:snapshot -- --update     # regenerate snapshot after changing prompts
npm run bot doctor                      # check Node.js, sharp, data dir permissions, and core databases
```

---

## Security model

- **Runtime state lives outside the repository.** Source and data never mix, and `npm run bot upgrade` refuses to run on a dirty working tree.
- **Least-privilege data files.** Credential vaults use `0700` directories and `0600` files; the SSH trust store stays separate from `~/.ssh`.
- **Risk-graded command approvals.** Host-touching tool calls go through a risk classifier and configurable approval policies (global or per Bot).
- **Untrusted content stays isolated.** Web pages, search results, MCP responses, and remote command output are wrapped in explicit untrusted-data envelopes before reaching the model, and outbound HTTP blocks private/internal networks (SSRF guard).
- **Human verification for SSH host keys.** Importing hosts from `~/.ssh/config` is one click, but the first connection requires manual fingerprint confirmation before the key is trusted.
- **Strict file boundaries.** File tools enforce workspace root boundaries, and `send_file` validates both file extensions and magic headers before sending files back to the chat.

For the full trust model — what is and isn't protected, how approval policies apply to background sessions and scheduled tasks, and what the platform cannot defend against — see [docs/trust-model.md](docs/trust-model.md).

Found a security issue? Please open a private security advisory on GitHub rather than a public issue.

---

## FAQ

**The port is already in use (`EADDRINUSE`).**
Start on another port: `PI_BOT_PORT=3300 npm start`. If running as a daemon, set `PI_BOT_PORT` in the service environment (`launchd` plist or `systemd` unit) and run `npm run bot restart`.

**`npm ci` fails during `postinstall` or building `sharp`.**
Check that `node -v` is `v24.x` (or `>= 22.19.0`) and avoid `--ignore-scripts`. `postinstall` applies required patches to `@earendil-works/pi-durable` and `@earendil-works/pi-env`. If `sharp` has no prebuilt binary for your OS/CPU, install a C++ toolchain (`xcode-select --install` on macOS, or `build-essential` and Python on Linux) and run `npm ci` again.

**The UI is blank after `git pull` (or on first launch).**
The frontend is a build artifact served from `public/`: run `npm run build:web` and reload. (`npm run bot upgrade` runs this automatically.)

**Providers fail to connect or no models appear.**
Open **Settings → Providers** and click **Test** on your provider, or verify `~/.pi/agent/models.json` (or `$PI_MODELS_PATH`). Note that Anthropic uses `https://api.anthropic.com` (without `/v1`), while OpenAI-compatible endpoints (Ollama, vLLM, OneAPI) should use `"api": "openai-completions"`.

**I upgraded from v0.48.x and my old Webhook endpoints disappeared. How do I restore them?**
Starting in v0.49.0, Webhook Inbox moved out of core into the default-disabled built-in `webhooks` kernel plugin (`plugin-data/webhooks/webhooks.db` and `secrets/plugins/webhooks.json`). Enable the plugin in the UI (or restart if it is already enabled): on its first initialization, when `webhooks.db` has no endpoints yet and legacy `bot.db` still has `webhook_endpoints` rows, the plugin runs a one-time idempotent migration that:
- Copies legacy endpoints into `webhooks.db` (preserving ID, bot, name, source, enabled state, timestamps, `last_event_at`, `secret_hash`, and `secret_prefix`, with `events` set to `[]` to receive all events).
- Copies matching HMAC secrets from `<PI_BOT_DATA>/webhook-secrets.json` into `secrets/plugins/webhooks.json` (`0600`) after verifying `sha256` matches `secret_hash`. If the legacy file is missing, unreadable, a symlink, corrupt, or has a mismatched entry, the endpoint is still migrated (token auth keeps working; rotate its secret in the UI to restore HMAC signing).
- Copies legacy `pending` events from `bot.db`'s `webhook_events` table into `webhooks.db` so they are delivered automatically on startup (events of bots the plugin is not enabled for stay `pending`; after enabling such a bot they are delivered with its next event or plugin start); historical `processed` / `failed` rows and in-flight `processing` rows are not migrated (to avoid history churn or duplicate delivery).
- Leaves the legacy `bot.db` tables and `<PI_BOT_DATA>/webhook-secrets.json` completely untouched.
- Skips migration if `webhooks.db` already has endpoints or the migration marker (`webhook_meta`) is complete. Failures log warnings without blocking startup; transient DB/file/secret write errors retry on the next start.

The legacy core ingress route `/api/webhooks/in/<id>` was removed when moving to the plugin—update external senders to `/api/webhooks/p/webhooks/in/<id>` (same endpoint ID and secret).

**Where does my data live?**
`~/.pi-bot` unless `PI_BOT_DATA` is set. It contains the SQLite databases, every Bot, memory files, uploads, backups, and trash. Copying this directory gives you a full backup.

**I forgot the access password.**
There is no reset link. On the host, delete `<data-dir>/auth.password` (or unset `PI_BOT_PASSWORD`) and restart to reopen the UI. Because `auth.password` stores a scrypt hash, editing it by hand is not practical.

**Which Node.js version is required?**
Node.js 24 (LTS) is recommended and is what CI and releases target. `npm run bot doctor` checks for `>= 22.19.0` (required for `node:sqlite`). `package.json` has no `engines` field yet, though older versions are untested.

**Can I run Pi-Bot behind a reverse proxy?**
Yes. Terminate TLS at the proxy and forward traffic to `PI_BOT_PORT`. If you access it over a custom hostname instead of `localhost` or an IP address, add the hostname to `PI_BOT_ALLOWED_HOSTS` (and `PI_BOT_ALLOWED_ORIGINS` if the `Origin` header differs) so host and origin guards allow the requests. `X-Forwarded-For` is only trusted over loopback, so keep the proxy on the same host. The client address is the rightmost non-loopback entry; if another proxy or CDN sits in front, have the local proxy restore the real client IP.

---

## Contributing

Issues and pull requests are welcome. Before opening a PR:

1. Run `npm run check` — covers typechecking, linting, architecture guards, the web build, and the full test suite.
2. Keep each change focused on one idea. Changes to `prompts/` require `npm run prompt:snapshot -- --update` and the updated snapshot diff.
3. Include screenshots or a short recording for UI changes.

---

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) 2026 xggaxlc.
