import { join, resolve } from "node:path";
import { realpath, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Metered, TextKind } from "./route-runtime";
import { boundedText } from "./route-runtime";

// This path is supplied by trusted host configuration, never by the candidate.
export async function loadCatalogue(root: string) {
  if ((await realpath(root)) !== resolve(root)) throw Error("Неканонический путь клиента");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (pkg.name !== "@earendil-works/pi-ai" || pkg.version !== "1.10.0")
    throw Error("Версия pi-ai не подтверждена");
  const entry = join(root, "dist", "providers", "all.js");
  if ((await realpath(entry)) !== entry) throw Error("Подмена клиента");
  const { builtinModels } = await import(pathToFileURL(entry).href);
  const models = builtinModels();
  const model = models.getModel("deepseek", "deepseek-flash");
  if (
    model?.id !== "deepseek-flash" ||
    model.provider !== "deepseek" ||
    model.baseUrl !== "https://api.deepseek.com"
  )
    throw Error("Несовместимое назначение");
  return { models, model };
}
export async function oneShot(
  root: string,
  kind: TextKind,
  input: string,
  abort: AbortController,
): Promise<Metered> {
  const { models, model } = await loadCatalogue(root);
  return boundedText(
    {
      allowed: () => false,
      inspect: async () => {
        throw Error("Лишь текст");
      },
      text: async (k, text, signal) => {
        const system =
          k === "classification"
            ? 'Верни только JSON {"mode":"solo_review|team|full_ship","reason":"обоснование"}. Не давай разрешений.'
            : k === "audit"
              ? "Проверь выводы независимо. Перечисли ограничения."
              : "Анализируй только предоставленный материал. Укажи доказательства и пробелы.";
        const reply = await models.complete(
          model,
          {
            systemPrompt: system,
            messages: [{ role: "user", content: text, timestamp: Date.now() }],
            tools: [],
          },
          { maxTokens: 768, timeoutMs: 30000, maxRetries: 0, signal },
        );
        if (
          reply.stopReason !== "stop" ||
          reply.content.some((c: { type: string }) => c.type === "toolCall")
        )
          throw Error("Нет завершённого текстового ответа");
        return {
          text: reply.content
            .filter((c: { type: string }) => c.type === "text")
            .map((c: { text: string }) => c.text)
            .join("\n"),
          cost: reply.usage?.cost?.total,
          tokens: reply.usage?.totalTokens,
        };
      },
    },
    kind,
    input,
    abort,
  );
}
