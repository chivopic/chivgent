# chivgent 1.2.1

This patch release updates the rich TUI welcome banner with the half-block
chivgent leaf emblem and adds automatic official DeepSeek web search and safe
endpoint model-list fetching to the Desktop development preview.

## Terminal UI and documentation

- Replaced the double-line ASCII `CHIVGENT` wordmark in the rich TUI welcome
  banner with an 8-row (`16×16`) half-block pixel rendering of the official
  chivgent leaf-C mark alongside a 3-line summary (version, workspace path, and
  setup hint or quick slash commands).
- Added TrueColor detection with automatic ANSI 256-color and `NO_COLOR`
  fallbacks so the emblem degrades cleanly across terminals. See
  [TUI](tui.md).
- Updated `README.md` and `README.zh-CN.md` with 1.2.x capabilities and a
  terminal TUI preview screenshot.

## Desktop development preview

- Enabled built-in DeepSeek web search in Desktop for signed-in official
  DeepSeek sessions by sharing the official DeepSeek automatic web-search
  helper between the CLI and Desktop runtimes, automatically registering
  `web_search` with the UTC date prompt, and showing a web-search indicator in
  the Desktop composer. Custom DeepSeek endpoints and non-DeepSeek providers
  remain ineligible and never send credentials to DeepSeek Search. See
  [Web search](web-search.md).
- Added shared provider model-list fetching (`GET <baseURL>/models`) and a safe
  model picker in Desktop Settings with Bearer auth scoped strictly to the
  configured endpoint, `redirect: "error"`, a 10-second timeout across headers
  and body reads, a 512 KiB response cap, and deduplicated/sorted model IDs.
  Failed fetches report bounded errors without leaking credentials and preserve
  previously fetched models and the user's current Model input.
- The npm package distributes the CLI and does not include a Desktop installer.
  See [Desktop architecture](desktop-architecture.md).

## Upgrade

Node.js 22 or newer is required.

```sh
chivgent update --check
chivgent update
```

Or install explicitly with `npm install -g chivgent@1.2.1` after publication
and verify with `chivgent --version`.
