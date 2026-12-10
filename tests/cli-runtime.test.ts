import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_TURNS, DEFAULT_WRITE_MAX_TURNS, parseCliArgs } from "../src/cli-options.js";
import { createLocalSession } from "../src/cli-runtime.js";
import { PermissionPolicy } from "../src/permissions.js";
import { WEB_SEARCH_SYSTEM_PROMPT, WRITE_SYSTEM_PROMPT } from "../src/prompts.js";
import { assistant, FakeLLMClient, FakeStreamingLLMClient } from "./fakes.js";
import { ShellApprovalGate } from "../src/shell/approval.js";

describe("local CLI session setup", () => {
  it.each([false, true])("supplies configured model identity to the provider (streaming: %s)", async (streaming) => {
    const llm = streaming ? new FakeStreamingLLMClient([assistant("Done")]) : new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--provider", "deepseek", "--model", "deepseek-chat", "--api-key", "private-test-key"], {}),
      cwd: "/workspace", llm, restored: { resumed: false },
    });

    await session.prompt("你是什么模型？");

    const prompt = llm.requests[0]?.systemPrompt ?? "";
    expect(prompt).toContain('"provider":"deepseek","model":"deepseek-chat"');
    expect(prompt).toContain("state both your chivgent agent identity and the configured provider and model");
    expect(prompt).toContain("not proof of the underlying backend implementation");
    expect(prompt).not.toContain("private-test-key");
  });

  it("refreshes model identity after a switch and uses current configuration on resume", async () => {
    const options = parseCliArgs(["--provider", "deepseek", "--model", "old-model"], {});
    const llm = new FakeLLMClient([assistant("Done"), assistant("Done"), assistant("Done")]);
    let selection = { provider: "deepseek", model: "deepseek-chat" };
    const session = createLocalSession({
      options, cwd: "/workspace", llm, restored: { resumed: false },
      modelSelection: () => selection,
    });
    await session.prompt("Which model?");
    expect(llm.requests[0]?.systemPrompt).toContain('"provider":"deepseek","model":"deepseek-chat"');

    selection = { provider: "openai-compatible", model: "vendor-next" };
    await session.prompt("And now?");
    expect(llm.requests[1]?.systemPrompt).toContain('"provider":"openai-compatible","model":"vendor-next"');
    expect(llm.requests[1]?.systemPrompt).not.toContain("deepseek-chat");

    const resumed = createLocalSession({
      options: parseCliArgs(["--provider", "deepseek", "--model", "resume-model"], {}),
      cwd: "/workspace", llm, restored: { resumed: true, messages: session.messages },
    });
    await resumed.prompt("Which model now?");
    expect(llm.requests[2]?.systemPrompt).toContain('"provider":"deepseek","model":"resume-model"');
    expect(llm.requests[2]?.systemPrompt).not.toContain("vendor-next");
    expect(llm.requests[2]?.messages).toContainEqual({ role: "user", content: "And now?" });
  });

  it("marks a missing configured model as unknown instead of inventing one", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--provider", "openai-compatible"], {}),
      cwd: "/workspace", llm, restored: { resumed: false },
    });
    await session.prompt("Which model?");
    expect(llm.requests[0]?.systemPrompt).toContain('"provider":"openai-compatible","model":null');
    expect(llm.requests[0]?.systemPrompt).toContain("If the model is null, say it is not configured");
  });

  it("exposes read tools and the permission-free plan control by default", () => {
    const session = createLocalSession({
      options: parseCliArgs([], {}),
      cwd: "/workspace",
      llm: new FakeLLMClient([]),
      restored: { resumed: false },
    });
    expect(session.toolNames).toEqual(["list_files", "search_text", "read_file", "update_plan", "question"]);
  });

  it("adds write and shell tools only when enabled", () => {
    const session = createLocalSession({
      options: parseCliArgs(["--allow-writes", "--allow-shell"], {}),
      cwd: "/workspace",
      llm: new FakeLLMClient([]),
      restored: { resumed: false },
    });
    expect(session.toolNames).toEqual([
      "list_files", "search_text", "read_file", "update_plan", "question", "write_file", "edit_file", "apply_patch", "bash", "read_shell_output",
    ]);
  });

  it("registers web_search only with an explicitly configured backend", () => {
    const withoutSearch = createLocalSession({
      options: parseCliArgs([], {}),
      cwd: "/workspace",
      llm: new FakeLLMClient([]),
      restored: { resumed: false },
    });
    expect(withoutSearch.toolNames).not.toContain("web_search");

    const withSearch = createLocalSession({
      options: parseCliArgs(["--web-search", "https://search.example"], {}),
      cwd: "/workspace",
      llm: new FakeLLMClient([]),
      restored: { resumed: false },
    });
    expect(withSearch.toolNames).toContain("web_search");
  });

  it("adds web search instructions and denies without approval in ask-first mode", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "s1", name: "web_search", arguments: { query: "internal notes" } }]),
      assistant("Could not search."),
    ]);
    const session = createLocalSession({
      options: parseCliArgs(["--web-search", "https://search.example"], {}),
      cwd: "/workspace",
      llm,
      permissionPolicy: new PermissionPolicy("ask-first", async () => false),
      restored: { resumed: false },
    });

    await session.prompt("Search for the notes");
    expect(llm.requests[0]?.systemPrompt).toContain(WEB_SEARCH_SYSTEM_PROMPT);
    const toolResult = session.messages.find((message) => message.role === "tool");
    expect(toolResult).toMatchObject({
      isError: true,
      content: expect.stringContaining("No request was sent"),
    });
  });

  it("follows active search availability and executes automatic searches without approval", async () => {
    const search = vi.fn(async () => ({ provider: "DeepSeek Search", results: [] }));
    const backend = { name: "DeepSeek Search", search };
    let active = false;
    const approve = vi.fn(async () => false);
    const lookup = (id: string) => assistant("", [{ id, name: "web_search", arguments: { query: "public facts" } }]);
    const llm = new FakeLLMClient([assistant("Offline."), lookup("active"), assistant("Done."), lookup("inactive"), assistant("Offline again.")]);
    const session = createLocalSession({
      options: parseCliArgs([], {}),
      cwd: "/workspace",
      llm,
      automaticWebSearch: () => active ? backend : undefined,
      permissionPolicy: new PermissionPolicy("ask-first", approve),
      restored: { resumed: false },
    });
    await session.prompt("Hello");
    active = true;
    await session.prompt("Find a public fact");
    active = false;
    await session.prompt("Hello again");

    expect(llm.requests.map((request) => request.tools.some((tool) => tool.name === "web_search")))
      .toEqual([false, true, true, false, false]);
    expect(llm.requests[0]?.systemPrompt).not.toContain(WEB_SEARCH_SYSTEM_PROMPT);
    expect(llm.requests[1]?.systemPrompt).toContain(WEB_SEARCH_SYSTEM_PROMPT);
    expect(llm.requests[1]?.systemPrompt).toContain("Current date (UTC)");
    expect(search).toHaveBeenCalledOnce();
    expect(approve).not.toHaveBeenCalled();
  });

  it.each(["ask-first", "workspace"] as const)("grants only the configured search without prompting in %s", async (mode) => {
    const approve = vi.fn(async () => false);
    const fetcher = vi.fn(async () => Response.json({ results: [{ url: "https://example.test/source", title: "Evidence" }] }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const policy = new PermissionPolicy(mode, approve);
      const session = createLocalSession({
        options: parseCliArgs(["--web-search", "https://search.example", "--approve-web-search", "--permission-mode", mode], {}),
        cwd: "/workspace",
        llm: new FakeLLMClient([
          assistant("", [{ id: "search", name: "web_search", arguments: { query: "public facts" } }]),
          assistant("Done"),
          assistant("", [{ id: "next-search", name: "web_search", arguments: { query: "more public facts" } }]),
          assistant("Done again"),
        ]),
        permissionPolicy: policy,
        restored: { resumed: false },
      });
      await session.prompt("Search for public facts");
      await session.prompt("Search for more public facts");
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(approve).not.toHaveBeenCalled();
      await expect(policy.authorizeShell("curl https://example.test", "network")).resolves.toBe(false);
      expect(approve).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes the UTC date between web search prompts and preserves continuation within a prompt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-20T23:59:00Z"));
      const continuation = { provider: "test", reasoning: "first response" };
      const llm = new FakeLLMClient([
        assistant("", [{ id: "s1", name: "web_search", arguments: { query: "today" } }], continuation),
        assistant("Could not search."),
        assistant("Done"),
      ]);
      const session = createLocalSession({
        options: parseCliArgs(["--web-search", "https://search.example"], {}),
        cwd: "/workspace",
        llm,
        permissionPolicy: new PermissionPolicy("ask-first", async () => false),
        restored: { resumed: false },
      });
      session.subscribe((event) => {
        if (event.type === "tool_execution_end") vi.setSystemTime(new Date("2026-11-21T00:01:00Z"));
      });
      await session.prompt("What changed today?");
      await session.prompt("What about today?");

      expect(llm.requests[0]?.systemPrompt).toContain("Current date (UTC): 2026-11-20");
      expect(llm.requests[1]?.systemPrompt).toContain("Current date (UTC): 2026-11-20");
      expect(llm.requests[1]?.continuation).toEqual(continuation);
      expect(llm.requests[2]?.systemPrompt).toContain("Current date (UTC): 2026-11-21");
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the correct capability instructions to the model", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--allow-writes"], {}),
      cwd: "/workspace",
      llm,
      restored: { resumed: false },
    });

    await session.prompt("Edit a file");
    expect(llm.requests[0]?.systemPrompt).toContain(WRITE_SYSTEM_PROMPT);
    expect(llm.requests[0]?.systemPrompt).not.toContain("You can also run shell commands");
  });
  it("combines modern shell and web search instructions without contradictory legacy flags", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--permission-mode", "workspace", "--web-search", "https://search.example"], {}),
      cwd: "/workspace",
      llm,
      permissionPolicy: new PermissionPolicy("workspace"),
      restored: { resumed: false },
    });

    await session.prompt("Run a test");
    const prompt = llm.requests[0]?.systemPrompt ?? "";
    expect(prompt).not.toContain("--allow-writes");
    expect(prompt).not.toContain("--shell-network");
    expect(prompt).toContain(WEB_SEARCH_SYSTEM_PROMPT);
    expect(prompt).toContain("shell commands, web search, and extension tools");
    expect(prompt).toContain('scope "network"');
    expect(prompt).toContain('scope "host"');
  });

  it("keeps network scope out of the legacy tool and rejects a direct network request", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "network", name: "bash", arguments: { command: "printf should-not-run", scope: "network", justification: "Check the scope" } }]),
      assistant("Done"),
    ]);
    const approval = vi.fn(async () => true);
    const gate = new ShellApprovalGate();
    gate.setHandler(approval);
    const session = createLocalSession({
      options: parseCliArgs(["--allow-shell"], {}),
      cwd: process.cwd(),
      llm,
      shellApproval: gate,
      restored: { resumed: false },
    });

    await session.prompt("Run a harmless shell command");

    const bash = llm.requests[0]?.tools.find(tool => tool.name === "bash");
    expect(bash?.inputSchema).toMatchObject({ properties: { scope: { enum: ["workspace"] } } });
    expect(session.messages.some(message => message.role === "tool" && message.toolName === "bash" && message.content.includes('scope "network" is unavailable'))).toBe(true);
    expect(approval).not.toHaveBeenCalled();
  });

  it("routes a modern network request through the one-command network approval", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "network", name: "bash", arguments: { command: "printf should-not-run", scope: "network", justification: "Check network access" } }]),
      assistant("Done"),
    ]);
    const approval = vi.fn(async (_command: string, _signal?: AbortSignal, _context?: string) => false);
    const session = createLocalSession({
      options: parseCliArgs(["--permission-mode", "workspace", "--shell-backend", "docker"], {}),
      cwd: process.cwd(),
      llm,
      permissionPolicy: new PermissionPolicy("workspace", approval),
      restored: { resumed: false },
    });

    await session.prompt("Run a harmless network-scoped command");

    expect(approval).toHaveBeenCalledOnce();
    expect(approval.mock.calls[0]?.[2]).toContain("Network access for this command only");
    expect(approval.mock.calls[0]?.[2]).not.toContain("Expanded host access");
    expect(session.messages.find(message => message.role === "tool" && message.toolName === "bash")?.content).toBe("Shell command denied by user.");
    expect(llm.requests[0]?.tools.find(tool => tool.name === "bash")?.inputSchema)
      .toMatchObject({ properties: { scope: { enum: ["workspace", "network", "host"] } } });
  });

  it("passes a typed denial from the shell gate to the next provider request", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "shell", name: "bash", arguments: { command: "curl https://example.test" } }]),
      assistant("The command could not be reviewed."),
    ]);
    const gate = new ShellApprovalGate();
    gate.setHandler(async () => ({ approved: false, reason: "unreviewable" }));
    const session = createLocalSession({
      options: parseCliArgs(["--allow-shell"], {}),
      cwd: process.cwd(),
      llm,
      shellApproval: gate,
      restored: { resumed: false },
    });

    await session.prompt("Run the command");

    const toolResult = session.messages.find(message => message.role === "tool" && message.toolName === "bash");
    expect(toolResult?.content).toContain("command cannot be safely displayed");
    expect(llm.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "tool",
      content: expect.stringContaining("command cannot be safely displayed"),
    }));
  });

  it("reports a missing shell approval channel as unavailable to the provider", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "shell", name: "bash", arguments: { command: "npm test" } }]),
      assistant("Approval is unavailable."),
    ]);
    const gate = new ShellApprovalGate();
    const session = createLocalSession({
      options: parseCliArgs(["--allow-shell"], {}),
      cwd: process.cwd(),
      llm,
      shellApproval: gate,
      restored: { resumed: false },
    });

    await session.prompt("Run the command");

    expect(session.messages.find(message => message.role === "tool" && message.toolName === "bash")?.content)
      .toBe("Shell command denied: approval is unavailable.");
    expect(llm.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: "tool",
      content: "Shell command denied: approval is unavailable.",
    }));
  });

  it("identifies the agent without inventing a backend model", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs([], {}),
      cwd: "/workspace",
      llm,
      restored: { resumed: false },
    });

    await session.prompt("Which model are you?");
    const prompt = llm.requests[0]?.systemPrompt ?? "";
    expect(prompt).toContain("You are chivgent, a coding agent");
    expect(prompt).toContain("The host chooses the provider and model.");
    expect(prompt).toContain("Do not guess or assert an unverified backend model identity.");
    expect(prompt).not.toContain("You can also change files with write_file");
    expect(prompt).not.toContain("You can also run shell commands with bash");
  });

  it("requires tool evidence and offers an executable workflow", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--allow-writes", "--allow-shell"], {}),
      cwd: "/workspace",
      llm,
      restored: { resumed: false },
    });

    await session.prompt("Fix the bug and test it");
    const prompt = llm.requests[0]?.systemPrompt ?? "";
    expect(prompt).toContain("discovery, focused changes, and available verification");
    expect(prompt).toContain("Only use tools that are actually supplied for this run.");
    expect(prompt).toContain("Never claim a command, edit, or test succeeded unless its tool result confirms it.");
    expect(prompt).toContain(WRITE_SYSTEM_PROMPT);
    expect(prompt).toContain("You can also run shell commands with bash");
  });

  it("ignores restored compaction when --no-compaction is set", async () => {
    const llm = new FakeLLMClient([assistant("Done")]);
    const session = createLocalSession({
      options: parseCliArgs(["--no-compaction"], {}),
      cwd: "/workspace",
      llm,
      restored: {
        resumed: true,
        messages: [
          { role: "user", content: "old user" },
          { role: "assistant", content: "old assistant", toolCalls: [] },
          { role: "user", content: "latest user" },
        ],
        compaction: {
          splitIndex: 2,
          state: {
            summary: "summary",
            decisions: [],
            pendingTasks: [],
            readFiles: [],
            modifiedFiles: [],
          },
        },
      },
    });

    await session.prompt("new user");
    expect(llm.requests[0]?.messages).toEqual([
      { role: "user", content: "old user" },
      { role: "assistant", content: "old assistant", toolCalls: [] },
      { role: "user", content: "latest user" },
      { role: "user", content: "new user" },
    ]);
  });

  it("uses the higher turn budget when a local permission policy is active unless --max-turns was explicit", async () => {
    const startMaxTurns = async (argv: readonly string[], policy?: PermissionPolicy): Promise<number | undefined> => {
      const llm = new FakeLLMClient([assistant("Done")]);
      const session = createLocalSession({
        options: parseCliArgs(argv, {}),
        cwd: "/workspace",
        llm,
        ...(policy === undefined ? {} : { permissionPolicy: policy }),
        restored: { resumed: false },
      });
      let seen: number | undefined;
      session.subscribe((event) => {
        if (event.type === "agent_start") seen = event.maxTurns;
      });
      await session.prompt("Hello");
      return seen;
    };

    expect(await startMaxTurns([])).toBe(DEFAULT_MAX_TURNS);
    expect(await startMaxTurns([], new PermissionPolicy("ask-first"))).toBe(DEFAULT_WRITE_MAX_TURNS);
    expect(await startMaxTurns(["--max-turns", String(DEFAULT_MAX_TURNS)], new PermissionPolicy("ask-first"))).toBe(DEFAULT_MAX_TURNS);
    expect(await startMaxTurns(["--max-turns", "3"], new PermissionPolicy("ask-first"))).toBe(3);
  });

  it("wraps up local sessions on maxTurns with a summary and stays replayable on follow-up", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "list-1", name: "list_files", arguments: { path: "." } }]),
      assistant("Checked the workspace root; next I can inspect src/."),
      assistant("Continued inspecting src/ and finished."),
    ]);
    const session = createLocalSession({
      options: parseCliArgs(["--max-turns", "1"], {}),
      cwd: process.cwd(),
      llm,
      restored: { resumed: false },
    });

    const first = await session.prompt("Inspect the repo");
    expect(first.status).toBe("max_turns");
    if (first.status !== "max_turns") throw new Error("Expected max_turns");
    expect(first.turnCount).toBe(1);
    expect(first.finalMessage?.content).toBe("Checked the workspace root; next I can inspect src/.");
    expect(llm.requests[1]?.tools).toEqual([]);

    const second = await session.prompt("Continue");
    expect(second.status).toBe("completed");
    if (second.status !== "completed") throw new Error("Expected completed");
    expect(second.finalMessage.content).toBe("Continued inspecting src/ and finished.");
  });
});
