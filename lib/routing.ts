import { z } from "zod";
import type { ShipPlan } from "./types";
import type { Options } from "./review-policy";

export const modes = ["auto", "solo", "solo_review", "team", "full_ship", "research"] as const;
export const modeSchema = z.enum(modes);
export type Mode = z.infer<typeof modeSchema>;
export type Route = Exclude<Mode, "auto">;
export type Risk = "low" | "normal" | "high";
export const labels: Record<Mode, string> = {
  auto: "Auto",
  solo: "Solo",
  solo_review: "Solo + Review",
  team: "Team",
  full_ship: "Full Ship",
  research: "Research",
};
export const rules = ["stable-v1", "conservative-v1"] as const;
export const soloProfileChoice = z.enum(["terra", "sol"]);
export const soloProfiles = {
  terra: {provider:"codex", model:"gpt-6.1-terra", reasoningLevel:"high", permissionMode:"accept-edits"},
  sol: {provider:"codex", model:"gpt-6.2-sol", reasoningLevel:"medium", permissionMode:"accept-edits"},
} as const;

export const interactiveSoloProfileSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().min(1),
  permissionMode: z.enum(["auto", "accept-edits"]),
}).strict();

// Match the owner's entire, bounded assignment. A catalog entry alone
// never grants a different permission mode or an alternate model.
export function sameInteractiveAssignment(saved: unknown, actual: unknown) {
  const a = interactiveSoloProfileSchema.safeParse(saved);
  const b = interactiveSoloProfileSchema.safeParse(actual);
  return a.success && b.success &&
    (["provider", "model", "reasoningLevel", "permissionMode"] as const)
      .every(key => a.data[key] === b.data[key]);
}

export const projectPolicySchema = z
  .object({
    mode: modeSchema.optional(),
    risk: z.enum(["low", "normal", "high"]).optional(),
    review: z.boolean().optional(),
    maxRounds: z.number().int().min(1).max(4).optional(),
    maxCalls: z.number().int().nonnegative().optional(),
    retrySoloRunId: z.string().regex(/^ship-[0-9a-f]{8}$/).optional(),
    rules: z.enum(rules).optional(),
    budget: z.number().nonnegative().optional(),
    interactiveSoloProfile: interactiveSoloProfileSchema.optional(),
    interactiveAuto: z.boolean().optional(),
  })
  .strict();
export type ProjectPolicy = z.infer<typeof projectPolicySchema>;
export type Rules = (typeof rules)[number];
export type Inputs = {
  task: string;
  executionMode?: Mode;
  approvedPlan?: ShipPlan;
  maxParallel?: number;
  projectRisk?: Risk;
  mandatoryReview?: boolean;
  similarFailures?: number;
  autoEnabled?: boolean;
  adaptiveRoutesEnabled?: boolean;
  rules?: Rules;
};
export function permitsInteractiveAuto(project: ProjectPolicy | undefined, rules: Partial<Inputs>) {
  return (rules.autoEnabled === true && rules.adaptiveRoutesEnabled === true) ||
    (project?.interactiveAuto === true && !!project.interactiveSoloProfile);
}

export function permitsInteractiveSolo(project: ProjectPolicy | undefined, rules: Partial<Inputs>) {
  return !project?.review && !rules.mandatoryReview &&
    !["high", "normal"].includes(project?.risk ?? rules.projectRisk ?? "") &&
    (project?.rules ?? rules.rules) !== "conservative-v1" &&
    (!project?.mode || project.mode === "solo" || project.mode === "auto");
}

export type RouteState = {
  rootFlow?: import("./root-workflow").RootWorkflow;
  closedUnknown?:string;
  suspendedEffect?:string;
  integration?: {
    partId: string;
    before: string;
    writer: string;
    debt: boolean;
    merged?: string;
  };
  controls?: import("./controls").Control[];
  dossier?: string;
  version: 1;
  requested: Mode;
  mode: Route;
  risk: Risk;
  reason: string;
  rules: Rules;
  assessment: {
    complexity: string;
    uncertainty: boolean;
    reversible: boolean;
    independent: number;
    specification: boolean;
    result: string;
  };
  history: { from: Route; to: Route; reason: string }[];
  initialMode?: Route;
  budget?: number;
  review: boolean;
  criticalResearch: boolean;
  revision: number;
  maxCalls: number;
  blockedRisk?: boolean;
  classified?: boolean;
  report?: string;
  candidate?: string;
  accepted: Record<string, string>;
  omitted: string[];
  evidence: { sha: string; control: string; scope: string }[];
  blocked?: string;
};
const order: Route[] = ["solo", "solo_review", "team", "full_ship"];
const major =
  /архитектур|диспетчер|машин[уы] исполнения|механизм.{0,12}(?:исполнения|агент)|управлени.{0,8}агент|полномочи|architecture|orchestrat|shipdriver/iu;
const sensitive =
  /авторизац|аутентиф|прав[ао] доступ|плат[её]ж|оплат|финанс|миграци|удалени[ея] данн|удалить данн|персональн|секрет|продакш|production|депло|внешн.{0,10}интеграц|auth|billing|permission|payment|password|secret|token|credential|migration|deploy|privacy|database|cookie|session|access.control|роль доступа/iu;
const analysis =
  /^(?:провести |сделать |выполнить )?(?:аудит|анализ|исслед|диагност|сравн|изучи|проверить готовность|проверить проект|проанализ|подготовить (?:техническое задание|тз|отч[её]т)|выявить причин|найти причин|audit|research|analy[sz]e|investigate|review\b)|^без (?:внесения )?изменений/iu;
const local =
  /цвет|опечат|отступ|простой фильтр|локальн.{0,15}ошибк.{0,12}отображ|переименовать кнопку|typ[o]|padding|margin|button colou?r|исправить текст/iu;
const connected =
  /набор экран|независим.{0,8}компонент|несколько.{0,25}модул|актуализаци.{0,10}задач|несколько экран|несколько.{0,18}компонент|multiple components/iu;
const behavior =
  /перезапуск|синхронизац|блокировк|повторного запуска|сохранени.{0,8}состояни|потерю состояния|race|concurren|restart|persist|логик/iu;
export const risky = (text: string) => major.test(text) || sensitive.test(text);
export function decide(i: Inputs): RouteState {
  const task = i.task.trim(),
    requested = i.executionMode ?? "auto",
    version = i.rules ?? "stable-v1";
  const items = i.approvedPlan?.parts ?? [],
    independent = items.filter((p) => !p.dependsOn.length).length;
  const read = requested === "research" || analysis.test(task);
  const high = risky(task + " " + JSON.stringify(items)) || i.projectRisk === "high";
  const complex = major.test(task) || items.length > 5;
  const many = items.length > 1 || connected.test(task);
  const simple = local.test(task) && !behavior.test(task) && !many && !complex && !high;
  const uncertain =
    !read && !high && !simple && !many && !behavior.test(task) && items.length === 0;
  const spec =
    !!items.length || /готов.{0,6}тз|подробн.{0,6}тз|критерии при[её]мки/iu.test(task);
  const risk: Risk = high
    ? "high"
    : simple &&
        !i.mandatoryReview &&
        !i.similarFailures &&
        i.projectRisk !== "normal" &&
        version === "stable-v1"
      ? "low"
      : "normal";
  const disabled = i.autoEnabled === false || i.adaptiveRoutesEnabled === false;
  const critical =
    read &&
    (i.mandatoryReview ||
      high ||
      /критич|готовность проекта|\d+\s+задач|при[её]мк/iu.test(task));
  let mode: Route = read
    ? "research"
    : disabled || complex || high
      ? "full_ship"
      : many
        ? "team"
        : risk === "low"
          ? "solo"
          : "solo_review";
  const floor = mode;
  if (!read && requested !== "auto" && order.indexOf(requested) > order.indexOf(mode))
    mode = requested;
  const reason = read
    ? "Аналитический результат без изменения проекта"
    : disabled
      ? "Адаптивный выбор отключён"
      : high
        ? "Обязательные контроли высокого риска"
        : complex
          ? "Архитектурная задача"
          : many
            ? "Несколько компонентов или связанных частей"
            : uncertain
              ? "Недостаточно определённая задача"
              : simple && risk === "low"
                ? "Локальное обратимое изменение"
                : "Изменяется поведение или требуется проверка";
  return {
    version: 1,
    requested,
    mode,
    initialMode: mode,
    risk,
    reason:
      reason +
      (mode !== floor
        ? " · усилено владельцем"
        : requested !== "auto" && requested !== mode
          ? " · сохранён обязательный минимум"
          : ""),
    rules: version,
    assessment: {
      complexity: complex ? "architecture" : many ? "multi" : "local",
      uncertainty: uncertain,
      reversible: simple,
      independent,
      specification: spec,
      result: read ? "report" : "code",
    },
    review: read ? critical : mode !== "solo",
    criticalResearch: critical,
    history: [],
    revision: 0,
    maxCalls: 64,
    accepted: {},
    omitted: [],
    evidence: [],
  };
}
export function escalate(r: RouteState, to: Route, reason: string) {
  if (r.mode === "research" || to === "research" || order.indexOf(to) <= order.indexOf(r.mode))
    return false;
  r.history.push({ from: r.mode, to, reason });
  r.mode = to;
  r.review = true;
  r.reason = reason;
  return true;
}
export function omitOptional(
  r: RouteState,
  role: "co-pilot" | "extra-writer",
  started: boolean,
) {
  if (started || r.mode !== "team" || r.omitted.includes(role)) return false;
  r.omitted.push(role);
  return true;
}
export function reviewFor(r: RouteState, base: Options = {}): Options {
  return { ...base, risk: r.risk, route: labels[r.mode] as Options["route"] };
}
