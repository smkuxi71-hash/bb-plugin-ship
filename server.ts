import {estimateStream,speedSchema} from "./lib/speed";
import {gateComment} from "./lib/gate-comment";
import {conductorDecision, delegatedActions} from "./lib/conductor-gate";
import { archiveRestMs, canRecordCodexCleanup, oneShotCodexTurn } from "./lib/codex-archive";
import { ROLE_NAMES, type Assignments, type RoleAssignment, type RoleName, type RunState } from "./lib/types";
import { codeAssignmentAllowed, soloOperationId, type SoloOperation } from "./lib/solo-text";
import { interactiveSoloInput, listRootChildren, rootCanHandoff, rootChildHistory, selectableMode } from "./lib/root-workflow";
import { followupFinished, rootTurnOutput } from "./lib/followup-evidence";
import {NotSent, checkSendAdmission} from "./lib/effects";
import { interactiveSoloProfileSchema, modeSchema, permitsInteractiveAuto, permitsInteractiveSolo, sameInteractiveAssignment, projectPolicySchema, soloProfileChoice, soloProfiles } from "./lib/routing";
import { actions, history, policy } from "./lib/review-policy";
import { pathAllowed } from "./lib/engine";
import { deepseekFlashPrice } from "./lib/deepseek-pricing";
import { hasAssignmentChoice, parseModelPreferences, rankModelPreferences, recordOwnerPick, rememberedChanges } from "./lib/model-rating";
import { builtinLogicVerifier, discovery } from "./lib/route-runtime";
import { liveEvidence, compatible } from "./lib/compatibility";
// bb-plugin-ship — детерминированный дирижёр Ship для BB.
// Серверная часть: настройки, хранилище SQLite, драйвер состояний,
// события потоков BB, host-RPC к машине проекта, CLI `bb ship` и RPC для UI.
// Доска задач Ship: очередь, планировщик, BD, память и Пульт — в этом файле.
import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, hostSignals } from "./lib/contract";
import {
  collectRunWorktrees,
  isArchiveCandidate,
  isTerminalRunStage,
  worktreeAllowed,
} from "./lib/archive";
import {
  AdmissionError,
  DEFAULT_ASSIGNMENTS,
  ShipDriver,
  expandHome,
  type ChipSpawnRequest,
  type DriverConfig,
  type HostOps,
  type ProjectInfo,
  type ShipRuntime,
} from "./lib/driver";
import {
  ShipStore,
  migrate,
  type DbLike,
  type TaskPriority,
  type TaskRow,
  type TaskStatus,
} from "./lib/store";
import {
  dedupeBdTasks,
  explainNextTask,
  mapRunToTaskStatus,
  parseBdList,
  parseMemoryLeaseStatus,
  pickNextTask,
  shellQuote,
} from "./lib/tasks";
import {
  assignmentsSchema,
  gateResponseSchema,
  type GateRow,
  type RunRow,
  type StartInput,
} from "./lib/types";
import {
  buildWatchdogSnapshot,
  hasCriticalSignal,
  parseSupervisorVerdict,
  supervisorPrompt,
  watchdogSignature,
  watchdogStateText,
  type WatchdogRunFacts,
  type WatchdogSnapshot,
  type WatchdogState,
  type SupervisorVerdict,
} from "./lib/watchdog";
import {
  defaultsViewSchema,
  gateResolveInputSchema,
  providersOutputSchema,
  runViewSchema,
  shipArchiveCompletedInputSchema,
  shipArchiveCompletedOutputSchema,
  shipArchiveRunInputSchema,
  shipArchiveRunOutputSchema,
  shipResumeRunInputSchema,
  shipResumeRunOutputSchema,
  shipPultSetInputSchema,
  shipPultSetOutputSchema,
  shipPultStateInputSchema,
  shipPultStateOutputSchema,
  shipProjectsOutputSchema,
  shipStateOutputSchema,
  shipTasksBdCreateInputSchema,
  shipTasksBdCreateOutputSchema,
  shipTasksCreateInputSchema,
  shipTasksCreateOutputSchema,
  shipTasksDeleteInputSchema,
  shipTasksDeleteOutputSchema,
  shipTasksImportBdInputSchema,
  shipTasksImportBdOutputSchema,
  shipTasksListInputSchema,
  shipTasksListOutputSchema,
  shipTasksQueueInputSchema,
  shipTasksQueueOutputSchema,
  shipTasksStartInputSchema,
  shipTasksStartOutputSchema,
  shipTasksUnqueueInputSchema,
  shipTasksUnqueueOutputSchema,
  shipTasksUpdateInputSchema,
  shipTasksUpdateOutputSchema,
  startRpcInputSchema,
  stopInputSchema,
  type MemoryState,
  type ProjectOption,
  type ProviderCatalogEntry,
  type PultState,
  type TaskView,
} from "./lib/view";

const CHANGED = "ship-changed";

export const rpcContract = defineRpcContract({
  ship_state: {
    input: z.null(),
    output: shipStateOutputSchema,
  },
  ship_codex_archive_candidate: {
    input:z.object({runId:z.string(),chipId:z.string(),
      confirm:z.string().regex(/^[0-9a-f]{64}$/).optional()}).strict(),
    output:z.object({status:z.enum(["ready","already","archived"]),proof:z.string().optional()}).strict(),
  },
  ship_start: {
    input: startRpcInputSchema,
    output: z.object({ runId: z.string() }),
  },
  ship_enable_solo_profile: {
    input: z.object({projectId:z.string().regex(/^proj_[a-z0-9]+$/u), profile:z.union([soloProfileChoice, interactiveSoloProfileSchema.extend({permissionMode:z.literal("accept-edits")})]),
      confirm:z.literal(true)}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_set_project_auto: {
    input: z.object({projectId:z.string().min(1), enabled:z.boolean(), confirm:z.literal(true)}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_start_interactive: {
    input: z.object({ input:startRpcInputSchema, solo:interactiveSoloInput, confirmAuto:z.literal(true).optional() }).strict(),
    output: z.object({ runId:z.string() }),
  },
  ship_recover_auto_choice: {
    input: z.object({runId:z.string(),revision:z.number().int().nonnegative()}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_revoke_auto: {
    input: z.object({runId:z.string(),revision:z.number().int().nonnegative()}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_accept_interactive: {
    input: z.object({runId:z.string(), revision:z.number().int().nonnegative(), head:z.string().regex(/^[0-9a-f]{40}$/)}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_review_interactive: {
    input: z.object({runId:z.string(), revision:z.number().int().nonnegative(), head:z.string().regex(/^[0-9a-f]{40}$/)}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_continue_interactive: {
    input: z.object({runId:z.string(), revision:z.number().int().nonnegative()}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_chip_speed:{input:z.object({id:z.string().min(1)}).strict(),output:z.object({speed:speedSchema.nullable()})},
  ship_gate_comment: {
    input:z.object({gateId:z.string().min(1)}).strict(),
    output:z.object({draft:z.string().nullable()}),
  },
  ship_gate_resolve: {
    input: gateResolveInputSchema,
    output: z.object({ ok: z.literal(true) }),
  },
  ship_answer_root: {
    input: z.object({runId:z.string(), revision:z.number().int().nonnegative(), answer:z.string().trim().min(1).max(2000)}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_choose_mode: {
    input: z.object({runId:z.string(), revision:z.number().int().nonnegative(), mode:selectableMode}).strict(),
    output: z.object({ok:z.literal(true)}),
  },
  ship_stop: {
    input: stopInputSchema,
    output: z.object({ ok: z.literal(true) }),
  },
  ship_reconcile_effect:{
    input:z.object({runId:z.string().min(1),effectId:z.string().min(1),revision:z.number().int().nonnegative(),action:z.enum(["RECHECK","HOLD","CLOSE_UNKNOWN"])}).strict(),
    output:z.object({ok:z.literal(true)})
  },
  ship_resume_run: {
    input: shipResumeRunInputSchema,
    output: shipResumeRunOutputSchema,
  },
  ship_archive_run: {
    input: shipArchiveRunInputSchema,
    output: shipArchiveRunOutputSchema,
  },
  ship_archive_completed: {
    input: shipArchiveCompletedInputSchema,
    output: shipArchiveCompletedOutputSchema,
  },
  ship_free_space: {
    input: z.null(),
    output: z
      .object({
        ok: z.literal(true),
        freedMb: z.number(),
        worktreesRemoved: z.number(),
        archived: z.number(),
        releasedLeases: z.number(),
        diskFreeGb: z.number().nullable(),
      })
      .strict(),
  },
  ship_providers: {
    input: z.null(),
    output: providersOutputSchema,
  },
  // --- доска задач Ship ---
  ship_projects: {
    input: z.null(),
    output: shipProjectsOutputSchema,
  },
  ship_tasks_list: {
    input: shipTasksListInputSchema,
    output: shipTasksListOutputSchema,
  },
  ship_tasks_create: {
    input: shipTasksCreateInputSchema,
    output: shipTasksCreateOutputSchema,
  },
  ship_tasks_update: {
    input: shipTasksUpdateInputSchema,
    output: shipTasksUpdateOutputSchema,
  },
  ship_tasks_delete: {
    input: shipTasksDeleteInputSchema,
    output: shipTasksDeleteOutputSchema,
  },
  ship_tasks_import_bd: {
    input: shipTasksImportBdInputSchema,
    output: shipTasksImportBdOutputSchema,
  },
  ship_tasks_bd_create: {
    input: shipTasksBdCreateInputSchema,
    output: shipTasksBdCreateOutputSchema,
  },
  ship_tasks_queue: {
    input: shipTasksQueueInputSchema,
    output: shipTasksQueueOutputSchema,
  },
  ship_tasks_unqueue: {
    input: shipTasksUnqueueInputSchema,
    output: shipTasksUnqueueOutputSchema,
  },
  ship_tasks_start: {
    input: shipTasksStartInputSchema,
    output: shipTasksStartOutputSchema,
  },
  // --- Пульт Ship ---
  ship_pult_state: {
    input: z.null(),
    output: shipPultStateOutputSchema,
  },
  ship_pult_set: {
    input: shipPultSetInputSchema,
    output: shipPultSetOutputSchema,
  },
  ship_watchdog_check: {
    input: z.null(),
    output: z.unknown(),
  },
  ship_system_pause: {
    input: z.null(),
    output: z
      .object({
        ok: z.literal(true),
        systemPaused: z.literal(true),
        stoppedChips: z.number(),
        releasedLeases: z.number(),
      })
      .strict(),
  },
  ship_system_resume: {
    input: z.null(),
    output: z
      .object({ ok: z.literal(true), systemPaused: z.literal(false) })
      .strict(),
  },
});

type SettingsValues = {
  roles: string;
  verifyCommands: string;
  worktreesRoot: string;
  holdFilePath: string;
  memoryLeaseEnabled: boolean;
  chipVisibility: "visible" | "hidden";
  runRootThread: boolean;
  verifyTimeoutSec: number;
  maxParallel: number;
  maxActiveRuns: number;
  queuePaused: boolean;
  minDiskFreeGb: number;
  autoCleanupWorktrees: boolean;
  codexArchiveEnabled?: boolean;
  codexAutoArchive?: boolean;
  bdAutoSync: boolean;
  autoArchiveHours: number;
  watchdogEnabled: boolean;
  watchdogIntervalSec: number;
  routeProjects?: string;
  autoEnabled?: boolean;
  adaptiveRoutesEnabled?: boolean;
  conservativeRules?: boolean;
  projectReviewMax?: number;
  routeCallLimit?: number;
  reviewRounds?: number;
  reviewCalls?: number;
  watchdogStallMin: number;
  systemPaused: boolean;
  projectId?: string;
};

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("ship plugin loaded");

  const settings = bb.settings.define({
    roles: {
      type: "string",
      label: "Роли Ship (JSON: conductor, architect, co-pilot, writer, review, senior)",
      experimental_multiline: true,
      default: JSON.stringify(DEFAULT_ASSIGNMENTS, null, 2),
    },
    verifyCommands: {
      type: "string",
      label: "Общие команды Verify (по одной в строке)",
      experimental_multiline: true,
      default: "",
    },
    worktreesRoot: {
      type: "string",
      label: "Каталог рабочих копий Ship",
      default: "~/ship-worktrees",
    },
    holdFilePath: {
      type: "string",
      label: "Файл паузы Ship (hold.json; пусто — без файла)",
      default: "~/.bb/ship-hold.json",
    },
    memoryLeaseEnabled: {
      type: "boolean",
      label: "Бронь памяти mac-ram-lease перед волной",
      default: true,
    },
    chipVisibility: {
      type: "select",
      label: "Видимость чипов в списке потоков и Agent Graph",
      options: ["visible", "hidden"],
      default: "visible",
    },
    runRootThread: {
      type: "boolean",
      label: "Видимый корневой поток Ship (дерево в Agent Graph)",
      default: true,
    },
    verifyTimeoutSec: {
      type: "number",
      label: "Таймаут команд Verify, секунд",
      default: 900,
    },
    maxParallel: {
      type: "number",
      label: "Частей в работе параллельно (1–4)",
      default: 4,
    },
    maxActiveRuns: {
      type: "number",
      label: "Одновременных Ship-запусков",
      description: "Сколько задач планировщик запускает параллельно (1–6)",
      default: 2,
    },
    queuePaused: {
      type: "boolean",
      label: "Очередь Ship на паузе",
      description: "Активные запуски завершаются, новые из очереди не стартуют",
      default: false,
    },
    minDiskFreeGb: {
      type: "number",
      label: "Минимум свободного диска, ГиБ",
      description: "Порог допуска перед запуском и проверками (как в Herdr)",
      default: 15,
    },
    autoCleanupWorktrees: {
      type: "boolean",
      label: "Автоматически чистить worktrees отработавших чипов",
      description:
        "Удаляет копии планов, ревью, советов и влитых частей; ветки и коммиты сохраняются",
      default: true,
    },
    codexArchiveEnabled: {
      type:"boolean",
      label:"Готовить список служебных сессий к архивации в Codex",
      description:"Только после новой штатной очистки, суток покоя и отдельного подтверждения каждого чата.",
      default:false,
    },
    codexAutoArchive: {
      type:"boolean",
      label:"Автоматически архивировать новые служебные чаты Codex",
      description:"Завершённые одноразовые чаты после успешной новой очистки и суток покоя. Сомнительные случаи остаются на ручную проверку.",
      default:false,
    },
    bdAutoSync: {
      type: "boolean",
      label: "Закрывать задачу BD после приёмки Ship",
      description: "Добавляет комментарий с итогом и SHA и закрывает карточку BD",
      default: true,
    },
    autoArchiveHours: {
      type: "number",
      label: "Автоархив завершённых Ship, часов",
      description:
        "Через сколько часов у завершённого/остановленного запуска удалить worktrees (0 — вручную; ветка и досье сохраняются)",
      default: 24,
    },
    watchdogEnabled: {
      type: "boolean",
      label: "Сторож Ship включён",
      description:
        "Дешёвый фоновый супервайзер: проверяет активные запуски на застой, ошибки и заторы",
      default: true,
    },
    watchdogIntervalSec: {
      type: "number",
      label: "Интервал проверки сторожа, секунд",
      description: "Как часто сторож проверяет активные запуски (по умолчанию 300 = 5 мин)",
      default: 300,
    },
    routeProjects: {
      type: "string",
      label: "Политики по ID проектов (JSON)",
      experimental_multiline: true,
      default: "{}",
    },
    autoEnabled: { type: "boolean", label: "Автоматический выбор маршрута", default: false },
    adaptiveRoutesEnabled: { type: "boolean", label: "Адаптивные маршруты", default: false },
    conservativeRules: {
      type: "boolean",
      label: "Правила conservative-v1 — проверять и локальные изменения",
      default: false,
    },
    projectReviewMax: {
      type: "number",
      label: "Предел раундов проекта (0 — без дополнительного ограничения)",
      default: 0,
    },
    routeCallLimit: {
      type: "number",
      label: "Предел модельных вызовов на запуск",
      default: 64,
    },
    reviewRounds: {
      type: "number",
      label: "Раунды ревью (0 — автоматически по риску, 2–4 — выбор владельца)",
      default: 0,
    },
    reviewCalls: {
      type: "number",
      label: "Общий предел вызовов ревью на запуск с учётом плана и финала",
      default: 64,
    },
    watchdogStallMin: {
      type: "number",
      label: "Порог простоя сторожа, минут",
      description: "Сколько минут без событий/активности считать застоем",
      default: 15,
    },
    systemPaused: {
      type: "boolean",
      label: "Ship на общей паузе",
      description:
        "Останавливает активные ходы агентов и снимает бронь памяти; состояние и worktrees сохраняются до «Продолжить Ship»",
      default: false,
    },
    projectId: {
      type: "project",
      label: "Проект по умолчанию",
    },
  });
  let current = (await settings.get()) as unknown as SettingsValues;
  const MODEL_PREFERENCES_KEY = "model-preferences-v1";
  let modelPreferences = parseModelPreferences(
    await bb.storage.kv.get(MODEL_PREFERENCES_KEY),
  );
  const codexEpochKey = "codex-auto-archive-since";
  const storedCodexEpoch = await bb.storage.kv.get(codexEpochKey);
  let codexAutoArchiveSince = current.codexAutoArchive === true &&
    typeof storedCodexEpoch === "number" && Number.isSafeInteger(storedCodexEpoch) &&
    storedCodexEpoch > 0 && storedCodexEpoch <= Date.now() ? storedCodexEpoch : undefined;
  let codexEpochWrites = Promise.resolve();
  function refreshCodexEpoch() {
    const since = current.codexAutoArchive === true ? Date.now() : null;
    codexAutoArchiveSince = undefined;
    const write = codexEpochWrites.then(async () => {
      await bb.storage.kv.set(codexEpochKey, since);
      if (codexEpochWrites === write && since && current.codexAutoArchive === true)
        codexAutoArchiveSince = since;
    }).catch(() => bb.log.warn("Ship: не удалось сохранить отсечку архива Codex"));
    codexEpochWrites = write;
  }
  if ((current.codexAutoArchive === true && !codexAutoArchiveSince) ||
      (current.codexAutoArchive !== true && typeof storedCodexEpoch === "number")) refreshCodexEpoch();
  settings.onChange((next) => {
    const old = current.codexAutoArchive === true;
    current = next as unknown as SettingsValues;
    if (old !== (current.codexAutoArchive === true)) refreshCodexEpoch();
  });

  function codexArchiveConfigured() {
    return current.codexArchiveEnabled === true || codexAutoArchiveSince !== undefined;
  }

  function parseRoles(raw: string) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const result = assignmentsSchema.safeParse(parsed);
      if (result.success) return { ...DEFAULT_ASSIGNMENTS, ...result.data };
    } catch {
      // некорректный JSON — используем значения по умолчанию
    }
    return DEFAULT_ASSIGNMENTS;
  }

  async function rememberRoleChoices(changes: Partial<Assignments>): Promise<void> {
    const defaults = parseRoles(current.roles);
    const changed = rememberedChanges(defaults, changes);
    const selected: Partial<Assignments> = {};
    for (const role of ROLE_NAMES) {
      const incoming = changed[role];
      if (!incoming?.provider) continue;
      const previous = defaults[role];
      selected[role] = {
        provider: incoming.provider,
        ...(incoming.model ? { model: incoming.model } : {}),
        ...(incoming.reasoningLevel
          ? { reasoningLevel: incoming.reasoningLevel }
          : {}),
        ...(incoming.permissionMode
          ? { permissionMode: incoming.permissionMode }
          : previous?.permissionMode
            ? { permissionMode: previous.permissionMode }
            : {}),
      };
    }
    if (Object.keys(selected).length === 0) return;
    const merged: Assignments = { ...defaults, ...selected };
    const now = Date.now();
    let prefs = modelPreferences;
    for (const role of ROLE_NAMES) {
      const assignment = selected[role];
      if (assignment) prefs = recordOwnerPick(prefs, role, assignment, now);
    }
    try {
      const saved = await settings.experimental_set({
        roles: JSON.stringify(merged, null, 2),
      });
      current = saved as unknown as SettingsValues;
      modelPreferences = prefs;
      await bb.storage.kv.set(MODEL_PREFERENCES_KEY, prefs);
      publishChanged();
    } catch (error) {
      bb.log.warn(`Ship: не удалось запомнить выбор ролей: ${String(error)}`);
    }
  }

  async function rememberStartAssignments(
    requested: Partial<Assignments> | null | undefined,
    actual: Partial<Assignments> | undefined,
  ): Promise<void> {
    if (!requested) return;
    const changes: Partial<Assignments> = {};
    for (const role of ROLE_NAMES) {
      if (!requested[role]) continue;
      const assignment = actual?.[role] ?? requested[role];
      if (assignment) changes[role] = assignment;
    }
    await rememberRoleChoices(changes);
  }

  async function seedModelHistory(): Promise<void> {
    const stored = await bb.storage.kv.get(MODEL_PREFERENCES_KEY);
    const runs = store.listRuns(300);
    const choices: Array<{ role: RoleName; assignment: RoleAssignment; at: number }> = [];
    for (const row of runs) {
      const latest: Partial<Assignments> = {};
      const gates = store
        .listGates(row.id)
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const gate of gates) {
        const assignments = gate.response?.assignments;
        if (!assignments) continue;
        for (const role of ROLE_NAMES) {
          const assignment = assignments[role];
          if (!assignment?.provider) continue;
          latest[role] = assignment;
          choices.push({
            role,
            assignment,
            at: gate.resolvedAt ?? gate.createdAt,
          });
        }
      }
      if (Object.keys(latest).length === 0) continue;
      const state = row.state;
      let changed = false;
      for (const role of ROLE_NAMES) {
        const chosen = latest[role];
        if (!chosen) continue;
        if (hasAssignmentChoice(state.assignments[role], chosen)) continue;
        state.assignments[role] = chosen;
        changed = true;
      }
      if (changed) store.saveRunState(row.id, state);
    }
    if (stored === undefined) {
      choices.sort((a, b) => a.at - b.at);
      let prefs: typeof modelPreferences = [];
      const latestByRole: Partial<Assignments> = {};
      for (const item of choices) {
        prefs = recordOwnerPick(prefs, item.role, item.assignment, item.at);
        latestByRole[item.role] = item.assignment;
      }
      modelPreferences = prefs;
      await bb.storage.kv.set(MODEL_PREFERENCES_KEY, prefs);
      if (Object.keys(latestByRole).length > 0) {
        const defaults = parseRoles(current.roles);
        const merged: Assignments = { ...defaults };
        for (const role of ROLE_NAMES) {
          const chosen = latestByRole[role];
          if (!chosen) continue;
          merged[role] = {
            provider: chosen.provider,
            ...(chosen.model ? { model: chosen.model } : {}),
            ...(chosen.reasoningLevel
              ? { reasoningLevel: chosen.reasoningLevel }
              : {}),
            ...(chosen.permissionMode
              ? { permissionMode: chosen.permissionMode }
              : defaults[role]?.permissionMode
                ? { permissionMode: defaults[role]!.permissionMode }
                : {}),
          };
        }
        const saved = await settings.experimental_set({
          roles: JSON.stringify(merged, null, 2),
        });
        current = saved as unknown as SettingsValues;
      }
      if (prefs.length > 0) {
        bb.log.info(
          `Ship: восстановлены выборы ролей (${prefs.length}) из журнала гейтов`,
        );
      }
    }
    const defaultsSeeded = await bb.storage.kv.get("model-defaults-v2");
    if (defaultsSeeded !== true) {
      const latestByRole: Partial<Assignments> = {};
      const atByRole: Partial<Record<RoleName, number>> = {};
      const rows = store
        .listRuns(300)
        .slice()
        .sort((a, b) => a.updatedAt - b.updatedAt);
      for (const row of rows) {
        for (const role of ROLE_NAMES) {
          const assignment = row.state.assignments[role];
          if (!assignment?.provider) continue;
          latestByRole[role] = assignment;
          atByRole[role] = row.updatedAt;
        }
      }
      const defaults = parseRoles(current.roles);
      const merged: Assignments = { ...defaults };
      const havePref = new Set(modelPreferences.map((item) => item.role));
      let prefs = modelPreferences;
      let changedDefaults = false;
      for (const role of ROLE_NAMES) {
        if (havePref.has(role)) continue;
        const chosen = latestByRole[role];
        if (!chosen) continue;
        merged[role] = {
          provider: chosen.provider,
          ...(chosen.model ? { model: chosen.model } : {}),
          ...(chosen.reasoningLevel ? { reasoningLevel: chosen.reasoningLevel } : {}),
          ...(chosen.permissionMode
            ? { permissionMode: chosen.permissionMode }
            : defaults[role]?.permissionMode
              ? { permissionMode: defaults[role]!.permissionMode }
              : {}),
        };
        prefs = recordOwnerPick(prefs, role, merged[role]!, atByRole[role] ?? Date.now());
        changedDefaults = true;
      }
      if (changedDefaults) {
        modelPreferences = prefs;
        await bb.storage.kv.set(MODEL_PREFERENCES_KEY, prefs);
        const saved = await settings.experimental_set({
          roles: JSON.stringify(merged, null, 2),
        });
        current = saved as unknown as SettingsValues;
        bb.log.info("Ship: сохранены модели остальных ролей из активных запусков");
      }
      await bb.storage.kv.set("model-defaults-v2", true);
    }
  }

  async function preferredRoleAssignment(
    role: RoleName,
    projectId: string,
    hostId: string,
    fallback?: RoleAssignment,
  ): Promise<RoleAssignment | null> {
    for (const pref of rankModelPreferences(modelPreferences, role)) {
      const candidate: RoleAssignment = {
        provider: pref.provider,
        ...(pref.model ? { model: pref.model } : {}),
        ...(pref.reasoningLevel ? { reasoningLevel: pref.reasoningLevel } : {}),
        ...(fallback?.permissionMode
          ? { permissionMode: fallback.permissionMode }
          : {}),
      };
      if (await validateRoleAssignment(candidate, projectId, hostId))
        return candidate;
    }
    if (fallback && (await validateRoleAssignment(fallback, projectId, hostId)))
      return fallback;
    try {
      const infos = await bb.sdk.providers.list({ hostId });
      for (const info of infos) {
        if (info.available === false) continue;
        const catalog = await bb.sdk.providers.models({
          providerId: info.id,
          hostId,
          projectId,
          preferCached: true,
        });
        const model =
          catalog.models.find((item) => item.isDefault) ?? catalog.models[0];
        if (!model) continue;
        const levels = (model.supportedReasoningEfforts ?? []).map(
          (effort) => effort.reasoningEffort,
        );
        const reasoningLevel =
          model.defaultReasoningEffort && levels.includes(model.defaultReasoningEffort)
            ? model.defaultReasoningEffort
            : levels.includes("medium")
              ? "medium"
              : levels[0];
        const candidate: RoleAssignment = {
          provider: info.id,
          model: model.id,
          ...(reasoningLevel ? { reasoningLevel } : {}),
          ...(fallback?.permissionMode
            ? { permissionMode: fallback.permissionMode }
            : {}),
        };
        if (await validateRoleAssignment(candidate, projectId, hostId))
          return candidate;
      }
    } catch (error) {
      bb.log.warn(`Ship: не удалось подобрать модель по каталогу: ${String(error)}`);
    }
    return null;
  }

  function parseVerify(raw: string): string[] {
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }

  // Store each UI opt-in separately so settings and JSON policy entries keep their original values.
  const soloProfilePrefix = "interactive-solo/profile/";
  const soloProfilesByProject = new Map<string, z.infer<typeof interactiveSoloProfileSchema>>();
  for (const key of await bb.storage.kv.list(soloProfilePrefix)) {
    const profile = interactiveSoloProfileSchema.safeParse(await bb.storage.kv.get(key));
    if (profile.success) soloProfilesByProject.set(key.slice(soloProfilePrefix.length), profile.data);
  }
  const projectAutoPrefix = "interactive-auto/project/";
  const autoProjects = new Map<string, boolean>();
  for (const key of await bb.storage.kv.list(projectAutoPrefix)) {
    const enabled = await bb.storage.kv.get(key);
    if (typeof enabled === "boolean") autoProjects.set(key.slice(projectAutoPrefix.length), enabled);
  }
  const savingSoloProfiles = new Set<string>();

  function projectPolicies() {
    const projects = z.record(z.string(), projectPolicySchema).parse(JSON.parse(current.routeProjects ?? "{}"));
    for (const [projectId, profile] of soloProfilesByProject) {
      if (!projects[projectId]?.interactiveSoloProfile)
        projects[projectId] = {...projects[projectId], interactiveSoloProfile:profile};
    }
    for (const [projectId, enabled] of autoProjects) {
      if (projects[projectId]?.interactiveSoloProfile)
        projects[projectId] = {...projects[projectId], interactiveAuto:enabled};
    }
    return projects;
  }

  function config(): DriverConfig {
    return {
      reviewOptions: {
        rounds: current.reviewRounds
          ? Math.min(4, Math.max(2, Math.trunc(current.reviewRounds)))
          : undefined,
        projectMaxRounds: current.projectReviewMax
          ? Math.max(1, Math.trunc(current.projectReviewMax))
          : undefined,
        maxCalls: Math.max(0, Math.trunc(current.reviewCalls ?? 64)),
      },
      routing: {
        persistentRoot: true,
        projects: projectPolicies(),
        rules: {
          autoEnabled: current.autoEnabled === true,
          adaptiveRoutesEnabled: current.adaptiveRoutesEnabled === true,
          rules: current.conservativeRules ? "conservative-v1" : "stable-v1",
        },
        maxCalls: Math.max(0, Math.trunc(current.routeCallLimit ?? 64)),
      },
      rootThreadEnabled: current.runRootThread !== false,
      worktreesRoot: current.worktreesRoot,
      holdFilePath: current.holdFilePath,
      memoryLeaseEnabled: current.memoryLeaseEnabled,
      visible: current.chipVisibility !== "hidden",
      verifyTimeoutMs: Math.max(1000, current.verifyTimeoutSec * 1000),
      defaultAssignments: parseRoles(current.roles),
      defaultVerifyCommands: parseVerify(current.verifyCommands),
      defaultMaxParallel: Math.min(4, Math.max(1, current.maxParallel)),
      minDiskFreeGb: Math.max(0, Number(current.minDiskFreeGb ?? 15)),
      systemPaused: current.systemPaused === true,
      autoCleanupWorktrees: current.autoCleanupWorktrees !== false,
      codexArchiveEnabled: codexArchiveConfigured(),
      codexAutoArchiveSince,
    };
  }

  // Лимит одновременных запусков планировщика: настройку из UI проверяем на границах.
  function activeRunsLimit(): number {
    const raw = Number(current.maxActiveRuns);
    if (!Number.isFinite(raw)) return 2;
    return Math.min(6, Math.max(1, Math.round(raw)));
  }

  // ---------------------------------------------------------------- storage
  const db = bb.storage.database() as unknown as DbLike;
  migrate(db);
  const store = new ShipStore(db);
  await seedModelHistory();

  // ---------------------------------------------------------------- host ops
  const hostClient = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });

  const host: HostOps = {
    async runCommand(hostId, cwd, command, timeoutMs) {
      return hostClient.call(
        "runCommand",
        { cwd, command, timeoutMs },
        { hostId, timeoutMs: timeoutMs + 45_000 },
      );
    },
    async worktreeAdd(hostId, repoPath, path, branch, baseRef) {
      return hostClient.call(
        "worktreeAdd",
        { repoPath, path, branch, baseRef },
        { hostId, timeoutMs: 150_000 },
      );
    },
    async writeFile(hostId, path, content, encoding) {
      await hostClient.call(
        "writeFile",
        { path, content, ...(encoding ? { encoding } : {}) },
        { hostId },
      );
    },
    async readTextFile(hostId, path) {
      return hostClient.call("readTextFile", { path }, { hostId });
    },
    async commitAll(hostId, cwd, message, paths) {
      return hostClient.call(
        "commitAll",
        paths ? { cwd, message, paths } : { cwd, message },
        { hostId, timeoutMs: 90_000 },
      );
    },
    async mergeBranch(hostId, cwd, branch, message) {
      return hostClient.call(
        "mergeBranch",
        { cwd, branch, message },
        { hostId, timeoutMs: 150_000 },
      );
    },
    async diffNames(hostId, cwd, baseRef, headRef) {
      const result = await hostClient.call(
        "diffNames",
        { cwd, baseRef, headRef },
        { hostId },
      );
      return result.files;
    },
    async diffStat(hostId, cwd, baseRef, headRef) {
      const result = await hostClient.call(
        "diffStat",
        { cwd, baseRef, headRef },
        { hostId },
      );
      return result.text;
    },
    async revParse(hostId, cwd, ref) {
      const result = await hostClient.call(
        "revParse",
        { cwd, ref },
        { hostId },
      );
      return result.sha;
    },
    async worktreeStatus(hostId, cwd) {
      return hostClient.call("worktreeStatus", { cwd }, { hostId });
    },
    async worktreeCheckout(hostId, cwd, ref) {
      const result = await hostClient.call(
        "worktreeCheckout",
        { cwd, ref },
        { hostId, timeoutMs: 60_000 },
      );
      return result.head;
    },
    async memoryLease(hostId, action, holder, sessions, note) {
      return hostClient.call(
        "memoryLease",
        {
          action,
          holder,
          ...(sessions !== undefined ? { sessions } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        { hostId, timeoutMs: 90_000 },
      );
    },
    async admissionCheck(hostId, cwd) {
      return hostClient.call("admissionCheck", { cwd }, { hostId, timeoutMs: 35_000 });
    },
    async worktreeRemove(hostId, repoPath, path) {
      return hostClient.call(
        "worktreeRemove",
        { repoPath, path },
        { hostId, timeoutMs: 150_000 },
      );
    },
  };

  // ---------------------------------------------------------------- gate interactions (Agent Board / thread composer)
  const gateControllers = new Map<string, AbortController>();

  const GATE_TITLES: Record<string, string> = {
    design: "Ship: утвердить дизайн",
    plan_impasse: "Ship: разобрать техплан",
    part_impasse: "Ship: разобрать часть",
    final_review_changes: "Ship: итоговое ревью с замечаниями",
    final_verify_failed: "Ship: финальная проверка не прошла",
    failure: "Ship: сбой роли — повторить?",
    question: "Ship: вопрос команды",
    advice_question: "Ship: вопрос советника",
  };

  function isReviewerFailureReason(reason: string): boolean {
    return /^Ревью части .* завершилось ошибкой/u.test(reason) ||
      reason === "Некорректный JSON ревьюера";
  }

  function showWriter(gate: GateRow, payload:Record<string,unknown>) {
    if (gate.status!=="pending" || gate.kind!=="part_impasse" || payload.limitChip || !Array.isArray(payload.actions)) return payload;
    const part=store.getRun(gate.runId)?.state.parts.find(p=>p.id===gate.payload.partId);
    const chip=part?.writerChipId ? store.getChip(part.writerChipId) : null;
    const reason=String(gate.payload.reason ?? payload.reason ?? "");
    const reviewerFailure=isReviewerFailureReason(reason);
    const actions=(payload.actions as Array<Record<string,unknown>>).map(a=>({...a}));
    if (reviewerFailure) {
      const reviewChip=part?.reviewChipId ? store.getChip(part.reviewChipId) : null;
      const reviewChoice=reviewChip?.meta.assignment as {model?:string;provider?:string}|undefined;
      const reviewLabel=[reviewChoice?.provider,reviewChoice?.model].filter(Boolean).join(" · ");
      payload.headline="Ревьюер не ответил"+(reviewLabel?" · "+reviewLabel:"");
      payload.reasonShort="Ревьюер не завершил проверку. Смените ревьюера — версия и правки сохранятся.";
      for (const action of actions) {
        if (action.id === "RETRY_ONCE") {
          action.title="Повторить ревью";
          action.effect=(reviewLabel||"тот же ревьюер")+" · проверка и ревью текущего SHA";
        }
      }
    }
    const choice=chip?.meta.assignment as {model?:string;provider?:string}|undefined;
    const label=[choice?.provider,choice?.model].filter(Boolean).join(" · ");
    const silent=Boolean(chip) && chip!.status==="done" && !String(chip!.meta.output??"").trim() &&
      /исчерпан лимит правок \(verify\)|^Исполнитель не ответил/.test(reason);
    if(silent){
      payload.headline="Исполнитель не ответил"+(label?" · "+label:"");
      payload.reasonShort="Повтор отправит задачу той же модели. Для другой модели нажмите «Сменить исполнителя».";
    }
    const preferred=reason.includes("Версия изменилась") ? "VERIFY_ONLY"
      : /Конфликт рабочей папки|HTTP 409|^Исполнитель не ответил/u.test(reason) ? "CHANGE_WRITER"
        : reviewerFailure ? "CHANGE_REVIEWER" : null;
    payload.actions=actions.map(a=>({...a,
      ...(a.id==="RETRY_ONCE" && label && !reviewerFailure ? {effect:label+" · повтор в том же чате"}:{}),
      ...(silent && preferred !== "CHANGE_WRITER" ? {recommended:a.id==="CHANGE_WRITER"}:{}),
      ...(preferred ? {recommended:a.id===preferred} : {})
    }));
    return payload;
  }

  function compactGatePayload(gate: GateRow): Record<string, any> {
    const src = gate.payload;
    const text = (value: unknown, limit: number): string | undefined =>
      typeof value === "string"
        ? value.length > limit
          ? `${value.slice(0, limit)}\n…[обрезано для формы; полностью в БД]`
          : value
        : undefined;
    const out: Record<string, unknown> = {
      gateId: gate.id,
      runId: gate.runId,
      kind: gate.kind,
    };
    for (const key of [
      "slug",
      "task",
      "revision",
      "digest",
      "attempts",
      "reason",
      "reasonShort",
      "headline",
      "summary",
      "question",
      "partId",
      "limitChip",
      "head",
      "headSha",
      "allowApproval",
      "resumeStage",
    ]) {
      const value = src[key];
      if (value === undefined || value === null) continue;
      if (typeof value === "string") {
        out[key] = text(value, key === "task" ? 8000 : 4000);
      } else if (typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
      }
    }
    if(Array.isArray(src.actions))out.actions=src.actions;
    if(Array.isArray(src.findingExternal))out.findingExternal=src.findingExternal.slice(0,30).map((item)=>item===true);
    if (Array.isArray(src.options)) {
      out.options = src.options
        .filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null,
        )
        .slice(0, 12)
        .map((option) => {
          const id = typeof option.id === "string" ? option.id.trim().slice(0, 8) : "";
          const optionText =
            typeof option.text === "string" ? option.text.slice(0, 1000) : "";
          return id !== "" && optionText !== ""
            ? {
                id,
                text: optionText,
                ...(option.recommended === true ? { recommended: true } : {}),
              }
            : null;
        })
        .filter((option) => option !== null);
    }
    if (gate.kind === "part_impasse") {
      const state = store.getRun(gate.runId)?.state;
      const defaults = config().defaultAssignments;
      const roles: Record<string, unknown> = {};
      for (const role of ["writer", "review","architect"] as const) {
        const assignment = state?.assignments[role] ?? defaults[role];
        if (assignment) roles[role] = assignment;
      }
      out.roles = roles;
    }
    const buildArrays = (proposalLimit: number, findingLimit: number) => {
      if (Array.isArray(src.findings)) {
        out.findings = src.findings
          .filter(
            (item): item is Record<string, unknown> =>
              typeof item === "object" && item !== null,
          )
          .slice(0, 30)
          .map((finding) => ({
            ...(typeof finding.severity === "string"
              ? { severity: finding.severity.slice(0, 32) }
              : {}),
            ...(typeof finding.file === "string"
              ? { file: finding.file.slice(0, 300) }
              : {}),
            ...(typeof finding.line === "number" ? { line: finding.line } : {}),
            effect:String(finding.effect??"").slice(0,400),text: String(finding.text ?? "").slice(0, findingLimit),
          }));
      } else {
        delete out.findings;
      }
      if (Array.isArray(src.proposals)) {
        out.proposals = src.proposals
          .filter(
            (item): item is Record<string, unknown> =>
              typeof item === "object" && item !== null,
          )
          .slice(0, 6)
          .map((proposal) => ({
            ...(typeof proposal.role === "string" ? { role: proposal.role } : {}),
            ...(typeof proposal.title === "string"
              ? { title: proposal.title.slice(0, 200) }
              : {}),
            text: String(proposal.text ?? "").slice(0, proposalLimit),
          }));
      } else {
        delete out.proposals;
      }
    };
    buildArrays(3500, 1200);
    if (gate.kind === "part_impasse" && !src.limitChip) {
      const state = store.getRun(gate.runId)?.state;
      const part = state?.parts.find(
        (candidate) => candidate.id === String(src.partId ?? out.partId ?? ""),
      );
      if (part) {
        const findings = Array.isArray(out.findings)
          ? (out.findings as Array<Record<string, unknown>>)
          : [];
        const findingExternal = findings.map((finding) => {
          const file = typeof finding.file === "string" ? finding.file : "";
          return (
            file !== "" &&
            part.ownedPaths.length > 0 &&
            !pathAllowed(file, part.ownedPaths)
          );
        });
        const h = state?.reviewHistory?.[`part:${part.id}`];
        if (findings.length > 0) {
          out.findingExternal = findingExternal;
          const internalCount = findingExternal.filter((flag) => !flag).length;
          const externalCount =
            findingExternal.length -
            internalCount +
            (Array.isArray(part.externalFindings) ? part.externalFindings.length : 0);
          const previousCount =
            h && h.reviews.length > 1
              ? h.reviews.at(-2)?.verdict.findings.length
              : undefined;
          out.headline = `Блокеров: ${internalCount} в части${previousCount !== undefined ? ` (было ${previousCount})` : ""}${externalCount > 0 ? ` · ${externalCount} внешние зависимости` : ""}`;
        }
        const sha = String(out.head ?? part.reviewedSha ?? "").slice(0, 12);
        out.task = `${part.title} · ${part.id} · ${sha || "SHA не установлен"}`;
        const verifyMatch = /Tests\s+(\d+)\s+passed/u.exec(part.verifyOutput ?? "");
        out.summary = [
          `Раундов: ${h?.rounds ?? 0}`,
          `вызовов: ${h?.calls ?? 0}`,
          `правок: ${h?.fixes ?? 0}`,
          ...(h && h.repeats > 0 ? [`повторов: ${h.repeats}`] : []),
          ...(verifyMatch ? [`проверки: ${verifyMatch[1]} тестов OK`] : []),
        ].join(" · ");
        if (typeof out.reason === "string") {
          const short = out.reason.split(/\s+·\s+/u)[0]?.trim() || out.reason;
          out.reasonShort = short.length > 200 ? `${short.slice(0, 200)}…` : short;
        }
        if (state && (state.failure?.gate?.gateId === gate.id || !Array.isArray(src.actions))) {
          // Кнопки должны совпадать с актуальной политикой (например,
          // RETRY_ONCE скрывается после ретрая без прогресса).
          out.actions = actions(history(state, part), part, state);
        }
      }
    }
    showWriter(gate,out);
    const bytes = () =>
      Buffer.byteLength(JSON.stringify(out), "utf8");
    if (bytes() > 60_000) {
      buildArrays(1500, 500);
    }
    if (bytes() > 60_000) {
      delete out.proposals;
      delete out.findings;
      for (const key of Object.keys(out)) {
        if (typeof out[key] === "string" && (out[key] as string).length > 2000) {
          out[key] = `${(out[key] as string).slice(0, 2000)}\n…[обрезано]`;
        }
      }
    }
    if (bytes() > 60_000) {
      return {
        gateId: gate.id,
        runId: gate.runId,
        kind: gate.kind,
        summary: text(src.summary ?? src.reason ?? src.question, 1500),
      };
    }
    return out;
  }

  function gateTitle(gate: GateRow): string {
    const base = GATE_TITLES[gate.kind] ?? `Ship: ${gate.kind}`;
    const partId =
      gate.kind === "part_impasse" && gate.payload.partId
        ? ` ${String(gate.payload.partId)}`
        : "";
    return `${base}${partId}`;
  }

  async function openGateInteraction(
    gate: GateRow,
    retry?: { error: string; draft?: unknown },
  ): Promise<void> {
    if (gate.status !== "pending") return;
    if (gateControllers.has(gate.id)) return;
    const row = store.getRun(gate.runId);
    const rootThreadId = row?.state.rootThreadId;
    if (!rootThreadId) return;
    const controller = new AbortController();
    gateControllers.set(gate.id, controller);
    let pendingRetry: { error: string; draft?: unknown } | null = retry ?? null;
    const payload = compactGatePayload(gate);
    if (retry?.error) {
      payload.formError = retry.error.slice(0, 1500);
      if (retry.draft && typeof retry.draft === "object") {
        payload.formDraft = retry.draft;
      }
    }
    try {
      const result = await bb.ui.requestInput(
        {
          threadId: rootThreadId,
          rendererId: "ship-gate",
          title: gateTitle(gate),
          payload,
          timeoutMs: 7 * 24 * 60 * 60 * 1000,
        },
        { signal: controller.signal },
      );
      if (result.outcome === "submitted") {
        const parsed = gateResponseSchema.safeParse(result.value);
        if (!parsed.success) {
          pendingRetry = { error: "Ответ формы не соответствует контракту" };
          bb.log.warn(
            `ship gate ${gate.id}: некорректный ответ формы ${JSON.stringify(parsed.error.issues)}`,
          );
        } else {
          try {
            await driver.resolveGate(gate.runId, gate.id, parsed.data);
            pendingRetry = null;
            kickScheduler();
            void syncBdOutcomes();
          } catch (error) {
            // Если гейт всё ещё открыт, возвращаем форму с ошибкой и прежним
            // выбором — иначе она закрывалась бы, а вопрос «начинался заново».
            if (store.getGate(gate.id)?.status === "pending") {
              pendingRetry = {
                error: error instanceof Error ? error.message : String(error),
                draft: parsed.data,
              };
              bb.log.warn(
                `ship gate ${gate.id}: ответ формы не применён: ${String(error)}`,
              );
            } else {
              bb.log.debug(
                `ship gate ${gate.id}: ответ формы не применён: ${String(error)}`,
              );
            }
          }
        }
      } else if (result.reason !== "plugin-disposed") {
        bb.log.debug(
          `ship gate ${gate.id}: форма закрыта без ответа (${result.reason})`,
        );
      }
    } catch (error) {
      bb.log.warn(`ship gate ${gate.id}: форма не открылась: ${String(error)}`);
    } finally {
      if (gateControllers.get(gate.id) === controller) {
        gateControllers.delete(gate.id);
        if (pendingRetry && !controller.signal.aborted) {
          const fresh = store.getGate(gate.id);
          if (fresh?.status === "pending") void openGateInteraction(fresh, pendingRetry);
        }
        if (!controller.signal.aborted) controller.abort();
      }
    }
  }

  // ---------------------------------------------------------------- архив запусков
  // Завершённые запуски убираются из активного интерфейса и освобождают
  // worktrees; ветка среза, досье, события и история в БД сохраняются.

  const archivingRuns = new Set<string>();
  let autoArchiving = false;

  async function archiveRunById(
    runId: string,
    by: "owner" | "auto" | "cli",
  ): Promise<{
    archivedAt: number;
    freedMb: number;
    worktreesRemoved: number;
    errors?: string[];
  }> {
    const row = store.getRun(runId);
    if (!row) throw new Error(`Запуск ${runId} не найден`);
    if (
      row.state.route &&
      (row.state.route.closedUnknown || store.effects.unresolved(runId).length ||
        row.state.route.mode === "research" ||
        by === "auto")
    )
      throw Error("Автоматическая очистка отключена для защищённого запуска");
    const wasArchived = Boolean(row.state.archivedAt);
    if (!isTerminalRunStage(row.state.stage)) {
      throw new Error(
        "В архив можно убрать только завершённый или остановленный запуск",
      );
    }
    if (archivingRuns.has(runId)) {
      throw new Error("Архив этого запуска уже выполняется");
    }
    const chips = store.listChips(runId);
    // Терминальный запуск мог оставить зависшие потоки (например, spawning
    // после сбоя). Перед архивацией останавливаем их и снимаем блокировку.
    const activeChips = chips.filter(
      (chip) =>
        chip.status === "running" ||
        chip.status === "spawning" ||
        chip.status === "paused",
    );
    if (activeChips.length > 0) {
      for (const chip of activeChips) {
        if (chip.threadId) {
          try {
            await runtime.stopThread?.(chip.threadId);
          } catch {
            // архивация важнее остановки отдельного потока
          }
        }
        chip.status = "failed";
        chip.meta.error = "Поток остановлен при архивации запуска";
        store.updateChip(chip);
      }
      store.appendEvent(runId, "archive_stopped_chips", {
        chipIds: activeChips.map((chip) => chip.id),
      });
    }
    archivingRuns.add(runId);
    try {
      const protectedPaths = new Set<string>();
      for (const other of store.listRuns(500)) {
        if (other.id === runId) continue;
        protectedPaths.add(other.state.slicePath);
        for (const chip of store.listChips(other.id)) {
          if (chip.worktree) protectedPaths.add(chip.worktree);
        }
      }
      const root = expandHome(row.state.worktreesRoot);
      const candidates = collectRunWorktrees(row.state, chips);
      const errors: string[] = [];
      let worktreesRemoved = 0;
      let freedMb = 0;
      for (const path of candidates) {
        if (protectedPaths.has(path)) {
          errors.push(`${path}: путь используется другим запуском`);
          continue;
        }
        if (!worktreeAllowed(path, root)) {
          errors.push(`${path}: путь вне каталога ${root}`);
          continue;
        }
        if (!host.worktreeRemove) {
          errors.push("host не умеет удалять worktree — перезагрузите плагин");
          break;
        }
        try {
          const result = await host.worktreeRemove(
            row.state.hostId,
            row.state.repoPath,
            path,
          );
          if (result.removed && result.existed !== false) {
            const matches = chips.filter(chip=>chip.worktree===path);
            const chip = matches.length === 1 ? store.getChip(matches[0].id) : null;
            if (result.existed === true && result.savedHead && codexArchiveConfigured() && chip && !chip.meta.codexCleanupAt &&
                row.state.stage === "done" && canRecordCodexCleanup(row.state, chip)) {
              chip.meta.codexCleanupAt = Date.now();
              chip.meta.codexCleanupHead = result.savedHead;
              if (codexAutoArchiveSince && row.createdAt >= codexAutoArchiveSince && chip.createdAt >= codexAutoArchiveSince)
                chip.meta.codexAutoArchiveSince = codexAutoArchiveSince;
              store.updateChip(chip);
            }
            worktreesRemoved += 1;
            freedMb += result.freedMb;
          } else if (!result.removed) {
            errors.push(`${path}: ${result.error ?? "не удалён"}`);
          }
        } catch (error) {
          errors.push(
            `${path}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const at = Date.now();
      const fresh = store.getRun(runId);
      if (!fresh) throw new Error(`Запуск ${runId} исчез во время архивации`);
      const state = fresh.state;
      if (
        wasArchived &&
        worktreesRemoved === 0 &&
        freedMb === 0 &&
        errors.length === 0
      ) {
        return {
          archivedAt: state.archivedAt ?? at,
          freedMb: state.archive?.freedMb ?? 0,
          worktreesRemoved: 0,
        };
      }
      if (wasArchived && state.archive) {
        const mergedErrors = [
          ...(state.archive.errors ?? []),
          ...errors,
        ];
        state.archive = {
          ...state.archive,
          worktreesRemoved: state.archive.worktreesRemoved + worktreesRemoved,
          freedMb: state.archive.freedMb + freedMb,
          ...(mergedErrors.length > 0 ? { errors: mergedErrors } : {}),
        };
        state.archivedAt = state.archive.at;
        store.saveRunState(runId, state);
        store.appendEvent(runId, "run_archive_cleanup", {
          at,
          by,
          worktreesRemoved,
          freedMb,
          errors,
        });
        publishChanged();
        return {
          archivedAt: state.archivedAt,
          freedMb,
          worktreesRemoved,
          ...(errors.length > 0 ? { errors } : {}),
        };
      }
      state.archivedAt = at;
      state.archive = {
        at,
        by,
        worktreesRemoved,
        freedMb,
        keptBranch: state.sliceBranch,
        ...(errors.length > 0 ? { errors } : {}),
      };
      store.saveRunState(runId, state);
      store.appendEvent(runId, "run_archived", {
        at,
        by,
        worktreesRemoved,
        freedMb,
        keptBranch: state.sliceBranch,
        errors,
      });
      publishChanged();
      return {
        archivedAt: at,
        freedMb,
        worktreesRemoved,
        ...(errors.length > 0 ? { errors } : {}),
      };
    } finally {
      archivingRuns.delete(runId);
    }
  }

  async function archiveCompletedRuns(
    olderThanHours: number,
    by: "owner" | "auto" | "cli",
    options?: { onlyDone?: boolean },
  ): Promise<{ archived: number; freedMb: number }> {
    const now = Date.now();
    let archived = 0;
    let freedMb = 0;
    for (const row of store.listRuns(500)) {
      if (row.state.route) continue;
      if (options?.onlyDone && row.state.stage !== "done") continue;
      const chips = store.listChips(row.id);
      const runningChips = chips.filter(
        (chip) => chip.status === "running" || chip.status === "spawning",
      ).length;
      if (
        !isArchiveCandidate(
          {
            stage: row.state.stage,
            archivedAt: row.state.archivedAt ?? null,
            finishedAt: row.state.done?.finishedAt ?? null,
            updatedAt: row.updatedAt,
            runningChips,
          },
          now,
          olderThanHours,
        )
      ) {
        continue;
      }
      try {
        const result = await archiveRunById(row.id, by);
        archived += 1;
        freedMb += result.freedMb;
      } catch (error) {
        bb.log.warn(
          `ship archive ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { archived, freedMb };
  }

  async function autoArchiveCompleted(): Promise<void> {
    if (autoArchiving) return;
    const hours = Number(current.autoArchiveHours ?? 24);
    if (!Number.isFinite(hours) || hours <= 0) return;
    autoArchiving = true;
    try {
      await archiveCompletedRuns(hours, "auto");
    } finally {
      autoArchiving = false;
    }
  }

  // Если свободного диска меньше порога, сами чистим отработавшие worktrees,
  // архивируем завершённые запуски и снимаем лишние брони, затем будим
  // ожидающие запуски. Не чаще раза в минуту.
  let lastDiskRescueAt = 0;
  let diskRescuing = false;
  async function rescueDiskIfLow(): Promise<void> {
    if (diskRescuing) return;
    if (Date.now() - lastDiskRescueAt < 60_000) return;
    const minDisk = Math.max(0, Number(current.minDiskFreeGb ?? 15));
    if (minDisk <= 0) return;
    const memory = await readMemoryState();
    if (
      !memory.available ||
      memory.diskFreeGb === undefined ||
      memory.diskFreeGb >= minDisk
    ) {
      return;
    }
    diskRescuing = true;
    lastDiskRescueAt = Date.now();
    try {
      const cleaned = await driver.cleanupWorktreesAll();
      const archived = await archiveCompletedRuns(0, "auto", { onlyDone: true });
      const released = await driver.releaseOrphanLeases();
      bb.log.info(
        `ship disk rescue: ${memory.diskFreeGb.toFixed(1)} < ${minDisk} GiB; worktrees ${cleaned.worktreesRemoved} (+${cleaned.freedMb} MB), archived ${archived.archived} (+${archived.freedMb} MB), leases ${released.length}`,
      );
      if (
        cleaned.worktreesRemoved > 0 ||
        archived.archived > 0 ||
        released.length > 0
      ) {
        await driver.reconcileAll();
        kickScheduler();
        publishChanged();
      }
    } catch (error) {
      bb.log.warn(
        `ship disk rescue failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      diskRescuing = false;
    }
  }

  async function validateRoleAssignment(
    assignment: RoleAssignment,
    projectId: string,
    hostId: string,
    strict = false,
  ): Promise<boolean> {
    try {
      const providers = await bb.sdk.providers.list({ hostId });
      const info = providers.find((p) => p.id === assignment.provider);
      if (!info || info.available !== true) return false;
      if (strict && assignment.permissionMode && !info.capabilities?.permissionModes?.includes(assignment.permissionMode))
        return false;
      if (!assignment.model) return !strict || !assignment.reasoningLevel;
      const catalog = await bb.sdk.providers.models({
        providerId: assignment.provider,
        hostId,
        projectId,
        preferCached: true,
      });
      const model = catalog.models.find((m) => m.id === assignment.model);
      if (!model) return false;
      if (assignment.reasoningLevel) {
        const efforts = model.supportedReasoningEfforts ?? [];
        if (
          (strict || efforts.length > 0) &&
          !efforts.some(
            (effort) => effort.reasoningEffort === assignment.reasoningLevel,
          )
        )
          return false;
      }
      return true;
    } catch (error) {
      bb.log.warn(`ship role validation failed: ${String(error)}`);
      return false;
    }
  }

  async function soloCatalog(assignment: RoleAssignment, projectId: string, hostId: string) {
    const provider = (await bb.sdk.providers.list({hostId})).find(info => info.id === assignment.provider);
    if (!provider || provider.available !== true || !assignment.permissionMode ||
        !provider.capabilities?.permissionModes?.includes(assignment.permissionMode)) return false;
    const catalog = await bb.sdk.providers.models({providerId:assignment.provider,hostId,projectId,preferCached:true});
    return catalog.models.some(model=>model.id===assignment.model &&
      model.supportedReasoningEfforts?.some(effort=>effort.reasoningEffort===assignment.reasoningLevel));
  }

  // Permission modes from providers.list are capabilities, not evidence of
  // tool restrictions. SDK 0.6.255 exposes no attestation for a read-only root.
  function rootReadAttested(_state: RunState, _assignment: RoleAssignment): boolean {
    return false;
  }

  function interactiveRoot(state: RunState, assignment: RoleAssignment): boolean {
    const solo = state.route?.rootFlow?.interactive;
    return solo?.consent === "ordinary-bb-session" &&
      assignment.permissionMode === solo.permissionMode &&
      interactiveSoloProfileSchema.safeParse(assignment).success;
  }

  function checkInteractiveRootDispatch(state: RunState) {
    const routing = config().routing!;
    const policy = routing.projects?.[state.projectId];
    const profile = policy?.interactiveSoloProfile;
    if (current.runRootThread === false || !permitsInteractiveSolo(policy, routing.rules) ||
        (profile && !sameInteractiveAssignment(profile, state.assignments.conductor)) ||
        (state.route?.requested === "auto" ? !permitsInteractiveAuto(policy, routing.rules) :
          !routing.rules.adaptiveRoutesEnabled && !profile))
      throw new NotSent("Интерактивный маршрут выключен или изменился профиль проекта");
  }

  async function checkInteractiveRootProfile(state: RunState) {
    const threadId = state.rootThreadId;
    const assignment = state.assignments.conductor;
    if (!threadId || !assignment || !interactiveRoot(state, assignment))
      throw Error("Нет сохранённого профиля корня");
    const row = store.getRunByRoot(threadId);
    if (!row || !store.listEvents(row.id, 200).some(event =>
      event.type === "interactive_solo_configured" && event.data.threadId === threadId))
      throw Error("bb не подтвердил конфигурацию свежего корня Solo");
    const thread = await bb.sdk.threads.get({threadId});
    const options = await bb.sdk.threads.defaultExecutionOptions({threadId});
    if (thread.id !== threadId || thread.projectId !== state.projectId || thread.parentThreadId ||
        thread.providerId !== assignment.provider || options?.model !== assignment.model ||
        options?.reasoningLevel !== assignment.reasoningLevel || options?.permissionMode !== assignment.permissionMode)
      throw Error("Настройки корня изменены");
  }

  const rootMarker = (runId:string,effect:string)=>`ship-root:${runId}:${effect}`;
  async function effectEvents(threadId:string, maxRows = Infinity) {
    const rows: Awaited<ReturnType<typeof bb.sdk.threads.events.list>> = [];
    let beforeSeq: number|undefined;
    for (;;) {
      const page = await bb.sdk.threads.events.list({threadId,limit:100,order:"desc",
        ...(beforeSeq === undefined ? {} : {beforeSeq})});
      if (page.some(row=>!Number.isSafeInteger(row.seq) || row.seq<0 ||
          (beforeSeq !== undefined && row.seq>=beforeSeq))) throw Error("Журнал не подтверждён");
      rows.push(...page);
      if (rows.length > maxRows) throw Error("Объём журнала не позволяет подтвердить сессию");
      if (page.length<100) return rows;
      beforeSeq=Math.min(...page.map(row=>row.seq));
    }
  }

  const soloForms = new Set<string>();
  async function offerSolo(operation: SoloOperation) {
    const operationId = soloOperationId(operation);
    if (soloForms.has(operationId)) return;
    soloForms.add(operationId);
    try {
      const answer = await bb.ui.requestInput({
        threadId:operation.threadId, rendererId:"ship-solo-text", title:"Точная замена Ship Solo",
        payload:{operationId, ...operation, canConfirm:false},
      });
      if (answer.outcome === "submitted")
        await driver.submitSoloText(operation.runId,operationId,answer.value);
    } catch (error) {
      bb.log.warn("Форма Solo: " + String(error));
    }
  }

  // ---------------------------------------------------------------- runtime
  const runtime: ShipRuntime = {
    rootWorkflow: {
      permits: (phase,state,assignment)=>phase === "interactive" ? interactiveRoot(state, assignment) :
        phase === "read" && rootReadAttested(state, assignment),
      async create(runId,effect,state,prompt) {
        const assignment=state.assignments.conductor;
        const interactive = assignment && interactiveRoot(state, assignment);
        if (!assignment || !(interactive ? state.baseSha && effect === "root-init" : prompt && rootReadAttested(state,assignment)))
          throw new NotSent("SDK не подтверждает ограниченный профиль чтения корня");
        try { store.effects.checkOpen(runId); }
        catch { throw new NotSent("Выдача уже остановлена"); }
        if (current.systemPaused) throw new NotSent("Ship на паузе");
        if (interactive) {
          driver.assertAutoConsent(runId, store.getRun(runId)!.state);
          checkInteractiveRootDispatch(state);
        }
        const thread=await bb.sdk.threads.spawn({
          projectId:state.projectId, providerId:assignment.provider, model:assignment.model,
          reasoningLevel:assignment.reasoningLevel, permissionMode:assignment.permissionMode,
          title:interactive ? "Ship · корневой чат" : `Ship ${state.slug}: команда`,
          environment:{type:"host",hostId:state.hostId,workspace:{type:"unmanaged",path:interactive ? state.slicePath : state.repoPath,
            branch:{kind:"existing",name:interactive ? state.sliceBranch : state.baseBranch || "main"}}},
          pluginMetadata:{shipRunId:runId,shipChipId:"root",shipPurpose:"root",shipEffect:effect},
          prompt:`${interactive
            ? "Служебная инициализация чата. Ответь только READY. Не используй инструменты и не выполняй действий."
            : prompt}\n\n<!-- ${rootMarker(runId,effect)} -->`,
        });
        return thread.id;
      },
      async turn(threadId,effect,phase,state,prompt) {
        const row=store.getRunByRoot(threadId);
        const assignment=state.assignments.conductor;
        if (!row || row.state.rootThreadId !== threadId || row.state.projectId !== state.projectId ||
            row.state.route?.rootFlow?.request !== state.route?.rootFlow?.request || !assignment ||
            !(phase === "interactive" ? interactiveRoot(row.state, assignment) :
              phase === "read" && rootReadAttested(state,assignment)))
          throw new NotSent("Ход корня не допущен");
        if (phase === "interactive") {
          try { await checkInteractiveRootProfile(row.state); }
          catch (error) {
            throw new NotSent("Не подтверждены настройки того же корня. " + String(error));
          }
        }
        try { store.effects.checkOpen(row.id); }
        catch { throw new NotSent("Выдача уже остановлена"); }
        if (current.systemPaused) throw new NotSent("Ship на паузе");
        if (phase === "interactive") {
          const fresh = store.getRun(row.id)!.state;
          driver.assertAutoConsent(row.id, fresh);
          checkInteractiveRootDispatch(fresh);
        }
        await bb.sdk.threads.send({threadId,mode:"start",
          input:[{type:"text",text:`${prompt}\n\n<!-- ${rootMarker(row.id,effect)} -->`,mentions:[]}],
        });
      },
      async lookup(runId,effect) {
        const row=store.getRun(runId);
        if (!row || (effect !== "root-create" && effect !== "root-init")) return null;
        const threads=await bb.sdk.threads.list({projectId:row.projectId,originPluginId:"ship",includeHidden:true,limit:200});
        if (!threads.length || threads.length>=200) return null;
        const ids=new Set(threads.filter(t=>t.projectId===row.projectId && !t.parentThreadId).map(t=>t.id));
        const meta=await bb.sdk.threads.experimental_listPluginMetadata({threadIds:[...ids]});
        const found=meta.threads.filter(t=>ids.has(t.threadId) && t.metadata.shipRunId===runId &&
          t.metadata.shipPurpose==="root" && t.metadata.shipEffect===effect);
        return found.length===1 ? found[0].threadId : null;
      },
      async receipt(threadId,effect) {
        const row=store.getRunByRoot(threadId);
        const assignment=row?.state.assignments.conductor;
        if (!row || !assignment) return null;
        const interactive = interactiveRoot(row.state, assignment);
        if (!interactive && !rootReadAttested(row.state,assignment)) return null;
        const result=rootTurnOutput(await effectEvents(threadId),rootMarker(row.id,effect),interactive);
        return result && {...result,readOnly:!interactive, ...(interactive ? {interactive:true} : {})};
      },
    },
    interactiveSolo: {
      activeLimit: activeRunsLimit,
      checkRootProfile: checkInteractiveRootProfile,
      catalog: soloCatalog,
      checkWorktree: (state, head) => hostClient.call("checkSoloWorktree",
        {repo:state.repoPath, cwd:state.slicePath, branch:state.sliceBranch, head}, {hostId:state.hostId}),
    },
    soloText: {
      // SDK 0.6.255 returns a value with no authenticated human provenance.
      confirmOwner: async () => null,
      offer: operation => { void offerSolo(operation); },
      catalog: soloCatalog,
      apply: (state,operation,publish) => hostClient.call("applySoloText",
        {cwd:state.repoPath,operation,publish}, {hostId:state.hostId}),
    },
    guarded: {
      // No supported SDK capability currently attests thread isolation.
      allowed: () => false,
      verifyLogic: builtinLogicVerifier,
      ...(liveEvidence.length
        ? {
            text: async (kind, text, signal, hostId) => {
              if (!compatible(liveEvidence, hostId) || current.systemPaused)
                throw Error("Нет допуска или включена пауза");
              signal.throwIfAborted();
              return hostClient.call(
                "analyzeText",
                { kind, text, hostId },
                { hostId, timeoutMs: 30000 },
              );
            },
          }
        : {}),
      inspect: (hostId, cwd, base, head) =>
        hostClient.call("inspectCandidate", { cwd, base, head }, { hostId }),
    },
    now: () => Date.now(),
    log: (level, message) => bb.log[level](message),
    host,

    validateAssignment: (assignment, projectId, hostId, strict) =>
      validateRoleAssignment(assignment, projectId, hostId, strict),
    rememberAssignments: (changes) => rememberRoleChoices(changes),
    preferredAssignment: (role, projectId, hostId, fallback) =>
      preferredRoleAssignment(role, projectId, hostId, fallback),

    async spawnThread(request: ChipSpawnRequest) {
      const state = store.getRun(request.metadata.shipRunId)?.state;
      const protectedRun = state?.route;
      const ordinaryFull = !protectedRun && state?.reviewOptions?.route === "Full Ship";
      if (protectedRun && !runtime.guarded?.allowed(request.role, request.assignment))
        throw new NotSent("Профиль роли не подтверждён");
      const assignment = request.assignment;
      if (protectedRun?.rootFlow && /astra/i.test(assignment.model ?? "") &&
          !["conductor","architect","co-pilot","senior"].includes(request.role))
        throw new NotSent("Astra допущена только для аналитических и стратегических ролей");
      if (protectedRun?.rootFlow && request.role === "writer" &&
          (!codeAssignmentAllowed(assignment.provider,assignment.model ?? "",assignment.reasoningLevel ?? "",
            protectedRun.mode === "full_ship" || protectedRun.mode === "team") ||
           !await soloCatalog(assignment,request.projectId,request.hostId)))
        throw new NotSent("Не подтверждён назначенный профиль Writer в каталоге");

      // Провайдеры BB поддерживают разные режимы доступа (например, Pi — только full).
      // Приводим назначение к возможностям провайдера, а не падаем на 400.
      let permissionMode = assignment.permissionMode;
      try {
        const providers = await bb.sdk.providers.list({hostId:request.hostId});
        const info = providers.find((p) => p.id === assignment.provider);
        const modes = info?.capabilities?.permissionModes;
        if (ordinaryFull) {
          if (permissionMode && !modes?.includes(permissionMode))
            throw new NotSent("Выбранные разрешения роли недоступны");
        } else if (modes && modes.length > 0) {
          if (!permissionMode || !modes.includes(permissionMode)) {
            // Детерминированный кондижёр не может отвечать на запросы
            // подтверждения агента, поэтому всем ролям — полный доступ
            // в пределах их одноразового worktree (сливается только ветка
            // исполнителя).
            const preferred = ["full", "auto", "accept-edits"];
            const picked =
              preferred.find((mode) =>
                (modes as readonly string[]).includes(mode),
              ) ?? modes[0];
            permissionMode = picked as typeof permissionMode;
          }
        }
      } catch (error) {
        if (ordinaryFull) throw new NotSent(error instanceof Error ? error.message : "Каталог провайдеров недоступен");
        // если каталог провайдеров недоступен, пробуем как назначено
      }
      if (protectedRun) {
        try{store.effects.checkOpen(request.metadata.shipRunId)}catch{throw new NotSent("Выдача уже остановлена")}
        if (
          current.systemPaused ||
          !runtime.guarded?.allowed(request.role, assignment) ||
          permissionMode !== assignment.permissionMode ||
          permissionMode === "full"
        )
          throw new NotSent("Запрещена подмена полномочий");
      }
      const base = {
        projectId: request.projectId,
        title: request.title,
        ...(request.parentThreadId
          ? {
              parentThreadId: request.parentThreadId,
              parentNotifications: "off" as const,
            }
          : {}),
        providerId: assignment.provider,
        ...(assignment.model ? { model: assignment.model } : {}),
        ...(assignment.reasoningLevel
          ? { reasoningLevel: assignment.reasoningLevel }
          : {}),
        ...(permissionMode ? { permissionMode } : {}),
        environment: {
          type: "host" as const,
          hostId: request.hostId,
          workspace: {
            type: "unmanaged" as const,
            path: request.worktreePath,
            branch: { kind: "existing" as const, name: request.branch },
          },
        },
        visibility: request.visible ? ("visible" as const) : ("hidden" as const),
        pluginMetadata: request.metadata,
      };
      if (request.attachments && request.attachments.length > 0) {
        const input = [
          {
            type: "text" as const,
            text: request.prompt,
            mentions: [],
          },
          ...request.attachments.map((att) =>
            att.type === "localImage"
              ? {
                  type: "localImage" as const,
                  path: att.path,
                  ...(att.sourceProjectId
                    ? { sourceProjectId: att.sourceProjectId }
                    : {}),
                }
              : {
                  type: "localFile" as const,
                  path: att.path,
                  ...(att.name ? { name: att.name } : {}),
                  ...(att.mimeType ? { mimeType: att.mimeType } : {}),
                  ...(att.sizeBytes !== undefined
                    ? { sizeBytes: att.sizeBytes }
                    : {}),
                  ...(att.sourceProjectId
                    ? { sourceProjectId: att.sourceProjectId }
                    : {}),
                },
          ),
        ];
        const thread = await bb.sdk.threads.spawn({ ...base, input });
        return thread.id;
      }
      const thread = await bb.sdk.threads.spawn({
        ...base,
        prompt: request.prompt,
      });
      return thread.id;
    },

    async sendOnce(threadId, marker, text, beforeSend) {
      if (store.getRunByRoot(threadId)?.state.route?.rootFlow)
        throw new NotSent("Защищённому корню нужен подтверждённый фазовый порт");
      const timeline = await bb.sdk.threads.timeline({ threadId });
      if (JSON.stringify(timeline).includes(marker)) return;
      if (beforeSend) await beforeSend();
      const chip = store.getChipByThread(threadId);
      if (chip && store.getRun(chip.runId)?.state.route) {
        checkSendAdmission(() => store.effects.checkOpen(chip.runId), current.systemPaused === true);
      }
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [
          {
            type: "text",
            text: `${text}\n\n<!-- ${marker} -->`,
            mentions: [],
          },
        ],
      });
    },

    async followupFinished(threadId, marker) {
      return followupFinished(await effectEvents(threadId), marker);
    },

    async findThreadByChip(runId, chipId) {
      const threads = await bb.sdk.threads.list({
        originPluginId: "ship",
        includeHidden: true,
        limit: 200,
      });
      if (threads.length === 0) return null;
      const ids = threads.map((thread) => thread.id);
      const metaRows = await bb.sdk.threads.experimental_listPluginMetadata({
        threadIds: ids,
      });
      const expectedChip=store.getChip(chipId);
      const protectedLookup=!!store.getRun(runId)?.state.route;
      const matches = metaRows.threads
        .filter((row) => {
          const m = row.metadata as Record<string, unknown>;
          const chip=expectedChip;
          return m.shipRunId === runId && m.shipChipId === chipId && ids.includes(row.threadId)
            && (!protectedLookup || (chip?.runId===runId && m.shipPurpose===chip.purpose && (m.shipPartId??null)===chip.partId));
        })
        .map((row) => row.threadId);
      return store.getRun(runId)?.state.route
        ? discovery(matches, threads.length < 200)
        : (matches[0] ?? null);
    },

    async threadStatus(threadId) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        let lastEventAt: number | null = null;
        let issue: string | null = null;
        let contextUsed: number | null = null;
        let contextWindow: number | null = null;
        try {
          const rows = await bb.sdk.threads.events.list({
            threadId,
            limit: 30,
            order: "desc",
          });
          const events = (Array.isArray(rows) ? rows : [])
            .slice()
            .sort(
              (a: { seq?: number }, b: { seq?: number }) =>
                Number(b.seq ?? 0) - Number(a.seq ?? 0),
            );
          if (events.length > 0) {
            const newest = events[0] as { createdAt?: number };
            if (typeof newest.createdAt === "number") {
              lastEventAt = newest.createdAt;
            }
          }
          const parseData = (data: unknown): Record<string, unknown> => {
            if (typeof data === "string") {
              try {
                const parsed = JSON.parse(data);
                return parsed && typeof parsed === "object"
                  ? (parsed as Record<string, unknown>)
                  : {};
              } catch {
                return {};
              }
            }
            return data && typeof data === "object"
              ? (data as Record<string, unknown>)
              : {};
          };
          const ctxEvent = events.find(
            (event: { type?: string }) =>
              event.type === "thread/contextWindowUsage/updated",
          );
          if (ctxEvent) {
            const usage = parseData(
              (ctxEvent as { data?: unknown }).data,
            ).contextWindowUsage as Record<string, unknown> | undefined;
            if (typeof usage?.usedTokens === "number") {
              contextUsed = usage.usedTokens;
            }
            if (typeof usage?.modelContextWindow === "number") {
              contextWindow = usage.modelContextWindow;
            }
          }
          const warning = events.find(
            (event: { type?: string }) =>
              event.type === "provider/warning" ||
              event.type === "provider/error" ||
              event.type === "system/error",
          );
          if (warning) {
            const warningSeq = Number((warning as { seq?: number }).seq ?? 0);
            const resolvedLater = events.some(
              (event: { seq?: number; type?: string }) =>
                Number(event.seq ?? 0) > warningSeq &&
                (event.type === "item/agentMessage/delta" ||
                  event.type === "turn/completed"),
            );
            if (!resolvedLater) {
              const data = parseData((warning as { data?: unknown }).data);
              const summary =
                data.summary ?? data.message ?? data.error ?? data.reason ?? "";
              const kind = String((warning as { type?: string }).type ?? "warning");
              issue = `${kind}: ${String(summary).slice(0, 400)}`;
            }
          }
        } catch {
          // события потока недоступны — остаёмся на статусе
        }
        return {
          status: thread.status,
          failedTurn: thread.failedTurn != null,
          updatedAt: typeof thread.updatedAt === "number" ? thread.updatedAt : null,
          lastEventAt,
          issue,
          contextUsed,
          contextWindow,
        };
      } catch {
        return null;
      }
    },

    async threadOutput(threadId) {
      try {
        const result = await bb.sdk.threads.output({ threadId });
        return result.output ?? "";
      } catch {
        return "";
      }
    },

    async readAttachment(projectId, path) {
      try {
        const result = await bb.sdk.projects.attachments.read({
          projectId,
          path,
        });
        return { base64: Buffer.from(result.bytes).toString("base64") };
      } catch (error) {
        bb.log.warn(
          `ship attachment read ${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
    },

    async stopThread(threadId) {
      try {
        await bb.sdk.threads.stop({ threadId });
      } catch (error) {
        bb.log.warn(
          `ship stop thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },

    publish(runId) {
      bb.realtime.publish(CHANGED, { runId });
    },

    gateOpened(gate) {
      void openGateInteraction(gate);
    },

    gateClosed(gateId) {
      const controller = gateControllers.get(gateId);
      if (controller) {
        gateControllers.delete(gateId);
        controller.abort();
      }
    },
  };

  const driver = new ShipDriver(store, runtime, config);

  const codexArchiveInFlight = new Set<string>();
  const codexArchivePreviews = new Map<string, {proof:string; expires:number}>();

  type ArchiveChip = ReturnType<typeof store.listChips>[number];
  function codexCandidate(state:RunState, chip:ArchiveChip) {
    const at = chip.meta.codexCleanupAt;
    if (!codexArchiveConfigured() || state.stage !== "done" || state.route?.closedUnknown ||
        typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0 ||
        typeof chip.meta.codexCleanupHead !== "string" || !/^[0-9a-f]{40}$/.test(chip.meta.codexCleanupHead) ||
        chip.meta.codexArchiveAttempt || !canRecordCodexCleanup(state,chip)) return;
    return {chipId:chip.id, threadId:chip.threadId!, path:chip.worktree!, eligibleAt:at + archiveRestMs};
  }

  async function checkCodexCandidate(runId:string, chipId:string) {
    const row = store.getRun(runId);
    const chip = store.getChip(chipId);
    const candidate = row && chip && codexCandidate(row.state, chip);
    if (!row || !chip || chip.runId !== runId || !candidate || candidate.eligibleAt > Date.now() ||
        current.systemPaused || store.effects.unresolved(runId).length ||
        store.listGates(runId).some(g=>g.status === "pending") ||
        store.listChips(runId).some(c=>["spawning","running","paused","blocked"].includes(c.status)) ||
        store.getRunByRoot(candidate.threadId) ||
        store.listTasks().some(task=>task.runId===runId && ["queued","running"].includes(task.status)))
      throw Error("Чип ещё не допущен к архивации в Codex");
    const threadId = candidate.threadId;
    const [thread, meta, descendants, interactions, queued, bg, forks, cascade] = await Promise.all([
      bb.sdk.threads.get({threadId}),
      bb.sdk.threads.experimental_listPluginMetadata({threadIds:[threadId]}),
      bb.sdk.threads.experimental_listDescendants({threadIds:[threadId],includeHidden:true,includeArchived:true}),
      bb.sdk.threads.interactions.list({threadId}),
      bb.sdk.threads.queuedMessages.list({threadId}),
      bb.sdk.threads.experimental_backgroundTasks.list({threadId}),
      bb.sdk.threads.list({sourceThreadId:threadId,includeHidden:true,limit:1}),
      bb.sdk.threads.experimental_listCascade({threadIds:[threadId],action:"archive"}),
    ]);
    const identity = meta.threads.length===1 && meta.threads[0].threadId===threadId && meta.threads[0].metadata;
    if (thread.id!==threadId || thread.providerId!=="codex" || thread.originPluginId!=="ship" ||
        thread.projectId!==row.projectId || thread.parentThreadId!==row.state.rootThreadId ||
        thread.status!=="idle" || thread.runtime.displayStatus!=="idle" || thread.pinnedAt!==null || thread.archivedAt!==null || thread.deletedAt!==null ||
        thread.sourceThreadId!==null || thread.lifecycleOwnerThreadId!==null || !thread.environmentId ||
        !identity || identity.shipRunId!==runId || identity.shipChipId!==chipId || identity.shipPurpose!==chip.purpose ||
        descendants.threads.length!==1 || descendants.threads[0].threadId!==threadId ||
        descendants.threads[0].descendantIds.length || forks.length ||
        cascade.threads.length!==1 || cascade.threads[0].threadId!==threadId || cascade.threads[0].cascadeThreadIds.length ||
        interactions.length || queued.length || bg.backgroundTasks.some(task=>!["completed","failed","killed"].includes(task.taskStatus)))
      throw Error("Поток занят, закреплён, переиспользован или его принадлежность не подтверждена");
    const env = await bb.sdk.environments.get({environmentId:thread.environmentId});
    if (env.hostId!==row.state.hostId || env.path!==candidate.path)
      throw Error("Рабочая копия BB не совпадает с чипом Ship");
    const events = await effectEvents(threadId, 1000);
    const evidence = oneShotCodexTurn(events,threadId,Date.now());
    if (!evidence) throw Error("Журнал BB не подтверждает один завершённый ход");
    const fresh = store.getChip(chipId);
    const freshRun = store.getRun(runId);
    if (!fresh || !freshRun || freshRun.updatedAt!==row.updatedAt ||
        JSON.stringify(fresh.meta)!==JSON.stringify(chip.meta) ||
        current.systemPaused || !codexCandidate(freshRun.state,fresh))
      throw Error("Состояние Ship изменилось во время проверки");
    return {chip:fresh, hostId:row.state.hostId, input:{
      ...evidence, worktree:candidate.path, repoPath:row.state.repoPath, branch:chip.branch!,savedHead:chip.meta.codexCleanupHead as string,
    }};
  }

  type CheckedCodexCandidate = Awaited<ReturnType<typeof checkCodexCandidate>>;

  function previewCodexCandidate(checked:CheckedCodexCandidate) {
    return hostClient.call("archiveCodexSession",checked.input,{hostId:checked.hostId,timeoutMs:18000});
  }

  async function archiveCheckedCodex(checked:CheckedCodexCandidate, confirm:string, by:"auto"|"owner") {
    const {chip, input,hostId} = checked;
    chip.meta.codexArchiveAttempt = Date.now();
    store.updateChip(chip);
    store.appendEvent(chip.runId,"codex_archive_started",{chipId:chip.id,threadId:input.threadId,by});
    try {
      const result = await hostClient.call("archiveCodexSession",{...input,confirm},{hostId,timeoutMs:18000});
      store.appendEvent(chip.runId,"codex_archive_result",{chipId:chip.id,status:result.status,by});
      return result;
    } catch (error) {
      store.appendEvent(chip.runId,"codex_archive_result",{chipId:chip.id,status:"unconfirmed",by});
      throw error;
    } finally {
      publishChanged();
    }
  }

  let codexAutoSweepRunning = false;
  async function sweepCodexArchive(signal:AbortSignal) {
    const since = codexAutoArchiveSince;
    if (!since || signal.aborted || current.systemPaused || codexAutoSweepRunning) return;
    codexAutoSweepRunning = true;
    try {
      for (const row of store.listRuns(500)) {
        if (row.createdAt < since || row.state.stage !== "done") continue;
        const chip = store.listChips(row.id).find(item => {
          const candidate = codexCandidate(row.state,item);
          return item.createdAt >= since && item.meta.codexAutoArchiveSince === since &&
            !item.meta.codexAutoArchiveSkippedAt && !codexArchiveInFlight.has(item.id) &&
            candidate && candidate.eligibleAt <= Date.now();
        });
        if (!chip) continue;
        codexArchiveInFlight.add(chip.id);
        const enabled = () => !signal.aborted && !current.systemPaused && codexAutoArchiveSince === since;
        function skip(reason:string) {
          if (!enabled()) return;
          const fresh = store.getChip(chip!.id);
          if (!fresh || fresh.meta.codexArchiveAttempt || fresh.meta.codexAutoArchiveSince!==since) return;
          fresh.meta.codexAutoArchiveSkippedAt = Date.now();
          store.updateChip(fresh);
          store.appendEvent(row.id,"codex_archive_skipped",{chipId:fresh.id,reason});
          publishChanged();
        }
        try {
          const checked = await checkCodexCandidate(row.id,chip.id);
          if (!enabled()) return;
          const preview = await previewCodexCandidate(checked);
          if (!enabled()) return;
          if (preview.status !== "ready" || !preview.proof) {
            skip(preview.status === "already" ? "Уже в архиве Codex" : "Нет подтверждённого предпросмотра");
            return;
          }
          const fresh = await checkCodexCandidate(row.id,chip.id);
          if (fresh.hostId !== checked.hostId || JSON.stringify(fresh.input) !== JSON.stringify(checked.input) ||
              fresh.chip.meta.codexAutoArchiveSince !== since) {
            skip("Состояние изменилось после предпросмотра");
            return;
          }
          if (enabled())
            await archiveCheckedCodex(fresh,preview.proof,"auto");
        } catch (error) {
          skip(error instanceof Error ? error.message.slice(0,300) : "Проверка не пройдена");
        } finally { codexArchiveInFlight.delete(chip.id); }
        return;
      }
    } catch {
      bb.log.warn("Ship: проверка кандидатов Codex прервана");
    } finally { codexAutoSweepRunning = false; }
  }

  // ---------------------------------------------------------------- views
  function runView(runId: string) {
    const row = store.getRun(runId);
    if (!row) return null;
    const state = row.state;
    const chips = store.listChips(runId);
    const chipById = new Map(chips.map((chip) => [chip.id, chip]));
    const gates = store.listGates(runId);
    const events = store.listEvents(runId, 60);
    const effects = store.effects.list(runId).filter((e) => e.state !== "cancelled");
    const route = state.route;
    const cost = effects.every((e) => e.actual !== null)
      ? effects.reduce((n, e) => n + e.actual!, 0)
      : null;
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      stage: state.stage,
      task: state.task,
      assignments: state.assignments,
      ...(route
        ? {
            route: {
              requested: route.requested,
              integration:!!route.integration,
              revision:route.revision,
              closedUnknown:!!route.closedUnknown,
              uncertain: route.closedUnknown ? [route.closedUnknown] : effects.filter(e=>
                ((!e.thread || e.kind === "followup" || e.kind === "root") && ["sending","unknown"].includes(e.state)) ||
                (route.rootFlow?.interactive && e.kind === "root" && e.state === "running" &&
                  (state.stage === "stop_requested" || current.systemPaused)))
                .map(e=>e.id),
              mode: route.rootFlow ? route.rootFlow.selected ?? ("auto" as const) : route.mode,
              ...(route.rootFlow ? {rootChoice:route.rootFlow.phase === "choice",
                ...(route.rootFlow.question ? {rootQuestion:route.rootFlow.question} : {}),
                ...(route.rootFlow.decisions.at(-1)?.verificationNotes
                  ? {verificationNotes:route.rootFlow.decisions.at(-1)!.verificationNotes} : {})} : {}),
              ...(route.rootFlow?.interactive ? {interactiveSolo: {
                ...(route.rootFlow.interactive.candidate
                  ? {candidate: route.rootFlow.interactive.candidate} : {}),
                canRecoverAutoChoice: driver.canRecoverAutoChoice(runId, state),
                canRevokeAuto: !!route.rootFlow.autoGrant && !route.rootFlow.autoGrant.revoked &&
                  !["done","stopped","stop_requested"].includes(state.stage),
                canAccept: state.stage === "blocked" && !!route.rootFlow.interactive.candidate &&
                  !current.systemPaused && !route.rootFlow.reviewFromRoot && !route.rootFlow.interactive.accepted &&
                  !store.effects.unresolved(runId).length,
                ...(route.rootFlow.interactive.candidate && route.rootFlow.selected === "solo" && state.stage === "blocked"
                  ? {reviewBlocked:driver.interactiveReviewFailure(state)} : {}),
                interrupted: !!route.rootFlow.interactive.interrupted,
                retryWithoutChanges: driver.canRetrySoloWithoutChanges(runId, state),
                notSent: !!route.rootFlow.interactive.notSent,
                permissionMode: route.rootFlow.interactive.permissionMode,
              }} : {}),
              risk: route.risk,
              reason: route.reason,
              rules: route.rules,
              limit: policy(state.reviewOptions).limit,
              calls: effects.length,
              maxCalls: route.maxCalls,
              cost,
              ...(route.blocked ? { blocked: route.blocked } : {}),
              ...(route.report ? { report: route.report } : {}),
            },
          }
        : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      sliceBranch: state.sliceBranch,
      slicePath: state.slicePath,
      baseSha: state.baseSha,
      rootThreadId: state.rootThreadId ?? null,
      error: state.error ?? null,
      summary: state.done?.summary ?? null,
      pricing: deepseekFlashPrice(),
      waitReason: runWaitReason(state),
      archivedAt: state.archivedAt ?? null,
      archive: state.archive ?? null,
      parts: state.parts.map((part) => ({
        id: part.id,
        title: part.title,
        status: part.status,
        attempts: part.attempts,
        dependsOn: part.dependsOn ?? [],
        branch: part.branch ?? null,
        worktree: part.worktree ?? null,
        writerThreadId: part.writerChipId
          ? (chipById.get(part.writerChipId)?.threadId ?? null)
          : null,
        reviewThreadId: part.reviewChipId
          ? (chipById.get(part.reviewChipId)?.threadId ?? null)
          : null,
        findings: part.findings ?? [],
      })),
      ...(codexArchiveConfigured() ? {codexArchiveCandidates:chips.flatMap(chip=>{
        const candidate = codexCandidate(state,chip);
        return candidate ? [candidate] : [];
      })} : {}),
      chips: chips.map((chip) => ({
        id: chip.id,
        role: chip.role,
        purpose: chip.purpose,
        partId: chip.partId,
        status: chip.status,
        threadId: chip.threadId,
        title: String(chip.meta.title ?? chip.id),
      })),
      debtTasks: Object.values(state.reviewHistory ?? {}).flatMap(
        ({ debt }) => {
          if (!debt?.integrated) return [];
          const title =
            "Долг Ship " + runId + " · " + debt.part + " · " + debt.gate;
          return [
            {
              title,
              description: JSON.stringify(debt, null, 2).slice(0, 20000),
              projectId: state.projectId,
              existing: store
                .listTasks(state.projectId)
                .some((t) => t.title === title),
            },
          ];
        },
      ),
      reviewReport: JSON.stringify(
        {
          route: route
            ? {
                initial: route.initialMode,
                actual: route.rootFlow ? route.rootFlow.selected ?? null : route.mode,
                rootDecisions: route.rootFlow?.decisions,
                changes: route.history,
                roles: state.assignments,
                started: chips.filter((c) => c.threadId).length,
                omitted: route.omitted,
                verified: route.evidence,
                accepted: route.accepted,
                dispatch: effects,
                elapsedMs: (state.done?.finishedAt ?? row.updatedAt) - row.createdAt,
                ownerDecisions: gates.filter((g) => g.response).length,
              }
            : undefined,
          debt: Object.values(state.reviewHistory ?? {}).flatMap((h) =>
            h.debt ? [h.debt] : [],
          ),
          work: chips.map((c, i) => ({
            stage:
              c.purpose === "part_review"
                ? chips
                    .slice(0, i)
                    .some(
                      (x) => x.purpose === c.purpose && x.partId === c.partId,
                    )
                  ? "repeat_review"
                  : "first_review"
                : c.purpose === "writer"
                  ? "implementation"
                  : c.purpose === "advice"
                    ? "escalation"
                    : c.purpose,
            part: c.partId,
            model: (c.meta.assignment as { model?: string } | undefined)?.model,
            elapsedMs: c.updatedAt - c.createdAt,
            tokens: c.meta.tokens ?? null,
            cost: c.meta.costUsd ?? null,
          })),
          parts: Object.entries(state.reviewHistory ?? {}).map(([part, h]) => ({
            part,
            calls: h.calls,
            fixes: h.fixes,
            errors: h.errors,
            escalations: h.escalations,
            repeats: h.repeats,
            extra: h.extra,
            decisions: h.decisions,
            levels: h.reviews.flatMap((r) =>
              r.verdict.findings.map((f) => f.severity),
            ),
          })),
        },
        null,
        2,
      ),
      gates: gates.map((gate) => ({
        id: gate.id,
        kind: gate.kind,
        status: gate.status,
        payload: showWriter(gate,{...gate.payload}),
        response: gate.response,
        createdAt: gate.createdAt,
        resolvedAt: gate.resolvedAt,
      })),
      events: events.map((event) => ({
        seq: event.seq,
        type: event.type,
        at: event.at,
        data: event.data,
      })),
    };
  }

  function runWaitReason(state: {
    stage: string;
    conductor?: unknown;
    advice?: { kind: string; reason: string };
    question?: unknown;
    holdSkipped?: boolean;
    leaseWaitNoted?: boolean;
    diskWaitNoted?: boolean;
  }): string | null {
    if (
      current.systemPaused === true &&
      state.stage !== "done" &&
      state.stage !== "stopped"
    ) {
      return "Пауза Ship";
    }
    if (state.conductor) return "Ждёт экономичного дирижёра";
    if (state.advice) {
      return state.advice.kind === "economic"
        ? "Ждёт экономичного дирижёра"
        : "Ждёт стратегического советника";
    }
    if (state.question) return "Ждёт ответа владельца";
    if (state.holdSkipped) return "Пауза (hold)";
    if (state.leaseWaitNoted) return "Ждёт бронь памяти";
    if (state.diskWaitNoted) return "Мало свободного диска";
    if (state.stage.endsWith("_gate") || state.stage === "blocked") {
      return "Ждёт решения владельца";
    }
    return null;
  }

  function stateSnapshot() {
    // Активные и неархивированные завершённые показываем все (в пределах
    // разумного лимита), архив — последние 50; архив не вытесняет активные.
    const rows = store.listRuns(500, true);
    const activeRows = rows.filter((row) => !row.state.archivedAt);
    const archivedRows = rows
      .filter((row) => Boolean(row.state.archivedAt))
      .slice(0, 50);
    const runs = [...activeRows, ...archivedRows]
      .map((row) => runView(row.id))
      .filter((view): view is NonNullable<typeof view> => view !== null);
    const cfg = config();
    const roles: Record<
      string,
      NonNullable<typeof cfg.defaultAssignments.architect>
    > = {};
    for (const [key, value] of Object.entries(cfg.defaultAssignments)) {
      if (value) roles[key] = value;
    }
    return {
      runs,
      defaults: {
        roles,
        modelRatings: rankModelPreferences(modelPreferences).slice(0, 100),
        autoEnabled:current.autoEnabled===true,
        adaptiveRoutesEnabled:current.adaptiveRoutesEnabled===true,
        routeProjects: cfg.routing?.projects ?? {},
        verifyCommands: cfg.defaultVerifyCommands,
        maxParallel: cfg.defaultMaxParallel,
        projectId: current.projectId ?? null,
      },
    };
  }

  async function resolveProject(projectId?: string): Promise<ProjectInfo> {
    const id = projectId ?? current.projectId;
    if (!id) {
      throw new Error(
        "Не задан проект: укажите projectId или настройку «Проект по умолчанию»",
      );
    }
    const project = await bb.sdk.projects.get({ projectId: id });
    const source =
      project.sources.find((candidate) => candidate.isDefault) ??
      project.sources[0];
    if (!source) throw new Error("У проекта нет локальной рабочей копии");
    return {
      projectId: project.id,
      name: project.name,
      repoPath: source.path,
      hostId: source.hostId,
    };
  }

  // ------------------------------------------------------------- доска задач
  // Доска задач и Пульт: синхронизация статусов задач со стадиями запусков,
  // очередь с лимитом одновременных запусков, импорт из BD и память машины.

  function publishChanged(): void {
    bb.realtime.publish(CHANGED, {});
  }

  let bdSyncing = false;
  /**
   * Обратная запись итога в BD (как обязательный BD-контур Herdr): после
   * принятого запуска карточка получает комментарий с итогом, веткой и SHA
   * и закрывается. Повтор и перезагрузка не дублируют комментарий.
   */
  async function syncBdOutcomes(): Promise<void> {
    if (bdSyncing || current.bdAutoSync === false) return;
    const pending = store
      .listTasks()
      .filter(
        (task) =>
          task.bdId !== null &&
          task.bdId !== undefined &&
          task.status === "done" &&
          task.runId !== null &&
          !task.bdSyncedAt,
      );
    if (pending.length === 0) return;
    bdSyncing = true;
    let changed = false;
    try {
      for (const task of pending) {
        const run = task.runId ? store.getRun(task.runId) : null;
        if (!run || run.state.stage !== "done" || run.state.route) continue;
        const bdId = task.bdId as string;
        const project = await resolveProject(task.projectId);
        const marker = `Ship ${run.id}`;
        const resultSha =
          run.state.done?.resultSha ?? run.state.done?.commit ?? "";
        const summary = run.state.done?.summary ?? "Принято";
        const text = `${marker}: ${summary}. Ветка: ${run.state.sliceBranch}${resultSha ? `, SHA: ${resultSha}` : ""}`;
        try {
          const show = await host.runCommand(
            project.hostId,
            project.repoPath,
            `bd show ${shellQuote(bdId)} --json`,
            60_000,
          );
          const alreadyCommented =
            show.exitCode === 0 && show.stdout.includes(marker);
          if (!alreadyCommented) {
            const comment = await host.runCommand(
              project.hostId,
              project.repoPath,
              `bd comments add ${shellQuote(bdId)} ${shellQuote(text)}`,
              60_000,
            );
            if (comment.exitCode !== 0 || comment.timedOut) {
              throw new Error(
                comment.stderr.trim() ||
                  `bd comments add: код ${comment.exitCode}`,
              );
            }
          }
          const close = await host.runCommand(
            project.hostId,
            project.repoPath,
            `bd close ${shellQuote(bdId)} --reason ${shellQuote(marker)}`,
            60_000,
          );
          const fresh = store.getTask(task.id);
          if (!fresh) continue;
          if (close.exitCode === 0 && !close.timedOut) {
            store.updateTask({
              ...fresh,
              bdSyncedAt: Date.now(),
              bdSyncError: null,
            });
          } else {
            store.updateTask({
              ...fresh,
              bdSyncError:
                close.stderr.trim() || `bd close: код ${close.exitCode}`,
            });
          }
          changed = true;
        } catch (error) {
          const fresh = store.getTask(task.id);
          if (fresh) {
            store.updateTask({
              ...fresh,
              bdSyncError:
                error instanceof Error ? error.message : String(error),
            });
            changed = true;
          }
        }
      }
    } finally {
      bdSyncing = false;
      if (changed) publishChanged();
    }
  }

  let projectsCache: { at: number; projects: ProjectOption[] } | null = null;

  async function listProjects(): Promise<ProjectOption[]> {
    if (projectsCache && Date.now() - projectsCache.at < 30_000) {
      return projectsCache.projects;
    }
    try {
      const rows = await bb.sdk.projects.list({});
      const projects = rows.map((row) => ({ id: row.id, name: row.name }));
      projectsCache = { at: Date.now(), projects };
      return projects;
    } catch (error) {
      bb.log.warn(`ship: список проектов недоступен: ${String(error)}`);
      return projectsCache?.projects ?? [];
    }
  }

  function taskView(task: TaskRow, projects?: ProjectOption[]): TaskView {
    const run = task.runId ? store.getRun(task.runId) : null;
    const projectName = projects?.find(
      (option) => option.id === task.projectId,
    )?.name;
    return {
      id: task.id,
      ...((run?.state.route?.mode || task.executionMode || config().routing?.projects?.[task.projectId]?.mode || current.autoEnabled)
        ? {executionMode:(run?.state.route?.rootFlow ? run.state.route.rootFlow.selected ?? "auto" : run?.state.route?.mode)??task.executionMode??config().routing?.projects?.[task.projectId]?.mode??"auto" as const}:{}),
      title: task.title,
      description: task.description,
      projectId: task.projectId,
      ...(projectName ? { projectName } : {}),
      bdId: task.bdId,
      priority: task.priority,
      status: task.status,
      runId: task.runId,
      runStage: run ? run.state.stage : null,
      rootThreadId: run?.state.rootThreadId ?? null,
      verifyCommands: task.verifyCommands,
      baseBranch: task.baseBranch,
      maxParallel: task.maxParallel,
      error: task.error,
      waitReason: run ? runWaitReason(run.state) : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
    };
  }

  // Задачи, чей запуск ещё создаётся (driver.start в полёте): syncTasks их
  // не трогает, иначе пауза подготовки (worktree, бронь памяти) выглядела бы сбоем.
  const launchingTasks = new Set<string>();

  function syncTasks(): void {
    const now = Date.now();
    let changed = false;
    for (const task of store.listTasks()) {
      if (task.status !== "running" && task.status !== "waiting_gate") continue;
      if (launchingTasks.has(task.id)) continue;
      if (!task.runId) {
        // running без запуска дольше 2 минут: процесс прерван (перезагрузка плагина).
        if (
          task.status === "running" &&
          task.startedAt !== null &&
          now - task.startedAt > 120_000
        ) {
          store.updateTask({
            ...task,
            status: "failed",
            error: "Запуск не создан за 2 минуты: работа планировщика была прервана",
            finishedAt: now,
          });
          changed = true;
        }
        continue;
      }
      const run = store.getRun(task.runId);
      if (!run) continue;
      const pendingGates = store
        .listGates(task.runId)
        .filter((gate) => gate.status === "pending").length;
      const next = mapRunToTaskStatus({
        stage: run.state.stage,
        pendingGates,
      });
      if (next !== task.status) {
        const finished = next === "done" || next === "stopped";
        store.updateTask({
          ...task,
          status: next,
          error: next === "done" ? null : task.error,
          finishedAt: finished ? now : task.finishedAt,
        });
        changed = true;
      }
    }
    if (changed) publishChanged();
  }

  function activeRunCount(): number {
    let count = store.activeRuns();
    // Запуск ещё не создан, но задача уже помечена running — считаем активной.
    for (const task of store.listTasks()) {
      if (task.status === "running" && !task.runId) count += 1;
    }
    return count;
  }

  async function launchTaskRun(task: TaskRow): Promise<string> {
    if (launchingTasks.has(task.id)) {
      throw new Error(`Задача ${task.id} уже запускается`);
    }
    launchingTasks.add(task.id);
    try {
      const project = await resolveProject(task.projectId);
      // Задача хранит роли как Partial<Record<RoleName, ...>> (тот же Assignments,
      // что в задачах); драйвер принимает StartInput — приводим без потери полей.
      const input: StartInput = {
        task: task.description.trim() ? task.title + "\n" + task.description : task.title,
        executionMode: task.executionMode,
        ...(task.assignments
          ? { assignments: task.assignments as StartInput["assignments"] }
          : {}),
        ...(task.verifyCommands.length > 0
          ? { verifyCommands: task.verifyCommands }
          : {}),
        ...(task.baseBranch ? { baseBranch: task.baseBranch } : {}),
        ...(task.maxParallel ? { maxParallel: task.maxParallel } : {}),
      };
      const runId = await driver.start(input, project, {
        id: task.id,
        updatedAt: task.updatedAt,
        maxActive: activeRunsLimit(),
      });
      if (task.assignments)
        await rememberStartAssignments(
          task.assignments as Partial<Assignments>,
          store.getRun(runId)?.state.assignments,
        );
      bb.realtime.publish(CHANGED, { runId });
      return runId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fresh = store.getTask(task.id);
      if (error instanceof AdmissionError && fresh?.status==="queued" && fresh.updatedAt===task.updatedAt){
        store.updateTask({...fresh,status:"failed",error:message,finishedAt:Date.now()});
        publishChanged();
      } else if (fresh && fresh.status === "running" && !fresh.runId) {
        store.updateTask({
          ...fresh,
          status: "failed",
          error: `Запуск не удался: ${message}`,
          finishedAt: Date.now(),
        });
        publishChanged();
      }
      throw error;
    } finally {
      launchingTasks.delete(task.id);
    }
  }

  let scheduling = false;
  let reschedule = false;

  async function runScheduler(): Promise<void> {
    syncTasks();
    if (current.systemPaused === true) return;
    if (current.queuePaused) {
      // Активные запуски завершаются, новые из очереди не стартуем.
      return;
    }
    if (await readHoldActive()) {
      // Общая пауза Herdr/владельца имеет приоритет над очередью.
      return;
    }
    let active = activeRunCount();
    while (active < activeRunsLimit()) {
      const task = pickNextTask(store.listTasks());
      if (!task) break;
      try {
        await launchTaskRun(task);
        active = activeRunCount();
      } catch (error) {
        if(error instanceof AdmissionError && store.getTask(task.id)?.status==="failed")continue;
        // Падающая задача не должна зациклить планировщик: разбираем вручную.
        bb.log.error(
          `ship scheduler: запуск задачи ${task.id} не удался: ${String(error)}`,
        );
        break;
      }
    }
  }

  // Single-flight: пока цикл идёт, новое событие запоминается и повторяет kick.
  function kickScheduler(): void {
    if (scheduling) {
      reschedule = true;
      return;
    }
    scheduling = true;
    void runScheduler()
      .catch((error) => bb.log.error(`ship scheduler failed: ${String(error)}`))
      .finally(() => {
        scheduling = false;
        if (reschedule) {
          reschedule = false;
          kickScheduler();
        }
      });
  }

  async function createTask(
    input: z.infer<typeof shipTasksCreateInputSchema>,
  ): Promise<TaskView> {
    const now = Date.now();
    const row: TaskRow = {
      id: `task-${randomUUID().slice(0, 8)}`,
      executionMode: input.executionMode,
      title: input.title,
      description: input.description ?? "",
      projectId: input.projectId,
      bdId: input.bdId ?? null,
      priority: input.priority ?? "P2",
      status: "backlog",
      runId: null,
      verifyCommands: input.verifyCommands ?? [],
      baseBranch: input.baseBranch ?? null,
      maxParallel: input.maxParallel ?? null,
      assignments: input.assignments ?? null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    };
    store.insertTask(row);
    publishChanged();
    return taskView(row);
  }

  async function updateTaskFields(
    input: z.infer<typeof shipTasksUpdateInputSchema>,
  ): Promise<TaskView> {
    const task = store.getTask(input.taskId);
    if (!task) throw new Error(`Задача ${input.taskId} не найдена`);
    const updated: TaskRow = {
      ...task,
      executionMode: input.executionMode ?? task.executionMode,
      title: input.title ?? task.title,
      description: input.description ?? task.description,
      priority: input.priority ?? task.priority,
      projectId: input.projectId ?? task.projectId,
      bdId: input.bdId === undefined ? task.bdId : input.bdId,
      verifyCommands: input.verifyCommands ?? task.verifyCommands,
      baseBranch: input.baseBranch === undefined ? task.baseBranch : input.baseBranch,
      maxParallel:
        input.maxParallel === undefined ? task.maxParallel : input.maxParallel,
    };
    store.updateTask(updated);
    publishChanged();
    return taskView(updated);
  }

  function deleteTaskById(taskId: string): void {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Задача ${taskId} не найдена`);
    if (task.status === "running" || task.status === "waiting_gate") {
      throw new Error("Сначала остановите запуск");
    }
    store.deleteTask(taskId);
    publishChanged();
  }

  function requireActiveRunFree(task: TaskRow): void {
    if (task.status === "running" || task.status === "waiting_gate") {
      throw new Error("У задачи уже есть активный запуск");
    }
    if (task.status === "done") {
      throw new Error("Задача уже выполнена — создайте новую для повтора");
    }
    if (task.runId) {
      const run = store.getRun(task.runId);
      if(run?.state.route?.closedUnknown)throw Error("Исход предыдущего вызова не подтверждён");
      if (run && run.state.stage !== "done" && run.state.stage !== "stopped") {
        throw new Error("У задачи уже есть активный запуск");
      }
    }
  }

  function queueTaskById(taskId: string): TaskView {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Задача ${taskId} не найдена`);
    if (task.status !== "queued") {
      // В очередь ставим только backlog/failed/stopped с завершённым запуском.
      if (
        task.status !== "backlog" &&
        task.status !== "failed" &&
        task.status !== "stopped"
      ) {
        throw new Error("В очередь можно ставить задачи из backlog, failed или stopped");
      }
      requireActiveRunFree(task);
      store.updateTask({ ...task, status: "queued" });
      publishChanged();
    }
    kickScheduler();
    const fresh = store.getTask(taskId);
    return taskView(fresh ?? task);
  }

  function unqueueTaskById(taskId: string): TaskView {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Задача ${taskId} не найдена`);
    if (task.status === "queued") {
      store.updateTask({ ...task, status: "backlog" });
      publishChanged();
    }
    const fresh = store.getTask(taskId);
    return taskView(fresh ?? task);
  }

  async function startTaskById(
    taskId: string,
  ): Promise<{ runId?: string; queued: boolean; task: TaskView }> {
    syncTasks();
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Задача ${taskId} не найдена`);
    // Ручной старт возможен из backlog/queued/failed/stopped (running — запуск уже идёт).
    if (
      task.status !== "backlog" &&
      task.status !== "queued" &&
      task.status !== "failed" &&
      task.status !== "stopped"
    ) {
      throw new Error(
        task.status === "done"
          ? "Задача уже выполнена — создайте новую для повтора"
          : "У задачи уже есть активный запуск",
      );
    }
    requireActiveRunFree(task);
    if (activeRunCount() < activeRunsLimit()) {
      // Ручной запуск не блокируется паузой очереди.
      const runId = await launchTaskRun(task);
      const fresh = store.getTask(taskId);
      return {
        runId,
        queued: false,
        task: taskView(fresh ?? { ...task, runId }),
      };
    }
    store.updateTask({ ...task, status: "queued" });
    publishChanged();
    kickScheduler();
    const fresh = store.getTask(taskId);
    return { queued: true, task: taskView(fresh ?? { ...task, status: "queued" }) };
  }

  async function importBdTasks(
    projectId: string,
  ): Promise<{ imported: number; skipped: number }> {
    const project = await resolveProject(projectId);
    const result = await host.runCommand(
      project.hostId,
      project.repoPath,
      "bd list --status open --json",
      60_000,
    );
    if (result.timedOut) {
      throw new Error("bd list: превышен таймаут 60 секунд");
    }
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr.trim() || `bd list завершился с кодом ${result.exitCode}`,
      );
    }
    const rows = parseBdList(result.stdout);
    const fresh = dedupeBdTasks(store.listTasks(projectId), rows, projectId);
    const now = Date.now();
    for (const row of fresh) {
      store.insertTask({
        id: `task-${randomUUID().slice(0, 8)}`,
        title: row.title || row.bdId,
        description: row.description,
        projectId,
        bdId: row.bdId,
        priority: `P${row.priority}` as TaskPriority,
        status: "backlog",
        runId: null,
        verifyCommands: [],
        baseBranch: null,
        maxParallel: null,
        assignments: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
      });
    }
    if (fresh.length > 0) publishChanged();
    return { imported: fresh.length, skipped: rows.length - fresh.length };
  }

  async function bdCreateForTask(taskId: string): Promise<string> {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Задача ${taskId} не найдена`);
    if (task.bdId) return task.bdId;
    const project = await resolveProject(task.projectId);
    const command = `bd create --silent --title ${shellQuote(task.title)} --description ${shellQuote(task.description)} --priority ${priorityNumber(task.priority)}`;
    const result = await host.runCommand(
      project.hostId,
      project.repoPath,
      command,
      60_000,
    );
    if (result.timedOut) {
      throw new Error("bd create: превышен таймаут 60 секунд");
    }
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr.trim() || `bd create завершился с кодом ${result.exitCode}`,
      );
    }
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const bdId = (lines[lines.length - 1] ?? "").split(/\s+/).pop() ?? "";
    if (!bdId) throw new Error("bd create не вернул id карточки");
    const fresh = store.getTask(taskId);
    if (fresh) store.updateTask({ ...fresh, bdId });
    publishChanged();
    return bdId;
  }

  function priorityNumber(priority: TaskPriority): number {
    const index = Number(priority.slice(1));
    return Number.isInteger(index) && index >= 0 && index <= 4 ? index : 2;
  }

  async function readMemoryState(): Promise<MemoryState> {
    let hostId: string | null = null;
    try {
      const projects = await listProjects();
      if (projects.length > 0) {
        hostId = (await resolveProject(projects[0].id)).hostId;
      }
    } catch {
      hostId = null;
    }
    if (!hostId) {
      try {
        const hosts = await bb.sdk.hosts.list({});
        hostId = hosts[0]?.id ?? null;
      } catch {
        hostId = null;
      }
    }
    if (!hostId) {
      return {
        available: false,
        leases: [],
        error: "Не найден хост для проверки памяти",
      };
    }
    try {
      const result = await host.runCommand(
        hostId,
        "/tmp",
        "mac-ram-lease status --json",
        20_000,
      );
      if (result.timedOut) {
        return { available: false, leases: [], error: "mac-ram-lease status: таймаут" };
      }
      if (result.exitCode !== 0) {
        return {
          available: false,
          leases: [],
          error:
            result.stderr.trim() ||
            `mac-ram-lease status завершился с кодом ${result.exitCode}`,
        };
      }
      return parseMemoryLeaseStatus(result.stdout);
    } catch (error) {
      return {
        available: false,
        leases: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function readHoldActive(): Promise<boolean> {
    const path = current.holdFilePath;
    if (!path || path.trim() === "") return false;
    let hostId: string | null = null;
    try {
      const projects = await listProjects();
      if (projects.length > 0) {
        hostId = (await resolveProject(projects[0].id)).hostId;
      }
    } catch {
      hostId = null;
    }
    if (!hostId) return false;
    try {
      const result = await host.readTextFile(hostId, expandHome(path));
      return result.exists;
    } catch {
      return false;
    }
  }

  async function pultState(): Promise<PultState> {
    syncTasks();
    const [projects, memory, holdActive] = await Promise.all([
      listProjects(),
      readMemoryState(),
      readHoldActive(),
    ]);
    const taskRows = store.listTasks();
    const tasks = taskRows.map((task) => taskView(task, projects));
    const runs = store
      .listRuns(300)
      .filter((row) => !row.state.archivedAt)
      .slice(0, 40)
      .map((row) => runView(row.id))
      .filter((view): view is NonNullable<typeof view> => view !== null);
    const activeCount = activeRunCount();
    const queuedCount = tasks.filter((task) => task.status === "queued").length;
    const systemPaused = current.systemPaused === true;
    const decision = explainNextTask(taskRows, {
      paused: current.queuePaused === true || systemPaused,
      holdActive: holdActive || systemPaused,
      activeCount,
      maxActiveRuns: activeRunsLimit(),
    });
    const minDiskFreeGb = Math.max(0, Number(current.minDiskFreeGb ?? 15));
    const diskFreeGb = memory.diskFreeGb ?? null;
    const disk = {
      freeGb: diskFreeGb,
      minFreeGb: minDiskFreeGb,
      ok:
        diskFreeGb === null || minDiskFreeGb <= 0 || diskFreeGb >= minDiskFreeGb,
    };
    const waiting: PultState["waiting"] = [];
    for (const run of runs) {
      if (run.stage === "done" || run.stage === "stopped") continue;
      const pendingGate = run.gates.some((gate) => gate.status === "pending");
      const reason =
        run.waitReason ??
        (pendingGate ? "Ждёт решения владельца" : null);
      if (reason !== null) {
        waiting.push({
          kind: "run",
          runId: run.id,
          slug: run.slug,
          title: run.title,
          reason,
        });
      }
    }
    if (systemPaused) {
      waiting.push({
        kind: "hold",
        reason:
          "Общая пауза Ship: активные ходы остановлены, бронь памяти снята. Нажмите «Продолжить Ship».",
      });
    } else if (decision.waitReason && queuedCount > 0) {
      waiting.push({ kind: "queue", reason: decision.waitReason });
    }
    if (!disk.ok && diskFreeGb !== null) {
      waiting.push({
        kind: "disk",
        reason: `Мало свободного диска: ${diskFreeGb.toFixed(1)} ГБ свободно, нужно ≥ ${minDiskFreeGb} ГБ`,
      });
    }
    return {
      projects,
      memory,
      disk,
      systemPaused,
      waiting,
      watchdog: store.getWatchdogState(),
      queue: {
        paused: current.queuePaused === true,
        holdActive,
        maxActiveRuns: activeRunsLimit(),
        activeCount,
        queuedCount,
        waitReason: decision.waitReason,
        nextTaskId: decision.next?.id ?? null,
        nextTaskTitle: decision.next?.title ?? null,
        nextReason: decision.reason,
      },
      runs,
      tasks,
    };
  }

  // ---------------------------------------------------------------- providers catalog
  let catalogCache: {
    at: number;
    data: { providers: ProviderCatalogEntry[] };
  } | null = null;

  async function providerCatalog(): Promise<{
    providers: ProviderCatalogEntry[];
  }> {
    if (catalogCache && Date.now() - catalogCache.at < 60_000) {
      return catalogCache.data;
    }
    const order = [
      "acp-antigravity",
      "acp-zcode",
      "agy",
      "acp-hermes-agent",
      "acp-opencode",
      "pi",
      "acp-glm-acp-agent",
      "codex",
      "claude-code",
      "acp-grok",
      "acp-omp",
      "acp-fx",
    ];
    let infos: Awaited<ReturnType<typeof bb.sdk.providers.list>> = [];
    try {
      infos = await bb.sdk.providers.list({});
    } catch (error) {
      bb.log.warn(`ship provider list failed: ${String(error)}`);
    }
    const sorted = [...infos]
      .filter((info) => info.available !== false)
      .sort((a, b) => {
        const ai = order.indexOf(a.id);
        const bi = order.indexOf(b.id);
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
    const providers: ProviderCatalogEntry[] = [];
    for (const info of sorted) {
      let models: ProviderCatalogEntry["models"] = [];
      try {
        const result = await bb.sdk.providers.models({
          providerId: info.id,
          ...(current.projectId ? { projectId: current.projectId } : {}),
        });
        models = result.models.map((model) => ({
          id: model.id,
          displayName: model.displayName || model.id,
          isDefault: model.isDefault === true,
          defaultReasoning: model.defaultReasoningEffort ?? null,
          reasoningLevels: (model.supportedReasoningEfforts ?? []).map(
            (effort) => effort.reasoningEffort,
          ),
        }));
      } catch (error) {
        bb.log.warn(
          `ship provider models failed for ${info.id}: ${String(error)}`,
        );
      }
      providers.push({
        providerId: info.id,
        displayName: info.displayName || info.id,
        models,
      });
    }
    const data = { providers };
    catalogCache = { at: Date.now(), data };
    return data;
  }

  // ---------------------------------------------------------------- сторож процесса
  let watchdogRunning = false;

  function watchdogIntervalMs(): number {
    const raw = Number(current.watchdogIntervalSec ?? 300);
    if (!Number.isFinite(raw)) return 300_000;
    return Math.min(6 * 3600_000, Math.max(30_000, raw * 1000));
  }

  function watchdogStallMs(): number {
    const raw = Number(current.watchdogStallMin ?? 15);
    if (!Number.isFinite(raw)) return 15 * 60_000;
    return Math.min(6 * 3600_000, Math.max(60_000, raw * 60_000));
  }

  async function buildCurrentWatchdogSnapshot(): Promise<WatchdogSnapshot> {
    const now = Date.now();
    const [memory, holdActive] = await Promise.all([
      readMemoryState(),
      readHoldActive(),
    ]);
    const allRows = store.listRuns(200).filter(row=>!row.state.route && !row.state.reviewOptions?.singlePass);
    const activeRows = allRows.filter(
      (row) =>
        row.state.stage !== "done" &&
        row.state.stage !== "stopped" &&
        !row.state.archivedAt,
    );
    const taskRows = store.listTasks().filter(t=>!t.executionMode && !current.autoEnabled && !config().routing?.projects?.[t.projectId]);
    const queuedCount = taskRows.filter((task) => task.status === "queued").length;
    const activeCount = activeRows.length;
    const decision = explainNextTask(taskRows, {
      paused: current.queuePaused === true,
      holdActive,
      activeCount,
      maxActiveRuns: activeRunsLimit(),
    });
    const minDiskFreeGb = Math.max(0, Number(current.minDiskFreeGb ?? 15));
    const diskFreeGb = memory.diskFreeGb ?? null;
    const disk = {
      freeGb: diskFreeGb,
      minFreeGb: minDiskFreeGb,
      ok:
        diskFreeGb === null || minDiskFreeGb <= 0 || diskFreeGb >= minDiskFreeGb,
    };
    const runs: WatchdogRunFacts[] = [];
    for (const row of activeRows) {
      const state = row.state;
      const chips = store.listChips(row.id);
      const activeChipsRaw = chips.filter(
        (chip) => chip.status === "running" || chip.status === "spawning",
      );
      const activeChips: WatchdogRunFacts["activeChips"] = [];
      for (const chip of activeChipsRaw.slice(0, 6)) {
        let threadUpdatedAt: number | null = null;
        let issue: string | null = null;
        let contextUsed: number | null = null;
        let contextWindow: number | null = null;
        if (chip.threadId) {
          try {
            const info = await runtime.threadStatus(chip.threadId);
            threadUpdatedAt =
              info?.lastEventAt ?? info?.updatedAt ?? null;
            issue = info?.issue ?? null;
            contextUsed = info?.contextUsed ?? null;
            contextWindow = info?.contextWindow ?? null;
          } catch {
            threadUpdatedAt = null;
          }
        }
        activeChips.push({
          id: chip.id,
          purpose: chip.purpose,
          partId: chip.partId,
          status: chip.status,
          updatedAt: chip.updatedAt,
          threadUpdatedAt,
          issue,
          contextUsed,
          contextWindow,
        });
      }
      // Служебные уведомления сторожа не считаются прогрессом запуска.
      const events = store
        .listEvents(row.id, 60)
        .filter((event) => event.type !== "watchdog_notice");
      const recentWindow = events.filter((event) => now - event.at <= 30 * 60_000);
      const failureEventsRecent = recentWindow.filter((event) =>
        [
          "chip_failed",
          "part_fix_requested",
          "plan_changes_requested",
          "tick_error",
          "worktree_cleanup_error",
        ].includes(event.type),
      ).length;
      const gates = store.listGates(row.id);
      const pendingGates = gates
        .filter((gate) => gate.status === "pending")
        .map((gate) => ({
          id: gate.id,
          kind: gate.kind,
          createdAt: gate.createdAt,
        }));
      runs.push({
        id: row.id,
        slug: row.slug,
        title: row.title,
        projectId: row.projectId,
        stage: state.stage,
        waitReason: runWaitReason(state),
        error: state.error ?? null,
        updatedAt: row.updatedAt,
        lastEventAt: events.length > 0 ? events[events.length - 1]!.at : null,
        lastEventType:
          events.length > 0 ? events[events.length - 1]!.type : null,
        recentEventTypes: events.slice(-12).map((event) => event.type),
        chipActivityAt: null,
        activeChips,
        pendingGates,
        parts: state.parts.map((part) => ({
          id: part.id,
          status: part.status,
          attempts: part.attempts,
        })),
        planReviewAttempts: state.plan?.reviewAttempts ?? 0,
        failureEventsRecent,
        taskExcerpt: state.task,
        verifyCommands: state.verifyCommands,
      });
    }
    const queue = {
      paused: current.queuePaused === true,
      holdActive,
      activeCount,
      maxActiveRuns: activeRunsLimit(),
      queuedCount,
      waitReason: queuedCount > 0 ? decision.waitReason : null,
      nextTaskTitle: decision.next?.title ?? null,
    };
    return buildWatchdogSnapshot({
      now,
      stallMs: watchdogStallMs(),
      gateWaitMs: 30 * 60_000,
      runs,
      queue,
      disk,
      memory: {
        available: memory.available,
        availableGb: memory.availableGb ?? null,
        bookedGb: memory.bookedGb ?? null,
        budgetGb: memory.budgetGb ?? null,
        leaseHolders: memory.leases.map((lease) => lease.holder),
      },
    });
  }

  async function applyWatchdogActions(
    verdict: SupervisorVerdict,
    snapshot: WatchdogSnapshot,
  ): Promise<string[]> {
    const applied: string[] = [];
    for (const action of verdict.actions) {
      try {
        if (action.type === "kick") {
          await driver.reconcileAll();
          kickScheduler();
          applied.push("kick");
          continue;
        }
        if (action.type === "cleanup") {
          const result = await driver.cleanupWorktreesAll();
          await driver.reconcileAll();
          applied.push(`cleanup(${result.worktreesRemoved})`);
          continue;
        }
        if (action.type === "free_space") {
          const result = await freeSpaceNow();
          applied.push(`free_space(${result.freedMb}МБ)`);
          continue;
        }
        if (action.type === "archive_done") {
          const result = await archiveCompletedRuns(0, "auto", { onlyDone: true });
          applied.push(`archive_done(${result.archived})`);
          continue;
        }
        if (action.type === "notify_root") {
          const runId = action.runId;
          if (!runId) continue;
          const row = store.getRun(runId);
          if (!row?.state.rootThreadId || row.state.route?.rootFlow) continue;
          const comment = (action.comment?.trim() || verdict.summary).slice(0, 800);
          // Не дёргаем корневой дирижёр чаще раза в 20 мин (5 мин при застое).
          const cooldownMs = verdict.status === "stuck" ? 5 * 60_000 : 20 * 60_000;
          const lastNotice = store
            .listEvents(runId, 30)
            .filter((event) => event.type === "watchdog_notice")
            .at(-1);
          if (lastNotice && Date.now() - lastNotice.at < cooldownMs) {
            applied.push(`notify_root:${runId}:cooldown`);
            continue;
          }
          const sig = watchdogSignature(snapshot.signals).replace(/[^\w:-]/gu, "_");
          const marker = `ship:watchdog:${runId}:${sig.slice(0, 60)}`;
          store.appendEvent(runId, "watchdog_notice", {
            status: verdict.status,
            summary: verdict.summary.slice(0, 500),
            comment,
          });
          try {
            await runtime.sendOnce(
              row.state.rootThreadId,
              marker,
              `[Сторож Ship] ${comment}\nПроверь фактическое состояние (ship_status или bb ship status ${runId} --json). Без явной просьбы владельца гейты не одобряй; если нужен владелец — коротко сообщи ему.`,
            );
          } catch (error) {
            bb.log.warn(
              `ship watchdog notify ${runId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          applied.push(`notify_root:${runId}`);
        }
      } catch (error) {
        bb.log.warn(
          `ship watchdog action ${action.type}: ${error instanceof Error ? error.message : String(error)}`,
        );
        applied.push(`${action.type}:error`);
      }
    }
    return applied;
  }

  async function runWatchdogCheck(force: boolean): Promise<WatchdogState | null> {
    if (watchdogRunning) return store.getWatchdogState();
    const existing = store.getWatchdogState();
    const intervalMs = watchdogIntervalMs();
    if (!force && current.watchdogEnabled === false) return existing;
    if (!force && current.systemPaused === true) return existing;
    const snapshot = await buildCurrentWatchdogSnapshot();

    const now = Date.now();
    const hasWork =
      snapshot.runs.length > 0 || snapshot.queue.queuedCount > 0;
    if (!hasWork) {
      if (
        force ||
        existing === null ||
        existing.outcome !== "idle" ||
        now - existing.at >= intervalMs
      ) {
        const idle: WatchdogState = {
          at: now,
          outcome: "idle",
          summary: "Активных запусков и очереди нет — наблюдать не за чем.",
          processNote: null,
          signals: [],
          runs: [],
          actionsApplied: [],
          nextCheckAt: now + intervalMs,
        };
        store.saveWatchdogState(idle);
        publishChanged();
        return idle;
      }
      return existing;
    }
    const signature = watchdogSignature(snapshot.signals);
    if (!force) {
      const dueByInterval =
        existing === null ||
        existing.outcome === "idle" ||
        now - existing.at >= intervalMs;
      const newCritical =
        hasCriticalSignal(snapshot.signals) &&
        existing?.signature !== signature &&
        (existing === null || now - existing.at >= 60_000);
      if (!dueByInterval && !newCritical) return existing;
    }
    watchdogRunning = true;
    const started = Date.now();
    let threadId: string | null = null;
    let state: WatchdogState;
    try {
      const projectId =
        snapshot.runs[0]?.projectId ?? (await listProjects())[0]?.id;
      if (!projectId) throw new Error("нет проекта для запуска сторожа");
      const assignment =
        config().defaultAssignments.conductor ?? DEFAULT_ASSIGNMENTS.conductor!;
      const thread = await bb.sdk.threads.spawn({
        projectId,
        title: "Ship: сторож",
        providerId: assignment.provider,
        ...(assignment.model ? { model: assignment.model } : {}),
        ...(assignment.reasoningLevel
          ? { reasoningLevel: assignment.reasoningLevel }
          : {}),
        ...(assignment.permissionMode
          ? { permissionMode: assignment.permissionMode }
          : {}),
        environment: { type: "project-default" as const },
        visibility: "hidden" as const,
        prompt: supervisorPrompt(snapshot),
        pluginMetadata: { shipPurpose: "watchdog" },
      });
      threadId = thread.id;
      await bb.sdk.threads.wait({
        threadId,
        status: "idle",
        timeoutMs: 120_000,
      });
      const output = await bb.sdk.threads.output({ threadId });
      const verdict = parseSupervisorVerdict(output.output ?? "");
      if (verdict === null) {
        state = {
          at: Date.now(),
          outcome: "error",
          summary: "Сторож вернул ответ не по схеме — состояние не изменено.",
          processNote: null,
          signals: snapshot.signals,
          runs: [],
          actionsApplied: [],
          threadId,
          durationMs: Date.now() - started,
          nextCheckAt: Date.now() + intervalMs,
          signature,
        };
      } else {
        const actionsApplied = await applyWatchdogActions(verdict, snapshot);
        state = {
          at: Date.now(),
          outcome:
            verdict.status === "ok"
              ? "ok"
              : verdict.status === "attention"
                ? "attention"
                : "stuck",
          summary: verdict.summary.trim().slice(0, 1000),
          processNote: verdict.processNote?.trim() || null,
          signals: snapshot.signals,
          runs: verdict.runs,
          actionsApplied,
          threadId,
          durationMs: Date.now() - started,
          nextCheckAt: Date.now() + intervalMs,
          signature,
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bb.log.warn(`ship watchdog failed: ${message}`);
      state = {
        at: Date.now(),
        outcome: "error",
        summary: `Сторож не смог проверить: ${message.slice(0, 400)}`,
        processNote: null,
        signals: snapshot.signals,
        runs: [],
        actionsApplied: [],
        threadId,
        durationMs: Date.now() - started,
        nextCheckAt: Date.now() + intervalMs,
        signature,
      };
    } finally {
      watchdogRunning = false;
      if (threadId) {
        try {
          await bb.sdk.threads.archive({ threadId });
        } catch {
          // архив скрытого потока сторожа не критичен
        }
        try {
          await bb.sdk.threads.stop({ threadId });
        } catch {
          // поток сторожа мог уже завершиться
        }
      }
    }
    store.saveWatchdogState(state);
    publishChanged();
    return state;
  }

  async function pauseShipNow(): Promise<{
    ok: true;
    systemPaused: true;
    stoppedChips: number;
    releasedLeases: number;
  }> {
    await settings.experimental_set({ systemPaused: true });
    current = { ...current, systemPaused: true };
    try {
      const result = await driver.pauseAll();
      publishChanged();
      return {
        ok: true as const,
        systemPaused: true as const,
        stoppedChips: result.stoppedChips,
        releasedLeases: result.releasedLeases,
      };
    } catch (error) {
      // Не оставляем Ship в полу-паузе без снятых броней при сбое.
      await settings.experimental_set({ systemPaused: false });
      current = { ...current, systemPaused: false };
      await driver.reconcileAll().catch(() => undefined);
      publishChanged();
      throw error;
    }
  }

  async function resumeShipNow(): Promise<{
    ok: true;
    systemPaused: false;
  }> {
    await settings.experimental_set({ systemPaused: false });
    current = { ...current, systemPaused: false };
    await driver.reconcileAll();
    kickScheduler();
    void syncBdOutcomes();
    publishChanged();
    return { ok: true as const, systemPaused: false as const };
  }

  async function freeSpaceNow(): Promise<{
    ok: true;
    freedMb: number;
    worktreesRemoved: number;
    archived: number;
    releasedLeases: number;
    diskFreeGb: number | null;
  }> {
    // Ручное «Освободить место» из Пульта: чистим отработавшие worktrees
    // активных запусков, архивируем терминальные, снимаем лишние брони и
    // сразу будим ожидающие запуски.
    const cleaned = await driver.cleanupWorktreesAll();
    const archived = await archiveCompletedRuns(0, "owner");
    const released = await driver.releaseOrphanLeases();
    await driver.reconcileAll();
    kickScheduler();
    publishChanged();
    const memory = await readMemoryState();
    return {
      ok: true as const,
      freedMb: cleaned.freedMb + archived.freedMb,
      worktreesRemoved: cleaned.worktreesRemoved,
      archived: archived.archived,
      releasedLeases: released.length,
      diskFreeGb: memory.diskFreeGb ?? null,
    };
  }

  // ---------------------------------------------------------------- RPC
  bb.rpc.register(rpcContract, {
    async ship_state() {
      return stateSnapshot();
    },
    async ship_codex_archive_candidate({runId,chipId,confirm}, context) {
      if (context.experimental_caller.kind!=="client" || !context.experimental_user.id)
        throw Error("Архивация доступна из формы Ship");
      if (codexArchiveInFlight.has(chipId)) throw Error("Проверка уже выполняется");
      codexArchiveInFlight.add(chipId);
      try {
        const checked = await checkCodexCandidate(runId,chipId);
        if (!confirm) {
          const result = await previewCodexCandidate(checked);
          if (result.status==="ready" && result.proof) {
            for (const [id, preview] of codexArchivePreviews)
              if (preview.expires <= Date.now()) codexArchivePreviews.delete(id);
            codexArchivePreviews.set(context.experimental_user.id+":"+chipId,
              {proof:result.proof,expires:Date.now()+5*60_000});
          }
          return result;
        }
        const key = context.experimental_user.id+":"+chipId;
        const preview = codexArchivePreviews.get(key);
        if (!preview || preview.proof!==confirm || preview.expires<=Date.now())
          throw Error("Предпросмотр устарел, проверьте сессию заново");
        codexArchivePreviews.delete(key);
        return await archiveCheckedCodex(checked,confirm,"owner");
      } finally { codexArchiveInFlight.delete(chipId); }
    },
    async ship_start(input) {
      const project = await resolveProject(input.projectId);
      const runId = await driver.start(input, project);
      if (input.assignments)
        await rememberStartAssignments(
          input.assignments,
          store.getRun(runId)?.state.assignments,
        );
      bb.realtime.publish(CHANGED, { runId });
      return { runId };
    },
    async ship_enable_solo_profile({projectId, profile}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Включение профиля Solo доступно из клиента bb");
      if (savingSoloProfiles.has(projectId)) throw Error("Профиль проекта уже сохраняется");
      savingSoloProfiles.add(projectId);
      try {
        const project = await resolveProject(projectId);
        const assignment = typeof profile === "string" ? soloProfiles[profile] : profile;
        if (project.projectId !== projectId || !await soloCatalog(assignment, projectId, project.hostId))
          throw Error("На хосте проекта нет выбранной модели, глубины рассуждений или accept-edits");
        const cfg = config();
        const policy = cfg.routing!.projects?.[projectId];
        if (cfg.rootThreadEnabled === false || !permitsInteractiveSolo(policy, cfg.routing!.rules))
          throw Error("Политика проекта требует другой режим или обязательное ревью");
        if (Math.min(cfg.routing!.maxCalls, policy?.maxCalls ?? Infinity) < 2)
          throw Error("Для прямого Solo нужны два вызова в пределах действующего лимита");
        if (policy?.interactiveSoloProfile)
          throw Error("Профиль Solo уже задан. Существующий профиль сохранён");
        await bb.storage.kv.set(soloProfilePrefix + projectId, assignment);
        soloProfilesByProject.set(projectId, assignment);
        publishChanged();
        return {ok:true as const};
      } finally {
        savingSoloProfiles.delete(projectId);
      }
    },
    async ship_set_project_auto({projectId, enabled}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Настройка Auto доступна из клиента bb");
      const project = await resolveProject(projectId);
      if (project.projectId !== projectId) throw Error("Выберите проект bb");
      if (enabled) {
        const routing = config().routing!;
        const policy = routing.projects?.[projectId];
        const profile = policy?.interactiveSoloProfile;
        if (!profile || !await soloCatalog(profile, projectId, project.hostId))
          throw Error("Сначала сохраните доступный ограниченный профиль Solo");
        if (!permitsInteractiveSolo(policy, routing.rules) || current.runRootThread === false)
          throw Error("Политика проекта не допускает интерактивный Auto");
        if (Math.min(routing.maxCalls, policy?.maxCalls ?? Infinity) < 3)
          throw Error("Для Auto → Solo лимит должен допускать как минимум три хода");
      }
      await bb.storage.kv.set(projectAutoPrefix + projectId, enabled);
      autoProjects.set(projectId, enabled);
      publishChanged();
      return {ok:true as const};
    },
    async ship_start_interactive({input, solo, confirmAuto}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Интерактивный Solo запускается из клиента bb");
      const project = await resolveProject(input.projectId);
      const runId = await driver.start(input, project, undefined, solo, confirmAuto);
      if (input.assignments)
        await rememberStartAssignments(
          input.assignments,
          store.getRun(runId)?.state.assignments,
        );
      bb.realtime.publish(CHANGED, {runId});
      return {runId};
    },
    async ship_recover_auto_choice({runId,revision}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Сверка выбора Auto доступна из клиента bb");
      await driver.recoverAutoChoice(runId, revision);
      return {ok:true as const};
    },
    async ship_revoke_auto({runId,revision}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Отзыв согласия доступен из клиента bb");
      driver.revokeAutoConsent(runId, revision);
      return {ok:true as const};
    },
    async ship_accept_interactive({runId, revision, head}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Приёмка доступна из клиента bb");
      await driver.acceptInteractiveSolo(runId, revision, head);
      kickScheduler();
      return {ok:true as const};
    },
    async ship_review_interactive({runId, revision, head}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Запрос ревью доступен из клиента bb");
      await driver.requestInteractiveReview(runId, revision, head);
      return {ok:true as const};
    },
    async ship_continue_interactive({runId, revision}, context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Продолжение доступно из клиента bb");
      await driver.retryInteractiveSolo(runId, revision);
      return {ok:true as const};
    },
    async ship_chip_speed({id},ctx){
      if(ctx.experimental_caller.kind!=="client")return {speed:null};
      const chip=store.getChip(id);
      if(!chip?.threadId)return {speed:null};
      const state=store.getRun(chip.runId)?.state;
      if(!state)return {speed:null};
      const role=chip.meta.assignment as RoleAssignment|undefined;
      if(role?.provider==="acp-zcode" && chip.worktree){
        const speed=await hostClient.call("zcodeSpeed",{cwd:chip.worktree,since:chip.createdAt},{hostId:state.hostId}).catch(()=>null);
        if(speed)return {speed};
      }
      const rows=await bb.sdk.threads.events.list({threadId:chip.threadId,limit:100,order:"desc"});
      return {speed:estimateStream(rows,role?.model??role?.provider??chip.role)};
    },
    async ship_gate_comment({gateId},context) {
      const gate=store.getGate(gateId);
      if(context.experimental_caller.kind!=="client" || !gate || gate.status!=="pending" || gate.kind!=="part_impasse") return {draft:null};
      const threadId=store.getRun(gate.runId)?.state.rootThreadId;
      if(!threadId)return {draft:null};
      let beforeSeq:number|undefined;
      for(let page=0;page<5;page++){
        const rows=await bb.sdk.threads.events.list({threadId,limit:100,order:"desc",beforeSeq});
        for(const row of [...rows].sort((a,b)=>b.seq-a.seq)){
          if(row.type!=="item/completed")continue;
          const item=(row.data as {item?:{type?:string,text?:string}}).item;
          if(item?.type!=="agentMessage" || typeof item.text!=="string")continue;
          const draft=gateComment(item.text,gateId);
          if(draft)return {draft};
        }
        if(rows.length<100)break;
        beforeSeq=Math.min(...rows.map(r=>r.seq));
      }
      return {draft:null};
    },
    async ship_gate_resolve({ runId, gateId, decision, comment, assignments }) {
      await driver.resolveGate(runId, gateId, {
        decision,
        ...(comment !== undefined ? { comment } : {}),
        ...(assignments !== undefined ? { assignments } : {}),
      });
      kickScheduler();
      void syncBdOutcomes();
      return { ok: true as const };
    },
    async ship_answer_root({runId,revision,answer},context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Уточнение доступно только владельцу через клиент bb");
      const state = store.getRun(runId)?.state;
      if (state?.rootThreadId && !state.route?.rootFlow?.interactive)
        throw Error("SDK не подтверждает действие владельца для активного корня");
      await driver.answerRootQuestion(runId, revision, answer);
      return {ok:true as const};
    },
    async ship_choose_mode({runId,revision,mode},context) {
      if (context.experimental_caller.kind !== "client" || !context.experimental_user.id)
        throw Error("Выбор режима доступен только владельцу через клиент bb");
      const state = store.getRun(runId)?.state;
      if (state?.rootThreadId && !state.route?.rootFlow?.interactive)
        throw Error("SDK не подтверждает действие владельца для активного корня");
      await driver.chooseRootMode(runId, revision, mode);
      kickScheduler();
      return {ok:true as const};
    },
    async ship_stop({ runId }) {
      await driver.stop(runId);
      kickScheduler();
      return { ok: true as const };
    },
    async ship_reconcile_effect({runId,effectId,revision,action},context){
      if(context.experimental_caller.kind!=="client"||!context.experimental_user.id)
        throw Error("Сверка доступна только клиенту bb");
      await driver.reconcileEffect(runId,effectId,revision,action,context.experimental_user.id);
      kickScheduler();
      return {ok:true as const};
    },
    async ship_resume_run({ runId, comment }) {
      await driver.resumeRun(runId, comment);
      kickScheduler();
      void syncBdOutcomes();
      return { ok: true as const };
    },
    async ship_archive_run({ runId }) {
      const result = await archiveRunById(runId, "owner");
      return {
        ok: true as const,
        archivedAt: result.archivedAt,
        freedMb: result.freedMb,
        worktreesRemoved: result.worktreesRemoved,
      };
    },
    async ship_archive_completed(input) {
      const result = await archiveCompletedRuns(
        input.olderThanHours ?? 0,
        "owner",
      );
      return { ok: true as const, ...result };
    },
    async ship_free_space() {
      return freeSpaceNow();
    },
    async ship_providers() {
      return providerCatalog();
    },
    async ship_projects() {
      return { projects: await listProjects() };
    },
    async ship_tasks_list(input) {
      syncTasks();
      const projects = await listProjects();
      let tasks = store.listTasks(input?.projectId);
      if (input?.status) {
        const wanted = input.status as TaskStatus;
        tasks = tasks.filter((task) => task.status === wanted);
      }
      return { tasks: tasks.map((task) => taskView(task, projects)) };
    },
    async ship_tasks_create(input) {
      return createTask(input);
    },
    async ship_tasks_update(input) {
      return updateTaskFields(input);
    },
    async ship_tasks_delete({ taskId }) {
      deleteTaskById(taskId);
      return { ok: true as const };
    },
    async ship_tasks_import_bd({ projectId }) {
      return importBdTasks(projectId);
    },
    async ship_tasks_bd_create({ taskId }) {
      return { bdId: await bdCreateForTask(taskId) };
    },
    async ship_tasks_queue({ taskId }) {
      return queueTaskById(taskId);
    },
    async ship_tasks_unqueue({ taskId }) {
      return unqueueTaskById(taskId);
    },
    async ship_tasks_start({ taskId }) {
      return startTaskById(taskId);
    },
    async ship_pult_state() {
      return pultState();
    },
    async ship_pult_set(input) {
      const patch: { maxActiveRuns?: number; queuePaused?: boolean } = {};
      if (input.maxActiveRuns !== undefined) patch.maxActiveRuns = input.maxActiveRuns;
      if (input.queuePaused !== undefined) patch.queuePaused = input.queuePaused;
      await settings.experimental_set(patch);
      // onChange обновит current асинхронно — для ответа синхронизируем сразу.
      current = { ...current, ...patch };
      kickScheduler();
      publishChanged();
      return {
        ok: true as const,
        maxActiveRuns: activeRunsLimit(),
        queuePaused: current.queuePaused === true,
      };
    },
    async ship_watchdog_check() {
      return runWatchdogCheck(true);
    },
    async ship_system_pause() {
      return pauseShipNow();
    },
    async ship_system_resume() {
      return resumeShipNow();
    },
  });

  // ---------------------------------------------------------------- дирижёр-оператор (агентные инструменты)
  const ROOT_BRIEF_VERSION = 3;
  const ROOT_TOOL_INSTRUCTIONS = [
    "Ты — корневой дирижёр-оператор Ship. Перед ответом о состоянии запуска вызывай ship_status.",
    "По поручению владельца управляй запуском через ship_control: approve_gate/reject_gate/answer_gate, stop_run, resume_run, revise_plan (пересобрать техплан с указанием), archive_run, archive_completed, free_space, pause_all (общая пауза Ship перед выключением), resume_all (продолжить после паузы), start_task/queue_task.",
    "Без явной просьбы владельца не вызывай ship_control и не меняй состояние запуска — только проверяй статус и отвечай.",
    "Если ship_status показывает «Мало свободного диска» — объясни причину и предложи или выполни free_space (чистит worktrees, архивирует завершённые, снимает лишние брони и будит ожидающие запуски; ветки и досье сохраняются).",
    "На карточки решений от движка (design / plan_review / question) отвечай только JSON-блоком с requestId из карточки и действием continue|replan|senior|owner|stop; без карточки и явной просьбы владельца состояние не меняй.",
    "Не выдумывай выполненную работу, не меняй код продукта сам, не делай push/merge/deploy.",
  ].join("\n");

  function findRunForConductor(
    runId: string | undefined,
    threadId: string,
    projectId: string,
  ): RunRow | null {
    const rows = store.listRuns(500);
    if (runId) {
      const found = rows.find(
        (row) => row.id === runId || row.slug === runId,
      );
      if (found) return found.state.route?.rootFlow ? null : found;
    }
    const byRoot = rows.find((row) => row.state.rootThreadId === threadId);
    if (byRoot) return byRoot;
    return (
      rows.find(
        (row) =>
          !row.state.archivedAt && !row.state.route?.rootFlow &&
          row.projectId === projectId &&
          row.state.stage !== "done",
      ) ?? null
    );
  }

  function describeRunForConductor(row: RunRow): string {
    const state = row.state;
    const pendingGates = store
      .listGates(row.id)
      .filter((gate) => gate.status === "pending");
    const lines: string[] = [
      `Run: ${row.id} (${row.slug})`,
      `Этап: ${state.stage}`,
      ...(state.route
        ? [`Маршрут ${state.route.rootFlow ? state.route.rootFlow.selected ?? "режим ещё не выбран" : state.route.mode} · ${state.route.reason}`]
        : []),
      `Ожидание: ${runWaitReason(state) ?? "нет"}`,
      `Ошибка: ${state.error ?? "нет"}`,
      ...(state.conductor
        ? [
            `Карточка дирижёру: ${state.conductor.kind} (requestId ${state.conductor.id})`,
          ]
        : []),
      `Ветка: ${state.sliceBranch}; принятый SHA: ${state.done?.resultSha ?? "—"}`,
      `Задача: ${state.task.length > 600 ? `${state.task.slice(0, 600)}…` : state.task}`,
    ];
    if (pendingGates.length > 0) {
      lines.push("Гейты, ждущие решения владельца:");
      for (const gate of pendingGates) {
        const payload = gate.payload;
        if(payload.limitChip) lines.push("Лимит исполнителя. Владелец выбирает замену через кнопку «Выбрать исполнителя». До выбора не повторяй запросы, не вызывай part_decision.");
        else if(gate.kind==="part_impasse")lines.push("Для предложения комментария укажи точный gateId, затем отдельной строкой «Готовый текст указания:» и ниже Markdown-цитату с префиксом > на каждой строке, до 4000 знаков. Корневому дирижёру по команде владельца доступен ship_control action=part_decision, runId, gateId, decision, comment. stop и ACCEPT_WITH_DEBT через карточку. approve запрещён. "+JSON.stringify(compactGatePayload(gate).actions??[]));
        const detail =
          typeof payload.question === "string"
            ? payload.question
            : typeof payload.reason === "string"
              ? payload.reason
              : typeof payload.summary === "string"
                ? payload.summary
                : "";
        lines.push(
          `- ${gate.id} [${gate.kind}]${detail ? `: ${detail.slice(0, 500)}` : ""}`,
        );
      }
    }
    if (state.parts.length > 0) {
      lines.push(
        `Части: ${state.parts
          .map((part) => `${part.id}=${part.status}(попыток ${part.attempts})`)
          .join(", ")}`,
      );
      for (const part of state.parts) {
        const internal = part.findings ?? [];
        const external = part.externalFindings ?? [];
        if (internal.length === 0 && external.length === 0) continue;
        lines.push(
          `Замечания ${part.id}: внутренних ${internal.length}, внешних зависимостей ${external.length}`,
        );
        for (const finding of internal.slice(0, 5)) {
          lines.push(
            `  - ${finding.file ?? "?"}${finding.line ? `:${finding.line}` : ""} [${finding.severity ?? "?"}] ${finding.text}`,
          );
        }
      }
    }
    const chips = store.listChips(row.id);
    const running = chips.filter(
      (chip) => chip.status === "running" || chip.status === "spawning",
    );
    if (running.length > 0) {
      lines.push(
        `Активные чипы: ${running
          .map((chip) => `${chip.role}/${chip.purpose}=${chip.status}`)
          .join(", ")}`,
      );
    }
    const events = store.listEvents(row.id, 6);
    if (events.length > 0) {
      lines.push(
        `Последние события: ${events
          .map((event) => `${event.type}${event.data?.reason ? ` (${String(event.data.reason).slice(0, 120)})` : ""}`)
          .join(" → ")}`,
      );
    }
    if ((runWaitReason(state) ?? "").includes("диск")) {
      lines.push(
        "Подсказка: не хватает свободного диска (порог minDiskFreeGb). Можно выполнить ship_control action=free_space (чистит отработавшие worktrees, архивирует терминальные запуски, снимает лишние брони и будит ожидающие) или archive_completed; ветки и досье сохраняются.",
      );
    }
    if (state.archivedAt) {
      lines.push(
        `Архив: worktrees удалены (${state.archive?.worktreesRemoved ?? 0}, освобождено ${state.archive?.freedMb ?? 0} МБ); ветка ${state.sliceBranch} и досье сохранены.`,
      );
    }
    return lines.join("\n");
  }

  bb.agents.registerTool({
    name: "ship_status",
    description:
      "Показать фактическое состояние запуска Ship: этап, ожидание, ошибка, гейты владельца, части, активные чипы, последние события. По умолчанию — запуск этого корневого потока; runId или slug можно указать явно.",
    presentation: {
      label: {
        pending: "Смотрю состояние Ship",
        completed: "Состояние Ship",
      },
    },
    parameters: z
      .object({
        runId: z.string().trim().min(1).optional(),
        all: z.boolean().optional(),
        historyThreadId: z.string().min(1).optional(),
        handoffChipId: z.string().min(1).optional(),
      })
      .strict(),
    async execute(params, ctx) {
      const protectedRoot = store.getRunByRoot(ctx.threadId);
      if (protectedRoot?.state.route?.rootFlow) {
        if (protectedRoot.projectId !== ctx.projectId || params.all || (params.runId && params.runId !== protectedRoot.id))
          throw Error("Доступен только собственный запуск");
        const flow = protectedRoot.state.route!.rootFlow!;
        if (params.historyThreadId && params.handoffChipId) throw Error("Выберите одно действие");
        if (params.handoffChipId) {
          await driver.handoffFromRoot(protectedRoot.id, ctx.threadId, ctx.projectId, params.handoffChipId);
          return "Сохранённое поручение передано исполнителю";
        }
        const nested = await listRootChildren(ctx.threadId, ctx.projectId, async parentThreadId => {
          const children = [];
          for (const archived of [false, true]) {
            for (let offset = 0; ; offset += 100) {
              if (offset >= 200) throw Error("Список дочерних сессий неполон");
              const page = await bb.sdk.threads.list({parentThreadId, projectId:ctx.projectId,
                archived, includeHidden:true, limit:100, offset, signal:ctx.signal});
              children.push(...page);
              if (page.length < 100) break;
            }
          }
          return children;
        }, id => {
          const owner = store.getChipByThread(id)?.runId ?? store.getRunByRoot(id)?.id;
          return !!owner && owner !== protectedRoot.id;
        });
        const chips = store.listChips(protectedRoot.id);
        if (params.historyThreadId) {
          const target = params.historyThreadId;
          if (target === ctx.threadId || (!chips.some(chip=>chip.threadId===target) &&
              !nested.children.some(child=>child.id===target))) throw Error("Дочерняя сессия недоступна");
          try {
            const thread = await bb.sdk.threads.get({threadId:target,signal:ctx.signal});
            if (thread.projectId !== ctx.projectId) throw Error("Другой проект");
            const rows = await bb.sdk.threads.events.list({threadId:target,limit:100,order:"desc",signal:ctx.signal});
            return JSON.stringify({ threadId:target, events:rootChildHistory(rows,target),
              truncated:rows.length===100, payload:"Тексты и данные инструментов скрыты" });
          } catch {
            return "История дочерней сессии недоступна";
          }
        }
        return JSON.stringify({runId:protectedRoot.id, stage:protectedRoot.state.stage, mode:flow.selected ?? null,
          commands: ["inspect","history", ...(rootCanHandoff(flow.selected) && protectedRoot.state.stage==="wave" &&
            runtime.rootWorkflow && (flow.verified || flow.reviewFromRoot) && chips.some(chip=>chip.role==="writer" && chip.status==="running") ? ["handoff"] : [])],
          children:chips.map(chip=>({id:chip.id, threadId:chip.threadId, role:chip.role, purpose:chip.purpose,
            status:chip.status, part:chip.partId, branch:chip.branch, failureKind:chip.meta.failureKind})),
          nested:nested.children, complete:nested.complete,
          history:"Передайте historyThreadId, чтобы получить последние события своей дочерней сессии без текстов и данных инструментов",
          dependencies:protectedRoot.state.parts.map(part=>({id:part.id,dependsOn:part.dependsOn,resultSha:part.headSha}))});
      }
      if (params.historyThreadId || params.handoffChipId) throw Error("Действие доступно только корню защищённого запуска");
      if (params.all) {
        const rows = store
          .listRuns(300)
          .filter((row) => !row.state.archivedAt && !row.state.route?.rootFlow);
        if (rows.length === 0) return "Запусков Ship нет.";
        return rows
          .map((row) => {
            const wait = runWaitReason(row.state);
            return `${row.id} [${row.state.stage}] ${row.slug}${wait ? ` — ${wait}` : ""}`;
          })
          .join("\n");
      }
      const row = findRunForConductor(params.runId, ctx.threadId, ctx.projectId);
      if (!row) {
        throw new Error(
          "Запуск Ship не найден. Укажите runId/slug или вызовите ship_status с all=true.",
        );
      }
      return describeRunForConductor(row);
    },
  });

  bb.agents.registerTool({
    name: "ship_control",
    description:
      "Управление запуском Ship строго по явной просьбе владельца: part_decision (корень запуска, обязательны runId, gateId, decision и comment с указанием владельца, смена чипа сохраняет назначения), approve_gate/reject_gate/answer_gate (гейт и ответ), stop_run, resume_run (продолжить остановленный/заблокированный), revise_plan (вернуть техплан на пересборку с указанием в comment), archive_run / archive_completed (убрать worktrees, освободить диск), free_space (почистить worktrees, архивировать терминальные, снять лишние брони и разбудить ожидающие), pause_all / resume_all (общая пауза всех агентов и продолжение), start_task / queue_task (доска задач). Без просьбы владельца не менять состояние.",
    presentation: {
      label: {
        pending: "Управляю Ship",
        completed: "Управление Ship",
      },
    },
    parameters: z
      .object({
        action: z.enum([
          "part_decision",
          "approve_gate",
          "reject_gate",
          "answer_gate",
          "stop_run",
          "resume_run",
          "revise_plan",
          "archive_run",
          "archive_completed",
          "free_space",
          "pause_all",
          "resume_all",
          "start_task",
          "queue_task",
        ]),
        runId: z.string().trim().min(1).optional(),
        decision: z.enum(delegatedActions).optional(),
        gateId: z.string().trim().min(1).optional(),
        comment: z.string().max(4000).optional(),
        taskId: z.string().trim().min(1).optional(),
        olderThanHours: z.number().min(0).max(24 * 365).optional(),
      })
      .strict(),
    async execute(params, ctx) {
      const chip = store.getChipByThread(ctx.threadId);
      if (store.getRunByRoot(ctx.threadId)?.state.route?.rootFlow ||
          (chip && store.getRun(chip.runId)?.state.route?.rootFlow))
        throw Error("Изменение состояния защищённого запуска доступно только владельцу");
      if (params.action === "part_decision") {
        if (!params.runId || !params.gateId) throw Error("Укажите runId и gateId");
        const root = store.getRunByRoot(ctx.threadId);
        const response = conductorDecision(root,ctx.projectId,store.getGate(params.gateId),
          params.runId,params.decision,params.comment);
        await driver.resolveGate(params.runId, params.gateId, response);
        kickScheduler();
        void syncBdOutcomes();
        return describeRunForConductor(store.getRun(params.runId)!);
      }
      if (params.decision !== undefined) throw Error("decision только для part_decision");
      if (params.action === "pause_all") {
        const result = await pauseShipNow();
        return `Ship поставлена на общую паузу: остановлено чипов ${result.stoppedChips}, снято броней ${result.releasedLeases}. Состояние и worktrees сохранены.`;
      }
      if (params.action === "resume_all") {
        await resumeShipNow();
        return "Общая пауза Ship снята: активные чипы продолжают работу, очередь и планировщик запущены.";
      }
      if (params.action === "free_space") {
        const result = await freeSpaceNow();
        return `Освобождено ${result.freedMb} МБ: worktrees ${result.worktreesRemoved}, архив ${result.archived}, снято броней ${result.releasedLeases}. Свободно ${result.diskFreeGb === null ? "?" : result.diskFreeGb.toFixed(1)} ГБ. Ожидающие запуски разбужены.`;
      }
      if (params.action === "archive_completed") {
        const result = await archiveCompletedRuns(
          params.olderThanHours ?? 0,
          "owner",
        );
        return `Архивировано запусков: ${result.archived}; освобождено ${result.freedMb} МБ. Ветки и досье сохранены.`;
      }
      if (params.action === "start_task" || params.action === "queue_task") {
        const taskId = params.taskId?.trim();
        if (!taskId) throw new Error("Для start_task/queue_task нужен taskId");
        if (params.action === "start_task") {
          const result = await startTaskById(taskId);
          publishChanged();
          return result.runId
            ? `Задача ${taskId} запущена: ${result.runId}.\n\n${describeRunForConductor(store.getRun(result.runId)!)}`
            : `Задача ${taskId} поставлена в очередь (свободных слотов нет).`;
        }
        queueTaskById(taskId);
        return `Задача ${taskId} поставлена в очередь.`;
      }
      const row = findRunForConductor(params.runId, ctx.threadId, ctx.projectId);
      if (!row) throw new Error("Запуск Ship не найден; укажите runId или slug.");
      const runId = row.id;
      if (params.action === "revise_plan") {
        const result = await revisePlanRun(runId, params.comment ?? "");
        const fresh = store.getRun(runId);
        return `${result}\n\n${fresh ? describeRunForConductor(fresh) : ""}`;
      }
      if (
        params.action === "approve_gate" ||
        params.action === "reject_gate" ||
        params.action === "answer_gate"
      ) {
        const gate = params.gateId
          ? store.getGate(params.gateId)
          : (store
              .listGates(runId)
              .filter((candidate) => candidate.status === "pending")
              .at(-1) ?? null);
        if (!gate || gate.runId !== runId) {
          throw new Error("У запуска нет подходящего гейта");
        }
        if (gate.status !== "pending") {
          throw new Error(`Гейт ${gate.id} уже закрыт`);
        }
        if (params.action === "answer_gate" && !(params.comment ?? "").trim()) {
          throw new Error("Для answer_gate нужен comment — текст ответа владельца");
        }
        const decision =
          params.action === "reject_gate" ? "reject" : "approve";
        await driver.resolveGate(runId, gate.id, {
          decision,
          ...(params.comment !== undefined
            ? { comment: params.comment }
            : {}),
        });
        kickScheduler();
        void syncBdOutcomes();
        const fresh = store.getRun(runId);
        return `Гейт ${gate.id} [${gate.kind}] → ${decision}.\n\n${
          fresh ? describeRunForConductor(fresh) : ""
        }`;
      }
      if (params.action === "stop_run") {
        await driver.stop(runId, params.comment);
        kickScheduler();
        const fresh = store.getRun(runId);
        return `Запуск остановлен.\n\n${
          fresh ? describeRunForConductor(fresh) : ""
        }`;
      }
      if (params.action === "resume_run") {
        await driver.resumeRun(runId, params.comment);
        kickScheduler();
        void syncBdOutcomes();
        const fresh = store.getRun(runId);
        return `Запуск возобновлён.\n\n${
          fresh ? describeRunForConductor(fresh) : ""
        }`;
      }
      if (params.action === "archive_run") {
        const result = await archiveRunById(runId, "owner");
        return `Запуск ${runId} в архиве: worktrees ${result.worktreesRemoved}, освобождено ${result.freedMb} МБ; ветка ${row.state.sliceBranch} и досье сохранены.`;
      }
      throw new Error(`Неизвестное действие: ${String(params.action)}`);
    },
  });

  bb.agents.configure((context) => {
    const meta = context.pluginMetadata as Record<string, unknown>;
    const isRoot =
      meta.shipPurpose === "root" || meta.shipChipId === "root";
    const bound = store.getRunByRoot(context.thread.id);
    const starting = isRoot && meta.shipEffect === "root-init" && typeof meta.shipRunId === "string"
      ? store.getRun(meta.shipRunId) : null;
    const root = bound ?? starting;
    if (root?.state.route?.rootFlow?.interactive && root.projectId === context.project.id &&
        context.origin.pluginId === "ship" && !context.thread.parentThreadId &&
        context.provider.id === root.state.assignments.conductor?.provider &&
        context.provider.model === root.state.assignments.conductor?.model &&
        (bound || (!root.state.rootThreadId && context.environment?.path === root.state.slicePath &&
          store.effects.unresolved(root.id).some(effect => effect.id === "root-init")))) {
      if (!store.listEvents(root.id, 200).some(event =>
        event.type === "interactive_solo_configured" && event.data.threadId === context.thread.id)) {
        store.appendEvent(root.id, "interactive_solo_configured",
          {threadId:context.thread.id, provider:context.provider.id, model:context.provider.model});
      }
      return {
        tools: [],
        skills: [],
        instructions: "Ты корневой агент интерактивного Solo. Выполняй поручение в рабочей копии только когда Ship присылает рабочую задачу. На служебный запрос отвечай без инструментов. Не создавай дочерние сессии, не публикуй и не интегрируй ветку.",
      };
    }
    return {
      tools: isRoot ? ["ship_status", "ship_control"] : [],
      skills: ["ship"],
      ...(isRoot ? { instructions: ROOT_TOOL_INSTRUCTIONS } : {}),
    };
  });

  async function revisePlanRun(
    runId: string,
    comment: string,
  ): Promise<string> {
    const row = store.getRun(runId);
    if (!row) throw new Error(`Запуск ${runId} не найден`);
    const state = row.state;
    if (state.route) throw Error("Изменение защищённого плана требует новой сверки");
    if (state.stage === "done" || state.archivedAt) {
      throw new Error("Нельзя пересобрать план завершённого или архивного запуска");
    }
    if (
      state.parts.some(
        (part) =>
          part.status === "integrated" ||
          part.status === "writing" ||
          part.status === "verifying" ||
          part.status === "reviewing",
      )
    ) {
      throw new Error(
        "Части уже выполняются или приняты — revise_plan допустим только до старта волны",
      );
    }
    const instruction = comment.trim();
    if (instruction === "") {
      throw new Error("Нужно comment — указание, что исправить в техплане");
    }
    if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
    const plan = state.plan;
    plan.revision += 1;
    plan.json = undefined;
    plan.digest = undefined;
    plan.reviewAttempts = 0;
    plan.advisedAttempt = undefined;
    plan.findings = undefined;
    plan.plannerChipId = undefined;
    plan.reviewChipId = undefined;
    plan.reviewRound = 0;
    plan.gate = undefined;
    plan.strategicGuidance = instruction;
    state.parts = [];
    for (const gate of store.listGates(runId)) {
      if (gate.status === "pending") {
        store.resolveGate(gate.id, {
          decision: "stop",
          comment: "Дирижёр вернул техплан на пересборку",
        });
        runtime.gateClosed?.(gate.id);
      }
    }
    state.conductor = undefined;
    state.question = undefined;
    state.advice = undefined;
    state.failure = undefined;
    state.error = undefined;
    state.resumeStage = undefined;
    state.stage = "plan";
    store.saveRunState(runId, state);
    store.appendEvent(runId, "plan_revised_by_conductor", {
      revision: plan.revision,
      guidance: instruction,
    });
    publishChanged();
    await driver.kick(runId);
    return `Техплан возвращён на пересборку (ревизия ${plan.revision}) с указанием: ${instruction}`;
  }

  async function briefRootThreads(): Promise<void> {
    for (const row of store.listRuns(300)) {
      const state = row.state;
      if (state.route || !state.rootThreadId || state.archivedAt) continue;
      if ((state.rootBriefedVersion ?? 0) >= ROOT_BRIEF_VERSION) continue;
      const text = [
        `[Ship] Ты теперь живой дирижёр-оператор запуска ${row.id} (${row.slug}).`,
        describeRunForConductor(row),
        "",
        "Ты технический директор и супервизор сессии, а не просто пересыльщик задач: проверяй, что работа идёт по критериям владельца, замечай риски и бессмысленные циклы.",
        `Инструменты ship_status и ship_control доступны в новых сессиях; в текущей сессии используй CLI: \`bb ship status ${row.id} --json\`, \`bb ship resume ${row.id}\`, \`bb ship approve ${row.id} <gateId> --comment ...\`, \`bb ship reject ${row.id} <gateId>\`, \`bb ship revise-plan ${row.id} --comment "..."\`, \`bb ship stop ${row.id}\`, \`bb ship archive ${row.id}\` или \`bb ship archive --completed\`.`,
        "Перед ответом о статусе всегда проверяй фактическое состояние. Это информационное обновление: без явной просьбы владельца ничего не меняй и не возобновляй.",
        "Если владелец пишет «да, давай» на вопрос или лимит — проверь статус и выполни обоснованное действие по поручению: approve_gate/answer_gate с понятным комментарием и причиной, resume_run, revise_plan, stop_run, free_space или archive_completed; если данных не хватает — задай один точный вопрос. Сам код продукта не меняй, push/merge/deploy не делай.",
        "Если видишь ожидание «Мало свободного диска» — объясни это и выполни free_space: он чистит отработавшие worktrees, архивирует терминальные запуски, снимает лишние брони и будит ожидающие.",
      ].join("\n");
      try {
        await runtime.sendOnce(
          state.rootThreadId,
          `ship:conductor-brief:v${ROOT_BRIEF_VERSION}`,
          text,
        );
        state.rootBriefedVersion = ROOT_BRIEF_VERSION;
        store.saveRunState(row.id, state);
        store.appendEvent(row.id, "root_briefed", {
          version: ROOT_BRIEF_VERSION,
          threadId: state.rootThreadId,
        });
        publishChanged();
      } catch (error) {
        bb.log.warn(
          `ship brief root ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // ---------------------------------------------------------------- events
  bb.events.on("experimental_thread.settled", (event) => {
    if (event.outcome === "cancelled" && store.getRunByRoot(event.thread.id)?.state.route?.rootFlow?.interactive) {
      void driver.onRootSettled(event.thread.id, "cancelled", "", null);
      kickScheduler();
      return;
    }
    if (event.outcome === "completed") {
      void driver.onChipSettled(
        event.thread.id,
        "completed",
        event.lastAssistantText ?? "",
        null,
      );
      kickScheduler();
      return;
    }
    if (event.outcome === "failed") {
      void driver.onChipSettled(
        event.thread.id,
        "failed",
        "",
        event.error ?? null,
      );
      kickScheduler();
    }
  });

  // ---------------------------------------------------------------- service
  bb.background.service("ship-driver", {
    async start(signal) {
      // После загрузки плагина сверяем состояние: события, пропущенные
      // пока плагин был выключен, не переигрываются ядром.
      try {
        await driver.reconcileAll();
        // Переоткрываем формы ожидающих гейтов (Agent Board / композер
        // корневого потока), прерванные перезагрузкой плагина.
        for (const run of store.listRuns(100)) {
          if (!run.state.rootThreadId) continue;
          if (["done", "stopped", "stop_requested"].includes(run.state.stage)) continue;
          for (const gate of store.listGates(run.id)) {
            if (gate.status === "pending") void openGateInteraction(gate);
          }
        }
      } catch (error) {
        bb.log.error(`ship reconcile failed: ${String(error)}`);
      }
      // Очередь задач возобновляется после перезагрузки плагина.
      void briefRootThreads();
      kickScheduler();
      void syncBdOutcomes();
      void autoArchiveCompleted();
      void sweepCodexArchive(signal);
      void rescueDiskIfLow();
      void runWatchdogCheck(false);
      while (!signal.aborted) {
        await sleep(15_000, signal);
        if (signal.aborted) break;
        try {
          await driver.reconcileAll();
        } catch (error) {
          bb.log.error(`ship reconcile failed: ${String(error)}`);
        }
        kickScheduler();
        void syncBdOutcomes();
        void autoArchiveCompleted();
        void sweepCodexArchive(signal);
        void rescueDiskIfLow();
        void runWatchdogCheck(false);
      }
    },
  });

  // ---------------------------------------------------------------- CLI
  bb.cli.register({
    name: "ship",
    summary: "Детерминированный дирижёр Ship: задачи, гейты, статусы",
    commands: [
      { name: "list", summary: "Список задач Ship", usage: "bb ship list [--json]" },
      {
        name: "status",
        summary: "Состояние задачи Ship",
        usage: "bb ship status <run-id> [--json]",
      },
      {
        name: "start",
        summary: "Запустить задачу Ship",
        usage:
          "bb ship start --task <текст> [--plan-json <json>] [--controls-json <json>] [--mode auto|solo|solo_review|team|full_ship|research] [--project <id>] [--slug <slug>] [--verify <команда>]... [--roles <json>] [--max-parallel N] [--base <ref>] [--json]",
      },
      {
        name: "approve",
        summary: "Одобрить гейт владельца",
        usage: "bb ship approve <run-id> <gate-id> [--comment <текст>] [--json]",
      },
      {
        name: "reject",
        summary: "Отклонить гейт владельца",
        usage: "bb ship reject <run-id> <gate-id> [--comment <текст>] [--json]",
      },
      {
        name: "stop",
        summary: "Остановить задачу Ship",
        usage: "bb ship stop <run-id> [--json]",
      },
      {
        name: "resume",
        summary: "Продолжить остановленный/заблокированный запуск Ship",
        usage: "bb ship resume <run-id> [--comment <текст>] [--json]",
      },
      {
        name: "choose-mode",
        summary: "Выбрать режим до присоединения корня",
        usage: "bb ship choose-mode <run-id> <mode> <revision>",
      },
      {
        name: "answer-root",
        summary: "Ответить на уточнение о режиме",
        usage: "bb ship answer-root <run-id> <revision> --answer <текст>",
      },
      {
        name: "revise-plan",
        summary: "Вернуть техплан Ship на пересборку с указанием (до старта волны)",
        usage: "bb ship revise-plan <run-id> --comment <текст> [--json]",
      },
      {
        name: "archive",
        summary: "В архив: убрать worktrees завершённого Ship (ветка и история сохраняются)",
        usage:
          "bb ship archive <run-id> | archive --completed [--hours N] [--json]",
      },
      {
        name: "tasks",
        summary: "Доска задач Ship: list | add | import | queue | start",
        usage:
          "bb ship tasks list [--project <id>] | add --title <текст> --project <id> [--description <текст>] [--bd <id>] [--priority P2] [--verify <команда>]... | import --project <id> | queue <taskId> | start <taskId> [--json]",
      },
      {
        name: "free-space",
        summary: "Освободить диск: worktrees, архив терминальных запусков, лишние брони и разбудить ожидающие",
        usage: "bb ship free-space [--json]",
      },
      {
        name: "pause",
        summary: "Общая пауза Ship: остановить активные ходы агентов и снять бронь памяти",
        usage: "bb ship pause [--json]",
      },
      {
        name: "unpause",
        summary: "Продолжить Ship после общей паузы",
        usage: "bb ship unpause [--json]",
      },
      {
        name: "watchdog",
        summary: "Сторож Ship: последняя проверка или ручной запуск",
        usage: "bb ship watchdog [--run] [--json]",
      },
      {
        name: "pult",
        summary: "Пульт Ship: память, очередь, запуски и гейты",
        usage: "bb ship pult [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((token) => token !== "--json");
      const command = args[0];
      const rest = args.slice(1);
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value) : text,
      });
      const usage = {
        exitCode: 1,
        stderr:
          "Использование: bb ship list | status <run> | start --task <текст> | approve <run> <gate> | reject <run> <gate> | stop <run> | resume <run> | revise-plan <run> --comment <текст> | archive <run>|--completed [--hours N] | free-space | pause | unpause | watchdog [--run] | tasks list|add|import|queue|start | pult",
      };
      const flag = (name: string): string | undefined => {
        const index = rest.indexOf(name);
        return index >= 0 ? rest[index + 1] : undefined;
      };
      const multiFlag = (name: string): string[] => {
        const values: string[] = [];
        rest.forEach((token, index) => {
          if (token === name && rest[index + 1]) values.push(rest[index + 1]);
        });
        return values;
      };
      const positionals = rest.filter(
        (token, index) =>
          !token.startsWith("--") &&
          !(index > 0 && (rest[index - 1] ?? "").startsWith("--")),
      );

      if (command === undefined || command === "help" || command === "--help") {
        return { exitCode: 0, stdout: stateSnapshotText(stateSnapshot()) };
      }
      if (command === "list") {
        const snapshot = stateSnapshot();
        return reply(snapshot.runs, stateSnapshotText(snapshot));
      }
      if (command === "status") {
        const runId = positionals[0];
        if (!runId) return usage;
        const view = runView(runId);
        if (!view) return { exitCode: 1, stderr: `Задача ${runId} не найдена` };
        return reply(view, runText(view));
      }
      if (command === "answer-root") {
        const [runId, revision] = positionals;
        const answer = flag("--answer");
        if (!runId || !revision || !/^\d+$/.test(revision) || !answer)
          return {exitCode:1, stderr:"bb ship answer-root <runId> <revision> --answer <текст>"};
        if (store.getRun(runId)?.state.rootThreadId)
          throw Error("SDK не подтверждает действие владельца для активного корня");
        await driver.answerRootQuestion(runId, Number(revision), answer);
        return reply({ok:true}, "Ответ владельца сохранён");
      }
      if (command === "choose-mode") {
        const [runId, mode, revision] = positionals;
        if (!runId || !revision || !/^\d+$/.test(revision))
          return {exitCode:1, stderr:"bb ship choose-mode <runId> <mode> <revision>"};
        if (store.getRun(runId)?.state.rootThreadId)
          throw Error("SDK не подтверждает действие владельца для активного корня");
        await driver.chooseRootMode(runId, Number(revision), selectableMode.parse(mode));
        kickScheduler();
        return reply({ok:true}, "Решение владельца сохранено");
      }
      if (command === "start") {
        const task = flag("--task");
        if (!task) return { exitCode: 1, stderr: "Нужен --task <текст>" };
        const rolesRaw = flag("--roles");
        if (rolesRaw !== undefined) {
          const parsed = assignmentsSchema.safeParse(JSON.parse(rolesRaw));
          if (!parsed.success) {
            return { exitCode: 1, stderr: "Некорректный JSON ролей" };
          }
        }
        const project = await resolveProject(flag("--project"));
        const maxParallel = flag("--max-parallel");
        const startInput = startRpcInputSchema.parse({
          task,
          executionMode: modeSchema.optional().parse(flag("--mode")),
          ...(flag("--plan-json") ? { approvedPlan: JSON.parse(flag("--plan-json")!) } : {}),
          ...(flag("--controls-json")
            ? { controls: JSON.parse(flag("--controls-json")!) }
            : {}),
          ...(flag("--slug") ? { slug: flag("--slug") } : {}),
          ...(flag("--project") ? { projectId: flag("--project") } : {}),
          ...(rolesRaw
            ? { assignments: assignmentsSchema.parse(JSON.parse(rolesRaw)) }
            : {}),
          ...(multiFlag("--verify").length > 0
            ? { verifyCommands: multiFlag("--verify") }
            : {}),
          ...(maxParallel ? { maxParallel: Number(maxParallel) } : {}),
          ...(flag("--base") ? { baseBranch: flag("--base") } : {}),
        });
        const runId = await driver.start(startInput, project);
        if (startInput.assignments)
          await rememberStartAssignments(
            startInput.assignments,
            store.getRun(runId)?.state.assignments,
          );
        return reply({ runId }, `Запущено: ${runId}`);
      }
      if (command === "approve" || command === "reject") {
        const runId = positionals[0];
        const gateId = positionals[1];
        if (!runId || !gateId) return usage;
        const comment = flag("--comment");
        await driver.resolveGate(runId, gateId, {
          decision: command === "approve" ? "approve" : "reject",
          ...(comment !== undefined ? { comment } : {}),
        });
        kickScheduler();
        return reply({ ok: true, runId, gateId }, `Гейт ${gateId} закрыт: ${command}`);
      }
      if (command === "stop") {
        const runId = positionals[0];
        if (!runId) return usage;
        await driver.stop(runId);
        kickScheduler();
        const stage = store.getRun(runId)?.stage;
        return reply(
          { ok: true, runId, stage },
          stage === "stop_requested"
            ? "Ожидается подтверждение остановки"
            : `Задача ${runId} · ${stage}`,
        );
      }
      if (command === "resume") {
        const runId = positionals[0];
        if (!runId) return usage;
        await driver.resumeRun(runId, flag("--comment"));
        kickScheduler();
        void syncBdOutcomes();
        const view = runView(runId);
        return reply(
          { ok: true, runId, view },
          `Запуск ${runId} возобновлён: ${view?.stage ?? "?"}`,
        );
      }
      if (command === "revise-plan") {
        const runId = positionals[0];
        if (!runId) return usage;
        const comment = flag("--comment") ?? "";
        const result = await revisePlanRun(runId, comment);
        return reply({ ok: true, runId }, result);
      }
      if (command === "archive") {
        if (rest.includes("--completed")) {
          const hoursRaw = flag("--hours");
          const hours = hoursRaw === undefined ? 0 : Number(hoursRaw);
          if (!Number.isFinite(hours) || hours < 0) {
            return { exitCode: 1, stderr: "--hours: нужно неотрицательное число" };
          }
          const result = await archiveCompletedRuns(hours, "cli");
          return reply(
            { ok: true, ...result },
            `Архивировано: ${result.archived}, освобождено ${result.freedMb} МБ`,
          );
        }
        const runId = positionals[0];
        if (!runId) return usage;
        const result = await archiveRunById(runId, "cli");
        return reply(
          { ok: true, runId, ...result },
          `Запуск ${runId} в архиве: worktrees ${result.worktreesRemoved}, освобождено ${result.freedMb} МБ; ветка сохранена`,
        );
      }
      if (command === "tasks") {
        const sub = rest[0];
        const taskArgs = rest.slice(1);
        const tflag = (name: string): string | undefined => {
          const index = taskArgs.indexOf(name);
          return index >= 0 ? taskArgs[index + 1] : undefined;
        };
        const tmulti = (name: string): string[] => {
          const values: string[] = [];
          taskArgs.forEach((token, index) => {
            if (token === name && taskArgs[index + 1]) {
              values.push(taskArgs[index + 1]);
            }
          });
          return values;
        };
        const tpositionals = taskArgs.filter(
          (token, index) =>
            !token.startsWith("--") &&
            !(index > 0 && (taskArgs[index - 1] ?? "").startsWith("--")),
        );
        if (sub === "list") {
          syncTasks();
          const projects = await listProjects();
          const tasks = store
            .listTasks(tflag("--project"))
            .map((task) => taskView(task, projects));
          return reply(tasks, tasksText(tasks));
        }
        if (sub === "add") {
          const title = tflag("--title");
          const projectId = tflag("--project");
          if (!title || !projectId) {
            return {
              exitCode: 1,
              stderr: "Нужны --title <текст> и --project <id>",
            };
          }
          const priority = tflag("--priority");
          if (priority && !/^P[0-4]$/.test(priority)) {
            return { exitCode: 1, stderr: "--priority: ожидаю P0..P4" };
          }
          const description = tflag("--description");
          const bdId = tflag("--bd");
          const verify = tmulti("--verify");
          const task = await createTask({
            executionMode: modeSchema.optional().parse(tflag("--mode")),
            title,
            projectId,
            ...(description ? { description } : {}),
            ...(bdId ? { bdId } : {}),
            ...(priority ? { priority: priority as TaskPriority } : {}),
            ...(verify.length > 0 ? { verifyCommands: verify } : {}),
          });
          return reply(task, `Задача ${task.id} создана`);
        }
        if (sub === "import") {
          const projectId = tflag("--project");
          if (!projectId) {
            return { exitCode: 1, stderr: "Нужен --project <id>" };
          }
          const result = await importBdTasks(projectId);
          return reply(
            result,
            `Импортировано: ${result.imported}, пропущено (уже на доске): ${result.skipped}`,
          );
        }
        if (sub === "queue") {
          const taskId = tpositionals[0];
          if (!taskId) return { exitCode: 1, stderr: "Нужен <taskId>" };
          const task = await queueTaskById(taskId);
          return reply(task, `Задача ${taskId} в очереди`);
        }
        if (sub === "start") {
          const taskId = tpositionals[0];
          if (!taskId) return { exitCode: 1, stderr: "Нужен <taskId>" };
          const result = await startTaskById(taskId);
          return reply(
            result,
            result.queued
              ? `Задача ${taskId} поставлена в очередь: нет свободных слотов`
              : `Запущено: ${result.runId}`,
          );
        }
        return {
          exitCode: 1,
          stderr:
            "Использование: bb ship tasks list [--project <id>] | add --title <текст> --project <id> | import --project <id> | queue <taskId> | start <taskId>",
        };
      }
      if (command === "free-space") {
        const result = await freeSpaceNow();
        return reply(
          result,
          `Освобождено ${result.freedMb} МБ: worktrees ${result.worktreesRemoved}, архив ${result.archived}, снято броней ${result.releasedLeases}. Свободно ${result.diskFreeGb === null ? "?" : result.diskFreeGb.toFixed(1)} ГБ. Ожидающие запуски разбужены.`,
        );
      }
      if (command === "pause") {
        const result = await pauseShipNow();
        return reply(
          result,
          `Ship на общей паузе: остановлено чипов ${result.stoppedChips}, снято броней ${result.releasedLeases}. Состояние и worktrees сохранены.`,
        );
      }
      if (command === "unpause") {
        const result = await resumeShipNow();
        return reply(result, "Общая пауза Ship снята: работа продолжается.");
      }
      if (command === "watchdog") {
        const state = rest.includes("--run")
          ? await runWatchdogCheck(true)
          : store.getWatchdogState();
        return reply(state, watchdogStateText(state));
      }
      if (command === "pult") {
        const state = await pultState();
        return reply(state, pultText(state));
      }
      return usage;
    },
  });

  bb.onDispose(() => {
    for (const controller of gateControllers.values()) controller.abort();
    gateControllers.clear();
    bb.log.info("ship plugin disposed");
  });
}

function stateSnapshotText(snapshot: {
  runs: Array<{
    id: string;
    slug: string;
    stage: string;
    title: string;
    gates: Array<{ id: string; kind: string; status: string }>;
  }>;
}): string {
  if (snapshot.runs.length === 0) return "Задач Ship нет.";
  return snapshot.runs
    .map((run) => {
      const pending = run.gates.filter((gate) => gate.status === "pending");
      const gatesText =
        pending.length > 0
          ? ` · ждёт вас: ${pending.map((gate) => `${gate.kind} (${gate.id})`).join(", ")}`
          : "";
      return `${run.id}  [${run.stage}]  ${run.slug}  ${run.title}${gatesText}`;
    })
    .join("\n");
}

function tasksText(tasks: TaskView[]): string {
  if (tasks.length === 0) return "Задач Ship нет.";
  return tasks
    .map((task) => {
      const parts = [
        task.id,
        `[${task.status}]`,
        task.priority,
        task.bdId ?? "без bd",
        task.projectName ?? task.projectId,
        task.title,
      ];
      if (task.error) parts.push(`ошибка: ${task.error}`);
      return parts.join("  ");
    })
    .join("\n");
}

function pultText(state: PultState): string {
  const lines: string[] = [];
  const memory = state.memory;
  if (memory.available) {
    lines.push(
      `память: доступно ${memory.availableGb ?? "?"} ГБ · в брони ${memory.bookedGb ?? "?"} ГБ · бюджет ${memory.budgetGb ?? "?"} ГБ`,
    );
    for (const lease of memory.leases) {
      lines.push(`- бронь: ${lease.holder} ${lease.gb} ГБ${lease.note ? ` · ${lease.note}` : ""}`);
    }
  } else {
    lines.push(`память: недоступна${memory.error ? ` (${memory.error})` : ""}`);
  }
  lines.push(
    `диск: ${state.disk.freeGb === null ? "?" : state.disk.freeGb.toFixed(1)} ГБ свободно · нужно ≥ ${state.disk.minFreeGb} ГБ${state.disk.ok ? "" : " · МАЛО"}`,
  );
  if (state.systemPaused) {
    lines.push("общая пауза Ship: ДА (агенты остановлены, бронь памяти снята)");
  }
  lines.push(
    `очередь: ${state.queue.paused ? "на паузе" : "работает"} · лимит ${state.queue.maxActiveRuns} · активно ${state.queue.activeCount} · в очереди ${state.queue.queuedCount}`,
  );
  if (state.waiting.length > 0) {
    lines.push(`ждут (${state.waiting.length}):`);
    for (const item of state.waiting) {
      lines.push(
        `- ${item.kind}${item.slug ? ` ${item.slug}` : ""}: ${item.reason}`,
      );
    }
  } else {
    lines.push("ждут: никто");
  }
  const active = state.runs.filter(
    (run) => run.stage !== "done" && run.stage !== "stopped",
  );
  const pendingGates = active.flatMap((run) =>
    run.gates
      .filter((gate) => gate.status === "pending")
      .map((gate) => `${run.slug}: ${gate.kind} (${gate.id})`),
  );
  if (pendingGates.length > 0) {
    lines.push(`ждут решения владельца: ${pendingGates.join(", ")}`);
  }
  for (const run of active) {
    lines.push(
      `запуск ${run.id} [${run.stage}] ${run.slug} ${run.title}${run.waitReason ? ` — ждёт: ${run.waitReason}` : ""}`,
    );
  }
  if (state.tasks.length > 0) {
    lines.push("задачи:");
    lines.push(tasksText(state.tasks));
  }
  return lines.join("\n");
}

function runText(view: {
  id: string;
  slug: string;
  stage: string;
  sliceBranch: string;
  slicePath: string;
  baseSha: string;
  error: string | null;
  pricing?: {
    version: string;
    tier: "peak" | "off-peak";
    prices: { cacheHit: number; cacheMiss: number; output: number };
  };
  parts: Array<{ id: string; status: string; attempts: number }>;
  gates: Array<{ id: string; kind: string; status: string }>;
}): string {
  const lines = [
    `${view.id} [${view.stage}] ${view.slug}`,
    `ветка: ${view.sliceBranch} · копия: ${view.slicePath}`,
    `база: ${view.baseSha}`,
  ];
  if (view.error) lines.push(`ошибка: ${view.error}`);
  if (view.pricing) {
    const p = view.pricing;
    const est = (100000 * p.prices.cacheMiss + 8000 * p.prices.output) / 1e6;
    lines.push(
      `тариф DeepSeek Flash (${p.version}): ${p.tier} · вход $${p.prices.cacheMiss}/1M (cache hit $${p.prices.cacheHit}) · выход $${p.prices.output}/1M · оценка 100k входа + 8k выхода ≈ $${est.toFixed(4)}`,
    );
  }
  if (view.parts.length > 0) {
    lines.push("части:");
    for (const part of view.parts) {
      lines.push(`- ${part.id}: ${part.status} (попыток ${part.attempts})`);
    }
  }
  const pending = view.gates.filter((gate) => gate.status === "pending");
  if (pending.length > 0) {
    lines.push("ждут владельца:");
    for (const gate of pending) {
      lines.push(`- ${gate.kind}: ${gate.id}`);
    }
  }
  return lines.join("\n");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

// Импорты схем держим в сигнатурах контракта; expandHome нужен драйверу.
void expandHome;
