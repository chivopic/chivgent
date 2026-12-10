# chivgent 1.1.6

This release enables built-in DeepSeek web search by default in local official
DeepSeek sessions, simplifies one-time TUI tool approval, speeds up session
listing and transcript loading, and advances the Desktop development preview.

## Web search and approvals

- Local CLI sessions using a signed-in DeepSeek model on its official endpoint
  now enable built-in `web_search` automatically using the active model's key.
  Pass `--no-web-search` to disable automatic search for the process.
- Pass `--web-search deepseek` to select DeepSeek Search explicitly without a
  SearXNG instance, and `--approve-web-search` to approve queries to the
  configured search backend for the process without changing shell or file
  permission policies.
- One-time tool consent in the terminal uses a compact prompt: press `Enter` or
  `Y` to allow once, `Esc` or `N` to skip, and `Ctrl+C` to stop.
- Added a CLI web search evaluation (`npm run eval:web`) to measure factual
  answers and citation support. See [web search](web-search.md) and
  [web search evaluation](evals.md#web-search).

## Session storage performance

- Listing recent workspace sessions orders `.jsonl` files by modification time
  before reading them, stops once the requested limit is met, skips
  non-matching workspaces after the session header, and avoids parsing archived
  runtime or snapshot records.
- Transcript loading avoids full-file line splitting and runtime-event JSON
  parsing, materializes only the trailing authoritative `agent_end` snapshot,
  and hashes messages at most once. See [architecture](architecture.md#overview).

## Desktop development preview

- Fixes Windows NTFS directory `fsync` `EPERM` errors in history and provider
  configuration so sessions, history, and provider profiles work natively on
  Windows, and adds cross-platform packaging with Windows directory and
  portable targets.
- Optimizes streaming and snapshot hydration with delta compaction, single-pass
  hydration, frame-batched streaming updates, `content-visibility` message
  virtualization, cached history snapshots, and concurrent workspace review
  previews.
- Adds safe zero-dependency Markdown and code-block rendering with copy
  buttons, a colored Git diff viewer, light/dark theme toggle, keyboard
  shortcuts, and reduced-motion-aware animations.
- The npm package distributes the CLI and does not include a Desktop installer.
  See [Desktop architecture](desktop-architecture.md).

## Documentation

- Condensed [README.md](../README.md) and [README.zh-CN.md](../README.zh-CN.md)
  while preserving getting-started commands, permission and safety contracts,
  provider defaults, and links to owning documentation pages.

## Upgrade

Node.js 22 or newer is required.

```sh
chivgent update --check
chivgent update
```

Or install explicitly with `npm install -g chivgent@1.1.6` after publication
and verify with `chivgent --version`.
