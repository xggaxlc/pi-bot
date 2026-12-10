# Pi-Bot

**English** · [简体中文](README.zh-CN.md)

A self-hosted platform for running a small team of long-lived AI agents on your own machine.

Pi-Bot is not another chat window with a system prompt. Every agent — a **Bot** — gets its own persona, memory, skills, model and workspace, and you can put several of them to work at the same time: delegate a task to one Bot, fork a slow job into a subagent, let another one answer while the first is still thinking. Everything runs on top of a durable runtime, so a restart does not lose a running task, a pending approval or a tool call that was mid-flight.

Built on the [Pi agent ecosystem](https://github.com/earendil-works/pi) (`@earendil-works/pi-*`), [Hono](https://hono.dev) and SQLite. Runs on Node.js, stores everything in one local data directory, and serves a mobile-first web UI plus a small CLI.

![Pi-Bot chat interface: bot list on the left, a conversation in the middle](docs/images/chat.png)

*Screenshots come from a clean demo workspace.*

---

## Why another agent UI

Most "AI chat" projects are one assistant with many conversations. Pi-Bot is built around agents that persist and hand work to each other.

**Bots are first-class, not chats.** Each Bot owns a soul (`SOUL.md`), a memory, a skill set, a model (plus an optional fallback model) and a private workspace directory. Bots live in groups, can be pinned, and keep their own conversation with you.

**Work leaves the chat window.** `assign_task` hands a task to another Bot and returns immediately; the task runs in its own session, shows up as a card on the board, and reports back when it is done. You can add a note mid-flight, interrupt, or stop a single task. `spawn_subagent` forks the current Bot into a private subagent with its own model and thinking level.

**Durability is in the runtime, not bolted on.** Messages, turns, tool calls, approvals, schedules and delivery receipts are all rows in SQLite, managed by the `pi-durable` runtime. A process restart reconciles in-flight work from the database instead of losing it.

**Memory has three tiers.** Facts you want kept (`USER.md`, `MEMORY.md`), full-text search over every past session (SQLite FTS5), and topic files plus a daily journal that the Bot can write to and distill in the background.

**Tools that reach outside the browser.** A pool of remote machines, MCP servers, a QuickJS sandbox for code orchestration, external agents over ACP, and a small extension system for adding your own tools and cards.

## Features

**Multiple agents**

- Independent persona, memory, skills, model and fallback model per Bot.
- Groups, pinning, unread badges, per-Bot workspace.
- Task delegation with a board: assign, add a note, interrupt, stop one task or all of them.
- Private subagents with their own model and thinking level, resumable after a restart.
- Decision cards and credential cards (`report_to_user`, `request_secret`) so a background job can ask you something.

**Runtime**

- Durable sessions, turns, tool calls, approvals and schedules (SQLite, WAL).
- Server-sent events for streaming output, token usage, tool traces and activity badges.
- Schedules (cron-like routines), follow-up reminders and background shell jobs.
- Layered prompts with a token budget, and a snapshot test that catches prompt drift.

**Memory**

- L1 facts: `USER.md` shared by all Bots, `MEMORY.md` per Bot.
- L2 recall: full-text search across conversation history, expandable entry by entry.
- L3 topics: `topics/*.md` plus an append-only `journal/YYYY-MM-DD.md`.
- Background distillation (after a task, on conversation compaction or reset) and manual editing with undo.

**Models and providers**

- Any OpenAI-compatible endpoint, Anthropic, Google, Bedrock, Azure and other presets.
- Provider presets, model catalog refresh, per-model context window and thinking levels.
- OAuth sign-in for providers that support it, API keys for the rest; keys are stored outside the databases.
- Optional fallback model when the primary one keeps failing.

**Tools and integrations**

- File tools (`read`, `write`, `edit`, `glob`, `grep`), shell, background jobs, web fetch.
- Remote machines: a shared pool, `remote_bash`, session-scoped execution on a remote host, SSH host key verification, and a remote desktop view (RFB).
- MCP servers (including OAuth), and a QuickJS `codemode` sandbox for multi-step scripting.
- External coding agents over ACP, plus an extension system for your own tools, cards and inspector panels.
- Deferred tools: low-frequency tools are discovered through `tool_search` instead of filling the prompt.

**Files and data**

- Uploads for images and documents; `send_file` to hand a file back from a Bot's workspace.
- Daily backups, two-level trash for deleted Bots and expired uploads.
- Access password (scrypt hash, optional), per-Bot secret vault, audit log, retention sweeps.

**Operations**

- CLI: `start`, `stop`, `restart`, `status`, `logs`, `doctor`, `update`, `upgrade`.
- Updates run as a pipeline: check in-flight work → fetch → build → restart → health probe, with automatic rollback.
- Content-hashed frontend assets, so a browser never needs a manual cache clear.

### On a phone

The UI is mobile-first and installs as a PWA: the same Bots and the same tasks, with the sidebar folding into a drawer and the composer staying reachable with one thumb.

<img src="docs/images/mobile.png" alt="Pi-Bot on a phone" width="360">

---

## Quick start

### 1. Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js 24 (LTS) or newer** | `node -v` should print `v24.x` or higher. This is the version CI and releases run on. |
| **npm** | Ships with Node. `npm -v`. |
| **git** | Used by the CLI for updates. `git --version`. |
| **macOS or Linux** | x64 or arm64. Windows is not tested. |

```bash
node -v      # v24.x or newer
git --version
```

Everything else is an npm dependency. `sharp` (image handling) installs a prebuilt binary; if your platform has none, npm will try to compile it and you will need a C++ toolchain.

### 2. Clone

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
```

### 3. Install dependencies

Root first, then the frontend (it has its own lockfile):

```bash
npm ci
npm --prefix web ci
```

`npm ci` runs a `postinstall` step that applies two small patches to the Pi packages and then verifies them. If that step fails, the install failed — do not skip it.

### 4. Build the web UI

```bash
npm run build:web
```

This writes the static assets to `public/`. The server serves `public/`, so the first start needs this step. Re-run it after pulling code that touches `web/`.

### 5. Configure a model provider

You need at least one model before a Bot can answer. Open the app first (step 6) and use **Settings → Providers**, or write the config file directly.

The provider catalog lives in `models.json` — `~/.pi/agent/models.json` by default, or `$PI_MODELS_PATH` if you set it. The settings screen edits this same file.

**Through the UI (recommended):** Settings → **Providers** → add a provider → pick a preset → paste the API key → save → **Refresh models** to import the model list.

**By hand**, minimal OpenAI and Anthropic entries:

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
      "baseUrl": "https://api.anthropic.com/v1",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

Where to get a key: [platform.openai.com](https://platform.openai.com/api-keys) and [console.anthropic.com](https://console.anthropic.com/settings/keys). Any OpenAI-compatible endpoint works as well — point `baseUrl` at it and keep `"api": "openai-completions"`.

`thinkingLevels` is optional; leave it out and Pi-Bot will use what the provider reports.

### 6. Start it

```bash
# foreground — logs in your terminal, Ctrl-C to stop
npm start
```

```bash
# background daemon (launchd on macOS, systemd on Linux)
npm run bot start
npm run bot status
npm run bot logs -f
```

Then open **http://localhost:3210**.

If the port is taken, see the FAQ below.

### 7. First five minutes

1. **Create a Bot.** Click `+` next to **Bots** in the sidebar, give it a name and a one-line title, paste a few lines of persona into the soul field, and pick a model. The Bot gets `~/.pi-bot/bots/<id>/` with `SOUL.md`, `bot.yaml` and an empty workspace.
2. **Send a message.** Type in the composer and press Enter. The reply streams in; the inspector panel on the right shows context usage, tool calls and token counts.
3. **Add a second Bot and delegate.** Create another Bot, then ask the first one to hand work over — for example *"Ask Ops Bot to audit the backup coverage and report back"*. A task card appears in the conversation and finishes on its own; the sidebar marks the target Bot as busy while it runs.

![A delegated task card with its receipt](docs/images/tasks.png)

---

## Configuration

### Environment variables

| Variable | Default | What it does |
|---|---|---|
| `PI_BOT_DATA` | `~/.pi-bot` | Data directory: databases, Bots, memory, uploads, backups, trash. |
| `PI_BOT_PORT` | `3210` | HTTP port for the UI and the API. |
| `PI_BOT_PASSWORD` | unset | Access password for the UI and `/api/*`, managed by the deployment. Read-only from the app's point of view. |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | Provider and model catalog. |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### Data directory layout

```
~/.pi-bot/
├── bot.db  runtime.db  memory.db  extensions.db   # board, durable runtime, memory index, extensions
├── USER.md  settings.yaml  groups.yaml
├── environments.yaml    # remote machine pool (0600)
├── mcp.json  acp.json   # MCP servers and external agents
├── security.yaml        # global security preset
├── secrets/             # per-Bot credential vault (0700)
├── ssh/known_hosts      # host key trust store, separate from ~/.ssh
├── bots/<id>/           # SOUL.md, bot.yaml, memory/, skills/, uploads/, home/
├── backups/  trash/     # daily archives, deleted Bots and expired uploads
└── skills/              # skills shared by every Bot on this instance
```

### Access password

Off by default. Set it in **Settings → Security**, or start the server with `PI_BOT_PASSWORD`.

The password is stored as a scrypt hash in `<data-dir>/auth.password` — never in plain text. Setting or changing it invalidates every existing session, including the one you are using. There is no "turn the password off from the UI" button: remove the environment variable or the file on the host. A password cannot start with `scrypt$`; that prefix is reserved for the hash format. Login attempts are rate-limited per real connection address, and `X-Forwarded-For` is only honoured when the request comes from loopback.

---

## Architecture

```
pi-bot/
├── bin/                 # CLI entry point (pi-bot start|stop|status|logs|doctor|update|upgrade)
├── prompts/             # prompt sources: kernel, thread, tools, events, security, memory, budget
├── public/              # generated web assets (git-ignored, produced by npm run build:web)
├── src/
│   ├── cli/             # CLI subcommands, daemon control, update/upgrade pipeline, doctor
│   ├── contracts/       # DTOs shared with the frontend (no node/hono imports)
│   ├── db/  domain/     # SQLite repositories and domain models: bots, groups, settings, security
│   ├── memory/          # memory engine, journal, distillation, FTS5 recall index
│   ├── plugins/         # agent tools: bot-comm, shell, coding, mcp, codemode, skills, remote, schedule…
│   ├── prompts/         # prompt manifest and template rendering
│   ├── routes/          # Hono routes, split by domain (bots, threads, tasks, memory, providers…)
│   ├── runtime/         # durable runtime: platform, threads, work, receipts, scheduler, desktop
│   ├── security/        # network guard, path boundaries, risk classifier
│   └── server.ts        # HTTP API, SSE stream, process entry
├── web/                 # React 18 + Vite (rolldown) + Tailwind + Radix UI
├── test/                # node:test suites, including real-browser CDP helpers
├── scripts/             # build and gate scripts
├── extensions/  skills/  templates/   # bundled extensions, skills and Bot templates
└── .github/workflows/   # CI
```

Requests come in over HTTP, land in a Hono route, and reach the platform through the runtime layer. The runtime owns the durable session state; the frontend subscribes to one SSE stream per conversation and re-renders from entries, so a refresh is just a replay.

---

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Backend in watch mode (tsx). |
| `npm run dev:web` | Vite dev server for the frontend. |
| `npm run build:web` | Production build into `public/`. |
| `npm test` | Full test suite (`node:test`), isolated data directory. |
| `npm run test:unit` / `test:integration` | Test tiers. |
| `npm run typecheck` | TypeScript for `src/` and `test/` (does not cover `web/`). |
| `npm run check:web` | Frontend typecheck plus a build into a mkdtemp temp dir (check-web.mjs); never touches public/. |
| `npm run lint` | `oxlint` over the repo. |
| `npm run check:arch` | Architecture guard: value cycles, cross-layer imports, file-size ratchet. |
| `npm run check:deploy-facts` | Fails if real hostnames, home paths or private IPs leak into the repo. |
| `npm run check` | Everything above plus the full test suite. Run this before a pull request. |

`.github/workflows/ci.yml` defines the same static checks plus a three-shard test run for GitHub Actions. Locally, `npm run check` is the full gate.

Useful extras:

```bash
npm run prompt:snapshot                 # prompt golden snapshot and token budget
npm run prompt:snapshot -- --update     # regenerate after changing prompts
npm run bot doctor                      # Node, native deps, data dir permissions, databases
```

---

## Security model

- **The data directory is outside the repository.** Runtime state never mixes with source, and the CLI refuses to upgrade a deployment whose working tree is dirty.
- **Least-privilege data files.** The secret vault is `0700` and its files `0600`; the SSH trust store is separate from your personal `~/.ssh`.
- **Approvals before dangerous commands.** Tool calls that touch the host go through a risk classifier and an approval policy you configure per Bot or globally.
- **Untrusted content stays untrusted.** Web pages, search results, MCP output and remote command output are wrapped in an explicit untrusted-data envelope before they reach the model, and the HTTP client refuses internal addresses (SSRF guard).
- **Host keys are verified by a human.** Importing hosts from `~/.ssh/config` is one click; the first connection is not, and a fingerprint must be confirmed before it is trusted.
- **Boundaries on file access.** File tools validate that a path stays inside the workspace they were given, and `send_file` re-checks the extension and the file header before anything leaves the machine.

Found a security issue? Please open a private security advisory on GitHub rather than a public issue.

---

## FAQ

**The port is already in use.**
Start on another port: `PI_BOT_PORT=3300 npm start`. For the daemon, set the variable in the service environment (launchd plist or systemd unit) and `npm run bot restart`.

**Where does my data live?**
`~/.pi-bot` unless you set `PI_BOT_DATA`. That directory holds the databases, every Bot, the memory files, uploads, backups and trash. Copying it is a full backup; keeping it out of the repo is the point.

**I forgot the access password.**
There is no reset link. On the host, delete `<data-dir>/auth.password` (or unset `PI_BOT_PASSWORD`) and restart — the UI is open again. A password file is a scrypt hash, so editing it by hand is not practical.

**The UI is blank after `git pull`.**
The frontend is a build artifact: run `npm run build:web` and reload. `npm run bot upgrade` does this for you.

**Which Node version is required?**
24.x is what CI and releases run on. `package.json` has no `engines` field yet, so nothing stops you from trying older versions — they are just untested.

**Can I run it behind a reverse proxy?**
Yes. Terminate TLS at the proxy and forward to `PI_BOT_PORT`. `X-Forwarded-For` is only trusted when the proxy connects over loopback, so keep it on the same host.

---

## Contributing

Issues and pull requests are welcome. Before you open one:

1. Run `npm run check` — it covers typecheck, lint, architecture guards, the frontend build and the test suite.
2. Keep a change to one idea. Prompt changes need `npm run prompt:snapshot -- --update` and the resulting diff.
3. Screenshots or a short recording help a lot for UI changes.

---

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) 2026 xggaxlc.
