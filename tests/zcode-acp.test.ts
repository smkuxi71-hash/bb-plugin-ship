import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ADAPTER = resolve(__dirname, "../zcode-acp/zcode-acp.mjs");

type JsonLine = { id?: number; method?: string; result?: any; error?: any; params?: any };

function startAdapter(env: Record<string, string>) {
  const child = spawn(process.execPath, [ADAPTER], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams;
  let buffer = "";
  const pending = new Map<number, (msg: JsonLine) => void>();
  const notifications: JsonLine[] = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line) as JsonLine;
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        pending.get(msg.id)!(msg);
        pending.delete(msg.id);
      } else {
        notifications.push(msg);
      }
    }
  });
  let nextId = 0;
  const request = (method: string, params: unknown) =>
    new Promise<JsonLine>((resolveRequest, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveRequest(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const stop = async () => {
    child.stdin.end();
    await new Promise<void>((resolveStop) => {
      if (child.exitCode !== null) return resolveStop();
      child.once("exit", () => resolveStop());
      setTimeout(() => {
        child.kill("SIGKILL");
        resolveStop();
      }, 2000);
    });
  };
  return { child, request, notifications, stop };
}

describe("zcode-acp: контекст и восстановление сессии", () => {
  it("передаёт contextUsed/contextWindow из projection и возобновляет сессию после перезапуска адаптера", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-acp-test-"));
    const logPath = join(dir, "fake-zcode.log");
    const fake = join(dir, "fake-zcode.cjs");
    await writeFile(
      fake,
      `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\\n");
const ri = args.indexOf("--resume");
const resumeId = ri >= 0 ? args[ri + 1] : null;
const sessionId = resumeId || "sess_fake_1";
const text = resumeId ? "resumed" : "fresh";
const out = [
  {
    type: "model.streaming",
    sessionId,
    payload: { kind: "reasoning_delta", delta: "думаю" },
  },
  {
    type: "model.streaming",
    sessionId,
    payload: { kind: "text_delta", delta: text },
  },
  {
    type: "session.updated",
    sessionId,
    payload: { contextWindow: 427173, usage: { inputTokens: 1234 } },
  },
  {
    type: "result",
    sessionId,
    response: text,
    usage: { totalTokens: 9999999 },
    projection: { contextUsed: 1234, contextWindow: 200000, totalTokenCount: 9999999 },
  },
];
for (const line of out) process.stdout.write(JSON.stringify(line) + "\\n");
`,
      { mode: 0o755 },
    );
    await chmod(fake, 0o755);
    const providerConfig = join(dir, "provider_config.json");
    await writeFile(
      providerConfig,
      JSON.stringify({
        config: {
          defaultModelSelection: {
            modelId: "GLM-5.3-Flash",
            options: { reasoningLevel: "high" },
          },
        },
      }),
    );
    const sessionsDir = join(dir, "sessions");
    const env = {
      ZCODE_BIN: fake,
      FAKE_LOG: logPath,
      ZCODE_ACP_SESSIONS_DIR: sessionsDir,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: providerConfig,
    };
    const first = startAdapter(env);
    try {
      const init = await first.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      expect(init.result?.agentCapabilities?.loadSession).toBe(true);
      const created = await first.request("session/new", { cwd: dir, mcpServers: [] });
      const sessionId = created.result?.sessionId as string;
      expect(sessionId).toMatch(/^zcode-/u);
      const prompt1 = await first.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Привет" }],
      });
      expect(prompt1.result?.stopReason).toBe("end_turn");
      const usageUpdate = first.notifications.find(
        (msg) =>
          msg.method === "session/update" &&
          msg.params?.update?.sessionUpdate === "usage_update",
      );
      expect(usageUpdate?.params?.update?.used).toBe(1234);
      expect(usageUpdate?.params?.update?.size).toBe(427173);
      const textChunks = first.notifications
        .filter(
          (msg) =>
            msg.method === "session/update" &&
            msg.params?.update?.sessionUpdate === "agent_message_chunk",
        )
        .map((msg) => msg.params?.update?.content?.text ?? "")
        .join("");
      expect(textChunks).toBe("fresh");
      expect(
        first.notifications.some(
          (msg) =>
            msg.method === "session/update" &&
            msg.params?.update?.sessionUpdate === "agent_thought_chunk",
        ),
      ).toBe(true);
      const files = await readdir(sessionsDir);
      expect(files.length).toBe(1);
      const saved = JSON.parse(
        await readFile(join(sessionsDir, files[0]!), "utf8"),
      ) as { zcodeSessionId: string };
      expect(saved.zcodeSessionId).toBe("sess_fake_1");
    } finally {
      await first.stop();
    }

    const second = startAdapter(env);
    try {
      await second.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const resumeId = (await readdir(sessionsDir))[0]!.replace(/\.json$/u, "");
      const loaded = await second.request("session/load", {
        sessionId: resumeId,
        cwd: dir,
        mcpServers: [],
      });
      expect(loaded.error).toBeUndefined();
      expect(Array.isArray(loaded.result?.configOptions)).toBe(true);
      const prompt2 = await second.request("session/prompt", {
        sessionId: resumeId,
        prompt: [{ type: "text", text: "Продолжи" }],
      });
      expect(prompt2.result?.stopReason).toBe("end_turn");
      const calls = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls.some((args) => args.includes("--resume") && args.includes("sess_fake_1"))).toBe(
        true,
      );
    } finally {
      await second.stop();
    }
  });

  it("сводит lifecycle инструмента к одному вызову с понятным заголовком", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-acp-tools-"));
    const file = join(dir, "test.txt");
    const fake = join(dir, "fake-zcode.cjs");
    await writeFile(
      fake,
      `#!/usr/bin/env node
const file = process.env.FAKE_FILE;
const sessionId = "sess_fake_tools";
const out = [
  {
    type: "tool.updated",
    sessionId,
    payload: {
      toolCallId: "call_e1",
      toolName: "Edit",
      input: { file_path: file, old_string: "a", new_string: "b" },
      kind: "scheduled",
    },
  },
  {
    type: "tool.updated",
    sessionId,
    payload: { toolCallId: "call_e1", toolName: "Edit", kind: "started" },
  },
  {
    type: "tool.updated",
    sessionId,
    payload: { toolCallId: "call_e1", toolName: "Edit", result: { success: true }, kind: "result" },
  },
  {
    type: "streamRecovery.updated",
    sessionId,
    payload: { kind: "tool_result", toolCallId: "call_e1", toolName: "Edit" },
  },
  { type: "result", sessionId, response: "готово" },
];
for (const line of out) process.stdout.write(JSON.stringify(line) + "\\n");
`,
      { mode: 0o755 },
    );
    await chmod(fake, 0o755);
    const adapter = startAdapter({
      ZCODE_BIN: fake,
      FAKE_FILE: file,
      ZCODE_ACP_SESSIONS_DIR: join(dir, "sessions"),
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(dir, "absent.json"),
    });
    try {
      await adapter.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const created = await adapter.request("session/new", { cwd: dir, mcpServers: [] });
      const sessionId = created.result?.sessionId as string;
      const prompt = await adapter.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Поправь файл" }],
      });
      expect(prompt.result?.stopReason).toBe("end_turn");
      const updates = adapter.notifications
        .filter(
          (msg) =>
            msg.method === "session/update" &&
            ["tool_call", "tool_call_update"].includes(
              msg.params?.update?.sessionUpdate,
            ),
        )
        .map((msg) => msg.params?.update);
      expect(updates.filter((u) => u.sessionUpdate === "tool_call")).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        sessionUpdate: "tool_call",
        toolCallId: "call_e1",
        title: "Edit test.txt",
        kind: "edit",
        status: "pending",
        locations: [{ path: file }],
      });
      expect(updates.map((u) => u.status)).toEqual([
        "pending",
        "in_progress",
        "completed",
      ]);
    } finally {
      await adapter.stop();
    }
  });
});
