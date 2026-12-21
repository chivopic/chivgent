# chivgent 1.2.2

You can now ask another model a question or have it review tracked changes
while keeping your current model and conversation.

## Second opinions in the terminal

- Type `@provider/model QUESTION` in a local interactive session. Check the
  destination and question before confirming. The other model gets the question
  and fixed instructions, without your conversation history or tools.
- In the rich TUI, set `/reviewer provider/model` and ask `@reviewer QUESTION`.
  Approve the local Git read first, then inspect the diff before sending it.
  The snapshot includes tracked changes against HEAD under the current directory.
  Untracked files and submodules are excluded.
- Use `/adopt R1.1 REQUEST` with the ID shown in the reply to pass one finding
  to your main model. Preview and confirm the request. Your usual permissions apply.

The last five replies stay in memory until you clear, start, resume or exit a
session. Calls may incur separate charges. See the [terminal guide](tui.md#临时提问与独立审查).

## Terminal layout

The welcome frame shows the version and working directory. Narrow terminals
use two lines. Setup hints appear only when needed. The prompt now has a
rounded border and warm accents.

## Upgrade

After publication, use Node.js 22 or newer and run

```sh
npm install -g chivgent@1.2.2
chivgent --version
```
