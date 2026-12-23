#!/usr/bin/env node
// ACP-адаптер поверх CLI zcode (ZCode, подписка Z.AI / ZCode login).
// BB запускает его как custom ACP-агента провайдера provider-acp:
//   {"id":"zcode","displayName":"ZCode","command":"zcode-acp","args":[]}
// Протокол: Agent Client Protocol (JSON-RPC 2.0, по строке на сообщение).
// Каждый prompt — headless-вызов `zcode --prompt=... --json --mode yolo`,
// продолжение диалога — через `--resume <sessionId>` самого ZCode.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

const ZCODE_BIN = process.env.ZCODE_BIN || "zcode";
const DEFAULT_MODEL = "glm-5.4";
// Уровни усилий ZCode для GLM-5.3/5.4 (optionSpecs.reasoningLevel в ZCode).
const REASONING_LEVELS = ["low", "high", "max"];
const DEFAULT_REASONING = "high";
const REASONING_CONFIG_ID = "reasoning";
// Модели подписки Z.ai (в модели ZCode они называются GLM-5.4 / GLM-5.3 /
// GLM-5.3-Flash; в ACP id — строчными). «Зрение» — модели с vision.
const MODELS = [
  {
    modelId: "glm-5.4",
    zcodeId: "GLM-5.4",
    name: "GLM-5.4 (Зрение)",
    description: "ZCode, подписка Z.ai",
  },
  {
    modelId: "glm-5.3",
    zcodeId: "GLM-5.3",
    name: "GLM-5.3",
    description: "ZCode, подписка Z.ai",
  },
  {
    modelId: "glm-5.3-flash",
    zcodeId: "GLM-5.3-Flash",
    name: "GLM-5.3-Flash (Зрение)",
    description: "ZCode, подписка Z.ai",
  },
];

function modelEntry(modelId) {
  return MODELS.find((model) => model.modelId === modelId) ?? MODELS[0];
}

function zcodeConfigPath() {
  return (
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ||
    join(homedir(), ".zcode", "v2", "provider_config.json")
  );
}

function normalizeReasoning(value) {
  if (typeof value !== "string") return DEFAULT_REASONING;
  const v = value.trim().toLowerCase();
  if (REASONING_LEVELS.includes(v)) return v;
  if (v === "medium") return "high";
  if (v === "minimal" || v === "none" || v === "off") return "low";
  if (v === "xhigh" || v === "ultra" || v === "ultracode") return "max";
  return DEFAULT_REASONING;
}

function reasoningOption(reasoning) {
  return {
    id: REASONING_CONFIG_ID,
    name: "Reasoning",
    category: "thought_level",
    type: "select",
    currentValue: normalizeReasoning(reasoning),
    options: REASONING_LEVELS.map((value) => ({ value, name: value })),
  };
}

function configOptionsState(reasoning) {
  return [reasoningOption(reasoning)];
}

async function withModelConfig(modelId, reasoningLevel, run) {
  const entry = modelEntry(modelId);
  const reasoning = normalizeReasoning(reasoningLevel);
  let tempPath = null;
  const env = { ...process.env, NO_COLOR: "1" };
  try {
    const raw = await readFile(zcodeConfigPath(), "utf8");
    const parsed = JSON.parse(raw);
    const selection = parsed?.config?.defaultModelSelection;
    if (selection && typeof selection === "object") {
      selection.modelId = entry.zcodeId;
      selection.options = {
        ...(selection.options && typeof selection.options === "object"
          ? selection.options
          : {}),
        reasoningLevel: reasoning,
      };
      tempPath = join(
        tmpdir(),
        `zcode-acp-${randomUUID().slice(0, 8)}.json`,
      );
      await writeFile(tempPath, JSON.stringify(parsed), { mode: 0o600 });
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = tempPath;
    }
  } catch {
    // Если персонального конфига нет — ZCode останется на своей модели.
  }
  try {
    return await run(env, entry);
  } finally {
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        // уже удалён
      }
    }
  }
}

const SESSIONS_DIR =
  process.env.ZCODE_ACP_SESSIONS_DIR ||
  join(homedir(), ".local/share/zcode-acp/sessions");

function sessionFile(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/gu, "_");
  return join(SESSIONS_DIR, `${safe}.json`);
}

async function saveSessionRecord(sessionId, session) {
  try {
    await mkdir(SESSIONS_DIR, { recursive: true });
    const file = sessionFile(sessionId);
    const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const record = {
      sessionId,
      cwd: session.cwd,
      zcodeSessionId: session.zcodeSessionId ?? null,
      model: session.model,
      reasoning: session.reasoning,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
    await rename(temp, file);
  } catch {
    // сохранение карты сессий не должно ломать ответ агенту
  }
}

async function loadSessionRecord(sessionId) {
  try {
    const raw = await readFile(sessionFile(sessionId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.sessionId !== sessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** @type {Map<string, {cwd:string, zcodeSessionId:string|null, model:string, reasoning:string, child:import('node:child_process').ChildProcess|null, cancelled:boolean}>} */
const sessions = new Map();

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function sessionUpdate(sessionId, update) {
  notify("session/update", { sessionId, update });
}

function modelsState(currentModelId) {
  return {
    currentModelId,
    availableModels: MODELS.map((model) => ({
      modelId: model.modelId,
      name: model.name,
      description: model.description,
    })),
  };
}

function promptText(blocks) {
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (
      block.type === "resource" &&
      typeof block.resource?.text === "string"
    ) {
      parts.push(block.resource.text);
    } else if (
      block.type === "resource_link" &&
      typeof block.uri === "string"
    ) {
      parts.push(block.uri);
    }
  }
  return parts.join("\n\n");
}

function parseZcodeJson(stdout) {
  const text = stdout.trim();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    // Иногда перед JSON попадаются служебные строки — берём последний объект.
    const start = text.lastIndexOf("\n{");
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start + 1));
      } catch {
        return null;
      }
    }
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function toolKindFromName(name) {
  const value = String(name ?? "").toLowerCase();
  if (/edit|write|patch|replace|notebook|create/.test(value)) return "edit";
  if (/delete|remove/.test(value)) return "delete";
  if (/move|rename/.test(value)) return "move";
  if (/read|view|open|cat/.test(value)) return "read";
  if (/grep|glob|search|find|list/.test(value)) return "search";
  if (/bash|shell|exec|run|command|terminal/.test(value)) return "execute";
  if (/fetch|web|http|browser/.test(value)) return "fetch";
  if (/think|plan/.test(value)) return "think";
  return "other";
}

function relativeToolPath(file, cwd) {
  if (typeof file !== "string" || file === "") return "";
  const root = typeof cwd === "string" ? cwd.replace(/\/+$/u, "") : "";
  if (root !== "" && file.startsWith(root + "/")) return file.slice(root.length + 1);
  return file.split("/").filter(Boolean).pop() ?? file;
}

function toolTitle(toolName, input, cwd) {
  const name = typeof toolName === "string" && toolName.trim() !== "" ? toolName : "tool";
  if (input && typeof input === "object") {
    const file =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : null;
    if (file !== null) {
      const relative = relativeToolPath(file, cwd);
      return relative !== "" ? `${name} ${relative}` : name;
    }
    if (typeof input.command === "string" && input.command.trim() !== "") {
      const line = input.command.trim().split("\n")[0] ?? "";
      return `${name}: ${line.length > 80 ? line.slice(0, 77) + "…" : line}`;
    }
    if (typeof input.pattern === "string" && input.pattern !== "") {
      return `${name} ${input.pattern}`;
    }
  }
  return name;
}

function toolLocations(input) {
  if (!input || typeof input !== "object") return [];
  const file =
    typeof input.file_path === "string"
      ? input.file_path
      : typeof input.path === "string"
        ? input.path
        : null;
  return file === null || file === "" ? [] : [{ path: file }];
}

function toolResultFailed(result) {
  if (!result || typeof result !== "object") return false;
  return result.success === false || result.isError === true;
}

function toolStatusFromKind(kind) {
  const value = String(kind ?? "").toLowerCase();
  if (value.includes("fail") || value.includes("error") || value.includes("cancel")) {
    return "failed";
  }
  if (value.includes("complete") || value.includes("done") || value.includes("success") || value.includes("finish")) {
    return "completed";
  }
  if (value.includes("run") || value.includes("start") || value.includes("progress")) {
    return "in_progress";
  }
  if (value.includes("sched") || value.includes("queue") || value.includes("pending")) {
    return "pending";
  }
  return "in_progress";
}

async function runPrompt(sessionId, session, text, onEvent) {
  return withModelConfig(session.model, session.reasoning, async (env) => {
    const args = [
      `--prompt=${text}`,
      "--output-format",
      "stream-json",
      "--mode",
      "yolo",
    ];
    if (session.zcodeSessionId) {
      args.push("--resume", session.zcodeSessionId);
    }
    const child = spawn(ZCODE_BIN, args, {
      cwd: session.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    session.child = child;
    session.cancelled = false;
    let stderr = "";
    let buffer = "";
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (trimmed === "") return;
      const parsed = parseZcodeJson(trimmed);
      if (parsed && typeof parsed === "object") {
        try {
          onEvent(parsed);
        } catch {
          // обработка события прогресса не должна ломать ход
        }
      }
    };
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const exit = await new Promise((resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal }));
      child.on("error", (error) => resolve({ code: -1, error }));
    });
    if (buffer.trim() !== "") handleLine(buffer);
    session.child = null;
    return { exit, stderr };
  });
}

async function handlePrompt(id, params) {
  const session = sessions.get(params?.sessionId);
  if (!session) {
    replyError(id, -32602, `Unknown session: ${params?.sessionId}`);
    return;
  }
  const text = promptText(params.prompt);
  if (text.trim() === "") {
    replyError(id, -32602, "Пустой prompt");
    return;
  }
  let streamedText = "";
  let finalResult = null;
  let sessionIdFromEvents = null;
  let currentUsage = null;
  let currentContextWindow = null;
  const toolInfo = new Map();

  const emit = (event) => {
    if (typeof event.sessionId === "string" && event.sessionId !== "") {
      sessionIdFromEvents = event.sessionId;
      if (!session.zcodeSessionId) session.zcodeSessionId = event.sessionId;
    }
    const type = typeof event.type === "string" ? event.type : "";
    const payload =
      event.payload && typeof event.payload === "object" ? event.payload : {};

    if (type === "model.streaming") {
      const kind = typeof payload.kind === "string" ? payload.kind : "";
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (kind === "text_delta" && delta !== "") {
        streamedText += delta;
        sessionUpdate(params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      } else if (kind === "reasoning_delta" && delta !== "") {
        sessionUpdate(params.sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta },
        });
      }
      return;
    }

    if (type === "tool.updated" && typeof payload.toolCallId === "string") {
      const toolCallId = payload.toolCallId;
      const phase = typeof payload.kind === "string" ? payload.kind : "";
      const input =
        payload.input && typeof payload.input === "object" ? payload.input : null;
      const existing = toolInfo.get(toolCallId);
      const toolName =
        typeof payload.toolName === "string" && payload.toolName !== ""
          ? payload.toolName
          : existing?.name ?? "tool";
      const info = existing ?? {
        name: toolName,
        title: toolTitle(toolName, input, session.cwd),
        kind: toolKindFromName(toolName),
        locations: toolLocations(input),
        started: false,
        terminal: false,
      };
      if (input) {
        info.title = toolTitle(toolName, input, session.cwd);
        const locations = toolLocations(input);
        if (locations.length > 0) info.locations = locations;
      }
      toolInfo.set(toolCallId, info);

      if (!existing) {
        const initialStatus =
          phase === "result"
            ? toolResultFailed(payload.result)
              ? "failed"
              : "completed"
            : phase === "started"
              ? "in_progress"
              : "pending";
        sessionUpdate(params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          title: info.title,
          kind: info.kind,
          status: initialStatus,
          ...(input ? { rawInput: input } : {}),
          ...(info.locations.length > 0 ? { locations: info.locations } : {}),
        });
        info.started = initialStatus === "in_progress";
        info.terminal = initialStatus === "completed" || initialStatus === "failed";
        return;
      }
      if (info.terminal) return;
      if (phase === "scheduled") return;
      if (phase === "started") {
        if (!info.started) {
          info.started = true;
          sessionUpdate(params.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          });
        }
        return;
      }
      if (phase === "result") {
        info.terminal = true;
        sessionUpdate(params.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: toolResultFailed(payload.result) ? "failed" : "completed",
        });
        return;
      }
      const status = toolStatusFromKind(phase);
      if (status === "completed" || status === "failed") info.terminal = true;
      sessionUpdate(params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
      });
      return;
    }

    if (
      type === "streamRecovery.updated" &&
      payload.kind === "tool_result" &&
      typeof payload.toolCallId === "string"
    ) {
      const toolCallId = payload.toolCallId;
      const info = toolInfo.get(toolCallId);
      if (info?.terminal) return;
      if (info) {
        info.terminal = true;
        sessionUpdate(params.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
        });
      } else {
        const toolName =
          typeof payload.toolName === "string" && payload.toolName !== ""
            ? payload.toolName
            : "tool";
        sessionUpdate(params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          title: toolName,
          kind: toolKindFromName(toolName),
          status: "completed",
        });
      }
      return;
    }

    if (type === "session.updated") {
      if (payload.usage && typeof payload.usage === "object") {
        currentUsage = payload.usage;
      }
      if (typeof payload.contextWindow === "number") {
        currentContextWindow = payload.contextWindow;
      }
      if (
        currentUsage &&
        currentContextWindow &&
        typeof currentUsage.inputTokens === "number"
      ) {
        // Контекст хода — вход последнего модельного запроса, а не сумма всех.
        sessionUpdate(params.sessionId, {
          sessionUpdate: "usage_update",
          used: currentUsage.inputTokens,
          size: currentContextWindow,
        });
      }
      return;
    }

    if (type === "result") {
      finalResult = event;
      if (payload.usage && typeof payload.usage === "object") {
        currentUsage = payload.usage;
      }
      return;
    }
  };

  const executeRun = async () => {
    streamedText = "";
    finalResult = null;
    sessionIdFromEvents = null;
    currentUsage = null;
    currentContextWindow = null;
    toolInfo.clear();
    const run = await runPrompt(params.sessionId, session, text, emit);
    const parsed =
      finalResult ??
      (sessionIdFromEvents || streamedText !== ""
        ? {
            sessionId: sessionIdFromEvents ?? session.zcodeSessionId,
            response: streamedText,
            usage: currentUsage ?? undefined,
            projection:
              currentUsage && typeof currentUsage.inputTokens === "number"
                ? {
                    contextUsed: currentUsage.inputTokens,
                    contextWindow: currentContextWindow ?? undefined,
                  }
                : undefined,
          }
        : parseZcodeJson(run.stdout ?? ""));
    return { ...run, parsed };
  };

  let run = await executeRun();
  if (session.cancelled) {
    reply(id, { stopReason: "cancelled" });
    return;
  }
  if (
    !run.parsed &&
    session.zcodeSessionId &&
    /session[^\n]*(not found|does not exist|missing|invalid|expired)|resume[^\n]*(fail|invalid|not found)/iu.test(
      `${run.stderr}\n${run.stdout ?? ""}`,
    )
  ) {
    // Сохранённая сессия ZCode недоступна — начинаем свежую и запоминаем её.
    session.zcodeSessionId = null;
    run = await executeRun();
    if (session.cancelled) {
      reply(id, { stopReason: "cancelled" });
      return;
    }
  }
  const { exit, stderr } = run;
  const parsed = run.parsed;
  if (!parsed) {
    const message =
      stderr.trim() ||
      (exit.error ? String(exit.error.message ?? exit.error) : "") ||
      `zcode завершился с кодом ${exit.code} без ответа`;
    replyError(id, -32603, message.slice(0, 4000));
    return;
  }
  if (typeof parsed.sessionId === "string") {
    session.zcodeSessionId = parsed.sessionId;
  }
  await saveSessionRecord(params.sessionId, session);
  const response =
    typeof parsed.response === "string"
      ? parsed.response
      : typeof parsed.error === "string"
        ? `[error] ${parsed.error}`
        : "";
  if (response !== "") {
    if (streamedText === "") {
      sessionUpdate(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: response },
      });
    } else if (
      response.startsWith(streamedText) &&
      response.length > streamedText.length
    ) {
      sessionUpdate(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: response.slice(streamedText.length) },
      });
    } else if (!response.includes(streamedText) && !streamedText.includes(response)) {
      sessionUpdate(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: response },
      });
    }
  }
  // usage.totalTokens — сумма токенов всех модельных запросов хода (может быть
  // в разы больше окна). Заполнение контекста ZCode отдаёт в projection:
  // contextUsed — текущий контекст, contextWindow — размер окна модели.
  const projection =
    parsed.projection && typeof parsed.projection === "object"
      ? parsed.projection
      : {};
  const usage = parsed.usage;
  const usedContext =
    typeof projection.contextUsed === "number"
      ? projection.contextUsed
      : typeof projection.totalTokenCount === "number"
        ? projection.totalTokenCount
        : usage && typeof usage.totalTokens === "number"
          ? usage.totalTokens
          : null;
  const contextWindow =
    typeof currentContextWindow === "number"
      ? currentContextWindow
      : typeof projection.contextWindow === "number"
        ? projection.contextWindow
        : 200000;
  if (usedContext !== null) {
    sessionUpdate(params.sessionId, {
      sessionUpdate: "usage_update",
      used: usedContext,
      size: contextWindow,
    });
  }
  sessionUpdate(params.sessionId, {
    sessionUpdate: "session_info_update",
    updatedAt: new Date().toISOString(),
  });
  reply(id, { stopReason: "end_turn" });
}

async function handleMessage(message) {
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case "initialize": {
        const version =
          typeof params?.protocolVersion === "number"
            ? Math.min(params.protocolVersion, 1)
            : 1;
        if (isRequest) {
          reply(id, {
            protocolVersion: version,
            agentInfo: { name: "zcode-acp", version: "0.1.0" },
            authMethods: [],
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { embeddedContext: false, image: false },
              mcpCapabilities: {},
            },
          });
        }
        return;
      }
      case "authenticate":
        if (isRequest) reply(id, {});
        return;
      case "session/new": {
        const sessionId = `zcode-${randomUUID()}`;
        sessions.set(sessionId, {
          cwd:
            typeof params?.cwd === "string" && params.cwd !== ""
              ? params.cwd
              : process.cwd(),
          zcodeSessionId: null,
          model: DEFAULT_MODEL,
          reasoning: DEFAULT_REASONING,
          child: null,
          cancelled: false,
        });
        if (isRequest) {
          reply(id, {
            sessionId,
            models: modelsState(DEFAULT_MODEL),
            configOptions: configOptionsState(DEFAULT_REASONING),
          });
        }
        return;
      }
      case "session/load": {
        const sessionId =
          typeof params?.sessionId === "string" ? params.sessionId : "";
        if (!sessionId) {
          replyError(id, -32602, "session/load: нужен sessionId");
          return;
        }
        let session = sessions.get(sessionId);
        if (!session) {
          const record = await loadSessionRecord(sessionId);
          if (!record) {
            // Честный отказ: BB покажет предупреждение и создаст свежую сессию.
            replyError(id, -32000, `Сессия ZCode не найдена: ${sessionId}`);
            return;
          }
          const knownModel = MODELS.find(
            (model) => model.modelId === record.model,
          );
          session = {
            cwd:
              typeof params?.cwd === "string" && params.cwd !== ""
                ? params.cwd
                : typeof record.cwd === "string" && record.cwd !== ""
                  ? record.cwd
                  : process.cwd(),
            zcodeSessionId:
              typeof record.zcodeSessionId === "string"
                ? record.zcodeSessionId
                : null,
            model: knownModel ? knownModel.modelId : DEFAULT_MODEL,
            reasoning: normalizeReasoning(record.reasoning),
            child: null,
            cancelled: false,
          };
          sessions.set(sessionId, session);
        }
        if (isRequest) {
          // ACP session/load возвращает состояние конфигурации; sessionId
          // provider-bridge уже знает из запроса на возобновление.
          reply(id, {
            models: modelsState(session.model),
            configOptions: configOptionsState(session.reasoning),
          });
        }
        return;
      }
      case "session/prompt":
        await handlePrompt(id, params);
        return;
      case "session/cancel": {
        const session = sessions.get(params?.sessionId);
        if (session) {
          session.cancelled = true;
          if (session.child) {
            session.child.kill("SIGTERM");
            const child = session.child;
            setTimeout(() => {
              try {
                if (child.exitCode === null) child.kill("SIGKILL");
              } catch {
                // уже завершился
              }
            }, 3000).unref();
          }
        }
        if (isRequest) reply(id, {});
        return;
      }
      case "session/set_model": {
        const session = sessions.get(params?.sessionId);
        if (session && typeof params?.modelId === "string") {
          const known = MODELS.find((m) => m.modelId === params.modelId);
          if (!known) {
            replyError(id, -32602, `Неизвестная модель ZCode: ${params.modelId}`);
            return;
          }
          session.model = known.modelId;
          await saveSessionRecord(params.sessionId, session);
          sessionUpdate(params.sessionId, {
            sessionUpdate: "session_info_update",
            updatedAt: new Date().toISOString(),
          });
        }
        if (isRequest) reply(id, {});
        return;
      }
      case "session/set_config_option": {
        const session = sessions.get(params?.sessionId);
        const configId =
          typeof params?.configId === "string"
            ? params.configId
            : typeof params?.id === "string"
              ? params.id
              : "";
        if (
          session &&
          (configId === REASONING_CONFIG_ID ||
            configId === "reasoningLevel" ||
            configId === "thought_level")
        ) {
          if (
            typeof params?.value !== "string" ||
            !REASONING_LEVELS.includes(params.value)
          ) {
            replyError(
              id,
              -32602,
              `Недопустимый уровень ZCode: ${String(params?.value)}`,
            );
            return;
          }
          session.reasoning = params.value;
          await saveSessionRecord(params.sessionId, session);
          sessionUpdate(params.sessionId, {
            sessionUpdate: "config_option_update",
            configOptions: configOptionsState(session.reasoning),
          });
          if (isRequest) {
            reply(id, { configOptions: configOptionsState(session.reasoning) });
          }
          return;
        }
        if (isRequest) reply(id, { configOptions: [] });
        return;
      }
      case "session/set_mode":
        if (isRequest) reply(id, { configOptions: [] });
        return;
      case "session/close":
        if (typeof params?.sessionId === "string") {
          const session = sessions.get(params.sessionId);
          if (session?.child) session.child.kill("SIGTERM");
          sessions.delete(params.sessionId);
        }
        if (isRequest) reply(id, {});
        return;
      case "session/list":
        if (isRequest) reply(id, { sessions: [] });
        return;
      default:
        if (isRequest) {
          // Неизвестные серверные расширения не должны ломать сессию.
          if (method.startsWith("_") || method.startsWith("$")) {
            reply(id, {});
          } else {
            replyError(id, -32601, `Method not found: ${method}`);
          }
        }
    }
  } catch (error) {
    if (isRequest) {
      replyError(
        id,
        -32603,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message && typeof message.method === "string") {
    void handleMessage(message);
  }
});

rl.on("close", () => {
  for (const session of sessions.values()) {
    if (session.child) session.child.kill("SIGTERM");
  }
  process.exit(0);
});
