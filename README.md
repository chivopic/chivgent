<div align="center">
  <a href="https://chivgent-web.vercel.app/"><img src="docs/assets/chivgent-leaf-mark.png" width="80" alt="chivgent website"></a>

# chivgent

### A coding agent in your terminal.

The same category as [Claude Code](https://code.claude.com) and [Codex](https://github.com/openai/codex). You bring the model.

[![npm](https://img.shields.io/npm/v/chivgent?color=111111)](https://www.npmjs.com/package/chivgent) [![CI](https://img.shields.io/github/actions/workflow/status/chivopic/chivgent/ci.yml?label=CI&color=111111)](https://github.com/chivopic/chivgent/actions/workflows/ci.yml) ![Node.js >=22](https://img.shields.io/badge/Node.js-%3E%3D22-111111) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

**[Website ↗](https://chivgent-web.vercel.app/)** · [Architecture](docs/architecture.md) · [Shell](docs/shell-sandbox.md) · [Sign in](docs/subscription-oauth.md) · **English** · [简体中文](README.zh-CN.md)

</div>

chivgent is a local coding agent for your current directory: read the project, edit files, run sandboxed commands, and resume sessions using your own API key or ChatGPT/xAI subscription.

![chivgent home screen showing the working directory, prompt, model, and permission mode](product-media/cli/01-terminal-tui.png)

## Getting started

Requires Node.js 22+. First run opens provider setup if no model is configured (or export an API key / run `/login`).

```bash
npm install -g chivgent                                          # or macOS/Linux: curl -fsSL https://chivgent-web.vercel.app/install.sh | bash
cd /path/to/project && chivgent                                  # interactive rich TUI (update later: chivgent update)
chivgent "Where is the entry point?"                             # read-only one-shot
chivgent --permission-mode workspace "Run tests and fix them"    # workspace edits + sandboxed shell
chivgent --provider deepseek "Explain src/"                      # choose provider
chivgent --continue                                              # resume last session here
```

### Run from source

To try the TUI from this checkout, run these commands in the repository root with Node.js 22 or later.

```bash
npm ci
npm run build
node dist/cli.js
```

## Permissions & safety

| Mode | Allowed automatically | How to enter |
| --- | --- | --- |
| `ask-first` | Reads only; every write and shell command asks | Default for local rich TUI, or `--permission-mode ask-first` |
| `workspace` | Workspace edits and network-off sandboxed shell (`scope: "network"` / `"host"` ask once) | `Shift+Tab` Auto mode in TUI, or `--permission-mode workspace` |
| `unrestricted` | Sandboxed shell with broad host access and network; file tools stay in workspace | `--permission-mode unrestricted` |
| read-only | Reads only; writes and shell require `--allow-writes` / `--allow-shell` | Default for `--simple`, headless, and remote starts |

`--permission-mode` is process-local (never restored on resume) and cannot be combined with legacy capability flags (`--allow-writes`, `--allow-shell`, `--approve-all-shell`, `--shell-network`) or `--serve`/`--connect`. `/plan` forces read-only planning.

- **Workspace-bound files:** rejects `..`, symlinks, and credential paths.
- **Fail-closed sandbox:** Seatbelt (macOS) or Docker (Linux) with no unsandboxed fallback and no native Windows shell; non-interactive/served commands require `--approve-all-shell`.
- **Trust & storage:** extensions run JS in-process (prompted once per directory); keys, logs, and `--serve` Unix sockets are owner-only. See [Shell safety](docs/shell-sandbox.md).

## Providers & web search

| Provider | `--provider` | Env key | Default model |
| --- | --- | --- | --- |
| OpenAI (Responses API) | `openai` (default) | `OPENAI_API_KEY` | `gpt-5.6` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-flash` |
| OpenAI-compatible | `openai-compatible` | `OPENAI_API_KEY` + `OPENAI_BASE_URL` | `OPENAI_MODEL` |
| OpenRouter / Groq / xAI / Moonshot | `openrouter` \| `groq` \| `xai` \| `moonshot` | `<NAME>_API_KEY` | `<NAME>_MODEL` |

`--model` overrides the model variable; keys resolve as `--api-key` → env var → `~/.chivgent/auth.json`. Inside a session, `/login` and `/logout` manage API keys and subscriptions (with masked TUI input and credential source display), while `/model` opens a searchable provider/model picker (or `/model provider/model`). See [compatible providers](docs/architecture.md#openai-compatible-providers) and [subscription sign-in](docs/subscription-oauth.md).

Ask another model once with `@provider/model QUESTION`. In the rich TUI, set `/reviewer provider/model` and ask `@reviewer QUESTION` to review tracked changes. Use `/adopt R1.1 REQUEST` to bring a selected finding to the main model. [Temporary model requests](docs/tui.md#临时提问与独立审查).

**Web search:** automatic with a signed-in official DeepSeek model (`--no-web-search` disables), or use SearXNG via `--web-search <url>` (`CHIVGENT_WEB_SEARCH_TOKEN`). See [Web search](docs/web-search.md).

## Sessions

Interactive terminals default to the rich TUI: wrapped Markdown and tables, a docked live status box while running, `Shift+Tab` mode cycling (Plan → Auto mode → Ask for me), argument-level slash completion (`/model`, `/login`, `/logout`, `/status`, `/diff`, `/resume`, `/compact`), and `--simple` for append-only output. Default turn budgets are 20 turns (40 in write or policy modes; `--max-turns` up to 200), with a tool-free wrap-up summary when a run hits its limit. Sessions save under `~/.chivgent/sessions` (`--continue`, `/resume`, `/compact`, `/status`, `/help`). See [TUI](docs/tui.md) and [Context management](docs/architecture.md#context-management).

## Desktop (in development)

An Electron app (`npm run desktop:dev`) runs the same local agent with per-project multi-session navigation (independent drafts and persistence), streaming Markdown and Git diff views, file modes (`read-only` default, `ask-first`, or `workspace`; no shell yet, API key required), single-instance locking, and background notifications. See [Desktop behavior and limits](docs/desktop-architecture.md).

![chivgent Desktop development preview](product-media/desktop/01-workspace.png)

## Docs & development

- [Release 1.2.1](docs/release-1.2.1.md) · [Architecture](docs/architecture.md) · [Shell safety](docs/shell-sandbox.md) · [Web search](docs/web-search.md) · [Subscription sign-in](docs/subscription-oauth.md)
- [TUI](docs/tui.md) · [Desktop](docs/desktop-architecture.md) · [Evals](docs/evals.md) · [Extensions & remote](docs/extensions-and-remote.md)

```bash
git clone https://github.com/chivopic/chivgent.git && cd chivgent && npm install && npm test
```

Tests use scripted model clients (no API credits). Licensed under [MIT](LICENSE).
