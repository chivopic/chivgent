# chivgent 1.2.0

This release separates slash-command credential management (`/login`, `/logout`)
from model and provider switching (`/model`), upgrades terminal Markdown
wrapping and live-run framing, raises default turn budgets with graceful
wrap-up summaries on `maxTurns`, and adds per-project multi-session management
to the Desktop development preview.

## Slash commands, credentials, and model switching

- `/login [provider]` is now dedicated to credential management: the picker
  shows per-provider credential sources (`auth.json`, environment variables,
  OAuth subscriptions, or unconfigured), offers replace/OAuth/remove actions for
  stored credentials, leaves the active provider unchanged when the session is
  already ready, warns when a higher-priority environment variable overrides
  `auth.json`, and uses a masked inline TUI input with `Esc` cancellation.
- `/logout [provider]` is promoted to a built-in command that removes locally
  stored API keys from `auth.json` (failing closed on malformed files) and
  revokes/clears OAuth subscriptions while keeping `/login logout` compatible.
- `/model [provider/model | model]` unifies provider and model switching with a
  searchable interactive picker in the rich TUI, one-step cross-provider
  switching (preserving slash-containing OpenRouter model IDs), custom
  model/endpoint setup, and `model-setup.json` persistence on every ready
  switch. `/provider` and `/endpoint` remain available as compatibility aliases.
- `/status` displays the masked active credential source, `401`/`403` errors
  include recovery guidance naming the credential origin and `/login` /
  `/logout`, and slash autocomplete supports argument-level completions. See
  [TUI](tui.md) and [subscription sign-in](subscription-oauth.md).

## Terminal rendering and live activity

- Terminal Markdown answers now wrap long paragraphs, headings, lists,
  blockquotes, and fenced code lines instead of truncating with ellipses, and
  render inline bold, italic, strikethrough, inline code, links/images, ordered
  and task lists, horizontal rules, and box-drawn tables with narrow-terminal
  stacked fallback and `NO_COLOR` degradation.
- Active runs keep a docked rounded status box with right-aligned
  `ctrl+c to stop` and the provider/model/mode footer, hide the trailing
  terminal cursor while repainting the live region, and frame committed user
  prompts in a content-fitted rounded box in scrollback. See [TUI](tui.md).

## Turn budgets and graceful `maxTurns` wrap-up

- Raised default `maxTurns` budgets from 8/16 (max 100) to 20/40 (max 200) and
  ensured interactive TUI and Desktop sessions with active permission policies
  receive the higher default turn budget unless `--max-turns` is explicitly
  passed.
- Enabled `finalizeOnMaxTurns` on local CLI, TUI, served, and Desktop sessions:
  when the final allowed turn still ends in tool calls, the agent performs one
  bounded tool-free wrap-up synthesis (`tools: []`), displays `summarizing`
  status, prints continuation guidance, and preserves `status: "max_turns"` and
  replayable transcripts. See [architecture](architecture.md#overview).

## Desktop development preview

- Added per-project multi-session management (create, switch, rename, and
  archive/unarchive independent sessions within the same project directory)
  with atomic `sessions-<projectHash>.json` persistence, isolated drafts/scroll
  state, and session-scoped request deduplication.
- Reclaims settled start-request deduplication records safely into a bounded
  retired tombstone table, adds per-`userData` single-instance locking, and
  delivers click-to-focus background OS notifications for approvals, run
  completions, and errors.
- Isolated turn-limit constants from `cli-options.ts` so the bundled Desktop
  host starts cleanly without loading `package.json` via `createRequire`.
- The npm package distributes the CLI and does not include a Desktop installer.
  See [Desktop architecture](desktop-architecture.md).

## Upgrade

Node.js 22 or newer is required.

```sh
chivgent update --check
chivgent update
```

Or install explicitly with `npm install -g chivgent@1.2.0` after publication
and verify with `chivgent --version`.
