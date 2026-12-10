import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/events.js";
import { Agent, AgentProtocolError } from "../src/agent.js";
import { ContextManager } from "../src/context/context-manager.js";
import { ListFilesTool } from "../src/tools/list-files.js";
import { ReadFileTool } from "../src/tools/read-file.js";
import { SearchTextTool } from "../src/tools/search-text.js";
import { ToolExecutionError, type Tool, type ToolOutput } from "../src/tools/tool.js";
import type { Workspace } from "../src/workspace.js";
import {
  assistant,
  FakeLLMClient,
  readOnlyWorkspaceWrites,
} from "./fakes.js";

const workspace: Workspace = {
  root: "/workspace",
  ...readOnlyWorkspaceWrites,
  async readTextFile(path) {
    return {
      content: `contents:${path}`,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
    };
  },
  async listFiles() {
    return {
      entries: [
        { path: "package.json", type: "file" },
        { path: "src/", type: "directory" },
        { path: "src/agent.ts", type: "file" },
      ],
      truncated: false,
    };
  },
  async searchText() {
    return {
      matches: [
        { path: "src/agent.ts", line: 46, preview: "export class Agent" },
      ],
      truncated: false,
      scannedFiles: 3,
      skippedFiles: 0,
    };
  },
};

function tool(
  name: string,
  execute: (value: unknown) => Promise<ToolOutput>,
): Tool {
  return {
    name,
    description: `Test tool ${name}`,
    inputSchema: { type: "object" },
    async execute(value) {
      return execute(value);
    },
  };
}

function createAgent(
  llm: FakeLLMClient,
  tools: readonly Tool[] = [],
  maxTurns = 4,
): Agent {
  return new Agent({
    systemPrompt: "Test prompt",
    maxTurns,
    llm,
    tools,
    workspace,
  });
}

describe("Agent", () => {
  it("drops provider continuation when the resolved system prompt changes", async () => {
    let prompt = "first configuration";
    const llm = new FakeLLMClient([
      assistant("", [{ id: "change", name: "change_config", arguments: {} }], { previousResponseId: "old" }),
      assistant("Done"),
    ]);
    const agent = new Agent({
      systemPrompt: () => prompt, maxTurns: 2, llm, workspace,
      tools: [tool("change_config", async () => {
        prompt = "next configuration";
        return { content: "Changed", isError: false };
      })],
    });
    await agent.run("Change the configuration");
    expect(llm.requests[0]?.systemPrompt).toBe("first configuration");
    expect(llm.requests[1]?.systemPrompt).toBe("next configuration");
    expect(llm.requests[1]?.continuation).toBeUndefined();
    expect(llm.requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", content: "Changed" });
  });

  it("budgets the resolved system prompt before sending a provider request", async () => {
    const llm = new FakeLLMClient([assistant("Should not be sent")]);
    const agent = new Agent({
      systemPrompt: () => "large configuration ".repeat(1_000),
      maxTurns: 1, llm, tools: [], workspace,
      contextManager: new ContextManager({ contextWindow: 1_000 }),
    });
    await expect(agent.run("Which model?")).rejects.toThrow(/context|budget/i);
    expect(llm.requests).toHaveLength(0);
  });

  it("finishes when the assistant returns text without tool calls", async () => {
    const llm = new FakeLLMClient([assistant("Final answer")]);

    const result = await createAgent(llm).run("Question");

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.finalMessage.content).toBe("Final answer");
      expect(result.turnCount).toBe(1);
    }
  });

  it("surfaces Provider-reported model IDs in events without changing the transcript", async () => {
    const events: AgentEvent[] = [];
    const agent = new Agent({
      systemPrompt: "test",
      maxTurns: 2,
      llm: {
        async complete() {
          return {
            message: { role: "assistant" as const, content: "OK", toolCalls: [] },
            reportedModel: "server-model-id",
          };
        },
      },
      tools: [],
      workspace,
      onEvent: (event) => events.push(event),
    });

    const result = await agent.run("Which model handled this?");
    expect(events.find((event) => event.type === "message_end"))
      .toMatchObject({ type: "message_end", reportedModel: "server-model-id" });
    expect(result.messages).toEqual([
      { role: "user", content: "Which model handled this?" },
      { role: "assistant", content: "OK", toolCalls: [] },
    ]);
  });

  it("executes a tool and sends its result into the next LLM call", async () => {
    const continuation = { responseId: "response-1" };
    const llm = new FakeLLMClient([
      assistant("", [
        { id: "call-1", name: "read_file", arguments: { path: "src/a.ts" } },
      ], continuation),
      assistant("The file exports a function."),
    ]);
    const read = tool("read_file", async (value) => ({
      content: `read:${JSON.stringify(value)}`,
      isError: false,
    }));

    const result = await createAgent(llm, [read]).run("Explain src/a.ts");

    expect(result.status).toBe("completed");
    expect(llm.requests[1]?.continuation).toEqual(continuation);
    expect(llm.requests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "call-1",
      toolName: "read_file",
      content: 'read:{"path":"src/a.ts"}',
      isError: false,
    });
  });

  it("returns tool failures to the LLM instead of stopping the loop", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "call-1", name: "fail", arguments: {} }]),
      assistant("I could not read the file."),
    ]);
    const failingTool = tool("fail", async () => {
      throw new Error("secret internal details");
    });

    await createAgent(llm, [failingTool]).run("Question");

    expect(llm.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      isError: true,
      content: "Tool execution failed: fail",
    });
  });

  it("returns intentionally public tool errors to the model", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "call-1", name: "validate", arguments: {} }]),
      assistant("I will use a valid path."),
    ]);
    const failingTool = tool("validate", async () => {
      throw new ToolExecutionError("Path must be relative to the workspace.");
    });

    await createAgent(llm, [failingTool]).run("Question");

    expect(llm.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      isError: true,
      content: "Path must be relative to the workspace.",
    });
  });

  it("returns an error result for an unknown tool", async () => {
    const llm = new FakeLLMClient([
      assistant("", [{ id: "call-1", name: "missing", arguments: {} }]),
      assistant("The tool is unavailable."),
    ]);

    await createAgent(llm).run("Question");

    expect(llm.requests[1]?.messages.at(-1)).toMatchObject({
      toolName: "missing",
      content: "Unknown tool: missing",
      isError: true,
    });
  });

  it("executes multiple tool calls sequentially", async () => {
    const order: number[] = [];
    const sequentialTool = tool("sequence", async (value) => {
      const sequence = (value as { sequence: number }).sequence;
      order.push(sequence);
      return { content: String(sequence), isError: false };
    });
    const llm = new FakeLLMClient([
      assistant("", [
        { id: "call-1", name: "sequence", arguments: { sequence: 1 } },
        { id: "call-2", name: "sequence", arguments: { sequence: 2 } },
      ]),
      assistant("Done"),
    ]);

    await createAgent(llm, [sequentialTool]).run("Question");

    expect(order).toEqual([1, 2]);
    expect(llm.requests[1]?.messages.slice(-2).map((message) => message.role === "tool" ? message.toolCallId : "")).toEqual([
      "call-1",
      "call-2",
    ]);
  });

  it("rejects duplicate tool call ids", async () => {
    const llm = new FakeLLMClient([
      assistant("", [
        { id: "duplicate", name: "read_file", arguments: {} },
        { id: "duplicate", name: "read_file", arguments: {} },
      ]),
    ]);

    await expect(createAgent(llm).run("Question")).rejects.toBeInstanceOf(
      AgentProtocolError,
    );
  });

  it("rejects empty assistant responses", async () => {
    const llm = new FakeLLMClient([assistant("")]);

    await expect(createAgent(llm).run("Question")).rejects.toThrow(
      "no text or tool calls",
    );
  });

  it("stops deterministically at maxTurns", async () => {
    const call = (id: string) =>
      assistant("", [{ id, name: "read_file", arguments: { path: "a.ts" } }]);
    const llm = new FakeLLMClient([call("call-1"), call("call-2")]);
    const read = tool("read_file", async () => ({ content: "x", isError: false }));

    const result = await createAgent(llm, [read], 2).run("Question");

    expect(result).toMatchObject({ status: "max_turns", turnCount: 2 });
    expect(llm.requests).toHaveLength(2);
  });

  it("synthesizes a tool-free wrap-up summary when finalizeOnMaxTurns is enabled", async () => {
    const call = (id: string) =>
      assistant("", [{ id, name: "read_file", arguments: { path: "a.ts" } }]);
    const llm = new FakeLLMClient([
      call("call-1"),
      call("call-2"),
      assistant("Found A and B; C remains to inspect."),
    ]);
    const read = tool("read_file", async () => ({ content: "file data", isError: false }));
    const events: AgentEvent[] = [];
    const agent = new Agent({
      systemPrompt: "You are helpful.",
      maxTurns: 2,
      finalizeOnMaxTurns: true,
      llm,
      tools: [read],
      workspace,
      onEvent: (event) => events.push(event),
    });

    const result = await agent.run("Investigate A, B, and C");

    expect(result.status).toBe("max_turns");
    if (result.status !== "max_turns") throw new Error("Expected max_turns");
    expect(result.turnCount).toBe(2);
    expect(result.finalMessage).toEqual({
      role: "assistant",
      content: "Found A and B; C remains to inspect.",
      toolCalls: [],
    });
    expect(llm.requests).toHaveLength(3);
    expect(llm.requests[2]?.tools).toEqual([]);
    expect(llm.requests[2]?.systemPrompt).toContain("turn limit");
    expect(result.messages.at(-1)).toEqual(result.finalMessage);
    const wrapUpEnd = events.filter((event) => event.type === "message_end").at(-1);
    expect(wrapUpEnd).toMatchObject({ type: "message_end", turn: 3 });
  });

  it("ignores stray tool calls during wrap-up and falls back cleanly on wrap-up error or abort", async () => {
    const call = (id: string) =>
      assistant("", [{ id, name: "read_file", arguments: { path: "a.ts" } }]);
    let executions = 0;
    const read = tool("read_file", async () => {
      executions += 1;
      return { content: "ok", isError: false };
    });

    // Stray tool call returned despite tools: [] must never execute or dangle in history.
    const strayLlm = new FakeLLMClient([
      call("c1"),
      assistant("Partial summary.", [{ id: "stray-call", name: "read_file", arguments: { path: "b.ts" } }]),
    ]);
    const strayResult = await new Agent({
      systemPrompt: "You are helpful.",
      maxTurns: 1,
      finalizeOnMaxTurns: true,
      llm: strayLlm,
      tools: [read],
      workspace,
    }).run("Question");

    expect(executions).toBe(1);
    expect(strayResult.status).toBe("max_turns");
    if (strayResult.status !== "max_turns") throw new Error("Expected max_turns");
    expect(strayResult.finalMessage).toEqual({ role: "assistant", content: "Partial summary.", toolCalls: [] });
    expect(strayResult.messages.at(-1)).toEqual({ role: "assistant", content: "Partial summary.", toolCalls: [] });

    // Non-abort error during wrap-up must not crash a completed max_turns run.
    let step = 0;
    const failingWrapUpLlm = {
      async complete() {
        step += 1;
        if (step === 1) return call("c1");
        throw new Error("temporary provider hiccup");
      },
    };
    const errorResult = await new Agent({
      systemPrompt: "You are helpful.",
      maxTurns: 1,
      finalizeOnMaxTurns: true,
      llm: failingWrapUpLlm,
      tools: [read],
      workspace,
    }).run("Question");

    expect(errorResult.status).toBe("max_turns");
    if (errorResult.status !== "max_turns") throw new Error("Expected max_turns");
    expect(errorResult.finalMessage).toBeUndefined();
    expect(errorResult.messages.at(-1)?.role).toBe("tool");

    // Aborting during wrap-up must report aborted, not max_turns.
    const controller = new AbortController();
    let abortStep = 0;
    const abortingWrapUpLlm = {
      async complete() {
        abortStep += 1;
        if (abortStep === 1) return call("c1");
        controller.abort();
        const error = new Error("Aborted");
        error.name = "AbortError";
        throw error;
      },
    };
    const aborted = await new Agent({
      systemPrompt: "You are helpful.",
      maxTurns: 1,
      finalizeOnMaxTurns: true,
      llm: abortingWrapUpLlm,
      tools: [read],
      workspace,
    }).run("Question", { signal: controller.signal });

    expect(aborted.status).toBe("aborted");
  });

  it("rejects duplicate tool names during construction", () => {
    const same = tool("same", async () => ({ content: "", isError: false }));

    expect(() => createAgent(new FakeLLMClient([]), [same, same])).toThrow(
      "Duplicate tool name",
    );
  });

  it("discovers an unfamiliar project before answering", async () => {
    const llm = new FakeLLMClient([
      assistant("", [
        {
          id: "call-list",
          name: "list_files",
          arguments: { path: ".", max_depth: 4 },
        },
      ]),
      assistant("", [
        {
          id: "call-package",
          name: "read_file",
          arguments: {
            path: "package.json",
            start_line: 1,
            line_count: 200,
          },
        },
      ]),
      assistant("", [
        {
          id: "call-search",
          name: "search_text",
          arguments: {
            query: "class Agent",
            path: "src",
            max_results: 50,
          },
        },
      ]),
      assistant("", [
        {
          id: "call-read",
          name: "read_file",
          arguments: {
            path: "src/agent.ts",
            start_line: 46,
            line_count: 120,
          },
        },
      ]),
      assistant("The project contains a tool-calling Agent runtime."),
    ]);

    const result = await createAgent(
      llm,
      [new ListFilesTool(), new SearchTextTool(), new ReadFileTool()],
      6,
    ).run("What does this project do?");

    expect(result).toMatchObject({ status: "completed", turnCount: 5 });
    expect(
      llm.requests
        .slice(1)
        .map((request) => request.messages.at(-1))
        .filter((message) => message?.role === "tool")
        .map((message) => (message?.role === "tool" ? message.toolName : "")),
    ).toEqual(["list_files", "read_file", "search_text", "read_file"]);
  });
});
