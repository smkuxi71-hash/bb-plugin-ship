// Чистые детерминированные функции движка Ship: разбор ответов ролей,
// проверка плана, границ владения файлами и выбор готовых частей волны.
// Здесь нет вызовов BB и сети — всё проверяется юнит-тестами.
import { createHash } from "node:crypto";
import {
  planSchema,
  verdictSchema,
  type AdviceAction,
  type AdviceKind,
  type Finding,
  type PartState,
  type QuestionOption,
  type ShipPlan,
  type Verdict,
} from "./types";

/** Последний fenced-блок ```json ... ``` или последний сбалансированный объект. */
export function extractJsonBlock(text: string): unknown | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/gu;
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) {
    blocks.push(match[1]);
  }
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(blocks[i]);
    if (parsed !== null) return parsed;
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return tryParse(text.slice(first, last + 1));
  }
  return null;
}

function tryParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}

export function parseVerdict(text: string): Verdict | null {
  const raw = extractJsonBlock(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  // Ревьюер может вместе с вердиктом вернуть status/question/options для
  // дирижёра. Итоговый вердикт важнее пояснительного вопроса: отбрасываем
  // только неизвестные верхнеуровневые поля и строго проверяем известные.
  const candidate: Record<string, unknown> = {};
  const withoutNulls = (value: unknown): unknown => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== null),
    );
  };
  for (const key of ["verdict", "summary", "findings", "sha"]) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = record[key];
    // Модели часто пишут null для необязательных полей (line, sha, file).
    // Для схемы это равносильно отсутствию поля, а не ошибке формата.
    if (value === null) continue;
    candidate[key] =
      key === "findings" && Array.isArray(value)
        ? value.map((finding) => withoutNulls(finding))
        : value;
  }
  const result = verdictSchema.safeParse(candidate);
  if (!result.success) return null;
  return result.data;
}

export function parsePlan(text: string): ShipPlan | null {
  const raw = extractJsonBlock(text);
  if (raw === null || typeof raw !== "object") return null;
  const result = planSchema.safeParse(raw);
  if (!result.success) return null;
  const plan = result.data;
  const ids = new Set<string>();
  for (const part of plan.parts) {
    if (ids.has(part.id)) return null;
    ids.add(part.id);
  }
  for (const part of plan.parts) {
    for (const dep of part.dependsOn) {
      if (!ids.has(dep)) return null;
      if (dep === part.id) return null;
    }
  }
  if (hasCycle(plan)) return null;
  return plan;
}

function hasCycle(plan: ShipPlan): boolean {
  const byId = new Map(plan.parts.map((part) => [part.id, part]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): boolean => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const part = byId.get(id);
    if (part) {
      for (const dep of part.dependsOn) {
        if (visit(dep)) return true;
      }
    }
    visiting.delete(id);
    done.add(id);
    return false;
  };
  return plan.parts.some((part) => visit(part.id));
}

/** Совпадает ли файл с границей владения. Поддерживает точный файл, каталог и glob. */
export function pathAllowed(file: string, ownedPaths: string[]): boolean {
  if (ownedPaths.length === 0) return true;
  const normalized = file.replace(/^\.\//u, "");
  return ownedPaths.some((raw) => {
    const pattern = raw.trim().replace(/^\.\//u, "");
    if (pattern === "") return false;
    if (pattern.includes("*")) {
      return globToRegExp(pattern).test(normalized);
    }
    if (pattern.endsWith("/")) return normalized.startsWith(pattern);
    return normalized === pattern || normalized.startsWith(`${pattern}/`);
  });
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`${out}$`, "u");
}

export function illegalFiles(
  changed: string[],
  ownedPaths: string[],
): string[] {
  return changed.filter((file) => !pathAllowed(file, ownedPaths));
}

/** Готовые к запуску части: зависимости интегрированы, самой части ещё нет в работе. */
export function readyParts(parts: PartState[], maxParallel: number): PartState[] {
  const integrated = new Set(
    parts.filter((part) => part.status === "integrated").map((part) => part.id),
  );
  const active = parts.filter(
    (part) =>
      part.status === "writing" ||
      part.status === "verifying" ||
      part.status === "reviewing",
  ).length;
  const slots = Math.max(0, maxParallel - active);
  if (slots === 0) return [];
  const ready = parts.filter(
    (part) =>
      part.status === "pending" &&
      part.dependsOn.every((dep) => integrated.has(dep)),
  );
  return ready.slice(0, slots);
}

export function deadlocked(parts: PartState[]): boolean {
  const pending = parts.filter((part) => part.status === "pending");
  if (pending.length === 0) return false;
  const busy = parts.some(
    (part) =>
      part.status === "writing" ||
      part.status === "verifying" ||
      part.status === "reviewing",
  );
  if (busy) return false;
  const integrated = new Set(
    parts.filter((part) => part.status === "integrated").map((part) => part.id),
  );
  const anyReady = pending.some((part) =>
    part.dependsOn.every((dep) => integrated.has(dep)),
  );
  return !anyReady;
}

export function slugify(raw: string): string {
  const translit: Record<string, string> = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z",
    и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
    с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch",
    ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  };
  const base = Array.from(raw.toLowerCase())
    .map((ch) => translit[ch] ?? ch)
    .join("")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 28)
    .replace(/-+$/u, "");
  const suffix = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, "0");
  return `${base === "" ? "ship" : base}-${suffix}`;
}

/** Канонический JSON и SHA-256 для квитанций версий (план, дизайн, гейт). */
export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input as object)) return "[cycle]";
    seen.add(input as object);
    if (Array.isArray(input)) return input.map(normalize);
    const record = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const value = record[key];
      if (value !== undefined) out[key] = normalize(value);
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}

export function digestOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Короткий ключ причины замечаний: одинаковый дефект в разных раундах. */
export function causeKeyOf(findings: Finding[], summary = ""): string {
  const parts = findings
    .map((finding) => `${finding.file ?? ""}:${finding.text}`)
    .sort();
  const raw = parts.length > 0 ? parts.join("|") : summary;
  return digestOf(raw.trim().toLowerCase()).slice(0, 16);
}

/** Разбор ответа экономичного/стратегического советника. */
export function parseAdvice(text: string): {
  action: AdviceAction;
  reason: string;
  question?: string;
  guidance?: string;
} | null {
  const raw = extractJsonBlock(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const aliases: Record<string, AdviceAction> = {
    continue: "continue",
    fix: "continue",
    replan: "replan",
    senior: "senior",
    escalate: "senior",
    owner: "owner",
    ask_owner: "owner",
    question: "owner",
    stop: "stop",
  };
  const rawAction = typeof record.action === "string" ? record.action.trim().toLowerCase() : "";
  const action = aliases[rawAction];
  if (!action) return null;
  const reason = typeof record.reason === "string" ? record.reason : "";
  const question =
    typeof record.question === "string" && record.question.trim() !== ""
      ? record.question.trim()
      : undefined;
  const guidance =
    typeof record.guidance === "string" && record.guidance.trim() !== ""
      ? record.guidance.trim()
      : undefined;
  return {
    action,
    reason,
    ...(question ? { question } : {}),
    ...(guidance ? { guidance } : {}),
  };
}

/** Разбор ответа постоянного экономичного дирижёра (корневого потока). */
export function parseConductorReply(
  text: string,
  requestId: string,
): {
  action: AdviceAction;
  reason: string;
  guidance?: string;
  question?: string;
  answer?: string;
} | null {
  const raw = extractJsonBlock(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.requestId !== requestId) return null;
  const aliases: Record<string, AdviceAction> = {
    continue: "continue",
    proceed: "continue",
    answer: "continue",
    fix: "continue",
    replan: "replan",
    senior: "senior",
    escalate: "senior",
    owner: "owner",
    ask_owner: "owner",
    question: "owner",
    stop: "stop",
  };
  const rawAction =
    typeof record.action === "string"
      ? record.action.trim().toLowerCase()
      : "";
  const action = aliases[rawAction];
  if (!action) return null;
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() !== ""
      ? value.trim()
      : undefined;
  return {
    action,
    reason: typeof record.reason === "string" ? record.reason.trim() : "",
    ...(str(record.guidance) ? { guidance: str(record.guidance) } : {}),
    ...(str(record.question) ? { question: str(record.question) } : {}),
    ...(str(record.answer) ? { answer: str(record.answer) } : {}),
  };
}

/** Вопрос или блокер из ответа чипа: JSON status/question или строка «ВОПРОС:». */
export function extractQuestion(text: string): string | null {
  const raw = extractJsonBlock(text);
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const question = record.question;
    if (typeof question === "string" && question.trim() !== "") {
      return question.trim();
    }
    if (Array.isArray(question)) {
      const lines = question.filter((item): item is string => typeof item === "string");
      if (lines.length > 0) return lines.join("\n");
    }
    const status = typeof record.status === "string" ? record.status.toUpperCase() : "";
    if (status === "BLOCKED" || status === "QUESTION") {
      const reason = typeof record.reason === "string" ? record.reason.trim() : "";
      const summary = typeof record.summary === "string" ? record.summary.trim() : "";
      const message = reason || summary;
      return message !== "" ? message : "Исполнитель сообщил о блокере и ждёт решения.";
    }
  }
  const match = /(?:^|\n)\s*(?:ВОПРОС|QUESTION)\s*[:：]\s*([^\n]+)/u.exec(text);
  if (match && match[1]?.trim()) return match[1].trim();
  return null;
}

const OPTION_LINE = /^\s*(?:[-*]\s*)?([A-Z\u0410-\u042f\u0401])\s*(?:\(([^)]{0,80})\))?\s*(?:\u2014|\u2013|[:.)])\s+(.+?)\s*$/u;

function optionRecommended(hint: string, values: unknown[] = []): boolean {
  if (values.some((value) => value === true)) return true;
  return /\u0440\u0435\u043a\u043e\u043c\u0435\u043d\u0434|recommend|\u043f\u0440\u0435\u0434\u043f\u043e\u0447|\u0441\u043e\u0432\u0435\u0442/iu.test(hint);
}

function optionLetter(index: number): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return letters[index] ?? String(index + 1);
}

function parseOptionLine(line: string): QuestionOption | null {
  const match = OPTION_LINE.exec(line);
  if (!match) return null;
  const id = match[1]!.trim().toUpperCase();
  const hint = match[2]?.trim() ?? "";
  const text = match[3]!.trim();
  if (text === "") return null;
  return { id, text, ...(optionRecommended(hint) ? { recommended: true } : {}) };
}

function parseStructuredOptions(value: unknown): QuestionOption[] {
  if (!Array.isArray(value)) return [];
  const options: QuestionOption[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    if (typeof item === "string") {
      const parsed = parseOptionLine(item);
      const option = parsed ?? {
        id: optionLetter(index),
        text: item.trim(),
      };
      if (option.text === "" || seen.has(option.id)) return;
      seen.add(option.id);
      options.push(option);
      return;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const record = item as Record<string, unknown>;
    const rawId = record.id ?? record.letter ?? record.key ?? record.value;
    const id =
      typeof rawId === "string" && rawId.trim() !== ""
        ? rawId.trim().toUpperCase()
        : optionLetter(index);
    const rawText =
      record.text ?? record.label ?? record.title ?? record.description;
    let text = typeof rawText === "string" ? rawText.trim() : "";
    if (text === "") return;
    const parsed = parseOptionLine(text);
    if (parsed && parsed.id === id) {
      if (seen.has(id)) return;
      seen.add(id);
      options.push({
        ...parsed,
        ...(optionRecommended("", [record.recommended, record.isRecommended, record.default])
          ? { recommended: true }
          : {}),
      });
      return;
    }
    if (seen.has(id)) return;
    seen.add(id);
    options.push({
      id,
      text,
      ...(optionRecommended("", [record.recommended, record.isRecommended, record.default])
        ? { recommended: true }
        : {}),
    });
  });
  return options;
}

function parseOptionsFromText(text: string): QuestionOption[] {
  const options: QuestionOption[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const option = parseOptionLine(line);
    if (!option || seen.has(option.id)) continue;
    seen.add(option.id);
    options.push(option);
  }
  return options.length >= 2 ? options : [];
}

/** Варианты ответа из JSON-поля options или строк A/B/C в тексте вопроса. */
export function extractQuestionOptions(text: string): QuestionOption[] {
  const raw = extractJsonBlock(text);
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const structured = parseStructuredOptions(record.options);
    if (structured.length > 0) return structured;
  }
  const question = extractQuestion(text);
  return question ? parseOptionsFromText(question) : [];
}

export function isBlockedReport(text: string): boolean {
  const raw = extractJsonBlock(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const status = (raw as Record<string, unknown>).status;
  return typeof status === "string" && status.toUpperCase() === "BLOCKED";
}

/** Детерминированный маршрут: стандартный переход без модели, исключение — экономисту или стратегу. */
export function routeAdvisory(facts: {
  kind: "planning" | "review" | "part" | "failure";
  returns?: number;
  sameCause?: number;
  conflict?: boolean;
  contractAmbiguity?: boolean;
  architecture?: boolean;
  replanned?: boolean;
  distinctReturns?: number;
  failureKind?: string;
}): { route: "program" | "economic" | "senior"; action: string; reason: string } {
  if (facts.failureKind === "quota") {
    return { route: "program", action: "hold", reason: "Исчерпан ресурс подписки" };
  }
  if (facts.failureKind === "auth") {
    return { route: "program", action: "owner", reason: "Нужно восстановить доступ" };
  }
  const returns = facts.distinctReturns ?? facts.returns ?? 0;
  if (facts.replanned !== true) {
    if ((facts.sameCause ?? 0) >= 2) {
      return {
        route: "senior",
        action: "escalate",
        reason: "Один и тот же дефект подтверждён дважды",
      };
    }
    if (returns >= 3) {
      return {
        route: "senior",
        action: "escalate",
        reason: "Третий подтверждённый возврат по одной проблеме — нужен новый техплан",
      };
    }
  }
  if (facts.contractAmbiguity === true || facts.architecture === true || facts.conflict === true) {
    return {
      route: "senior",
      action: "escalate",
      reason: "Противоречие, архитектурный риск или разные трактовки контракта",
    };
  }
  if (returns >= 2) {
    return {
      route: "economic",
      action: "inspect",
      reason: "Повторный возврат: экономичный дирижёр проверяет, это правка или тупик",
    };
  }
  return { route: "program", action: "continue", reason: "Штатный переход" };
}

/** Классификация ошибки провайдера/потока без попытки запроса к модели. */
export function classifyFailure(error: string): "quota" | "auth" | "network" | "unknown" {
  const text = error.toLowerCase();
  if (/(quota|subscription|usage.?limit|out of credits|week(?:ly)? limit|exhaust)/u.test(text)) {
    return "quota";
  }
  if (/(unauthori[sz]ed|forbidden|401|403|authentication|login|sign.?in)/u.test(text)) {
    return "auth";
  }
  if (/(timeout|timed out|econn|network|socket|connection|dns|proxy)/u.test(text)) {
    return "network";
  }
  return "unknown";
}

export function formatFindings(findings: Finding[]): string {
  if (findings.length === 0) return "Замечания без деталей.";
  return findings
    .map((finding, index) => {
      const place = finding.file
        ? ` ${finding.file}${finding.line ? `:${finding.line}` : ""}`
        : "";
      const severity = finding.severity ? `[${finding.severity}] ` : "";
      return `${index + 1}. ${severity}${place.trim()} — ${finding.text}`;
    })
    .join("\n");
}
