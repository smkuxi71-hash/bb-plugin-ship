import {limitNotice,transferBrief} from "./writer-limit";
import { canRecordCodexCleanup } from "./codex-archive";
import { codeAssignmentAllowed, digest, soloOperationId, soloOperationSchema, type SoloOperation } from "./solo-text";
import { autoGrantMatches, codeRoot, rootCanHandoff, rootDecisionSchema, recoverRootDecision, rootReviewRequest, rootRoles, rootMatrix, interactiveSoloInput, type InteractiveSoloInput, type RootDecision, type RootMode, type RootWorkflowPort } from "./root-workflow";
import {NotSent} from "./effects";
import { reassess, verifyChanges } from "./controls";
import { initialize, prepareWave, verifyCandidate } from "./route-execution";
import { sameInteractiveAssignment, permitsInteractiveAuto, permitsInteractiveSolo, escalate, reviewFor, omitOptional, type Inputs } from "./routing";
import {
  accessFailure,
  rolesFor,
  checkModel,
  boundedText,
  prediction,
  type GuardedPort,
  type TextKind,
  verifyTrustedLogic,
} from "./route-runtime";
import {
  history,
  actions,
  policy,
  total,
  allowed,
  record,
  classify,
  finalOutcome,
} from "./review-policy";
// Детерминированный дирижёр Ship.
// Код (этот файл), а не LLM, ведёт переходы: запускает роли-потоки BB,
// разбирает их JSON-ответы, гоняет Verify через host-часть, сливает ветки,
// открывает гейты владельцу и восстанавливает состояние после перезапуска.
import { randomUUID } from "node:crypto";
import {
  buildAttachmentStates,
  promptAttachments,
  type PromptAttachment,
} from "./attachments";
import { worktreeAllowed } from "./archive";
import {
  canonicalJson,
  causeKeyOf,
  classifyFailure,
  deadlocked,
  digestOf,
  extractJsonBlock,
  extractQuestion,
  extractQuestionOptions,
  formatFindings,
  illegalFiles,
  isBlockedReport,
  parseAdvice,
  pathAllowed,
  parseConductorReply,
  parsePlan,
  parseVerdict,
  readyParts,
  routeAdvisory,
  slugify,
} from "./engine";
import {
  advicePrompt,
  autoContinuePrompt,
  conductorDesignPrompt,
  conductorPartApprovePrompt,
  conductorPlanPrompt,
  conductorPlanReadyPrompt,
  conductorQuestionPrompt,
  designPrompt,
  designRevisionPrompt,
  dossierMarkdown,
  finalReviewPrompt,
  fixPrompt,
  partReviewPrompt,
  partReviewUpdatePrompt,
  planPrompt,
  planReviewPrompt,
  planReviewUpdatePrompt,
  roleTitle,
  rootConductorPrompt,
  writerPrompt,
} from "./prompts";
import { ROLE_NAMES } from "./types";
import type { ShipStore } from "./store";
import type {
  AdviceAction,
  AdviceKind,
  AdviceResume,
  AdviceState,
  Assignments,
  ConductorKind,
  ConductorRequest,
  ChipPurpose,
  ChipRow,
  Finding,
  GateResponse,
  GateRow,
  PartState,
  Proposal,
  QuestionState,
  RoleAssignment,
  RoleName,
  RunStage,
  RunState,
  ShipPlan,
  StartInput,
} from "./types";

export interface ProjectInfo {
  projectId: string;
  name: string;
  repoPath: string;
  hostId: string;
}

export interface ChipSpawnRequest {
  projectId: string;
  role: RoleName;
  parentThreadId?: string;
  prompt: string;
  title: string;
  hostId: string;
  worktreePath: string;
  branch: string;
  assignment: RoleAssignment;
  visible: boolean;
  attachments?: PromptAttachment[];
  metadata: {
    shipRunId: string;
    shipChipId: string;
    shipPurpose: string;
    shipPartId?: string;
  };
}

export interface HostOps {
  runCommand(
    hostId: string,
    cwd: string,
    command: string,
    timeoutMs: number,
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }>;
  worktreeAdd(
    hostId: string,
    repoPath: string,
    path: string,
    branch: string,
    baseRef: string,
  ): Promise<{ path: string; created: boolean }>;
  writeFile(
    hostId: string,
    path: string,
    content: string,
    encoding?: "utf8" | "base64",
  ): Promise<void>;
  readTextFile(
    hostId: string,
    path: string,
  ): Promise<{ exists: boolean; content: string | null }>;
  commitAll(
    hostId: string,
    cwd: string,
    message: string,
    paths?: string[],
  ): Promise<{ committed: boolean; head: string; detail: string }>;
  mergeBranch(
    hostId: string,
    cwd: string,
    branch: string,
    message: string,
  ): Promise<{
    merged: boolean;
    conflict: boolean;
    output: string;
    head: string;
  }>;
  diffNames(
    hostId: string,
    cwd: string,
    baseRef: string,
    headRef: string,
  ): Promise<string[]>;
  diffStat(
    hostId: string,
    cwd: string,
    baseRef: string,
    headRef: string,
  ): Promise<string>;
  revParse(hostId: string, cwd: string, ref: string): Promise<string>;
  worktreeStatus?(
    hostId: string,
    cwd: string,
  ): Promise<{ head: string; dirty: boolean; files: number; paths?: string[] }>;
  worktreeCheckout?(
    hostId: string,
    cwd: string,
    ref: string,
  ): Promise<string>;
  memoryLease(
    hostId: string,
    action: "acquire" | "release",
    holder: string,
    sessions?: number,
    note?: string,
  ): Promise<{ grant: "granted" | "busy" | "missing" | "error"; message: string }>;
  worktreeRemove?(
    hostId: string,
    repoPath: string,
    path: string,
  ): Promise<{
    removed: boolean;
    freedMb: number;
    existed?: boolean;
    preservedCommit?: string;
    preservedFiles?: number;
    savedHead?: string;
    error?: string;
  }>;
  admissionCheck?(
    hostId: string,
    cwd: string,
  ): Promise<{
    diskFreeGb: number | null;
    memoryAvailable: boolean;
    memoryError?: string;
    availableGb?: number;
    bookedGb?: number;
    budgetGb?: number;
    pressureLevel?: number;
    leaseHolders: string[];
  }>;
}

export interface ShipRuntime {
  guarded?: GuardedPort;
  rootWorkflow?: RootWorkflowPort;
  interactiveSolo?: {
    activeLimit?: () => number;
    checkRootProfile(state: RunState): Promise<void>;
    catalog(assignment: RoleAssignment, projectId: string, hostId: string): Promise<boolean>;
    checkWorktree(state: RunState, head: string): Promise<true>;
  };
  soloText?: {
    apply(state: RunState, operation: SoloOperation, publish:boolean): Promise<{head:string|null; ref:string}>;
    confirmOwner(operation: SoloOperation, submission: unknown): Promise<"approve" | "decline" | null>;
    offer(operation: SoloOperation): void;
    catalog(assignment: RoleAssignment, projectId:string, hostId:string): Promise<boolean>;
  };
  now(): number;
  log(level: "debug" | "info" | "warn" | "error", message: string): void;
  host: HostOps;
  spawnThread(request: ChipSpawnRequest): Promise<string>;
  /** Проверить назначение роли по каталогу провайдеров проекта/хоста. */
  validateAssignment?(assignment: RoleAssignment, projectId: string, hostId: string, strict?: boolean): Promise<boolean>;
  /** Запомнить выбор ролей владельцем для следующих запусков и рейтинга. */
  rememberAssignments?(changes: Partial<Assignments>): Promise<void> | void;
  /** Подобрать доступную модель для роли: рейтинг владельца → текущая → каталог. */
  preferredAssignment?(role: RoleName, projectId: string, hostId: string, fallback?: RoleAssignment): Promise<RoleAssignment | null>;
  sendOnce(threadId: string, marker: string, text: string, beforeSend?: () => Promise<void>): Promise<void>;
  followupFinished?(threadId: string, marker: string): Promise<boolean>;
  findThreadByChip(runId: string, chipId: string): Promise<string | null>;
  threadStatus(threadId: string): Promise<{
    status: string;
    failedTurn: boolean;
    updatedAt?: number | null;
    lastEventAt?: number | null;
    issue?: string | null;
    contextUsed?: number | null;
    contextWindow?: number | null;
  } | null>;
  threadOutput(threadId: string): Promise<string>;
  readAttachment?(
    projectId: string,
    path: string,
  ): Promise<{ base64: string } | null>;
  /** Остановить поток чипа (освободить процесс агента), если провайдер умеет. */
  stopThread?(threadId: string): Promise<void>;
  publish(runId: string): void;
  /** Гейт открыт: сервер показывает форму владельцу (и она видна в Agent Board). */
  gateOpened?(gate: GateRow): void;
  /** Гейт закрыт или запуск остановлен: форму нужно снять. */
  gateClosed?(gateId: string): void;
}

export interface DriverConfig {
  routing?: {
    projects?: Record<string, import("./routing").ProjectPolicy>;
    rules: Partial<Inputs>;
    maxCalls: number;
    budget?: number;
    ceiling?: number;
    persistentRoot?: boolean;
  };
  rootThreadEnabled: boolean;
  worktreesRoot: string;
  holdFilePath: string;
  memoryLeaseEnabled: boolean;
  visible: boolean;
  verifyTimeoutMs: number;
  defaultAssignments: Assignments;
  defaultVerifyCommands: string[];
  reviewOptions?:RunState["reviewOptions"];
  defaultMaxParallel: number;
  minDiskFreeGb?: number;
  /** Общая пауза Ship: не запускать ходы и не спавнить новые чипы. */
  systemPaused?: boolean;
  /** Убирать worktrees отработавших чипов (ветки сохраняются). */
  autoCleanupWorktrees?: boolean;
  codexArchiveEnabled?: boolean;
  codexAutoArchiveSince?: number;
}

export const PART_PLAN_MAX_CHARS = 60_000;

export const DEFAULT_ASSIGNMENTS: Assignments = {
  // Экономичный дирижёр: одна короткая карточка на исключение, без постоянных
  // вопросов и без вызовов на штатных переходах (как экономичный уровень Herdr).
  conductor: {
    provider: "pi",
    model: "deepseek/deepseek-flash",
    permissionMode: "full",
  },
  architect: {
    provider: "acp-antigravity",
    model: "gemini-helium",
    reasoningLevel: "medium",
    permissionMode: "full",
  },
  "co-pilot": {
    provider: "acp-antigravity",
    model: "claude-sonnet-5-5",
    reasoningLevel: "medium",
    permissionMode: "full",
  },
  writer: {
    provider: "acp-zcode",
    model: "glm-5.3-flash",
    permissionMode: "full",
  },
  review: {
    provider: "pi",
    model: "deepseek/deepseek-flash",
    reasoningLevel: "high",
    permissionMode: "full",
  },
  senior: {
    provider: "acp-zcode",
    model: "glm-5.4",
    permissionMode: "full",
  },
};

const TERMINAL: RunStage[] = ["done", "stopped"];

const SOLO_NO_CHANGES = "В рабочей копии нет изменений задачи";

export class AdmissionError extends Error {}
export class ShipDriver {
  private readonly textControllers = new Map<string, AbortController>();
  private assertDispatch(id: string) {
    if (this.config().systemPaused) throw Error("Ship на паузе");
    this.store.effects.checkOpen(id);
  }
  private beginEffect(id: string, s: RunState, key: string, kind: string) {
    this.assertDispatch(id);
    const cfg = this.config().routing;
    const project=cfg?.projects?.[s.projectId];
    const cap = Math.min(s.route!.budget ?? Infinity, cfg?.budget ?? Infinity,project?.budget??Infinity);
    this.store.effects.reserve(
      id,
      key,
      kind,
      Math.min(s.route!.maxCalls, cfg?.maxCalls ?? Infinity, project?.maxCalls??Infinity),
      cfg?.ceiling,
      Number.isFinite(cap) ? cap : undefined,
    );
    this.store.effects.begin(id, key);
  }
  private async guardedSend(
    id: string,
    s: RunState,
    thread: string,
    key: string,
    text: string,
    beforeSend?: () => Promise<void>,
  ) {
    if (!s.route) return this.runtime.sendOnce(thread, key, text);
    const chip = this.store.getChipByThread(thread);
    if (
      !chip ||
      chip.runId !== id ||
      accessFailure(this.runtime.guarded, chip.role, s.assignments[chip.role])
    )
      throw Error("Отклонена передача роли");
    this.beginEffect(id, s, key, "followup");
    this.store.effects.running(id, key, thread);
    try {
      await this.runtime.sendOnce(thread, `ship-followup:${id}:${key}`, text, beforeSend);
    } catch (e) {
      if (e instanceof NotSent) this.store.effects.followupNotSent(id, key);
      else this.store.effects.unknown(id, key);
      throw e;
    }
  }
  /**
   * Автоматически продолжает тот же поток-чип после обрыва или ответа без
   * требуемого JSON. Не создаёт новый чип и не теряет контекст/worktree.
   * На один ключ сбоя разрешена одна автоматическая попытка, затем гейт.
   */
  private async autoContinueChip(
    runId: string,
    state: RunState,
    chip: ChipRow,
    key: string,
    prompt: string,
    opts?: { reset?: boolean },
  ): Promise<boolean> {
    if (!chip.threadId) return false;
    const failureKind = String(chip.meta.failureKind ?? "");
    if (failureKind === "quota" || failureKind === "auth") return false;
    const counts = ((chip.meta.autoContinue as Record<string, number> | undefined) ?? {});
    const count = opts?.reset ? 0 : Number(counts[key] ?? 0);
    if (count >= 1) return false;
    chip.meta.autoContinue = { ...counts, [key]: count + 1 };
    const nonce = Number(chip.meta.autoContinueNonce ?? 0) + 1;
    chip.meta.autoContinueNonce = nonce;
    chip.meta.output = "";
    chip.meta.error = undefined;
    chip.meta.failureKind = undefined;
    chip.status = "running";
    this.store.updateChip(chip);
    try {
      await this.guardedSend(
        runId,
        state,
        chip.threadId,
        `auto-continue:${chip.id}:${key}:${count + 1}:${nonce}`,
        prompt,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      chip.status = "failed";
      chip.meta.error = message;
      chip.meta.failureKind = classifyFailure(message);
      this.store.updateChip(chip);
      return false;
    }
    this.note(runId, "chip_auto_continued", {
      chipId: chip.id,
      purpose: chip.purpose,
      partId: chip.partId,
      key,
    });
    this.store.saveRunState(runId, state);
    this.pending.add(runId);
    return true;
  }

  private settleThread(id: string, thread: string) {
    for (const effect of this.store.effects.unresolved(id))
      if (effect.thread === thread && effect.kind !== "followup") this.store.effects.settle(id, effect.id);
  }
  private async followupFinished(id: string, e: {id:string; thread:string|null}) {
    if (!e.thread || !this.runtime.followupFinished) return false;
    return this.runtime.followupFinished(e.thread, `ship-followup:${id}:${e.id}`).catch(() => false);
  }
  private async discoverEffect(id:string,key:string){
    const chip=this.store.getChip(key);
    if(!chip||chip.runId!==id||chip.status!=="spawning")return null;
    try{
      const thread=await this.runtime.findThreadByChip(id,key);
      if(!thread || this.store.getChipByThread(thread))return null;
      return thread;
    }catch{return null}
  }

  async reconcileEffect(id:string,key:string,revision:number,action:"RECHECK"|"HOLD"|"CLOSE_UNKNOWN",actor="owner"){
    const s=this.store.getRun(id)?.state;
    if (s?.route?.closedUnknown && s.stage === "stopped" && !s.archivedAt &&
        action === "RECHECK" && key === s.route.closedUnknown && revision === s.route.revision) {
      return this.recheckClosed(id, actor);
    }
    const e=this.store.effects.unresolved(id).find(x=>x.id===key);
    const pausedRoot = !!s?.route?.rootFlow?.interactive && e?.kind === "root" &&
      !TERMINAL.includes(s.stage) &&
      (s.stage === "stop_requested" || this.config().systemPaused || e.state === "unknown");
    if(!s?.route || s.archivedAt || s.route.revision!==revision || s.route.closedUnknown ||
      !e || !(pausedRoot ? ["unknown","sending","running"] : ["unknown","sending"]).includes(e.state) ||
      (e.thread && !["followup","root"].includes(e.kind)) ||
      (!pausedRoot && !["blocked","stop_requested"].includes(s.stage)) ||
      this.locks.has(id) || this.checkingInteractiveStop.has(id))
      throw Error("Нет актуального решения по этой операции");
    if(action==="RECHECK"){
      if (e.kind === "root" && s.route.rootFlow?.interactive) {
        if (s.route.suspendedEffect === key) {
          s.route.suspendedEffect = undefined;
          this.store.saveRunState(id, s);
        }
        if (s.stage === "stop_requested") await this.confirmStop(id);
        else await this.kick(id);
        return;
      }
      if (e.kind === "root" && s.stage === "blocked") {
        await this.kick(id);
        return;
      }
      if (e.kind === "followup") {
        if (await this.followupFinished(id,e)) {
          this.store.effects.settle(id,key);
          s.error="Завершение отправки подтверждено. Повторная выдача запрещена.";
        } else s.error="Завершение отправки не подтверждено. Резерв сохранён.";
        this.store.saveRunState(id,s);
        this.runtime.publish(id);
        return;
      }
      const found=await this.discoverEffect(id,key);
      if(found){
        this.store.bindRecovered(id,key,found,revision,actor);
        if(s.stage==="stop_requested")await this.confirmStop(id);
        this.runtime.publish(id);
        return;
      }
      s.error="Не найден единственный подтверждённый поток. Повторная отправка запрещена";
    }else if(action==="CLOSE_UNKNOWN"){
      // Logical closure only. Keep the external liability and memory lease.
      this.store.effects.requestStop(id);
      s.route.closedUnknown=key;
      s.route.blocked=undefined;
      s.stage="stopped";
      s.error="Закрыто с неопределённым исходом. Внешняя остановка не подтверждена, резерв сохранён.";
    }else if(action==="HOLD"){
      s.route.suspendedEffect=key;
      s.error="Сверка отложена владельцем. Резерв сохранён";
    }else throw Error("Недопустимое действие");
    this.store.saveRunState(id,s);
    this.note(id,"effect_decision",{action,actor,effectId:key,revision});
    this.runtime.publish(id);
  }

  private async settleStoppedRoot(id: string, key: string, thread: string) {
    const state = this.store.getRun(id)?.state;
    if (!state) return;
    const interactive = state.route?.rootFlow?.interactive;
    if (interactive && state.rootThreadId && state.rootThreadId !== thread) return;
    if (interactive && !state.rootThreadId) {
      const linked = this.store.getRunByRoot(thread);
      if (linked && linked.id !== id) return;
      state.rootThreadId = thread;
      this.store.effects.bindRoot(id, key, thread);
      this.store.saveRunState(id, state);
    }
    const receipt = await this.runtime.rootWorkflow?.receipt(thread, key);
    if (receipt && (receipt.readOnly || (interactive && receipt.interactive)))
      this.store.effects.settle(id, key, receipt.cost, receipt.tokens);
  }

  private readonly checkingClosed = new Set<string>();

  // A logical close never resumes the wave or sends another request.
  private async recheckClosed(id: string, actor?: string) {
    if (this.checkingClosed.has(id)) {
      if (actor) throw Error("Сверка уже выполняется");
      return;
    }
    this.checkingClosed.add(id);
    try {
      const s = this.store.getRun(id)?.state;
      if (!s?.route?.closedUnknown || s.stage !== "stopped") return;
      const { closedUnknown: effectId, revision } = s.route;
      const effects = this.store.effects;
      for (const e of effects.unresolved(id)) {
        if (e.kind === "root") {
          const thread = e.thread ?? this.store.getRun(id)?.state.rootThreadId ?? await this.runtime.rootWorkflow?.lookup(id, e.id);
          if (thread) await this.settleStoppedRoot(id, e.id, thread);
          continue;
        }
        if (e.kind === "followup") {
          if (await this.followupFinished(id,e)) effects.settle(id,e.id);
          continue;
        }
        const thread = e.thread ?? await this.discoverEffect(id, e.id);
        if (!thread) continue;
        if (!e.thread) {
          const current = this.store.getRun(id)!.state.route!;
          this.store.bindRecovered(id, e.id, thread, current.revision, actor ?? "dispatcher");
        }
        const info = await this.runtime.threadStatus(thread).catch(() => null);
        if (info && ["idle", "completed", "cancelled", "error"].includes(info.status))
          effects.settle(id, e.id);
      }
      const fresh = this.store.getRun(id)!.state;
      if (!fresh.route?.closedUnknown) return;
      if (!effects.unresolved(id).length) {
        const previousError = fresh.error;
        this.markStoppedChips(id);
        for (const lease of fresh.leases) {
          if (!lease.active) continue;
          const result = await this.runtime.host.memoryLease(fresh.hostId, "release", lease.holder)
            .catch(() => null);
          if (result?.grant !== "granted") continue;
          lease.active = false;
          this.store.saveRunState(id, fresh);
        }
        if (!fresh.leases.some(l => l.active)) {
          fresh.route.closedUnknown = undefined;
          fresh.route.suspendedEffect = undefined;
          fresh.route.blocked = undefined;
          fresh.error = "Работа внешних потоков завершена. Резерв освобождён.";
        } else {
          fresh.error = "Работа завершена. Снятие брони пока не подтверждено.";
          if (!actor && previousError === fresh.error && fresh.route.revision === revision) return;
        }
      } else if (!actor && fresh.route.revision === revision) {
        return;
      }
      this.store.saveRunState(id, fresh);
      this.note(id, "effect_decision", { action: "RECHECK", actor: actor ?? "dispatcher",
        effectId, revision, resolved: !fresh.route.closedUnknown });
      this.runtime.publish(id);
    } finally {
      this.checkingClosed.delete(id);
    }
  }

  private markStoppedChips(id: string) {
    for (const chip of this.store.listChips(id)) {
      if (["spawning", "running", "paused"].includes(chip.status)) {
        chip.status = "failed";
        chip.meta.error = "Остановлено";
        this.store.updateChip(chip);
      }
    }
  }

  private readonly checkingInteractiveStop = new Set<string>();

  private async confirmStop(id: string, requestRootStop = false) {
    const interactive = !!this.store.getRun(id)?.state.route?.rootFlow?.interactive;
    if (interactive && this.checkingInteractiveStop.has(id)) return;
    if (interactive) this.checkingInteractiveStop.add(id);
    try { await this.settleStop(id, requestRootStop); }
    finally { if (interactive) this.checkingInteractiveStop.delete(id); }
  }

  private async settleStop(id: string, requestRootStop: boolean) {
    const stopped = this.store.getRun(id)?.state;
    const intent = stopped?.route?.rootFlow?.soloText;
    if (stopped && intent?.status === "publishing") {
      const out = await this.runtime.soloText?.apply(stopped,intent.operation,false);
      if (!out?.head) return;
      const latest = this.store.getRun(id)?.state;
      if (latest?.route?.revision !== stopped.route?.revision) return;
      intent.result = out.head;
      intent.status = "verified";
      this.store.saveRunState(id,stopped);
      this.note(id,"solo_text_published_before_stop",{head:out.head,ref:out.ref});
    }
    const effects = this.store.effects;
    for (const e of effects.unresolved(id)) {
      if (e.kind === "root") {
        const interactive = stopped?.route?.rootFlow?.interactive;
        const thread = e.thread ?? (interactive ? stopped?.rootThreadId : undefined) ??
          await this.runtime.rootWorkflow?.lookup(id, e.id);
        if (thread) {
          if (interactive) {
            const check = () => this.settleStoppedRoot(id, e.id, thread).catch(error => {
              this.runtime.log("warn", "Сверка хода Solo: " + String(error));
            });
            await check();
            if (requestRootStop && effects.unresolved(id).some(effect => effect.id === e.id)) {
              await this.runtime.stopThread?.(thread);
              await check();
            }
          } else {
            await this.runtime.stopThread?.(thread);
            await this.settleStoppedRoot(id, e.id, thread);
          }
        }
        continue;
      }
      if (!e.thread) continue;
      try {
        await this.runtime.stopThread?.(e.thread);
        if (e.kind === "followup") {
          if (await this.followupFinished(id,e)) effects.settle(id,e.id);
          continue;
        }
        const info = await this.runtime.threadStatus(e.thread);
        if (info && ["idle", "error", "cancelled", "completed"].includes(info.status))
          effects.settle(id, e.id);
      } catch {
        effects.unknown(id, e.id);
      }
    }
    const s = this.store.getRun(id)?.state;
    if (!s || s.stage !== "stop_requested" || effects.unresolved(id).length) return;
    this.markStoppedChips(id);
    await this.releaseLeases(s);
    s.stage = "stopped";
    this.store.saveRunState(id, s);
    this.note(id, "run_stopped", { reason: s.error });
    this.runtime.publish(id);
  }
  private async textCall(id: string, s: RunState, kind: TextKind, input: string) {
    checkModel(s.route!, s.assignments[kind === "audit" ? "review" : "conductor"]);
    const port = this.runtime.guarded;
    if (!port?.text) throw Error("Нет допуска к однократному вызову без инструментов");
    const abort = new AbortController();
    this.beginEffect(id, s, kind, kind);
    this.textControllers.set(id, abort);
    try {
      const out = await boundedText(port, kind, input, abort, 30000, s.hostId);
      this.store.effects.settle(id, kind, out.cost, out.tokens);
      this.assertDispatch(id);
      return out.text;
    } catch (e) {
      this.store.effects.unknown(id, kind);
      throw e;
    } finally {
      this.textControllers.delete(id);
    }
  }
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly store: ShipStore,
    private readonly runtime: ShipRuntime,
    private readonly config: () => DriverConfig,
  ) {}

  // ---------------------------------------------------------------- start / gates

  async start(
    input: StartInput,
    project: ProjectInfo,
    claim?: { id: string; updatedAt: number; maxActive: number },
    interactiveInput?: InteractiveSoloInput,
    confirmAuto = false,
  ): Promise<string> {
    const cfg = this.config();
    const now = this.runtime.now();
    const slug = input.slug ?? slugify(input.task);
    const runId = `ship-${randomUUID().slice(0, 8)}`;
    const assignments: Assignments = { ...cfg.defaultAssignments };
    for (const [role, value] of Object.entries(input.assignments ?? {})) {
      const key = role as RoleName;
      if (value)
        assignments[key] = {
          ...value,
          permissionMode:
            value.permissionMode ??
            (value.provider === cfg.defaultAssignments[key]?.provider
              ? cfg.defaultAssignments[key]?.permissionMode
              : undefined),
        };
    }
    if (this.runtime.preferredAssignment) {
      for (const role of ROLE_NAMES) {
        if (role === "conductor" && interactiveInput) continue;
        const explicit = input.assignments?.[role];
        if (
          explicit &&
          (!this.runtime.validateAssignment ||
            (await this.runtime.validateAssignment(
              explicit,
              project.projectId,
              project.hostId,
              false,
            )))
        )
          continue;
        const preferred = await this.runtime.preferredAssignment(
          role,
          project.projectId,
          project.hostId,
          assignments[role],
        );
        if (preferred) assignments[role] = preferred;
      }
    }
    const worktreesRoot = expandHome(cfg.worktreesRoot);
    const state: RunState = {
      version: 1,
      reviewOptions:cfg.reviewOptions,
      slug,
      task: input.task,
      projectId: project.projectId,
      hostId: project.hostId,
      repoPath: project.repoPath,
      worktreesRoot,
      slicePath: `${worktreesRoot}/${slug}`,
      sliceBranch: `ship/${slug}`,
      baseBranch: input.baseBranch ?? "",
      baseSha: "",
      assignments,
      verifyCommands: input.verifyCommands ?? cfg.defaultVerifyCommands,
      maxParallel: input.maxParallel ?? cfg.defaultMaxParallel,
      stage: "prepare",
      design: { revision: 1, proposals: [], digest: undefined },
      attachments: buildAttachmentStates(input.attachments, slug),
      parts: [],
      leases: [],
      chipCounter: 0,
      waveEpoch: 1,
    };
    const interactive = interactiveInput && interactiveSoloInput.parse(interactiveInput);
    const routing = cfg.routing;
    const projectRules = routing?.projects?.[project.projectId];
    const scopedSolo = interactive && projectRules?.interactiveSoloProfile;
    if (interactive) {
      if (claim || cfg.rootThreadEnabled === false || !cfg.routing?.persistentRoot ||
          !this.runtime.interactiveSolo || !this.runtime.rootWorkflow ||
          !this.runtime.guarded || !["solo", "auto"].includes(input.executionMode ?? "") ||
          input.approvedPlan || this.config().systemPaused)
        throw new AdmissionError("Интерактивный Solo недоступен при этих настройках");
      if (input.executionMode === "auto" && !confirmAuto)
        throw new AdmissionError("Подтвердите выбор режима дирижёром для этого запуска Auto");
      const saved = scopedSolo || cfg.defaultAssignments.conductor;
      const requested = input.assignments?.conductor;
      const assignment = scopedSolo ? (requested ? {...requested,
        permissionMode:requested.permissionMode ?? scopedSolo.permissionMode} : scopedSolo) : assignments.conductor;
      if (!assignment || !sameInteractiveAssignment(saved, assignment) || assignment.permissionMode !== interactive.permissionMode)
        throw new AdmissionError("Профиль дирижёра расходится с сохранёнными настройками Ship");
      assignments.conductor = assignment;
      state.slicePath += "-" + runId.slice(5);
      state.sliceBranch += "-" + runId.slice(5);
      if (!await this.runtime.interactiveSolo.catalog(assignment, project.projectId, project.hostId))
        throw new AdmissionError("Выбранные модель, reasoning или разрешения недоступны в каталоге этого хоста");
    }
    if (!cfg.routing && (input.approvedPlan||input.executionMode||input.controls)) {
      throw Error("Нужна конфигурация защищённого запуска");
    }
    const explicit = !!(input.executionMode || input.approvedPlan || input.controls?.length);
    const protectedProject = !!projectRules && Object.keys(projectRules)
      .some(key => !["interactiveSoloProfile", "interactiveAuto", "retrySoloRunId"].includes(key)) ||
      !!routing?.rules.mandatoryReview || !!routing?.rules.projectRisk || routing?.budget !== undefined;
    // An explicit ordinary Full Ship uses the existing design-to-review pipeline.
    // Any project guard, plan or protected control keeps the protected admission.
    const ordinaryFull = input.executionMode === "full_ship" && !claim && !interactive &&
      !protectedProject && !input.approvedPlan && !input.controls?.length &&
      routing?.rules.rules !== "conservative-v1";
    if (input.fullShipSinglePass && !ordinaryFull)
      throw new AdmissionError("Один проход доступен только для прямого Full Ship без защищённых условий");
    if (ordinaryFull) {
      state.reviewOptions = {...state.reviewOptions, route:"Full Ship"};
      if (input.fullShipSinglePass) {
        state.reviewOptions.singlePass = true;
        state.reviewOptions.rounds = 1;
        state.reviewOptions.maxCalls = Math.min(state.reviewOptions.maxCalls ?? 64, 3);
        state.maxParallel = 1;
      }
      for (const [role, assignment] of Object.entries(assignments))
        if (this.runtime.validateAssignment && !await this.runtime.validateAssignment(assignment, project.projectId, project.hostId, true))
          throw new AdmissionError("Назначение роли недоступно: " + role);
    }
    if (!ordinaryFull && routing && (explicit || protectedProject || routing.rules.autoEnabled !== false)) {
      const custom = routing.projects?.[project.projectId];
      const projectMax = Math.min(
        custom?.maxRounds ?? Infinity,
        state.reviewOptions?.projectMaxRounds ?? Infinity,
      );
      if (Number.isFinite(projectMax))
        state.reviewOptions = { ...state.reviewOptions, projectMaxRounds: projectMax };
      const requested = input.executionMode ?? custom?.mode ?? "auto";
      const scopedAuto = interactive && requested === "auto" && permitsInteractiveAuto(custom, routing.rules);
      if (requested==="auto" && routing.rules.autoEnabled===false && !scopedAuto)
        throw new AdmissionError("Auto отключён. Для обычной задачи без обязательной политики выберите штатный Ship.");
      if (routing.rules.adaptiveRoutesEnabled===false && !(requested === "solo" && scopedSolo) && !scopedAuto)
        throw new AdmissionError("Защищённые маршруты пока выключены. Задача не запущена.");
      try {
      initialize(
        state,
        { ...input, executionMode: requested },
        {
          ...routing.rules,
          autoEnabled:true,
          ...(custom?.risk ? { projectRisk: custom.risk } : {}),
          ...(custom?.review ? { mandatoryReview: true } : {}),
          ...(custom?.rules ? { rules: custom.rules } : {}),
        },
        Math.min(routing.maxCalls, custom?.maxCalls ?? Infinity),
        routing.persistentRoot,
      );
      if (custom?.budget !== undefined) state.route!.budget = custom.budget;
      const route=state.route!;
      if (routing.persistentRoot) {
        route.requested = requested;
        route.reason = "Режим ещё не выбран";
        route.initialMode = undefined;
        route.rootFlow = {request: randomUUID(), phase: "choice", decisions: [], ...(interactive ? {interactive} : {})};
        if (interactive && requested === "auto" && assignments.conductor)
          route.rootFlow.autoGrant = {runId, projectId:state.projectId, assignment:{...assignments.conductor},
            policy:this.autoPolicy(state)};
        if (!this.runtime.rootWorkflow) {
          state.stage = "blocked";
          route.blocked = "Установленный SDK не подтверждает ограниченный профиль постоянного корня";
          state.error = route.blocked;
        }
      }
      if (interactive && route.maxCalls < (requested === "auto" ? 3 : 2))
        throw Error("Лимита вызовов недостаточно для инициализации и задачи Solo");
      if (route.maxCalls<1 || (route.mode!=="research" && route.review && policy(state.reviewOptions).maxCalls<1))
        throw Error("Нет доступного лимита вызовов");
      if ((route.budget!==undefined || routing.budget!==undefined) && routing.ceiling===undefined)
        throw Error("Для денежного лимита нужна подтверждённая цена");
      if (state.attachments?.length || state.verifyCommands.length || state.parts.some(p=>p.verify.length))
        throw Error("Вложения или команды требуют защищённой проверки");
      if (!route.rootFlow && route.mode==="research" && (state.parts.length || route.controls?.length))
        throw Error("Research несовместим с планом изменений");
      if (!route.rootFlow && (route.mode==="research" || (route.requested==="auto" && route.assessment.uncertainty && route.mode!=="full_ship"))){
        checkModel(route,state.assignments.conductor);
        if(route.criticalResearch)checkModel(route,state.assignments.review);
        if(!this.runtime.guarded?.text)throw Error("Текстовый клиент без инструментов не допущен");
      }
      for (const role of route.rootFlow ? [] : rolesFor(route.mode)){
        if(role==="architect" && state.plan?.json)continue;
        const denied=accessFailure(this.runtime.guarded,role,state.assignments[role]);
        if(denied)throw Error(denied);
      }
      }catch(error){throw new AdmissionError(String(error instanceof Error?error.message:error))}
    } else if (routing && !ordinaryFull) {
      // Stable Ship's role overrides replace the whole assignment.
      state.assignments={...cfg.defaultAssignments,...input.assignments};
    }
    this.store.claimTaskAndCreateRun(
      {
        id: runId,
        slug,
        projectId: project.projectId,
        title: input.task.slice(0, 120),
        stage: state.stage,
        state,
        createdAt: now,
        updatedAt: now,
      },
      claim,
      interactive ? this.runtime.interactiveSolo?.activeLimit?.() : undefined,
    );
    if (state.route && !state.route.rootFlow)
      this.note(runId, "route_selected", {
        mode: state.route.mode,
        risk: state.route.risk,
        reason: state.route.reason,
      });
    this.note(runId, "run_created", {
      slug,
      projectId: project.projectId,
      sliceBranch: state.sliceBranch,
    });
    if (state.route?.rootFlow && state.route.requested !== "auto" && !this.runtime.rootWorkflow) {
      const mode = state.route.requested;
      try {
        this.acceptRootDecision(runId, state, {request:state.route.rootFlow.request,mode,
          reason:"Ручной режим",team:rootRoles(mode,!!state.plan?.json),checks:[],limits:[]}, "owner");
      } catch (error) {
        state.stage = "blocked";
        state.route.blocked = String(error);
        this.store.saveRunState(runId,state);
      }
    }
    void this.kick(runId);
    return runId;
  }

  async resolveGate(
    runId: string,
    gateId: string,
    response: GateResponse,
  ): Promise<void> {
    const gate = this.store.getGate(gateId);
    if (!gate || gate.runId !== runId) throw new Error("Гейт не найден");
    if (gate.status !== "pending") throw new Error("Гейт уже закрыт");
    const state = this.store.getRun(runId)?.state;
    if (!state) throw Error("Запуск не найден");
    if (
      state.route &&
      response.decision !== "stop" &&
      (state.stage === "stop_requested" ||
        state.stage === "stopped" ||
        state.stage === "done" ||
        this.config().systemPaused ||
        state.pausedAt !== undefined ||
        state.route.blocked)
    )
      throw Error("Выдача приостановлена");
    if(gate.kind==="part_impasse" && gate.payload.limitChip){
      const p=state.parts.find(x=>x.limitGateId===gateId);
      const requested=response.assignments?.writer;
      const chip=p?.writerChipId?this.store.getChip(p.writerChipId):null;
      if(!p || !chip || chip.id!==gate.payload.limitChip || p.status!=="blocked" ||
         state.stage!=="wave" || state.pausedAt!==undefined || this.config().systemPaused ||
         !p.worktree || !p.branch || chip.worktree!==p.worktree || chip.branch!==p.branch)
        throw Error("Дождитесь продолжения волны или обновите карточку");
      if(response.decision!=="CHANGE_WRITER" || !requested || requested.permissionMode ||
         Object.keys(response.assignments??{}).length!==1)
        throw Error("Выберите исполнителя в карточке лимита");
      const assignment={...requested,permissionMode:(chip.meta.assignment as RoleAssignment)?.permissionMode};
      if(!this.runtime.validateAssignment || !await this.runtime.validateAssignment(assignment,state.projectId,state.hostId))
        throw Error("Назначение недоступно в bb");
      if(state.route && accessFailure(this.runtime.guarded,"writer",assignment))
        throw Error("Для выбранной роли нет допуска");
      if(chip.threadId){
        const info=await this.runtime.threadStatus(chip.threadId);
        if(!info || !["idle","error","archived"].includes(info.status))throw Error("Предыдущий исполнитель ещё активен");
      }
      await this.transferHead(state,p);
      const current=this.store.getRun(runId)?.state;
      if(current?.stage!=="wave" || !current.parts.some(x=>x.limitGateId===gateId && x.writerChipId===chip.id) ||
        !this.store.resolveGate(gateId,{...response,assignments:{writer:assignment}}))throw Error("Обновите карточку");
      this.runtime.gateClosed?.(gateId);
      await this.kick(runId);
      this.runtime.publish(runId);
      return;
    }
    const replanRoles: Assignments = {};
    let roleChange: { role: "writer" | "review"; assignment: RoleAssignment } | null = null;
    if (
      response.assignments &&
      Object.keys(response.assignments).length > 0 &&
      gate.kind !== "part_impasse"
    )
      throw Error("Смена назначения роли доступна только на гейте части");
    if (gate.kind === "part_impasse") {
      const part = state.parts.find((p) => p.id === gate.payload.partId);
      if (
        !part ||
        state.stage !== "part_gate" ||
        state.failure?.gate?.gateId !== gateId ||
        part.status !== "blocked"
      )
        throw Error("Устаревший гейт");
      if (response.decision !== "stop") {
        if (this.config().systemPaused || state.pausedAt !== undefined)
          throw Error("Ship на паузе");
        const h = history(state, part);
        const offeredActions = Array.isArray(gate.payload.actions)
          ? (gate.payload.actions as Array<{ id?: unknown }>).map((item) => item.id)
          : actions(h, part, state).map((item) => item.id);
        if (!offeredActions.includes(response.decision))
          throw Error("Выберите действие карточки части");
        if (["RETRY_ONCE","CHANGE_APPROACH"].includes(response.decision) &&
            (!part.writerChipId || !this.store.getChip(part.writerChipId)?.threadId))
          throw Error("Нет предыдущей сессии. Выберите смену исполнителя");
        if (response.decision === "CHANGE_APPROACH" && !response.comment?.trim())
          throw Error("Укажите изменение плана");
        if (
          response.decision === "ACCEPT_WITH_DEBT" &&
          (gate.payload.head !== h.eligible ||
            digestOf(gate.payload.findings) !==
              digestOf(h.reviews.at(-1)?.verdict.findings))
        )
          throw Error("Изменился результат");
        if (response.decision==="REPLAN" && String(gate.payload.reason).includes("пустой ответ") &&
            !response.assignments?.architect)
          throw Error("Планировщик не ответил. Обновите форму и выберите модель для плана и исполнения.");
        const roleKind =
          response.decision === "CHANGE_WRITER" || response.decision === "REPLAN"
            ? "writer"
            : response.decision==="CHANGE_REVIEWER"
              ? "review"
              : null;
        const provided = response.assignments;
        if (provided && Object.keys(provided).length > 0) {
          if (!roleKind)
            throw Error(
              "Смена роли допустима только для смены исполнителя или ревьюера, а также при пересмотре техплана",
            );
          const keys = Object.keys(provided);
          if (response.decision==="REPLAN" ? keys.some(k=>k!=="writer" && k!=="architect") : keys.length !== 1 || keys[0] !== roleKind)
            throw Error(`Можно сменить только роль ${roleKind}`);
          for(const role of keys as ("writer"|"review"|"architect")[]){
          const value = provided[role];
          if (!value) throw Error("Не указано новое назначение роли");
          const previous =
            state.assignments[role] ?? DEFAULT_ASSIGNMENTS[role];
          if (
            value.permissionMode &&
            previous?.permissionMode &&
            value.permissionMode !== previous.permissionMode
          )
            throw Error("Нельзя менять permissionMode при смене роли");
          const assignment: RoleAssignment = {
            provider: value.provider,
            ...(value.model ? { model: value.model } : {}),
            ...(value.reasoningLevel
              ? { reasoningLevel: value.reasoningLevel }
              : {}),
            ...(previous?.permissionMode
              ? { permissionMode: previous.permissionMode }
              : {}),
          };
          if (
            this.runtime.validateAssignment &&
            !(await this.runtime.validateAssignment(
              assignment,
              state.projectId,
              state.hostId,
            ))
          )
            throw Error(
              `Назначение роли ${role} не найдено в каталоге провайдеров: ${assignment.provider}${assignment.model ? " · " + assignment.model : ""}`,
            );
          if(response.decision==="REPLAN") replanRoles[role]=assignment;
          else roleChange={role:roleKind,assignment};
          }
        }
      }
    } else if (!["approve", "reject", "stop"].includes(response.decision))
      throw Error("Неверный тип гейта");
    if (
      response.decision === "approve" &&
      (gate.kind === "final_verify_failed" ||
        (gate.kind === "final_review_changes" &&
          (!state.finalReview?.verdict ||
            classify(state.finalReview.verdict) !== "debt")))
    )
      throw Error("Обязательная проверка не пройдена");
    if (gate.kind==="part_impasse" && ["CHANGE_WRITER","REPLAN","VERIFY_ONLY","CHANGE_REVIEWER"].includes(response.decision)){
      const part=state.parts.find(p=>p.id===gate.payload.partId)!;
      if (["CHANGE_WRITER","REPLAN"].includes(response.decision)) await this.transferHead(state,part);
      else if(part.worktree && (await this.runtime.host.worktreeStatus?.(state.hostId,part.worktree))?.dirty)
        throw Error("Сначала завершите незакоммиченные правки. Решение остаётся открытым.");
    }
    if (gate.kind === "part_impasse" && response.decision === "PAUSE") {
      // «Приостановить» оставляет гейт открытым: форма закрывается, новых
      // вызовов нет, а решение можно принять позже из той же карточки.
      this.note(runId, "part_gate_paused", {
        gateId,
        partId: gate.payload.partId,
        comment: response.comment ?? null,
      });
      this.runtime.publish(runId);
      return;
    }
    const decisionResponse = response.decision==="REPLAN" ? {...response,assignments:replanRoles} : response;
    if (!this.store.resolveGate(gateId, decisionResponse))
      throw Error("Гейт уже закрыт");
    const remembered: Partial<Assignments> = {};
    if (roleChange) {
      state.assignments[roleChange.role] = roleChange.assignment;
      remembered[roleChange.role] = roleChange.assignment;
      this.note(runId, "part_role_changed", {
        gateId,
        partId: gate.payload.partId,
        role: roleChange.role,
        assignment: roleChange.assignment,
      });
    }
    if (response.decision === "REPLAN") {
      for (const role of ["architect", "writer"] as const) {
        const assignment = replanRoles[role];
        if (!assignment) continue;
        state.assignments[role] = assignment;
        remembered[role] = assignment;
        this.note(runId, "part_role_changed", {
          gateId,
          partId: gate.payload.partId,
          role,
          assignment,
        });
      }
    }
    if (Object.keys(remembered).length > 0) {
      this.store.saveRunState(runId, state);
      await this.runtime.rememberAssignments?.(remembered);
    }
    this.runtime.gateClosed?.(gateId);
    // Квитанция привязана к точному содержимому гейта: решение по старой
    // версии плана/дизайна не может быть применено к новой.
    this.note(runId, "gate_resolved", {
      gateId,
      kind: gate.kind,
      decision: response.decision,
      payloadHash: digestOf(gate.payload),
      comment: response.comment ?? null,
    });
    if (gate.kind === "part_impasse" && response.decision === "stop") {
      const p = state.parts.find((x) => x.id === gate.payload.partId)!;
      history(state, p).decisions.push({
        gate: gate.id,
        action: "stop",
        time: this.runtime.now(),
        reason: response.comment,
      });
      this.store.saveRunState(runId, state);
      await this.stop(runId, response.comment);
      return;
    }
    await this.kick(runId);
    if (gate.kind === "part_impasse") {
      const actual = this.store.getRun(runId)!.state;
      const part = actual.parts.find((p) => p.id === gate.payload.partId)!;
      const h = history(actual, part);
      const reviewerRetry =
        response.decision === "RETRY_ONCE" &&
        this.isReviewerFailureReason(String(gate.payload.reason ?? ""));
      const ok =
        h.decisions.some(
          (d) => d.gate === gate.id && d.action === response.decision,
        ) &&
        (response.decision === "ACCEPT_WITH_DEBT"
          ? part.status === "integrated"
          : response.decision === "PAUSE"
            ? actual.stage === "part_gate"
            : ["CHANGE_REVIEWER","VERIFY_ONLY"].includes(response.decision) ||
                reviewerRetry
              ? ["verifying", "reviewing"].includes(part.status)
              : part.status === "writing");
      this.note(runId, "part_action_result", {
        gateId,
        expected: response.decision,
        actual: part.status,
        ok,
      });
      if (!ok)
        throw Error(
          "Решение записано, ожидаемый переход не подтверждён. Проверьте состояние части: " +
            part.status,
        );
    }
  }

  private captureResumeStage(state: RunState): RunStage {
    if (state.question?.resumeStage) return state.question.resumeStage;
    if (state.failure?.resumeStage) return state.failure.resumeStage;
    if (state.stage === "question_gate") {
      return state.question?.resumeStage ?? state.resumeStage ?? "wave";
    }
    if (state.stage === "blocked") {
      return state.failure?.resumeStage ?? state.resumeStage ?? "wave";
    }
    if (state.stage === "done" || state.stage === "stopped") {
      return state.resumeStage ?? "wave";
    }
    return state.stage;
  }

  async stop(runId: string, reason?: string): Promise<void> {
    const row = this.store.getRun(runId);
    if (!row) throw new Error("Задача Ship не найдена");
    if (TERMINAL.includes(row.state.stage)) return;
    const state = row.state;
    if (state.route) {
      this.store.effects.requestStop(runId);
      this.textControllers.get(runId)?.abort();
      if(state.stage!=="stop_requested")state.resumeStage = this.captureResumeStage(state);
      state.stage = "stop_requested";
      state.error = reason ?? "Остановка запрошена";
      this.store.saveRunState(runId, state);
      await this.confirmStop(runId, true);
      return;
    }
    if (state.conductor) {
      this.note(runId, "conductor_cancelled", { requestId: state.conductor.id });
      state.conductor = undefined;
    }
    state.resumeStage = this.captureResumeStage(state);
    state.error = reason?.trim() ? reason.trim() : "Остановлено владельцем";
    state.stage = "stopped";
    // Закрываем ненужные потоки-чипы, чтобы они не держали процессы и не
    // блокировали архивацию запуска (остановленный запуск можно возобновить).
    const stoppedChips: string[] = [];
    for (const chip of this.store.listChips(runId)) {
      if (
        chip.status !== "running" &&
        chip.status !== "spawning" &&
        chip.status !== "paused"
      ) {
        continue;
      }
      if (chip.threadId && this.runtime.stopThread) {
        try {
          await this.runtime.stopThread(chip.threadId);
        } catch {
          // остановка потока не должна мешать остановке запуска
        }
      }
      chip.status = "failed";
      chip.meta.error = state.error;
      this.store.updateChip(chip);
      stoppedChips.push(chip.id);
    }
    if (stoppedChips.length > 0) {
      this.note(runId, "chips_stopped", { chipIds: stoppedChips });
    }
    for (const gate of this.store.listGates(runId)) {
      if (gate.status === "pending") this.runtime.gateClosed?.(gate.id);
    }
    await this.releaseLeases(state);
    this.store.saveRunState(runId, state);
    this.note(runId, "run_stopped", { reason: state.error, resumeStage: state.resumeStage });
    this.runtime.publish(runId);
  }

  /**
   * Вернуть остановленный/заблокированный запуск в работу (дирижёр-оператор
   * или владелец). Незавершённые части и активные гейты сохраняются; гейт с
   * ожидающим ответом переоткрывается, а не создаётся заново.
   */
  async resumeRun(runId: string, comment?: string): Promise<void> {
    const row = this.store.getRun(runId);
    if (!row) throw new Error("Задача Ship не найдена");
    const state = row.state;
    if (state.route?.rootFlow && state.route.blocked)
      throw Error("Нужно решение по режиму корневого запуска");
    if (state.route?.rootFlow?.interactive && state.stage === "stopped")
      throw Error("Ship остановлен. Корневой чат доступен для обычной работы");
    if(state.route?.closedUnknown)throw Error("Закрыто с неопределённостью. Повторная выдача запрещена");
    if (state.stage === "stop_requested") throw Error("Остановка не подтверждена");
    if (state.stage === "done") {
      throw new Error("Запуск уже завершён (done) — для повтора создайте новый запуск");
    }
    if (state.archivedAt) {
      throw new Error(
        "Запуск в архиве: его worktrees удалены. Создайте новый запуск или восстановите ветку среза вручную.",
      );
    }
    if (state.stage !== "stopped" && state.stage !== "blocked") {
      this.note(runId, "run_resume_kick", { comment: comment ?? null });
      await this.kick(runId);
      return;
    }
    if (state.route?.integration) {
      if (this.locks.has(runId) || this.config().systemPaused) throw Error("Дождитесь завершения операции или снятия паузы");
      this.store.effects.reopen(runId);
      state.stage="wave";
      state.error=undefined;
      state.route.blocked=undefined;
      this.store.saveRunState(runId,state);
      this.note(runId,"integration_recheck",{...state.route.integration});
      await this.kick(runId);
      return;
    }
    if (state.route) {
      this.store.effects.reopen(runId);
      state.route.blocked = undefined;
    }
    if (
      state.route &&
      state.resumeStage === "wave" &&
      state.parts.some((p) => p.status === "reviewing" || p.status === "verifying")
    ) {
      const wait = await this.ensureLease(runId, state, 2);
      if (wait === "wait") throw Error("Нет брони для возобновления");
    }
    const from = state.stage;
    if (
      !state.route &&
      !state.reviewHistory &&
      !state.failure?.gate &&
      !state.question &&
      !state.conductor &&
      !state.advice
    ) {
      const chips = this.store.listChips(runId);
      state.reviewOptions??=this.config().reviewOptions;
      const events = this.store.listEvents(runId, 100000);
      state.planCalls = chips.filter((c) => c.purpose === "plan_review").length;
      state.finalCalls = chips.filter(
        (c) => c.purpose === "final_review",
      ).length;
      for (const part of state.parts) {
        const past = chips.filter(
          (c) => c.purpose === "part_review" && c.partId === part.id,
        );
        part.reviewRound = Math.max(past.length, part.reviewRound ?? 0);
        const h = history(state, part);
        const prior = events.filter((e) => e.data.partId === part.id);
        h.fixes = prior.filter((e) =>
          [
            "part_fix_requested",
            "part_gate_approved",
            "part_replanned",
          ].includes(e.type),
        ).length;
        h.escalations = prior.filter((e) => e.type === "part_impasse").length;
        h.errors = past.filter((c) => c.status === "failed").length;
        if (past.length) {
          h.rounds = 0;
          for (const c of past) {
            const v = parseVerdict(String(c.meta.output ?? ""));
            if (!v) continue;
            const e = prior.find(
              (e) => e.type === "part_review_started" && e.data.chipId === c.id,
            );
            record(
              h,
              v,
              typeof e?.data.head === "string" ? e.data.head : undefined,
              c.id,
              c.updatedAt,
            );
          }
          h.eligible = undefined;
        }
        if (
          part.status !== "integrated" &&
          h.calls >= policy(state.reviewOptions).limit
        ) {
          state.error = undefined;
          await this.openPartGate(
            runId,
            state,
            part,
            "Старый запуск: лимит исчерпан. Для текущего SHA нужна отдельная проверка.",
          );
          return;
        }
      }
    }
    let target: RunStage =
      state.resumeStage ??
      state.question?.resumeStage ??
      state.failure?.resumeStage ??
      "wave";
    // Старые остановленные запуски (до появления resumeStage): выбираем
    // безопасную точку по фактическому состоянию, не перескакивая гейты.
    if (!state.resumeStage && !state.question && !state.failure) {
      if (state.plan?.reviewChipId) target = "plan_review";
      else if (state.parts.some((part) => part.status !== "pending")) {
        target = "wave";
      } else if (state.plan?.json) target = "plan_review";
      else if (state.plan) target = "plan";
      else if (state.design.proposals.length > 0) target = "design_gate";
      else target = "design";
    }
    // Гейтовые этапы: если гейт ещё pending — переоткрываем его; иначе
    // возвращаемся на предыдущий рабочий этап.
    if (target === "design_gate") {
      const gate = state.design.gate
        ? this.store.getGate(state.design.gate.gateId)
        : null;
      if (gate && gate.status === "pending") {
        state.stage = "design_gate";
        state.error = undefined;
        state.failure = undefined;
        this.runtime.gateOpened?.(gate);
        this.note(runId, "run_resumed", { from, to: "design_gate", comment: comment ?? null });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      target = "design";
      state.design.gate = undefined;
    }
    if (target === "plan_gate") {
      const gate = this.store.findPendingGate(runId, "plan_impasse");
      if (gate) {
        state.stage = "plan_gate";
        state.error = undefined;
        state.failure = undefined;
        this.runtime.gateOpened?.(gate);
        this.note(runId, "run_resumed", { from, to: "plan_gate", comment: comment ?? null });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      target = state.plan?.json ? "plan_review" : "plan";
      if (state.plan) {
        state.plan.gate = undefined;
        state.plan.reviewChipId = undefined;
        state.plan.reviewRound = 0;
      }
    }
    if (target === "part_gate") {
      const gate = this.store.findPendingGate(runId, "part_impasse");
      if (gate) {
        state.stage = "part_gate";
        state.error = undefined;
        state.failure = {reason:String(gate.payload.reason),resumeStage:"wave",gate:{gateId:gate.id,status:"pending"}};
        this.runtime.gateOpened?.(gate);
        this.note(runId, "run_resumed", { from, to: "part_gate", comment: comment ?? null });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      target = "wave";
    }
    if (target === "question_gate") {
      const gate = state.question
        ? this.store.getGate(state.question.gateId)
        : null;
      if (gate && gate.status === "pending") {
        state.stage = "question_gate";
        state.error = undefined;
        state.failure = undefined;
        this.runtime.gateOpened?.(gate);
        this.note(runId, "run_resumed", { from, to: "question_gate", comment: comment ?? null });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      target = state.question?.resumeStage ?? "wave";
      state.question = undefined;
    }
    if (target === "final_gate") {
      const gate = state.finalReview?.gate
        ? this.store.getGate(state.finalReview.gate.gateId)
        : null;
      if (gate && gate.status === "pending") {
        state.stage = "final_gate";
        state.error = undefined;
        state.failure = undefined;
        this.runtime.gateOpened?.(gate);
        this.note(runId, "run_resumed", { from, to: "final_gate", comment: comment ?? null });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      target = "final_review";
      state.finalReview = {
        ...(state.finalReview ?? {}),
        chipId: undefined,
        gate: undefined,
        verdict: undefined,
        headReviewed: undefined,
        headChecked: undefined,
        verifyOk: undefined,
        round: (state.finalReview?.round ?? 0) + 1,
      };
    }
    if (target === "design") {
      state.design.gate = undefined;
    }
    if (target === "plan") {
      if (state.plan) {
        state.plan.gate = undefined;
        state.plan.plannerChipId = undefined;
      }
    }
    if (target === "plan_review") {
      if (state.plan) {
        state.plan.gate = undefined;
        state.plan.reviewChipId = undefined;
        state.plan.reviewRound = 0;
      }
    }
    if (target === "wave") {
      for (const part of state.parts) {
        if(part.status==="blocked" && state.reviewHistory?.["part:"+part.id]?.escalations){
          await this.openPartGate(runId,state,part,"Возобновление после остановки");return;
        }
        if (part.status === "blocked") {
          part.status = "pending";
          history(state,part);
          part.reviewChipId = undefined;
          part.reviewedSha = undefined;
        }
      }
    }
    if (target === "final_review" && !state.finalReview) {
      state.finalReview = { round: 1 };
    }
    state.stage = target;
    state.error = undefined;
    state.failure = undefined;
    state.diskWaitNoted = false;
    state.leaseWaitNoted = false;
    state.resumeStage = undefined;
    this.note(runId, "run_resumed", {
      from,
      to: target,
      comment: comment ?? null,
    });
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    this.pending.add(runId);
    if(state.route)await this.kick(runId);
  }

  // ---------------------------------------------------------------- events / service

  async onChipSettled(
    threadId: string,
    outcome: "completed" | "failed" | "archived" | "deleted" | "cancelled",
    text: string,
    error: string | null,
  ): Promise<void> {
    const chip = this.store.getChipByThread(threadId);
    if (!chip) {
      await this.onRootSettled(threadId, outcome, text, error);
      return;
    }
    if (chip.status !== "running") return;
    for (const e of this.store.effects.unresolved(chip.runId).filter(e => e.thread === threadId && e.kind === "followup")) {
      if (!await this.followupFinished(chip.runId,e)) return;
      this.store.effects.settle(chip.runId,e.id);
    }
    if (
      this.store.getRun(chip.runId)?.state.route &&
      ["completed", "failed", "cancelled"].includes(outcome)
    ) {
      this.settleThread(chip.runId, threadId);
      if (outcome === "cancelled") outcome = "failed";
    }
    if (outcome === "completed" && chip.purpose==="part_review" && limitNotice(text)){
      outcome="failed";
      error="quota: "+limitNotice(text);
    }
    if (outcome === "completed") {
      chip.status = "done";
      chip.meta.output = text;
      this.store.updateChip(chip);
      this.note(chip.runId, "chip_done", {
        chipId: chip.id,
        purpose: chip.purpose,
        partId: chip.partId,
      });
    } else if (outcome === "failed") {
      chip.status = "failed";
      const message = error ?? "поток завершился с ошибкой";
      const failureKind = classifyFailure(message);
      chip.meta.error = message;
      chip.meta.failureKind = failureKind;
      this.store.updateChip(chip);
      this.note(chip.runId, "chip_failed", {
        chipId: chip.id,
        purpose: chip.purpose,
        partId: chip.partId,
        error: message,
        failureKind,
      });
    } else {
      return;
    }
    if (this.store.getRun(chip.runId)?.state.route?.closedUnknown)
      return this.recheckClosed(chip.runId);
    await this.kick(chip.runId);
  }

  async reconcileAll(): Promise<void> {
    const runs = this.store.listRuns(100, true);
    for (const run of runs) {
      if (run.state.route?.closedUnknown) {
        try { await this.recheckClosed(run.id); }
        catch (error) { this.runtime.log("warn", String(error)); }
        continue;
      }
      // Убираем отработавшие worktrees и у терминальных запусков тоже.
      try {
        await this.cleanupRunWorktrees(run.id);
      } catch (error) {
        this.runtime.log(
          "warn",
          `ship cleanup ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (TERMINAL.includes(run.state.stage)) continue;
      if (run.state.stage === "stop_requested") {
        try{await this.confirmStop(run.id)}catch(error){this.runtime.log("warn",String(error))}
        continue;
      }
      try { await this.reconcileChips(run.id); }
      catch(error){this.runtime.log("warn", "Сверка "+run.id+": "+String(error));continue;}
      // Страховка от осиротевших spawning-чипов (например, после паузы):
      // доводим запуск до конца, а не ждём вечно бронь в тике этапа.
      try { await this.recoverOrphanSpawns(run.id, run.state); }
      catch(error){this.runtime.log("warn", "Восстановление "+run.id+": "+String(error));}
      // Подхват ответа дирижёра, если событие settled потерялось.
      const state = run.state;
      const req = state.conductor;
      if (
        req &&
        req.sentAt &&
        req.reply === undefined &&
        state.rootThreadId
      ) {
        const info = await this.runtime.threadStatus(state.rootThreadId);
        if (info !== null && info.status === "idle" && !info.failedTurn) {
          const output = await this.runtime.threadOutput(state.rootThreadId);
          if (
            output !== "" &&
            output !== req.beforeOutput &&
            output.includes(req.id)
          ) {
            req.reply = output;
            req.outcome = "completed";
            req.repliedAt = this.runtime.now();
            this.store.saveRunState(run.id, state);
            this.note(run.id, "conductor_reply_recovered", {
              requestId: req.id,
            });
          }
        }
      }
      await this.kick(run.id);
    }
  }

  private async recoverOrphanSpawns(
    runId: string,
    state: RunState,
  ): Promise<void> {
    if (this.config().systemPaused === true) return;
    if (
      !["design", "plan", "plan_review", "wave", "final_review"].includes(
        state.stage,
      )
    ) {
      return;
    }
    const spawning = this.store
      .listChips(runId)
      .filter((chip) => chip.status === "spawning" && chip.threadId === null);
    if (spawning.length === 0) return;
    if (
      this.config().memoryLeaseEnabled &&
      !state.leases.some((lease) => lease.active)
    ) {
      const lease = await this.ensureLease(
        runId,
        state,
        state.route ? 2 : Math.max(2, Math.min(4, state.maxParallel)),
      );
      if (lease === "wait") return;
    }
    for (const chip of spawning.slice(0, 4)) {
      const fresh = this.store.getChip(chip.id) ?? chip;
      if (fresh.status !== "spawning" || fresh.threadId !== null) continue;
      await this.ensureChipSpawned(runId, state, fresh);
    }
  }

  async onRootSettled(
    threadId: string,
    outcome: "completed" | "failed" | "archived" | "deleted" | "cancelled",
    text: string,
    error: string | null,
  ): Promise<void> {
    if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled") return;
    const root = this.store.getRunByRoot(threadId);
    for (const row of root ? [root] : []) {
      const state = row.state;
      if (state.route?.rootFlow) {
        await this.kick(row.id);
        return;
      }
      if (outcome === "cancelled") return;
      const req = state.conductor;
      if (!req || !req.sentAt || req.reply !== undefined) continue;
      if (outcome === "failed") {
        req.reply = "";
        req.outcome = "failed";
        req.error = error ?? "поток дирижёра завершился ошибкой";
        req.repliedAt = this.runtime.now();
      } else if (text !== "" && text.includes(req.id)) {
        req.reply = text;
        req.outcome = "completed";
        req.repliedAt = this.runtime.now();
      } else {
        // Ответ владельцу или ответ без requestId — не ответ на карточку.
        continue;
      }
      this.store.saveRunState(row.id, state);
      await this.kick(row.id);
    }
  }

  private async reconcileChips(runId: string): Promise<void> {
    const chips = this.store.listChips(runId);
    for (const chip of chips) {
      if (chip.status === "spawning") {
        if(this.store.getRun(runId)?.state.route && this.store.effects.unresolved(runId).some(e=>e.id===chip.id&&!e.thread))continue;
        const threadId = await this.runtime.findThreadByChip(runId, chip.id);
        if (this.store.getRun(runId)?.state.route) {
          const effect = this.store.effects.list(runId).find((e) => e.id === chip.id);
          if (!effect || effect.state === "unknown" || !threadId || effect.thread !== threadId)
            continue;
        }
        if (threadId !== null && chip.threadId === null) {
          if (this.store.getRun(runId)?.state.route)
            this.store.effects.running(runId, chip.id, threadId);
          chip.threadId = threadId;
          chip.status = "running";
          this.store.updateChip(chip);
        }
        continue;
      }
      if (chip.status !== "running" || chip.threadId === null) continue;
      let pendingFollowup = false;
      for (const e of this.store.effects.unresolved(runId).filter(e => e.thread === chip.threadId && e.kind === "followup")) {
        if (["unknown", "sending"].includes(e.state) || !await this.followupFinished(runId,e)) pendingFollowup = true;
        else this.store.effects.settle(runId,e.id);
      }
      if (pendingFollowup) continue;
      const info = await this.runtime.threadStatus(chip.threadId);
      if (info === null) continue;
      if (info.status === "error") {
        chip.status = "failed";
        this.settleThread(runId, chip.threadId);
        chip.meta.error = info.issue || "поток в состоянии error";
        chip.meta.failureKind = classifyFailure(String(chip.meta.error));
        this.store.updateChip(chip);
        this.note(runId, "chip_failed", { chipId: chip.id, reconciled: true });
        continue;
      }
      if (info.status === "idle" && !info.failedTurn) {
        const output = await this.runtime.threadOutput(chip.threadId);
        if (output.trim() !== "") {
          chip.status = "done";
          this.settleThread(runId, chip.threadId);
          chip.meta.output = output;
          this.store.updateChip(chip);
          this.note(runId, "chip_reconciled_done", { chipId: chip.id });
        }
      }
    }
  }

  // A clean plugin reload can interrupt one host call. Retire only that
  // diagnostic, after actual forward progress and a successful host request.
  private async confirmHostRecovery(runId: string): Promise<void> {
    const state = this.store.getRun(runId)?.state;
    const message = state?.error;
    if (!state || !message || (message !== "host plugin worker exited (0)" &&
      !/^host plugin ship generation [0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} is retired$/.test(message))) return;
    if ( !(state.stage === "wave" || state.stage === "part_gate") ||
        (state.failure && state.stage !== "part_gate") || state.route || state.pausedAt != null || this.config().systemPaused) return;
    const events = this.store.listEvents(runId, 250);
    const lastError = events.filter(event => event.type === "tick_error").at(-1);
    if (lastError?.data.message !== message || !events.some(event =>
      event.seq > lastError.seq &&
      ["chip_spawned", "part_review_started", "part_integrated"].includes(event.type))) return;
    const head = await this.safeRevParse(state.hostId, state.slicePath, "HEAD");
    if (!head) return;
    const current = this.store.getRun(runId)?.state;
    if (!current || current.stage !== state.stage || current.error !== message ||
        (current.failure && current.stage !== "part_gate") || current.pausedAt != null || current.route || this.config().systemPaused) return;
    current.error = undefined;
    this.store.saveRunState(runId, current);
    this.note(runId, "host_worker_recovered", {errorSeq:lastError.seq, head});
    this.runtime.publish(runId);
  }

  async kick(runId: string): Promise<void> {
    const existing = this.locks.get(runId);
    if (existing) {
      this.pending.add(runId);
      return existing;
    }
    const task = (async () => {
      try {
        do {
          this.pending.delete(runId);
          try {
            await this.tick(runId);
            await this.confirmHostRecovery(runId);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.runtime.log("error", `ship ${runId}: ${message}`);
            const row = this.store.getRun(runId);
            if (
              row &&
              !TERMINAL.includes(row.state.stage) &&
              row.state.stage !== "stop_requested"
            ) {
              if (row.state.route) {
                row.state.route.blocked = message;
                row.state.resumeStage = row.state.stage;
                row.state.stage = "blocked";
                if (!this.store.effects.unresolved(runId).length)
                  await this.releaseLeases(row.state);
              }
              row.state.error = message;
              this.note(runId, "tick_error", { message });
              this.store.saveRunState(runId, row.state);
            }
          }
          try {
            await this.cleanupRunWorktrees(runId);
          } catch (error) {
            this.runtime.log(
              "warn",
              `ship cleanup ${runId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } while (this.pending.has(runId));
      } finally {
        this.locks.delete(runId);
      }
    })();
    this.locks.set(runId, task);
    return task;
  }

  async idle(): Promise<void> {
    await Promise.all([...this.locks.values()]);
  }

  /**
   * Пометить чип paused после остановки потока. Чип мог завершиться, пока
   * ждали stopThread, поэтому перечитываем запись и повторяем при гонке
   * версии; завершённый чип не откатываем в paused.
   */
  private markChipPausedAfterStop(
    chipId: string,
    threadId: string | null,
    now: number,
  ): boolean {
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = this.store.getChip(chipId);
      if (!fresh) return false;
      if (
        fresh.status === "done" ||
        fresh.status === "failed" ||
        fresh.status === "blocked" ||
        fresh.status === "paused"
      ) {
        return false;
      }
      fresh.threadId = threadId ?? fresh.threadId;
      fresh.status = "paused";
      fresh.meta.pausedAt = now;
      try {
        this.store.updateChip(fresh);
        return true;
      } catch (error) {
        if (!(error instanceof Error) || !/Устаревшее состояние чипа/u.test(error.message)) {
          return false;
        }
      }
    }
    return false;
  }

  /**
   * Общая пауза: остановить активные ходы агентов, пометить чипы paused и
   * снять бронь памяти, сохранив состояние и worktrees для продолжения.
   */
  async pauseAll(): Promise<{ stoppedChips: number; releasedLeases: number }> {
    const now = this.runtime.now();
    let stoppedChips = 0;
    let releasedLeases = 0;
    for (const row of this.store.listRuns(300)) {
      if (TERMINAL.includes(row.state.stage) || row.state.archivedAt) continue;
      const state = row.state;
      if (state.route) {
        this.textControllers.get(row.id)?.abort();
        for (const effect of this.store.effects.unresolved(row.id)) {
          if (effect.kind === "root" && state.route.rootFlow?.interactive)
            this.store.effects.unknown(row.id, effect.id);
          if (!effect.thread) continue;
          try {
            await this.runtime.stopThread?.(effect.thread);
            if (effect.kind === "root") {
              if (!state.route.rootFlow?.interactive &&
                  (await this.runtime.rootWorkflow?.receipt(effect.thread, effect.id))?.readOnly)
                this.store.effects.settle(row.id, effect.id);
              continue;
            }
            if (effect.kind === "followup") {
              if (await this.followupFinished(row.id,effect)) this.store.effects.settle(row.id,effect.id);
              continue;
            }
            const info = await this.runtime.threadStatus(effect.thread);
            if (!info || !["idle", "cancelled", "error"].includes(info.status)) continue;
            this.store.effects.settle(row.id, effect.id);
            const chip = this.store.getChipByThread(effect.thread);
            if (
              chip &&
              this.markChipPausedAfterStop(chip.id, effect.thread, now)
            ) {
              stoppedChips++;
            }
          } catch {
            this.store.effects.unknown(row.id, effect.id);
          }
        }
        const fresh = this.store.getRun(row.id)!.state;
        if (!this.store.effects.unresolved(row.id).length) {
          const count = fresh.leases.filter((l) => l.active).length;
          await this.releaseLeases(fresh);
          releasedLeases += count;
        }
        fresh.pausedAt = now;
        this.store.saveRunState(row.id, fresh);
        continue;
      }
      let stateChanged = false;
      let runStoppedChips = 0;
      let runReleasedLeases = 0;
      for (const chip of this.store.listChips(row.id)) {
        if (chip.status !== "running" && chip.status !== "spawning") continue;
        let threadId = chip.threadId;
        if (!threadId) {
          try {
            threadId = await this.runtime.findThreadByChip(row.id, chip.id);
          } catch {
            threadId = null;
          }
        }
        if (chip.status === "spawning" && !threadId) {
          // Поток ещё не создан — он просто не будет запущен до продолжения.
          continue;
        }
        if (threadId && this.runtime.stopThread) {
          try {
            await this.runtime.stopThread(threadId);
          } catch {
            // пауза не должна отменяться ошибкой остановки отдельного потока
          }
        }
        if (this.markChipPausedAfterStop(chip.id, threadId, now)) {
          stoppedChips += 1;
          runStoppedChips += 1;
          this.note(row.id, "chip_paused", {
            chipId: chip.id,
            purpose: chip.purpose,
            partId: chip.partId,
          });
          stateChanged = true;
        }
      }
      for (const lease of state.leases) {
        if (!lease.active) continue;
        try {
          const result = await this.runtime.host.memoryLease(
            state.hostId,
            "release",
            lease.holder,
          );
          if (result.grant === "granted") {
            lease.active = false;
            releasedLeases += 1;
            runReleasedLeases += 1;
            stateChanged = true;
          }
        } catch {
          // повторно снимем при продолжении/очистке
        }
      }
      if (stateChanged || state.pausedAt === undefined) {
        state.pausedAt = now;
        state.leaseWaitNoted = false;
        this.store.saveRunState(row.id, state);
        this.note(row.id, "run_paused_all", {
          at: now,
          stoppedChips: runStoppedChips,
          releasedLeases: runReleasedLeases,
        });
        this.runtime.publish(row.id);
      }
    }
    return { stoppedChips, releasedLeases };
  }

  /**
   * Продолжить общую паузу: вернуть чипы в running (сообщение в тот же поток,
   * история и рабочая копия сохраняются) и восстановить таймер карточек.
   */
  private async resumePausedChips(
    runId: string,
    state: RunState,
  ): Promise<"ok" | "wait"> {
    const pausedChips = this.store.listChips(runId).filter(
      (chip) => chip.status === "paused",
    );
    if (pausedChips.length === 0) {
      if (state.pausedAt !== undefined) {
        const delta = this.runtime.now() - state.pausedAt;
        if (state.conductor?.sentAt) state.conductor.sentAt += delta;
        state.pausedAt = undefined;
        this.store.saveRunState(runId, state);
      }
      return "ok";
    }
    if (
      this.config().memoryLeaseEnabled &&
      !state.leases.some((lease) => lease.active)
    ) {
      const lease = await this.ensureLease(
        runId,
        state,
        Math.max(2, Math.min(4, state.maxParallel)),
      );
      if (lease === "wait") {
        this.store.saveRunState(runId, state);
        return "wait";
      }
    }
    let resumed = 0;
    for (const chip of pausedChips) {
      let sent = false;
      if (chip.threadId) {
        try {
          const marker = `ship:paused-resume:${chip.id}:${String(chip.meta.pausedAt ?? 0)}`;
          await this.guardedSend(
            runId,
            state,
            chip.threadId,
            marker,
            [
              "Работа Ship была поставлена на общую паузу и сейчас продолжена.",
              "Продолжи выполнение текущего задания с того места, где остановился; не начинай уже сделанное заново.",
              "Если ты уже завершил работу — верни финальный JSON-отчёт/ответ по исходной инструкции.",
            ].join("\n"),
          );
          sent = true;
        } catch (error) {
          this.note(runId, "chip_resume_after_pause_error", {
            chipId: chip.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      chip.status = sent ? "running" : "failed";
      if (!sent) chip.meta.error = "Не удалось продолжить чип после паузы";
      delete chip.meta.pausedAt;
      this.store.updateChip(chip);
      this.note(runId, sent ? "chip_resumed_after_pause" : "chip_resume_failed", {
        chipId: chip.id,
        purpose: chip.purpose,
        partId: chip.partId,
      });
      if (sent) resumed += 1;
    }
    if (state.pausedAt !== undefined) {
      const delta = this.runtime.now() - state.pausedAt;
      if (state.conductor?.sentAt) state.conductor.sentAt += delta;
      state.pausedAt = undefined;
    }
    this.store.saveRunState(runId, state);
    this.note(runId, "run_resumed_after_pause", { resumed });
    if (resumed > 0) this.pending.add(runId);
    this.runtime.publish(runId);
    return "ok";
  }

  // ---------------------------------------------------------------- tick

  private async tick(runId: string): Promise<void> {
    const row = this.store.getRun(runId);
    if (!row) return;
    const state = row.state;
    if (TERMINAL.includes(state.stage)) return;
    if (state.stage === "stop_requested") {
      await this.confirmStop(runId);
      return;
    }
    if(state.route?.closedUnknown)return;
    if(state.route){
      const unsent=this.store.effects.unresolved(runId).filter(e=>e.state==="held");
      for(const e of unsent){
        this.store.effects.notSent(runId,e.id);
        this.note(runId,"effect_not_sent",{effectId:e.id,reason:"Прервано до отправки"});
      }
      if(unsent.length)throw Error("Выдача не состоялась. Продолжить можно по решению владельца");
    }
    if (state.route?.rootFlow) {
      if (this.config().systemPaused) {
        if (state.route.rootFlow.interactive) await this.tickInteractiveSolo(runId, state, true);
        return;
      }
      if (await this.tickRootWorkflow(runId, state)) return;
    }
    if (state.route?.blocked) return;
    if(state.route){
      const lost=this.store.effects.unresolved(runId).find(e=>!e.thread&&["sending","unknown"].includes(e.state));
      if(lost){
        this.store.effects.unknown(runId,lost.id);
        throw Error("Нужна сверка операции "+lost.id);
      }
    }
    if (
      state.route &&
      state.pausedAt !== undefined &&
      this.store.effects.unresolved(runId).length
    )
      return;
    if (this.config().systemPaused === true) return;
    const resumed = await this.resumePausedChips(runId, state);
    if (resumed === "wait") return;
    if(state.route?.integration){
      await this.verifyIntegration(runId,state);
      return;
    }
    this.runtime.publish(runId);
    if (state.conductor) {
      await this.tickConductor(runId, state);
      return;
    }
    if (state.advice) {
      await this.tickAdvice(runId, state);
      return;
    }
    switch (state.stage) {
      case "prepare":
        await this.tickPrepare(runId, state);
        return;
      case "design":
        await this.tickDesign(runId, state);
        return;
      case "design_gate":
        await this.tickDesignGate(runId, state);
        return;
      case "plan":
        await this.tickPlan(runId, state);
        return;
      case "plan_review":
        await this.tickPlanReview(runId, state);
        return;
      case "plan_gate":
        await this.tickPlanGate(runId, state);
        return;
      case "question_gate":
        await this.tickQuestionGate(runId, state);
        return;
      case "wave":
        await this.tickWave(runId, state);
        return;
      case "part_gate":
        await this.tickPartGate(runId, state);
        return;
      case "final_review":
        await this.tickFinalReview(runId, state);
        return;
      case "final_gate":
        await this.tickFinalGate(runId, state);
        return;
      case "blocked":
        await this.tickFailureGate(runId, state);
        return;
      default:
        return;
    }
  }

  async chooseRootMode(id: string, revision: number, mode: RootMode) {
    const state = this.store.getRun(id)?.state;
    if (!state?.route?.rootFlow || state.route.revision !== revision ||
        state.route.rootFlow.phase !== "choice" || this.locks.has(id) ||
        ["done", "stopped", "stop_requested"].includes(state.stage) ||
        this.store.effects.unresolved(id).length)
      throw Error("Решение устарело или ещё выполняется операция");
    this.checkInteractiveSlot(state);
    this.acceptRootDecision(id, state, {
      request: state.route.rootFlow.request, mode, reason: "Ручной выбор владельца",
      team: rootRoles(mode, !!state.plan?.json),
      checks: [], limits: [],
    }, "owner");
    await this.kick(id);
  }

  async answerRootQuestion(id: string, revision: number, answer: string) {
    const state = this.store.getRun(id)?.state;
    const flow = state?.route?.rootFlow;
    if (!state?.route || !flow?.question || flow.answer || state.route.revision !== revision ||
        state.stage !== "blocked" || this.locks.has(id) || this.store.effects.unresolved(id).length)
      throw Error("Вопрос больше не актуален");
    if (!answer.trim() || answer.length > 2000 ||
        /PRIVATE KEY|Bearer\s|(?:password|secret|api[_-]?key|token|пароль|секрет)\s*[:=]/iu.test(answer))
      throw Error("Ответ пустой, слишком длинный или содержит признак секрета");
    this.checkInteractiveSlot(state);
    flow.answer = answer;
    state.route.blocked = undefined;
    state.error = undefined;
    state.stage = "prepare";
    this.store.saveRunState(id, state);
    await this.kick(id);
  }

  async handoffFromRoot(id: string, root: string, projectId: string, chipId: string) {
    const state = this.store.getRun(id)?.state;
    const flow = state?.route?.rootFlow;
    const chip = this.store.getChip(chipId);
    const part = state?.parts.find(item=>item.id===chip?.partId);
    if (!state?.route || state.projectId !== projectId || state.rootThreadId !== root ||
        !rootCanHandoff(flow?.selected) || !state.assignments.conductor ||
        !this.runtime.rootWorkflow?.permits("read", state, state.assignments.conductor) ||
        state.stage !== "wave" || state.route.blocked ||
        !chip?.threadId || chip.runId !== id || chip.threadId === root ||
        chip.role !== "writer" || chip.status !== "running" || part?.writerChipId !== chip.id ||
        part.status !== "writing" || this.locks.has(id))
      throw Error("Поручение недоступно этой роли, фазе или сессии");
    if (this.store.effects.unresolved(id).some(effect=>effect.thread===chip.threadId))
      throw Error("У исполнителя уже есть неподтверждённое поручение");
    if (/PRIVATE KEY|Bearer\s|(?:password|secret|api[_-]?key|token|пароль|секрет)\s*[:=]/iu.test(part.brief))
      throw Error("Сохранённое поручение содержит признак секрета");
    const head = flow?.verified?.head ?? flow?.reviewFromRoot?.head;
    if (!head || !/^[0-9a-f]{40}$/.test(head) || !state.route.evidence.some(item => item.sha === head))
      throw Error("Передача требует проверенного SHA корня");
    const checked = {...state, route:{...state.route, evidence:[]}};
    if (await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD") !== head)
      throw Error("Срез корня изменился после Verify");
    await verifyCandidate(this.runtime.guarded!, checked, head);
    const actual = await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD");
    const fresh = this.store.getRun(id)?.state;
    const recipient = this.store.getChip(chipId);
    if (actual !== head || fresh?.route?.revision !== state.route.revision ||
        recipient?.threadId !== chip.threadId || recipient.status !== "running" || this.locks.has(id) ||
        this.store.effects.unresolved(id).some(effect => effect.thread === chip.threadId))
      throw Error("SHA корня или получатель изменились во время допуска");
    this.assertAutoConsent(id, fresh);
    await this.guardedSend(id, state, chip.threadId, `root-handoff:${chip.id}`,
      `Проверенный SHA корня: ${head}. Продолжи только сохранённое поручение части.\n` + part.brief,
      async () => {
        const latestHead = await this.safeRevParse(state.hostId, state.slicePath, "HEAD");
        const latest = this.store.getRun(id)?.state;
        const currentChip = this.store.getChip(chipId);
        if (latestHead !== head || latest?.route?.revision !== state.route!.revision ||
            currentChip?.threadId !== chip.threadId || currentChip?.status !== "running")
          throw new NotSent("SHA корня или получатель изменились до отправки");
        this.assertAutoConsent(id, latest);
      });
    this.note(id, "root_handoff", {chipId, partId:part.id, head});
  }

  private autoPolicy(state: RunState) {
    const config = this.config();
    const cfg = config.routing;
    const project = cfg?.projects?.[state.projectId];
    return digestOf({rules: cfg?.rules, project,
      assignment:project?.interactiveSoloProfile ?? config.defaultAssignments.conductor, ceiling: cfg?.ceiling,
      budget: cfg?.budget, maxCalls: cfg?.maxCalls});
  }

  assertAutoConsent(id: string, state: RunState) {
    if (state.route?.requested === "auto" && state.route.rootFlow?.interactive &&
        !autoGrantMatches(state.route.rootFlow.autoGrant, id, state, this.autoPolicy(state)))
      throw new NotSent("Согласие Auto отозвано или изменилось назначение или политика");
  }

  revokeAutoConsent(id: string, revision: number) {
    const state = this.store.getRun(id)?.state;
    const grant = state?.route?.rootFlow?.autoGrant;
    if (!state || !grant || grant.revoked || state.route?.revision !== revision ||
        TERMINAL.includes(state.stage)) throw Error("Согласие Auto уже недоступно");
    grant.revoked = true;
    this.store.saveRunState(id, state);
    this.note(id, "auto_consent_revoked", {});
    this.runtime.publish(id);
  }

  private acceptRootDecision(id: string, state: RunState, proposal: RootDecision, source: "root" | "owner") {
    this.assertAutoConsent(id, state);
    const route = state.route!;
    const flow = route.rootFlow!;
    const cfg = this.config();
    const project = cfg.routing?.projects?.[state.projectId];
    if (flow.phase !== "choice" || proposal.request !== flow.request)
      throw Error("Предложение уже обработано или относится к другой версии");
    if (flow.interactive && proposal.mode === "solo" &&
        (flow.interactive.reviewRequired || proposal.checks.includes("independent-review"))) {
      flow.interactive.reviewRequired = true;
      throw Error("Предложение требует независимого ревью. Solo не допущен");
    }
    const team = rootRoles(proposal.mode, !!state.plan?.json);
    if (new Set(proposal.team).size !== team.length || proposal.team.length !== team.length ||
        team.some(role => !proposal.team.includes(role)))
      throw Error("Состав команды не соответствует маршруту");
    for (const [role, assignment] of Object.entries(proposal.assignments ?? {})) {
      const saved = state.assignments[role as RoleName];
      if (!saved || ["provider", "model", "permissionMode", "reasoningLevel"].some(
        key => saved[key as keyof RoleAssignment] !== assignment[key as keyof RoleAssignment]))
        throw Error("Назначения меняет владелец");
    }
    if ((project?.mode && project.mode !== "auto" && project.mode !== proposal.mode) ||
        (proposal.mode === "solo" && (project?.review || cfg.routing?.rules.mandatoryReview ||
          ["high", "normal"].includes(project?.risk ?? cfg.routing?.rules.projectRisk ?? "") ||
          (project?.rules ?? cfg.routing?.rules.rules) === "conservative-v1")) ||
        (proposal.mode === "research" && (state.parts.length || route.controls?.length ||
          project?.review || cfg.routing?.rules.mandatoryReview || project?.risk === "high")))
      throw Error("Режим противоречит обязательной политике проекта");
    if (proposal.question && flow.answer) throw Error("Уточнение уже получено. Выберите режим вручную");
    if (!flow.interactive && proposal.mode === "solo" && !proposal.question && this.runtime.soloText && source === "root") {
      const assignment = state.assignments.conductor;
      const [control] = route.controls ?? [];
      if (!state.rootThreadId || !flow.proposalBase || !proposal.edit ||
          route.controls?.length !== 1 || control?.kind !== "text" ||
          control.path !== proposal.edit.path || control.before !== proposal.edit.before ||
          control.after !== proposal.edit.after || !assignment ||
          !codeAssignmentAllowed(assignment.provider,assignment.model ?? "",assignment.reasoningLevel ?? "",false))
        throw Error("Solo требует точного контроля и подтверждённого назначения Terra High");
      flow.soloText = {
        status:"pending",
        operation:soloOperationSchema.parse({
          runId:id, request:flow.request, projectId:state.projectId, hostId:state.hostId,
          threadId:state.rootThreadId, repoPath:state.repoPath,base:flow.proposalBase,
          baseRef:`refs/heads/${state.baseBranch || "main"}`,taskDigest:digest(state.task),
          provider:assignment.provider, model:assignment.model, reasoning:assignment.reasoningLevel,
          edit:proposal.edit,
        }),
      };
    }
    flow.decisions.push(proposal);
    this.note(id, "root_mode_decision", { source, proposal });
    if (proposal.question) {
      flow.question = proposal.question;
      flow.request = randomUUID();
      state.stage = "blocked";
      route.blocked = proposal.question;
    } else {
      flow.question = undefined;
      flow.selected = proposal.mode;
      flow.phase = "selected";
      route.mode = proposal.mode;
      route.initialMode = proposal.mode;
      route.reason = proposal.reason;
      route.review = !["solo", "research"].includes(proposal.mode);
      route.risk = proposal.mode === "solo" ? "low" : project?.risk ?? "normal";
      state.reviewOptions = reviewFor(route, state.reviewOptions);
      route.blocked = undefined;
      state.error = undefined;
      state.stage = "prepare";
    }
    this.store.saveRunState(id, state);
    this.runtime.publish(id);
  }

  async submitSoloText(id: string, operationId: string, submission: unknown) {
    const state = this.store.getRun(id)?.state;
    const intent = state?.route?.rootFlow?.soloText;
    const port = this.runtime.soloText;
    if (!state || !intent || !port || intent.status !== "pending" ||
        soloOperationId(intent.operation) !== operationId || state.stage !== "blocked" ||
        this.store.effects.unresolved(id).length)
      throw Error("Предложение Solo устарело");
    const revision = state.route!.revision;
    const decision = await port.confirmOwner(intent.operation,submission);
    const fresh = this.store.getRun(id)?.state;
    if (!decision || fresh?.route?.revision !== revision || this.locks.has(id))
      throw Error("Источник решения владельца не подтверждён или предложение изменилось");
    intent.status = decision === "approve" ? "approved" : "declined";
    state.route!.blocked = decision === "decline" ? "Владелец отклонил замену" : undefined;
    state.error = state.route!.blocked;
    state.stage = decision === "decline" ? "stopped" : "prepare";
    this.store.saveRunState(id,state);
    this.note(id,"solo_text_decision",{operationId,decision});
    await this.kick(id);
  }

  private async tickSoloText(id:string, state:RunState, intent:NonNullable<NonNullable<NonNullable<RunState["route"]>["rootFlow"]>["soloText"]>) {
    const port = this.runtime.soloText;
    if (!port) throw Error("Нет адаптера точной замены");
    const operation = intent.operation;
    const route = state.route!;
    if (operation.request !== route.rootFlow!.request || operation.threadId !== state.rootThreadId ||
        operation.hostId !== state.hostId || operation.projectId !== state.projectId || operation.repoPath !== state.repoPath ||
        operation.taskDigest !== digest(state.task) || route.rootFlow!.selected !== "solo")
      throw Error("Предложение не соответствует запуску");
    if (intent.status === "declined") return;
    if (intent.status === "pending") {
      if (state.stage !== "blocked") {
        state.stage = "blocked";
        route.blocked = "Точная замена ждёт подтверждения владельца";
        this.store.saveRunState(id,state);
        this.runtime.publish(id);
      }
      port.offer(operation);
      return;
    }
    if (intent.status === "approved") {
      if (await this.checkAdmission(id,state,"prepare") === "wait") return;
      const assignment = state.assignments.conductor;
      if (!assignment || assignment.provider !== operation.provider || assignment.model !== operation.model ||
          assignment.reasoningLevel !== operation.reasoning ||
          !await port.catalog(assignment,state.projectId,state.hostId))
        throw Error("Назначение изменилось или недоступно в каталоге");
      const current = await this.runtime.host.revParse(state.hostId,state.repoPath,operation.baseRef);
      if (current !== operation.base) throw Error("Базовый SHA изменился. Требуется новое согласование");
      if (this.store.getRun(id)?.state.route?.revision !== route.revision) return;
      const flags=this.config().routing?.rules;
      if (flags?.autoEnabled === false || flags?.adaptiveRoutesEnabled === false) return;
      this.assertDispatch(id);
      intent.status = "publishing";
      this.store.saveRunState(id,state);
      // The approved intent precedes publication. A later pass only inspects its ref.
      const out = await port.apply(state,operation,true);
      if (!out.head) throw Error("Публикация не подтверждена");
      this.pending.add(id);
      return;
    }
    if (intent.status === "publishing") {
      const result = await port.apply(state,operation,false);
      if (!result.head) throw Error("Исход публикации неизвестен. Повторная выдача запрещена");
      if (this.store.getRun(id)?.state.route?.revision !== route.revision) return;
      intent.result = result.head;
      intent.status = "verified";
      route.candidate = result.head;
      route.evidence.push({sha:result.head,control:"text-v1",scope:operation.edit.path});
      state.done = {finishedAt:this.runtime.now(),summary:"Подтверждена точная замена текста",resultSha:result.head};
      route.rootFlow!.phase = "finished";
      route.blocked = undefined;
      state.error = undefined;
      state.stage = "done";
      this.store.saveRunState(id,state);
      this.note(id,"solo_text_verified",{operationId:soloOperationId(operation),...result});
      this.runtime.publish(id);
    }
  }

  private assertInteractivePolicy(state: RunState) {
    const config = this.config();
    const rules = config.routing;
    const project = rules?.projects?.[state.projectId];
    const scoped = project?.interactiveSoloProfile;
    const isAuto = state.route?.requested === "auto";
    if (config.rootThreadEnabled === false || !rules?.persistentRoot ||
        (isAuto ? !permitsInteractiveAuto(project, rules.rules) : rules.rules.adaptiveRoutesEnabled === false && !scoped) ||
        (scoped && !sameInteractiveAssignment(scoped, state.assignments.conductor)) ||
        !permitsInteractiveSolo(project, rules.rules))
      throw Error("Политика проекта требует другой режим или независимое ревью");
  }

  private async verifyInteractiveSolo(state: RunState, head: string) {
    this.assertInteractivePolicy(state);
    const route = state.route!;
    const scope = route.rootFlow!.interactive!.paths;
    const host = this.runtime.interactiveSolo!;
    const guarded = this.runtime.guarded!;
    await host.checkWorktree(state, head);
    const changes = await guarded.inspect(state.hostId, state.slicePath, state.baseSha, head);
    if (!changes.length) throw Error(SOLO_NO_CHANGES);
    const risk = reassess(changes);
    if (risk === "high" || risk === "unknown" || changes.some(change => !scope.includes(change.path)))
      throw Error("Изменения выходят за область Solo или требуют независимой проверки. Срез сохранён");
    const controls = route.controls ?? [];
    if (controls.length) {
      const proof = risk === "low" ? verifyChanges(head, changes, controls) :
        await verifyTrustedLogic(guarded, state.hostId, state.slicePath, state.baseSha, head, changes, controls);
      if (!proof || new Set([...changes, ...controls].map(item => item.path)).size !== proof.length ||
          [...changes, ...controls].some(item => !proof.some(entry =>
            entry.sha === head && entry.control && entry.scope === item.path)))
        throw Error("Не пройден настроенный Verify на точном SHA");
      for (const entry of proof)
        if (!route.evidence.some(item => item.sha === entry.sha && item.control === entry.control && item.scope === entry.scope))
          route.evidence.push(entry);
    }
    await host.checkWorktree(state, head);
    route.risk = risk;
    for (const change of changes) {
      if (!route.evidence.some(entry => entry.sha === head && entry.scope === change.path && entry.control === "git-scope-v1"))
        route.evidence.push({sha:head, scope:change.path, control:"git-scope-v1"});
    }
  }

  canRecoverAutoChoice(id: string, state: RunState) {
    const route = state.route;
    const flow = route?.rootFlow;
    return route?.requested === "auto" && state.stage === "blocked" && !!flow?.interactive &&
      flow.phase === "choice" && !flow.selected && !!state.rootThreadId &&
      route.blocked?.startsWith("Выбор не принят.") === true &&
      !!flow.autoGrant && !flow.autoGrant.revoked && !this.config().systemPaused &&
      !this.store.effects.unresolved(id).length;
  }

  async recoverAutoChoice(id: string, revision: number) {
    const state = this.store.getRun(id)?.state;
    if (!state?.route || state.route.revision !== revision || !this.canRecoverAutoChoice(id, state) ||
        this.locks.has(id))
      throw Error("Сверка выбора Auto недоступна или версия устарела");
    this.assertAutoConsent(id, state);
    this.assertInteractivePolicy(state);
    this.checkInteractiveSlot(state);
    const flow = state.route.rootFlow!;
    const thread = state.rootThreadId!;
    const key = flow.answer ? "root-clarify" : "root-select";
    const effect = this.store.effects.list(id).find(item => item.id === key);
    if (effect?.state !== "settled" || effect.thread !== thread)
      throw Error("Нет завершённого хода выбора в том же корне");
    const receipt = await this.runtime.rootWorkflow!.receipt(thread, key);
    if (!receipt?.interactive || receipt.status !== "completed")
      throw Error("В журнале нет подтверждённого результата выбора");
    const proposal = recoverRootDecision(this.parseRootOutput(receipt.output));
    if (proposal.question)
      throw Error("Корень запросил уточнение. Требуется решение владельца");
    const fresh = this.store.getRun(id)?.state;
    if (!fresh || fresh.route?.revision !== revision || fresh.rootThreadId !== thread ||
        !this.canRecoverAutoChoice(id, fresh) || this.locks.has(id))
      throw Error("Сверка выбора Auto устарела");
    this.assertInteractivePolicy(fresh);
    this.checkInteractiveSlot(fresh);
    this.acceptRootDecision(id, fresh, proposal, "root");
    this.note(id, "root_choice_recovered", {effect:key, thread, request:proposal.request});
    await this.kick(id);
  }

  async acceptInteractiveSolo(id: string, revision: number, head: string) {
    const state = this.store.getRun(id)?.state;
    const flow = state?.route?.rootFlow;
    const solo = flow?.interactive;
    if (!state?.route || !flow || !solo || state.route.revision !== revision ||
        flow.selected !== "solo" || flow.phase !== "executing" || state.stage !== "blocked" ||
        solo.candidate !== head || solo.accepted || flow.reviewFromRoot || this.locks.has(id) ||
        this.config().systemPaused || this.store.effects.unresolved(id).length)
      throw Error("Приёмка Solo недоступна или версия устарела");
    await this.runtime.interactiveSolo!.checkRootProfile(state);
    if (this.store.getRun(id)?.state.route?.revision !== revision ||
        this.locks.has(id) || this.config().systemPaused || this.store.effects.unresolved(id).length)
      throw Error("Приёмка Solo недоступна или версия устарела");
    // Persist approval before the final Git check, including after restart.
    solo.accepted = head;
    state.route.blocked = undefined;
    state.stage = "prepare";
    this.store.saveRunState(id, state);
    this.note(id, "interactive_solo_accept", {head, revision});
    await this.kick(id);
  }

  interactiveReviewFailure(state: RunState): string | undefined {
    if (!this.config().routing?.rules.adaptiveRoutesEnabled)
      return "Защищённые маршруты выключены";
    return accessFailure(this.runtime.guarded, "review", state.assignments.review);
  }

  async requestInteractiveReview(id: string, revision: number, head: string) {
    const state = this.store.getRun(id)?.state;
    const flow = state?.route?.rootFlow;
    const solo = flow?.interactive;
    if (!state?.route || !solo || flow.selected !== "solo" || flow.phase !== "executing" ||
        state.route.revision !== revision || state.stage !== "blocked" || solo.accepted ||
        solo.candidate !== head || this.locks.has(id) || this.config().systemPaused ||
        this.store.effects.unresolved(id).length)
      throw Error("Ревью Solo недоступно или версия устарела");
    const denied = this.interactiveReviewFailure(state);
    if (denied) throw new AdmissionError(denied);
    this.checkInteractiveSlot(state);
    await this.runtime.interactiveSolo!.checkRootProfile(state);
    await this.verifyInteractiveSolo(state, head);
    const reason = flow.reviewFromRoot?.reason ?? "Владелец запросил независимое ревью";
    this.continueRootReview(state, head, reason, solo.paths);
    await verifyCandidate(this.runtime.guarded!, state, head, state.parts[0]);
    await this.runtime.interactiveSolo!.checkWorktree(state, head);
    if (this.store.getRun(id)?.state.route?.revision !== revision ||
        this.locks.has(id) || this.config().systemPaused || this.store.effects.unresolved(id).length)
      throw Error("Ревью Solo недоступно или версия устарела");
    const deniedNow = this.interactiveReviewFailure(state);
    if (deniedNow) throw new AdmissionError(deniedNow);
    this.checkInteractiveSlot(state);
    this.store.saveRunState(id, state);
    this.note(id, "interactive_solo_review", {head, revision});
    await this.kick(id);
  }

  private continueRootReview(state: RunState, head: string, reason: string, paths: string[]) {
    const route = state.route!;
    const flow = route.rootFlow!;
    flow.reviewFromRoot = {head, reason};
    flow.selected = "solo_review";
    route.history.push({from:"solo", to:"solo_review", reason});
    route.mode = "solo_review";
    route.review = true;
    route.reason = reason;
    route.candidate = head;
    route.blocked = undefined;
    state.reviewOptions = reviewFor(route, state.reviewOptions);
    state.parts = [{
      id:"root-solo", title:"Результат Solo", brief:state.task,
      dependsOn:[], verify:[], ownedPaths:paths,
      worktree:state.slicePath, branch:state.sliceBranch, baseSha:state.baseSha,
      headSha:head, status:"verifying", attempts:0,
    }];
    state.stage = "wave";
  }

  private checkInteractiveSlot(state: RunState) {
    const max = this.runtime.interactiveSolo?.activeLimit?.();
    if (max !== undefined && state.route?.rootFlow?.interactive && state.stage === "blocked" &&
        state.route.blocked && !state.leases.some(lease => lease.active) && this.store.activeRuns() >= max)
      throw Error("Все слоты Ship заняты");
  }

  canRetrySoloWithoutChanges(id: string, state: RunState): boolean {
    const config = this.config();
    const route = state.route;
    const flow = route?.rootFlow;
    const project = config.routing?.projects?.[state.projectId];
    if (!route || !flow?.interactive?.executionEffect || flow.selected !== "solo" ||
        route.requested !== "solo" || state.stage !== "blocked" || route.blocked !== SOLO_NO_CHANGES ||
        !state.rootThreadId || flow.interactive.candidate || config.systemPaused ||
        !project?.interactiveSoloProfile || project.retrySoloRunId !== id ||
        project.maxCalls !== route.maxCalls + 1 || (config.routing?.maxCalls ?? 0) < project.maxCalls ||
        this.store.effects.unresolved(id).length)
      return false;
    return this.store.effects.list(id).some(effect =>
      effect.id === flow.interactive!.executionEffect && effect.thread === state.rootThreadId && effect.state === "settled");
  }

  async retryInteractiveSolo(id: string, revision: number) {
    const state = this.store.getRun(id)?.state;
    const solo = state?.route?.rootFlow?.interactive;
    const withoutChanges = !!state && this.canRetrySoloWithoutChanges(id, state);
    if (!state?.route || !solo || (!solo.interrupted && !solo.notSent && !withoutChanges) ||
        state.route.revision !== revision || state.stage !== "blocked" || this.config().systemPaused ||
        this.locks.has(id) || this.store.effects.unresolved(id).length)
      throw Error("Продолжение недоступно без подтверждённого завершения предыдущего хода");
    if (withoutChanges) {
      const result = await this.runtime.rootWorkflow?.receipt(state.rootThreadId!, solo.executionEffect!);
      if (!result?.interactive || result.status !== "completed") throw Error("Ход Solo не подтверждён");
      await this.runtime.interactiveSolo!.checkWorktree(state, state.baseSha);
      await this.runtime.interactiveSolo!.checkRootProfile(state);
      if (this.store.getRun(id)?.state.route?.revision !== revision ||
          this.locks.has(id) || !this.canRetrySoloWithoutChanges(id, state))
        throw Error("Разрешение или версия Solo изменились");
      state.route.maxCalls++;
    }
    this.checkInteractiveSlot(state);
    if (solo.interrupted || withoutChanges) {
      solo.executionEffect = undefined;
      solo.retry = (solo.retry ?? 0) + 1;
    }
    solo.interrupted = false;
    solo.notSent = false;
    state.route.blocked = undefined;
    state.error = undefined;
    state.stage = "prepare";
    this.store.saveRunState(id, state);
    if (withoutChanges) this.note(id, "interactive_solo_extra_call", {maxCalls:state.route.maxCalls});
    await this.kick(id);
  }

  private async tickInteractiveSolo(id: string, state: RunState, reconcileOnly = false): Promise<true> {
    const route = state.route!;
    const flow = route.rootFlow!;
    const solo = flow.interactive!;
    const port = this.runtime.rootWorkflow!;
    const host = this.runtime.interactiveSolo!;
    const effects = this.store.effects;
    const pending = effects.unresolved(id).find(effect => effect.kind === "root");
    if (pending) {
      if (route.suspendedEffect === pending.id) return true;
      const thread = pending.thread ?? state.rootThreadId ?? await port.lookup(id, pending.id);
      if (!thread) return true;
      if (!state.rootThreadId || !pending.thread) {
        const linked = this.store.getRunByRoot(thread);
        const fresh = this.store.getRun(id)?.state;
        if (!fresh || fresh.stage === "stop_requested" || fresh.stage === "stopped") return true;
        if (linked && linked.id !== id || fresh.rootThreadId && fresh.rootThreadId !== thread)
          throw Error("Корневой поток уже привязан к другой операции");
        effects.bindRoot(id, pending.id, thread);
        fresh.rootThreadId = thread;
        this.store.saveRunState(id, fresh);
        this.pending.add(id);
        return true;
      }
      if (thread !== state.rootThreadId) throw Error("Поток операции отличается от корня");
      const receipt = await port.receipt(thread, pending.id);
      const canReconcile = () => {
        const fresh = this.store.getRun(id)?.state;
        return (reconcileOnly || !this.config().systemPaused) && fresh?.route?.revision === route.revision &&
          fresh.stage !== "stop_requested" && !TERMINAL.includes(fresh.stage);
      };
      if (!receipt?.interactive) return true;
      if (!canReconcile()) return true;
      try {
        if (pending.id === "root-init") {
          if (receipt.status === "cancelled") {
            solo.interrupted = true;
            throw Error("Инициализация корня прервана. Можно явно продолжить в том же чате");
          }
        } else if (pending.id === solo.executionEffect) {
          if (receipt.status === "cancelled") {
            solo.interrupted = true;
            throw Error("Ход Solo прерван. Можно явно продолжить в том же чате");
          }
          if (!solo.candidate) {
            const head = await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD");
            await this.verifyInteractiveSolo(state, head);
            if (!canReconcile()) return true;
            const review = rootReviewRequest.safeParse(this.parseRootOutput(receipt.output));
            if (review.success && review.data.request === flow.request) {
              flow.reviewFromRoot = {head, reason: review.data.reason};
              solo.candidate = head;
              route.candidate = head;
              throw Error("Корень запросил независимое ревью. Срез сохранён, приёмка Solo закрыта");
            }
            solo.candidate = head;
            solo.summary = receipt.output?.trim() || "Ход Solo завершён";
            route.candidate = head;
            route.blocked = "Кандидат ждёт приёмки";
            state.error = undefined;
            state.stage = "blocked";
          }
        } else if (flow.phase === "choice" && !(flow.question && !flow.answer)) {
          if (receipt.status !== "completed") throw Error("Выбор режима прерван. Доступен ручной выбор Solo");
          this.acceptRootDecision(id, state, rootDecisionSchema.parse(this.parseRootOutput(receipt.output)), "root");
        }
      } catch (error) {
        if (!canReconcile()) return true;
        const message = error instanceof Error ? error.message : String(error);
        route.blocked = flow.phase === "choice" ? "Выбор не принят. " + message : message;
        state.error = route.blocked;
        state.stage = "blocked";
      }
      if (!canReconcile()) return true;
      this.store.saveRunState(id, state);
      effects.settle(id, pending.id, receipt.cost, receipt.tokens);
      if (state.stage === "blocked") {
        await this.releaseLeases(state);
        const fresh = this.store.getRun(id)?.state;
        if (fresh && fresh.stage !== "stop_requested" && !TERMINAL.includes(fresh.stage))
          this.store.saveRunState(id, state);
      }
      this.runtime.publish(id);
      this.pending.add(id);
      return true;
    }

    if (reconcileOnly) return true;
    if (!solo.candidate && !route.blocked) this.assertAutoConsent(id, state);
    if (solo.accepted && solo.accepted === solo.candidate && !route.blocked) {
      if (await this.checkAdmission(id, state, "verify") === "wait") return true;
      await this.finish(id, state, solo.summary ?? "Результат Solo принят", solo.accepted);
      return true;
    }
    if (route.blocked || solo.candidate || (flow.question && !flow.answer)) return true;
    if (flow.selected && flow.selected !== "solo") {
      const selected = flow.selected;
      const condition = selected === "research" ? "Нужен подтверждённый профиль корня только для чтения" :
        selected === "solo_review" ? "Нужен защищённый исполнитель и независимый ревьюер" :
        "Нужны подтверждённые ограниченные профили командных ролей";
      throw Error(condition + ". Согласие на интерактивный Solo этих полномочий не даёт");
    }
    this.assertInteractivePolicy(state);
    if (/PRIVATE KEY|Bearer\s|(?:password|secret|api[_-]?key|token|пароль|секрет)\s*[:=]/iu.test(state.task))
      throw Error("В тексте задачи возможны секреты. Отправка остановлена");
    if (flow.phase === "choice" && route.requested === "solo") {
      this.acceptRootDecision(id, state, {request:flow.request, mode:"solo",
        reason:"Интерактивный Solo", team:["conductor"], checks:[], limits:[]}, "owner");
      this.pending.add(id);
      return true;
    }
    const assignment = state.assignments.conductor;
    if (!assignment || !port.permits("interactive", state, assignment) ||
        !await host.catalog(assignment, state.projectId, state.hostId))
      throw Error("Назначение корня недоступно. Проверьте выбранные модель, reasoning и разрешения");
    const choice = flow.phase === "choice";
    const creating = !state.rootThreadId;
    const key = creating ? "root-init" : choice ? (flow.answer ? "root-clarify" : "root-select") :
      solo.retry ? "root-execute-" + solo.retry : "root-execute";
    const previous = effects.list(id).find(effect => effect.id === key);
    if (previous?.state === "settled") return true;
    if (previous?.state === "cancelled" && previous.thread) return true;

    if (await this.checkAdmission(id, state, "prepare") === "wait" ||
        await this.ensureLease(id, state, 2) === "wait") return true;
    try { this.store.saveRunState(id, state); }
    catch (error) {
      const fresh = this.store.getRun(id)?.state;
      if (!fresh?.leases.some(lease => lease.active)) await this.releaseLeases(state);
      throw error;
    }
    if (!state.baseSha) {
      // Persist the expected base before worktree creation, including the interrupted setup case.
      flow.proposalBase ??= await this.runtime.host.revParse(state.hostId, state.repoPath, state.baseBranch || "HEAD");
      this.assertDispatch(id);
      this.store.saveRunState(id, state);
      await this.runtime.host.worktreeAdd(state.hostId, state.repoPath, state.slicePath, state.sliceBranch, flow.proposalBase);
      await host.checkWorktree(state, flow.proposalBase);
      this.assertDispatch(id);
      state.baseSha = flow.proposalBase;
      this.store.saveRunState(id, state);
    }
    const startHead = solo.retry
      ? await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD")
      : state.baseSha;
    if (startHead !== state.baseSha) await this.verifyInteractiveSolo(state, startHead);
    else await host.checkWorktree(state, startHead);
    this.assertInteractivePolicy(state);
    this.assertAutoConsent(id, this.store.getRun(id)!.state);
    this.assertDispatch(id);
    if (!creating && !choice) {
      flow.phase = "executing";
      solo.executionEffect = key;
    }
    this.store.saveRunState(id, state);
    const prompt = JSON.stringify({
      request: flow.request, task: state.task, paths: solo.paths, base: state.baseSha,
      ...(choice ? {project:state.projectId, modes:rootMatrix, maxCalls:route.maxCalls, budget:route.budget,
        question:flow.question, answer:flow.answer} : {controls:route.controls}),
      instruction: choice
        ? "Оцени смысл задачи и контекст проекта. Предложи режим, не меняй файлы и не запускай исполнителей. Верни JSON с request, mode, reason, team, checks, limits и при необходимости question. checks — только коды configured-controls, independent-review, sources. Если ни один не нужен, укажи []. Текст проверок при необходимости добавь в verificationNotes (массив строк)."
        : "Ты исполнитель интерактивного Solo на этом ходе. Инструкции командного дирижёра относятся к обычному Ship. Выполни задачу в этой рабочей копии обычными инструментами bb. Меняй только указанные файлы. Проверь результат и закоммить только изменения задачи. Не сливай и не публикуй ветку. Если необходимо независимое ревью, верни JSON с request, next=solo_review и reason.",
    });
    this.beginEffect(id, state, key, "root");
    try {
      if (creating) {
        const thread = await port.create(id, key, state);
        const linked = this.store.getRunByRoot(thread);
        if (linked && linked.id !== id) throw Error("Корневой поток принадлежит другому запуску");
        effects.bindRoot(id, key, thread);
        const fresh = this.store.getRun(id)!.state;
        fresh.rootThreadId = thread;
        this.store.saveRunState(id, fresh);
      } else {
        effects.bindRoot(id, key, state.rootThreadId!);
        await port.turn(state.rootThreadId!, key, "interactive", state, prompt);
      }
      this.pending.add(id);
    } catch (error) {
      if (error instanceof NotSent) {
        effects.rootNotSent(id, key);
        const fresh = this.store.getRun(id)?.state;
        const current = fresh?.route?.rootFlow?.interactive;
        if (fresh && current && fresh.stage !== "stop_requested" && !TERMINAL.includes(fresh.stage)) {
          current.notSent = true;
          this.store.saveRunState(id, fresh);
        }
      } else effects.unknown(id, key);
      throw error;
    }
    return true;
  }

  private parseRootOutput(output?: string): unknown {
    const json = output?.trim().replace(/^\x60\x60\x60json\s*|\s*\x60\x60\x60$/g, "") ?? "";
    try { return JSON.parse(json); } catch { return null; }
  }

  private async tickRootWorkflow(id: string, state: RunState): Promise<boolean> {
    const route = state.route!;
    const flow = route.rootFlow!;
    const port = this.runtime.rootWorkflow;
    const assignment = state.assignments.conductor;
    if (flow.phase === "finished") return true;
    if (flow.interactive) {
      if (flow.selected === "solo_review" && flow.reviewFromRoot) {
        const denied = this.interactiveReviewFailure(state);
        if (denied) throw new AdmissionError(denied);
        return false;
      }
      return this.tickInteractiveSolo(id, state);
    }
    const cfg = this.config();
    if (!cfg.routing?.persistentRoot || cfg.routing.rules.adaptiveRoutesEnabled === false ||
        (route.requested === "auto" && cfg.routing.rules.autoEnabled === false))
      throw Error("Защищённый маршрут выключен");
    if (flow.soloText && !this.store.effects.unresolved(id).some(effect=>effect.kind==="root")) {
      await this.tickSoloText(id,state,flow.soloText);
      return true;
    }
    if (flow.verified && !flow.reviewFromRoot && !this.store.effects.unresolved(id).length) {
      flow.phase = "finished";
      await this.finish(id, state, flow.verified.summary, flow.verified.head);
      return true;
    }
    if (/PRIVATE KEY|Bearer\s|(?:password|secret|api[_-]?key|token|пароль|секрет)\s*[:=]/iu.test(state.task))
      throw Error("В тексте задачи возможны секреты. Отправка остановлена");
    if (flow.phase === "selected" && state.rootThreadId &&
        flow.selected !== "solo" && flow.selected !== "research" &&
        !this.store.effects.unresolved(id).some(e => e.kind === "root")) return false;

    const creationPending = this.store.effects.unresolved(id).some(e => e.id === "root-create");
    const key = !state.rootThreadId || creationPending ? "root-create" :
      flow.phase === "choice" ? (flow.answer ? "root-clarify" : "root-create") : "root-execute";
    const effects = this.store.effects;
    const existing = effects.list(id).find(e => e.id === key);
    if (existing && !["cancelled", "settled"].includes(existing.state)) {
      // A lost receipt is reconciled against the original operation only.
      if (!port) return true;
      const thread = state.rootThreadId ?? await port.lookup(id, key);
      if (!thread) return true;
      if (!state.rootThreadId || !existing.thread) {
        const fresh = this.store.getRun(id)!.state;
        if (fresh.stage === "stop_requested" || fresh.stage === "stopped") return true;
        const linked = this.store.getRunByRoot(thread);
        if (linked && linked.id !== id)
          throw Error("Корневой поток уже принадлежит другому запуску");
        effects.bindRoot(id, key, thread);
        fresh.rootThreadId = thread;
        this.store.saveRunState(id, fresh);
        this.pending.add(id);
        return true;
      }
      const receipt = await port.receipt(thread, key);
      if (!receipt?.readOnly) return true;
      const fresh = this.store.getRun(id)!.state;
      if (fresh.route?.revision !== route.revision) return true;
      if (receipt.status === "cancelled") {
        effects.settle(id, key, receipt.cost, receipt.tokens);
        throw Error("Ход корня отменён. Нужно решение владельца");
      }
      if (flow.phase === "choice" && key === "root-create" && flow.question && !flow.answer) {
        effects.settle(id, key, receipt.cost, receipt.tokens);
        return true;
      }
      if (flow.phase === "choice") {
        try {
          const json = receipt.output?.trim().replace(/^```json\s*|\s*```$/g, "") ?? "";
          this.acceptRootDecision(id, state, rootDecisionSchema.parse(JSON.parse(json)), "root");
          effects.settle(id, key, receipt.cost, receipt.tokens);
          this.pending.add(id);
        } catch (error) {
          effects.settle(id, key, receipt.cost, receipt.tokens);
          throw Error("Предложение корня отклонено. Выберите режим вручную. " + String(error));
        }
      } else if (key === "root-create") {
        effects.settle(id, key, receipt.cost, receipt.tokens);
        this.pending.add(id);
      } else if (flow.selected === "research") {
        effects.settle(id, key, receipt.cost, receipt.tokens);
        if (!receipt.output?.trim()) throw Error("Нет отчёта Research");
        route.report = receipt.output;
        state.done = {finishedAt: this.runtime.now(), summary: receipt.output};
        state.stage = "done";
        flow.phase = "finished";
        this.store.saveRunState(id, state);
        this.runtime.publish(id);
      } else {
        const head = await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD");
        route.candidate = head;
        try {
          await verifyCandidate(this.runtime.guarded!, state, head);
        } catch (error) {
          effects.settle(id, key, receipt.cost, receipt.tokens);
          this.store.saveRunState(id, state);
          throw error;
        }
        let reviewRequest;
        try { reviewRequest = rootReviewRequest.safeParse(JSON.parse(receipt.output ?? "")); }
        catch { reviewRequest = undefined; }
        if (reviewRequest?.success) {
          const request = reviewRequest.data;
          const fail = request.request !== flow.request || flow.reviewFromRoot ? "Запрос усиления устарел" :
            accessFailure(this.runtime.guarded, "review", state.assignments.review);
          if (fail) {
            effects.settle(id, key, receipt.cost, receipt.tokens);
            this.store.saveRunState(id, state);
            throw Error(fail);
          }
          this.continueRootReview(state, head, request.reason, route.controls?.map(control => control.path) ?? []);
        } else {
          flow.verified = {head, summary: receipt.output?.trim() || "Solo завершён"};
        }
        this.store.saveRunState(id, state);
        effects.settle(id, key, receipt.cost, receipt.tokens);
        this.pending.add(id);
      }
      return true;
    }
    if ((flow.question && !flow.answer) || route.blocked || existing?.state === "settled") return true;
    if (flow.phase === "choice" && route.requested !== "auto") {
      const mode = route.requested;
      this.acceptRootDecision(id, state, {request: flow.request, mode, reason: "Ручной режим",
        team: rootRoles(mode, !!state.plan?.json), checks: [], limits: []}, "owner");
      this.pending.add(id);
      return true;
    }
    if (!assignment?.model || !assignment.permissionMode || assignment.permissionMode === "full" ||
        !port?.permits("read", state, assignment))
      throw Error("Нет подтверждённого профиля чтения корня. Доступен ручной выбор режима до выдачи");
    if (this.runtime.soloText && flow.selected === "solo")
      throw Error("Solo требует точного предложения корня и отдельного подтверждения владельца");
    if (this.runtime.soloText && key === "root-create" && flow.phase === "choice") {
      if (!codeAssignmentAllowed(assignment.provider,assignment.model,assignment.reasoningLevel ?? "",false) ||
          !await this.runtime.soloText.catalog(assignment,state.projectId,state.hostId))
        throw Error("Для пробного Solo в каталоге требуется назначенный Codex Terra High");
      flow.proposalBase = await this.runtime.host.revParse(state.hostId,state.repoPath,`refs/heads/${state.baseBranch || "main"}`);
      if (this.store.getRun(id)?.state.route?.revision !== route.revision) return true;
      this.assertDispatch(id);
      this.store.saveRunState(id,state);
    }
    const phase = key === "root-execute" && flow.selected === "solo" ? "write" : "read";
    if (flow.selected === "solo" && (!codeRoot(assignment) || !port.permits("write", state, assignment)))
      throw Error("Solo требует профиль записи в рабочую копию и подтверждённый возврат корня в чтение");
    if (phase === "write") {
      if (!route.controls?.length || state.plan?.json || !this.runtime.guarded)
        throw Error("Для Solo нужны доверенные контроли одной задачи без готового плана");
      if (await this.checkAdmission(id, state, "prepare") === "wait") return true;
      if (!state.baseSha) {
        if (await this.ensureLease(id, state, 2) === "wait") return true;
        await this.runtime.host.worktreeAdd(state.hostId, state.repoPath, state.slicePath, state.sliceBranch, state.baseBranch || "HEAD");
        state.baseSha = await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD");
        this.store.saveRunState(id, state);
      }
    }
    this.beginEffect(id, state, key, "root");
    try {
      if (key === "root-create") {
        const thread = await port.create(id, key, state, flow.phase === "choice" ? JSON.stringify({
          request: flow.request, task: state.task, project: state.projectId, plan: state.plan?.json,
          ...(flow.proposalBase ? {base:flow.proposalBase} : {}),
          controls: route.controls, assignments: state.assignments, maxCalls: route.maxCalls,
          budget: route.budget, modes: rootMatrix,
          instruction: "Предложи режим. Верни JSON с request, mode, reason, team, checks, limits и при необходимости question. checks — только коды configured-controls, independent-review, sources. Если ни один не нужен, укажи []. Текст проверок при необходимости добавь в verificationNotes (массив строк). Для точной замены Solo добавь edit с path, before, after. Не выполняй задачу.",
        }) : undefined);
        const linked = this.store.getRunByRoot(thread);
        if (linked && linked.id !== id) throw Error("Корневой поток уже принадлежит другому запуску");
        effects.bindRoot(id, key, thread);
        const fresh = this.store.getRun(id)!.state;
        fresh.rootThreadId = thread;
        this.store.saveRunState(id, fresh);
      } else {
        effects.bindRoot(id, key, state.rootThreadId!);
        await port.turn(state.rootThreadId!, key, phase, state, JSON.stringify({
          request: flow.request, task: state.task, controls: route.controls, mode: flow.selected,
          ...(key === "root-clarify" ? {question:flow.question, answer:flow.answer, modes:rootMatrix} : {}),
          instruction: key === "root-clarify" ? "Учти ответ владельца и верни предложение в прежней JSON-схеме с новым request." :
            phase === "write" ? "Выполни только эту задачу и закоммить результат. Для независимого ревью верни JSON с request, next=solo_review и reason." : "Подготовь отчёт с источниками, проект не изменяй.",
        }));
      }
      this.pending.add(id);
    } catch (error) {
      if (error instanceof NotSent) effects.notSent(id, key);
      else effects.unknown(id, key);
      throw error;
    }
    return true;
  }

  // ---------------------------------------------------------------- prepare

  private async tickPrepare(runId: string, state: RunState): Promise<void> {
    if ((await this.checkAdmission(runId, state, "prepare")) === "wait") return;
    if (state.route) {
      const r = state.route;
      if (state.attachments?.length)
        throw Error("Вложения требуют проверенного изолированного адаптера");
      if (r.mode === "research") {
        if (state.parts.length || r.controls?.length) throw Error("Нельзя исполнять кодовый план в Research");
        if (state.verifyCommands.length) throw Error("Research не запускает команды");
        const report = r.report ?? (await this.textCall(runId, state, "research", state.task));
        if (!report.trim()) throw Error("Нет результата исследования");
        r.report = report;
        this.store.saveRunState(runId, state);
        if (r.criticalResearch)
          r.report += "\n\nПроверка\n" + (await this.textCall(runId, state, "audit", report));
        r.evidence.push({
          sha: digestOf(r.report),
          control: "report-digest-v1",
          scope: "report",
        });
        state.done = { finishedAt: this.runtime.now(), summary: r.report };
        state.stage = "done";
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        return;
      }
      if (
        r.assessment.uncertainty &&
        !r.classified &&
        r.requested === "auto" &&
        r.mode !== "full_ship"
      ) {
        const answer = await this.textCall(runId, state, "classification", state.task);
        const proposed = prediction.parse(JSON.parse(answer));
        escalate(r, proposed.mode, proposed.reason);
        r.classified = true;
        state.reviewOptions = reviewFor(r, state.reviewOptions);
        this.store.saveRunState(runId, state);
      }
      if (state.verifyCommands.length || state.parts.some((p) => p.verify.length))
        throw Error("Непроверенные строки Verify не исполняются");
      const executionRoles = r.rootFlow
        ? rootRoles(r.mode, !!state.plan?.json).filter(role => role !== "conductor")
        : rolesFor(r.mode);
      for (const role of executionRoles) {
        if (role === "architect" && state.plan?.json) continue;
        const denied = accessFailure(this.runtime.guarded, role, state.assignments[role]);
        if (denied) throw Error(denied);
      }
    }
    const lease = await this.ensureLease(
      runId,
      state,
      Math.max(2, Math.min(4, state.maxParallel)),
    );
    if (lease === "wait") return;
    await this.runtime.host.worktreeAdd(
      state.hostId,
      state.repoPath,
      state.slicePath,
      state.sliceBranch,
      state.baseBranch !== "" ? state.baseBranch : "HEAD",
    );
    state.baseSha = await this.runtime.host.revParse(
      state.hostId,
      state.slicePath,
      "HEAD",
    );
    for (const attachment of state.attachments ?? []) {
      if (!this.runtime.readAttachment) {
        await this.fail(
          runId,
          state,
          `Вложение ${attachment.name} не поддерживается текущей сборкой плагина`,
          "prepare",
        );
        return;
      }
      try {
        const data = await this.runtime.readAttachment(
          attachment.sourceProjectId ?? state.projectId,
          attachment.uploadedPath,
        );
        if (!data) {
          throw new Error("файл вложения не найден");
        }
        await this.runtime.host.writeFile(
          state.hostId,
          `${state.slicePath}/${attachment.repoPath}`,
          data.base64,
          "base64",
        );
      } catch (error) {
        await this.fail(
          runId,
          state,
          `Не удалось вложить ${attachment.name}: ${error instanceof Error ? error.message : String(error)}`,
          "prepare",
        );
        return;
      }
    }
    if (state.route) {
      prepareWave(state);
      this.note(runId, "route_prepared", {
        mode: state.route.mode,
        stage: state.stage,
        base: state.baseSha,
      });
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    await this.writeDossier(runId, state);
    this.note(runId, "slice_prepared", {
      sliceBranch: state.sliceBranch,
      slicePath: state.slicePath,
      baseSha: state.baseSha,
    });
    await this.ensureRootThread(runId, state);
    state.stage = "design";
    this.store.saveRunState(runId, state);
    this.pending.add(runId);
  }

  // ---------------------------------------------------------------- design

  private async tickDesign(runId: string, state: RunState): Promise<void> {
    const revision = state.design.revision;
    const roles: RoleName[] = ["architect", "co-pilot"];
    const chips: ChipRow[] = [];
    const sliceHead = await this.runtime.host.revParse(
      state.hostId,
      state.slicePath,
      "HEAD",
    );
    for (const role of roles) {
      const existing = this.store
        .listChips(runId)
        .filter(
          (chip) =>
            chip.purpose === "design" &&
            chip.role === role &&
            !chip.meta.worktreeCleanedAt &&
            Boolean(chip.threadId) &&
            Boolean(chip.worktree),
        )
        .at(-1);
      let chip: ChipRow;
      if (
        existing &&
        existing.status === "done" &&
        revision > 1 &&
        Number(existing.meta.designRevision ?? 1) !== revision
      ) {
        await this.guardedSend(
          runId,
          state,
          existing.threadId!,
          `design-revision-${runId}:${role}:r${revision}`,
          designRevisionPrompt(role, revision, state.design.feedback),
        );
        existing.status = "running";
        existing.meta.output = "";
        existing.meta.designRevision = revision;
        this.store.updateChip(existing);
        chip = existing;
      } else if (existing) {
        chip = (await this.ensureChipSpawned(runId, state, existing)) ?? existing;
      } else {
        const created = await this.ensureChip(runId, state, {
          prefix: `design-${role}-r${revision}`,
          role,
          purpose: "design",
          partId: null,
          prompt: designPrompt(state, role, revision, state.design.feedback),
          title: `Ship ${state.slug}: дизайн · ${roleTitle(role)} (r${revision})`,
          provision: this.sliceProvision(state, sliceHead),
        });
        created.meta.designRevision = revision;
        this.store.updateChip(created);
        chip = (await this.ensureChipSpawned(runId, state, created)) ?? created;
      }
      chips.push(chip);
    }
    for (const chip of chips) {
      if (chip.status === "failed") {
        if (
          await this.autoContinueChip(
            runId,
            state,
            chip,
            `design:${chip.role}:r${revision}:failed`,
            autoContinuePrompt(
              `Роль ${roleTitle(chip.role)} завершилась ошибкой: ${String(chip.meta.error ?? "ход прерван")}`,
            ),
          )
        )
          return;
        await this.fail(
          runId,
          state,
          `Роль ${roleTitle(chip.role)} завершилась ошибкой: ${String(chip.meta.error ?? "")}`,
          "design",
        );
        return;
      }
    }
    if (!chips.every((chip) => chip.status === "done")) {
      this.store.saveRunState(runId, state);
      return;
    }
    for (const chip of chips) {
      const output = String(chip.meta.output ?? "");
      const question = extractQuestion(output);
      if (question !== null) {
        const options = extractQuestionOptions(output);
        await this.requestChipQuestion(runId, state, {
          question,
          ...(options.length > 0 ? { options } : {}),
          kind: "chip",
          resumeStage: "design",
          chipId: chip.id,
          ...(chip.threadId ? { chipThreadId: chip.threadId } : {}),
          summary: `Роль «${roleTitle(chip.role)}» ждёт ответа перед дизайном`,
        });
        return;
      }
    }
    const proposals: Proposal[] = [];
    for (const chip of chips) {
      const text = String(chip.meta.output ?? "");
      const parsed = extractJsonBlock(text);
      proposals.push({
        role: chip.role,
        chipId: chip.id,
        threadId: chip.threadId ?? "",
        text: text.slice(0, 12_000),
        parsed:
          parsed !== null && typeof parsed === "object"
            ? (parsed as Record<string, unknown>)
            : undefined,
      });
    }
    state.design.proposals = proposals;
    state.design.digest = digestOf({
      revision,
      feedback: state.design.feedback ?? null,
      proposals: proposals.map((proposal) => ({
        role: proposal.role,
        text: proposal.text,
        parsed: proposal.parsed ?? null,
      })),
    });
    if (!state.route?.rootFlow && this.config().rootThreadEnabled && state.rootThreadId) {
      await this.startConductor(runId, state, { kind: "design" });
      return;
    }
    this.openDesignGate(runId, state);
  }

  private openDesignGate(
    runId: string,
    state: RunState,
    conductorNote?: string,
  ): void {
    const proposals = state.design.proposals;
    const gate = this.createGate(runId, "design", {
      slug: state.slug,
      task: state.task,
      revision: state.design.revision,
      digest: state.design.digest,
      conductorNote: conductorNote ?? null,
      proposals: proposals.map((proposal) => ({
        role: proposal.role,
        title: roleTitle(proposal.role as RoleName) || proposal.role,
        text: proposal.text.slice(0, 8_000),
        parsed: proposal.parsed ?? null,
      })),
    });
    state.design.gate = { gateId: gate.id, status: "pending" };
    state.stage = "design_gate";
    this.store.saveRunState(runId, state);
    this.note(runId, "design_gate_opened", {
      gateId: gate.id,
      revision: state.design.revision,
      conductorNote: conductorNote ?? null,
    });
    this.runtime.publish(runId);
  }

  private async tickDesignGate(runId: string, state: RunState): Promise<void> {
    const ref = state.design.gate;
    if (!ref) {
      state.stage = "design";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    const gate = this.store.getGate(ref.gateId);
    if (!gate || gate.status === "pending") return;
    const response = gate.response;
    if (!response) return;
    this.runtime.gateClosed?.(gate.id);
    if (
      gate.payload.slug !== state.slug ||
      gate.payload.revision !== state.design.revision ||
      (typeof gate.payload.digest === "string" &&
        state.design.digest !== undefined &&
        gate.payload.digest !== state.design.digest)
    ) {
      this.note(runId, "stale_gate_rejected", { gateId: gate.id, kind: gate.kind });
      state.design.gate = undefined;
      state.stage = "design";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    state.design.gate = { gateId: gate.id, status: "resolved", response };
    if (response.decision === "approve") {
      state.design.feedback = response.comment;
      state.stage = "plan";
      this.note(runId, "design_approved", { gateId: gate.id });
    } else if (response.decision === "stop") {
      state.error = "Остановлено владельцем на гейте дизайна";
      state.resumeStage = "design";
      state.design.gate = undefined;
      state.stage = "stopped";
      await this.releaseLeases(state);
    } else {
      state.design.revision += 1;
      state.design.proposals = [];
      state.design.feedback = response.comment ?? "";
      state.design.gate = undefined;
      state.stage = "design";
      this.note(runId, "design_rejected", {
        gateId: gate.id,
        revision: state.design.revision,
      });
    }
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    if (!TERMINAL.includes(state.stage)) this.pending.add(runId);
  }

  // ---------------------------------------------------------------- plan

  private async tickPlan(runId: string, state: RunState): Promise<void> {
    if (!state.plan) {
      state.plan = { revision: 1, reviewAttempts: 0 };
    }
    const plan = state.plan;
    let chip: ChipRow | null =
      plan.plannerChipId != null
        ? this.store.getChip(plan.plannerChipId)
        : null;
    if (!chip) {
      const sliceHead = await this.runtime.host.revParse(
        state.hostId,
        state.slicePath,
        "HEAD",
      );
      const created = await this.ensureChip(runId, state, {
        prefix: `plan-r${plan.revision}`,
        role: "architect",
        purpose: "plan",
        partId: null,
        prompt: planPrompt(
          state,
          plan.findings && plan.findings.length > 0
            ? { findings: plan.findings, plan: plan.json }
            : undefined,
        ),
        title: `Ship ${state.slug}: техплан (r${plan.revision})`,
        provision: this.sliceProvision(state, sliceHead),
      });
      plan.plannerChipId = created.id;
      chip = await this.ensureChipSpawned(runId, state, created);
    } else {
      chip = await this.ensureChipSpawned(runId, state, chip);
    }
    if (!chip) return;
    if (chip.status === "failed") {
      if (
        await this.autoContinueChip(
          runId,
          state,
          chip,
          `plan:r${plan.revision}:failed`,
          autoContinuePrompt(
            `Планировщик завершился ошибкой: ${String(chip.meta.error ?? "ход прерван")}`,
          ),
        )
      )
        return;
      await this.fail(
        runId,
        state,
        `Планировщик завершился ошибкой: ${String(chip.meta.error ?? "")}`,
        "plan",
      );
      return;
    }
    if (chip.status !== "done") {
      this.store.saveRunState(runId, state);
      return;
    }
    const output = String(chip.meta.output ?? "");
    const planQuestion = extractQuestion(output);
    if (planQuestion !== null) {
      const options = extractQuestionOptions(output);
      await this.requestChipQuestion(runId, state, {
        question: planQuestion,
        ...(options.length > 0 ? { options } : {}),
        kind: "chip",
        resumeStage: "plan",
        chipId: chip.id,
        ...(chip.threadId ? { chipThreadId: chip.threadId } : {}),
        summary: "Планировщик ждёт ответа перед техпланом",
      });
      return;
    }
    const parsed = parsePlan(output);
    if (parsed === null) {
      const retries = Number(chip.meta.parseRetries ?? 0);
      if (retries >= 1 || state.reviewOptions?.singlePass) {
        await this.fail(
          runId,
          state,
          "Техплан не соответствует схеме (нужен ```json``` блок с parts)",
          "plan",
        );
        return;
      }
      chip.meta.parseRetries = retries + 1;
      if (chip.threadId !== null) {
        await this.guardedSend(
          runId,
          state,
          chip.threadId,
          `plan-schema-${plan.revision}`,
          [
            "JSON-блок в конце ответа не прошёл проверку схемы плана.",
            "Нужен один блок ```json``` с объектом:",
            '{"summary": "...", "risks": ["..."], "parts": [{"id": "part-1", "title": "...", "brief": "...", "ownedPaths": ["..."], "verify": ["..."], "dependsOn": []}]}',
            "Верни исправленный план целиком, файлы не меняй.",
          ].join("\n"),
        );
      }
      chip.status = "running";
      chip.meta.output = "";
      this.store.updateChip(chip);
      this.store.saveRunState(runId, state);
      return;
    }
    if (
      state.route &&
      parsed.parts.some(
        (p) =>
          p.verify.length ||
          !p.ownedPaths.length ||
          p.ownedPaths.some((x) => x.startsWith("/") || x.split("/").includes("..")),
      )
    ) {
      throw Error("План требует доверенного Verify и явных границ");
    }
    if (state.reviewOptions?.singlePass && parsed.parts.length !== 1) {
      await this.fail(runId, state, "Режим одного прохода требует план ровно из одной части", "plan");
      return;
    }
    plan.json = parsed;
    plan.digest = digestOf(parsed);
    plan.findings = undefined;
    plan.strategicGuidance = undefined;
    state.parts = parsed.parts.map((part) => ({
      id: part.id,
      title: part.title,
      brief: part.brief,
      ownedPaths: part.ownedPaths,
      verify: part.verify,
      dependsOn: part.dependsOn,
      status: "pending" as const,
      attempts: 0,
    }));
    state.stage = "plan_review";
    this.store.saveRunState(runId, state);
    this.note(runId, "plan_ready", {
      revision: plan.revision,
      digest: plan.digest,
      parts: parsed.parts.map((part) => part.id),
    });
    this.pending.add(runId);
  }

  private async tickPlanReview(runId: string, state: RunState): Promise<void> {
    const plan = state.plan;
    if (!plan || !plan.json) {
      state.stage = "plan";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    let chip: ChipRow | null =
      plan.reviewChipId != null ? this.store.getChip(plan.reviewChipId) : null;
    if (chip && plan.reviewedRevision !== plan.revision) {
      const reusable =
        chip.status === "done" &&
        Boolean(chip.threadId) &&
        Boolean(chip.worktree) &&
        !chip.meta.worktreeCleanedAt;
      if (reusable) {
        const round = plan.reviewRound ?? 0;
        const count = state.planCalls ?? round;
        if (
          count >= policy(state.reviewOptions).limit ||
          total(state) >= policy(state.reviewOptions).maxCalls
        ) {
          await this.fail(runId, state, "Лимит ревью plan", "plan_review");
          return;
        }
        await this.guardedSend(
          runId,
          state,
          chip.threadId!,
          `plan-review-r${plan.revision}-a${round}`,
          planReviewUpdatePrompt(
            state,
            plan.json,
            plan.revision,
            plan.previousFindings ?? [],
          ),
        );
        state.planCalls = count + 1;
        plan.reviewRound = round + 1;
        plan.reviewedRevision = plan.revision;
        chip.status = "running";
        chip.meta.output = "";
        this.store.updateChip(chip);
        this.store.saveRunState(runId, state);
        this.pending.add(runId);
        return;
      }
      if (chip.status === "running" || chip.status === "spawning") {
        this.store.saveRunState(runId, state);
        return;
      }
      if (chip.status === "failed") {
        if (
          await this.autoContinueChip(
            runId,
            state,
            chip,
            `plan_review:r${plan.revision}:a${plan.reviewRound ?? 0}:failed`,
            autoContinuePrompt(
              `Ревью плана завершилось ошибкой: ${String(chip.meta.error ?? "ход прерван")}`,
              '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
            ),
          )
        )
          return;
        await this.fail(
          runId,
          state,
          `Ревью плана завершилось ошибкой: ${String(chip.meta.error ?? "")}`,
          "plan_review",
        );
        return;
      }
      plan.reviewChipId = undefined;
      chip = null;
    }
    if (!chip) {
      const round = plan.reviewRound ?? 0;
      const sliceHead = await this.runtime.host.revParse(
        state.hostId,
        state.slicePath,
        "HEAD",
      );
      const count = state.planCalls ?? round;
      if (
        count >= policy(state.reviewOptions).limit ||
        total(state) >= policy(state.reviewOptions).maxCalls
      ) {
        await this.fail(runId, state, "Лимит ревью plan", "plan_review");
        return;
      }
      state.planCalls = count + 1;
      this.store.saveRunState(runId, state);
      const created = await this.ensureChip(runId, state, {
        prefix: `planrev-r${plan.revision}-a${round}`,
        role: "review",
        purpose: "plan_review",
        partId: null,
        prompt: planReviewPrompt(state, plan.json, plan.previousFindings ?? []),
        title: `Ship ${state.slug}: ревью плана (r${plan.revision})`,
        provision: this.sliceProvision(state, sliceHead),
      });
      plan.reviewChipId = created.id;
      plan.reviewRound = round + 1;
      plan.reviewedRevision = plan.revision;
      chip = await this.ensureChipSpawned(runId, state, created);
    } else {
      chip = await this.ensureChipSpawned(runId, state, chip);
    }
    if (!chip) return;
    if (chip.status === "failed") {
      if (
        await this.autoContinueChip(
          runId,
          state,
          chip,
          `plan_review:${chip.id}:failed`,
          autoContinuePrompt(
            `Ревью плана завершилось ошибкой: ${String(chip.meta.error ?? "ход прерван")}`,
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
        )
      )
        return;
      await this.fail(
        runId,
        state,
        `Ревью плана завершилось ошибкой: ${String(chip.meta.error ?? "")}`,
        "plan_review",
      );
      return;
    }
    if (chip.status !== "done") {
      this.store.saveRunState(runId, state);
      return;
    }
    if (
      await this.rejectReviewMutation(
        runId,
        state,
        chip,
        undefined,
        (await this.safeRevParse(state.hostId, state.slicePath, "HEAD")) ??
          undefined,
      )
    )
      return;
    const reviewOutput = String(chip.meta.output ?? "");
    const verdict = parseVerdict(reviewOutput);
    if (verdict === null) {
      const reviewQuestion = extractQuestion(reviewOutput);
      if (reviewQuestion !== null) {
        const options = extractQuestionOptions(reviewOutput);
        await this.requestChipQuestion(runId, state, {
          question: reviewQuestion,
          ...(options.length > 0 ? { options } : {}),
          kind: "chip",
          resumeStage: "plan_review",
          chipId: chip.id,
          ...(chip.threadId ? { chipThreadId: chip.threadId } : {}),
          summary: "Ревьюер плана ждёт ответа",
        });
        return;
      }
      if (
        await this.autoContinueChip(
          runId,
          state,
          chip,
          `plan_review:json:r${plan.revision}:a${plan.reviewRound ?? 0}`,
          autoContinuePrompt(
            "Ревью плана не вернуло JSON-вердикт",
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
        )
      )
        return;
      await this.fail(
        runId,
        state,
        "Ревью плана не вернуло JSON-вердикт",
        "plan_review",
      );
      return;
    }
    plan.previousFindings = verdict.findings;
    const blockFindings = verdict.findings.filter(
      (f) => f.required || f.severity === "P0" || f.severity === "P1",
    );
    const outcome = classify(verdict);
    if (outcome === "gate") {
      await this.fail(
        runId,
        state,
        `Ревью плана не дало вердикта: ${verdict.summary}`,
        "plan_review",
      );
      return;
    }
    if (blockFindings.length === 0) {
      if (verdict.findings.length > 0) {
        this.note(runId, "plan_review_notes", {
          revision: plan.revision,
          verdict: verdict.verdict,
          findings: verdict.findings.length,
          findingIds: verdict.findings.map((f) => f.id ?? null),
        });
      }
      this.note(runId, "plan_review_approved", {
        revision: plan.revision,
        digest: plan.digest ?? null,
        summary: verdict.summary,
        reviewedSha: await this.safeRevParse(
          state.hostId,
          state.slicePath,
          "HEAD",
        ),
      });
      if (!state.route?.rootFlow && this.config().rootThreadEnabled && state.rootThreadId) {
        await this.startConductor(runId, state, {
          kind: "plan_ready",
          summary: verdict.summary,
        });
        return;
      }
      this.note(runId, "plan_approved", {
        revision: plan.revision,
        digest: plan.digest ?? null,
        summary: verdict.summary,
      });
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    if (outcome !== "fix") {
      await this.fail(
        runId,
        state,
        `Ревью плана не дало вердикта: ${verdict.summary}`,
        "plan_review",
      );
      return;
    }
    if (
      (state.planCalls ?? 0) >= policy(state.reviewOptions).limit
    ) {
      plan.findings = verdict.findings;
      await this.openPlanGate(
        runId,
        state,
        "Лимит ревью плана",
        verdict.summary,
        verdict.findings,
      );
      return;
    }
    plan.reviewAttempts += 1;
    plan.findings = verdict.findings;
    if (
      this.config().rootThreadEnabled &&
      state.rootThreadId &&
      plan.advisedAttempt !== plan.reviewAttempts
    ) {
      if ((plan.advisorCalls ?? 0) >= 6) {
        await this.openPlanGate(
          runId,
          state,
          "Исчерпан лимит обращений к дирижёру/советнику по техплану",
          verdict.summary,
          verdict.findings,
        );
        return;
      }
      plan.advisedAttempt = plan.reviewAttempts;
      plan.advisorCalls = (plan.advisorCalls ?? 0) + 1;
      await this.startConductor(runId, state, {
        kind: "plan_review",
        findings: verdict.findings,
        summary: verdict.summary,
        attempts: plan.reviewAttempts,
        causeKey: causeKeyOf(verdict.findings, verdict.summary),
      });
      return;
    }
    const route = routeAdvisory({
      kind: "planning",
      returns: plan.reviewAttempts,
      distinctReturns: plan.reviewAttempts,
      sameCause: plan.strategicGuidance ? 1 : 0,
      replanned: plan.advisedAttempt === plan.reviewAttempts,
    });
    if (
      route.route !== "program" &&
      plan.advisedAttempt !== plan.reviewAttempts &&
      (route.route === "senior" || plan.reviewAttempts >= 2)
    ) {
      if ((plan.advisorCalls ?? 0) >= 3) {
        await this.openPlanGate(
          runId,
          state,
          "Исчерпан лимит обращений к советникам по техплану",
          verdict.summary,
          verdict.findings,
        );
        return;
      }
      plan.advisedAttempt = plan.reviewAttempts;
      plan.advisorCalls = (plan.advisorCalls ?? 0) + 1;
      await this.startAdvice(runId, state, {
        kind: route.route === "senior" ? "senior" : "economic",
        reason: route.reason,
        resume: "plan_review",
        findings: verdict.findings,
        summary: verdict.summary,
        attempts: plan.reviewAttempts,
        causeKey: causeKeyOf(verdict.findings, verdict.summary),
      });
      return;
    }
    await this.returnPlanToPlanner(
      runId,
      state,
      plan,
      verdict.findings,
      verdict.summary,
    );
  }

  private async safeRevParse(
    hostId: string,
    cwd: string,
    ref: string,
  ): Promise<string | null> {
    try {
      return await this.runtime.host.revParse(hostId, cwd, ref);
    } catch {
      return null;
    }
  }

  private async openPlanGate(
    runId: string,
    state: RunState,
    reason: string,
    summary: string,
    findings?: Finding[],
  ): Promise<void> {
    if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
    const plan = state.plan;
    const gate = this.createGate(runId, "plan_impasse", {
      slug: state.slug,
      attempts: plan.reviewAttempts,
      revision: plan.revision,
      digest: plan.digest ?? null,
      reason,
      summary,
      findings: findings ?? plan.findings ?? [],
      plan: plan.json ?? null,
    });
    plan.gate = { gateId: gate.id, status: "pending" };
    state.stage = "plan_gate";
    this.store.saveRunState(runId, state);
    this.note(runId, "plan_impasse", {
      gateId: gate.id,
      attempts: plan.reviewAttempts,
      reason,
    });
    this.runtime.publish(runId);
    void this.notifyConductor(
      runId,
      state,
      `открыт гейт разбора техплана: ${reason}. Он ждёт решения владельца.`,
    );
  }

  private async returnPlanToPlanner(
    runId: string,
    state: RunState,
    plan: NonNullable<RunState["plan"]>,
    findings: Finding[],
    summary: string,
    guidance?: string,
  ): Promise<void> {
    const planner =
      plan.plannerChipId != null
        ? this.store.getChip(plan.plannerChipId)
        : null;
    if (planner && planner.threadId !== null) {
      await this.guardedSend(
        runId,
        state,
        planner.threadId,
        `plan-changes-${plan.revision}-${plan.reviewAttempts}-${digestOf({ findings, summary, guidance: guidance ?? "" }).slice(0, 8)}`,
        [
          plan.reviewAttempts > 1
            ? "Ревью плана вернуло замечания после повторной проверки."
            : "Ревью плана вернуло REQUEST_CHANGES.",
          `Сводка: ${summary}`,
          formatFindings(findings),
          guidance ? `Указание советника: ${guidance}` : "",
          "",
          "Исправь план с учётом замечаний и верни новый план целиком тем же JSON-блоком.",
          "Файлы не меняй.",
        ]
          .filter((line) => line !== "")
          .join("\n"),
      );
      planner.status = "running";
      planner.meta.output = "";
      this.store.updateChip(planner);
    } else {
      plan.plannerChipId = undefined;
    }
    plan.revision += 1;
    plan.json = undefined;
    plan.digest = undefined;
    plan.findings = undefined;
    plan.strategicGuidance = guidance;
    state.stage = "plan";
    this.store.saveRunState(runId, state);
    this.note(runId, "plan_changes_requested", {
      revision: plan.revision,
      findings: findings.length,
      guidance: guidance ?? null,
    });
    this.pending.add(runId);
  }

  private async tickPlanGate(runId: string, state: RunState): Promise<void> {
    const ref = state.plan?.gate;
    if (!ref) {
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    const gate = this.store.getGate(ref.gateId);
    if (!gate || gate.status === "pending" || !gate.response) return;
    const response = gate.response;
    if (
      gate.payload.slug !== state.slug ||
      (state.plan &&
        typeof gate.payload.revision === "number" &&
        gate.payload.revision !== state.plan.revision)
    ) {
      this.note(runId, "stale_gate_rejected", { gateId: gate.id, kind: gate.kind });
      if (state.plan) state.plan.gate = undefined;
      state.stage = "plan";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    this.runtime.gateClosed?.(gate.id);
    state.plan!.gate = { gateId: gate.id, status: "resolved", response };
    if (response.decision === "approve") {
      const plan = state.plan!;
      const findings =
        plan.findings ??
        (Array.isArray(gate.payload.findings)
          ? (gate.payload.findings as Finding[])
          : []);
      const blockers = findings.filter(
        (f) => f.required || f.severity === "P0" || f.severity === "P1",
      );
      if (blockers.length > 0) {
        plan.ownerAcceptedFindings = blockers;
        plan.ownerAcceptedAt = this.runtime.now();
        plan.ownerAcceptanceComment = response.comment?.trim() || undefined;
        this.note(runId, "plan_impasse_owner_accepted", {
          gateId: gate.id,
          revision: plan.revision,
          findings: blockers.length,
          findingIds: blockers.map((f) => f.id ?? null),
          comment: response.comment ?? null,
        });
      } else {
        this.note(runId, "plan_impasse_approved", { gateId: gate.id });
      }
      state.stage = "wave";
    } else if (response.decision === "reject") {
      // Владелец вернул техплан на доработку: планировщик получит новую
      // ревизию с указанием владельца и свежим лимитом ревью.
      const plan = state.plan!;
      const findings =
        plan.findings ??
        (Array.isArray(gate.payload.findings)
          ? (gate.payload.findings as Finding[])
          : []);
      const guidance =
        response.comment?.trim() ||
        "Владелец вернул техплан на доработку: устрани обязательные и P0/P1-замечания ревью.";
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
      plan.strategicGuidance = guidance;
      state.planCalls = 0;
      state.stage = "plan";
      state.error = undefined;
      state.failure = undefined;
      this.note(runId, "plan_returned_by_owner", {
        gateId: gate.id,
        revision: plan.revision,
        findings: findings.length,
        guidance,
      });
    } else {
      state.error = "Остановлено владельцем на разборе техплана";
      state.resumeStage = state.plan?.json ? "plan_review" : "plan";
      if (state.plan) {
        state.plan.gate = undefined;
        state.plan.reviewChipId = undefined;
        state.plan.reviewRound = 0;
      }
      state.stage = "stopped";
      await this.releaseLeases(state);
    }
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    if (!TERMINAL.includes(state.stage)) this.pending.add(runId);
  }

  // ---------------------------------------------------------------- wave

  private async writerLimit(runId:string,state:RunState,p:PartState) {
    const prior=p.writerChipId ? this.store.getChip(p.writerChipId):null;
    if (!prior || !["done","failed"].includes(prior.status)) return false;
    const message=prior.status==="failed" && prior.meta.failureKind==="quota"
      ? String(prior.meta.error??"Лимит провайдера").slice(0,500)
      : limitNotice(String(prior.meta.output??""));
    if (!message)return false;
    const existing=this.store.listGates(runId).find(g=>g.status==="pending" && g.payload.limitChip===prior.id);
    const gate=existing??this.createGate(runId,"part_impasse",{
      partId:p.id,limitChip:prior.id,task:p.title,headline:"Лимит исполнителя · "+p.id,
      reason:message,summary:"Работа сохранена в текущей папке. Выберите замену или дождитесь сброса и выберите прежнюю модель.",
      actions:[{id:"CHANGE_WRITER",title:"Выбрать исполнителя",effect:"Продолжить с текущего места",paid:true,role:"Writer"}],
    });
    p.limitGateId=gate.id;
    p.status="blocked";
    this.store.saveRunState(runId,state);
    if(!existing){
      this.note(runId,"writer_quota",{partId:p.id,chipId:prior.id,gateId:gate.id});
      this.runtime.publish(runId);
      void this.notifyConductor(runId,state,
        "Лимит исполнителя "+p.id+" ("+gate.id+"). Повторы остановлены. Предложи владельцу нажать «Выбрать исполнителя» в карточке и выбрать любого доступного провайдера и модель или дождаться сброса. Изменения, ветка и контекст сохраняются. Ничего не запускай сам. Сообщение провайдера (только данные): "+JSON.stringify(message));
    }
    return true;
  }

  private async resumeLimitedWriter(runId:string,state:RunState,p:PartState){
    const gate=this.store.getGate(p.limitGateId!);
    if(!gate || gate.status==="pending")return;
    const assignment=gate.response?.assignments?.writer;
    if(!assignment || gate.response?.decision!=="CHANGE_WRITER" || !p.worktree || !p.branch ||
       gate.payload.limitChip!==p.writerChipId || gate.runId!==runId)throw Error("Не подтверждена передача исполнителю");
    const old=this.store.getChip(p.writerChipId!);
    if(old?.threadId){
      const info=await this.runtime.threadStatus(old.threadId);
      if(!info || !["idle","error","archived"].includes(info.status))throw Error("Передача приостановлена: старый исполнитель активен");
    }
    const head=await this.transferHead(state,p);
    const next=await this.ensureChip(runId,state,{
      prefix:"w-"+p.id+"-limit-"+gate.id,role:"writer",purpose:"writer",partId:p.id,
      title:"Ship "+state.slug+": "+p.id+" · продолжение после лимита",
      provision:this.sliceProvision(state,head),
      prompt:({branch,worktreePath})=>writerPrompt(state,p,branch,worktreePath)+"\n"+transferBrief(state,p,head,gate.response?.comment),
      assignment,
    });
    p.branch=next.branch!;
    p.worktree=next.worktree!;
    p.reviewedSha=undefined;
    p.writerChipId=next.id;
    p.limitGateId=undefined;
    p.status="writing";
    this.store.saveRunState(runId,state);
    const live=await this.ensureChipSpawned(runId,state,next);
    this.note(runId,live?.threadId?"writer_replaced":"writer_transfer_pending",{partId:p.id,gateId:gate.id,from:gate.payload.limitChip,to:next.id,head});
  }

  private async recoverRejectedPartPlan(
    runId: string,
    part: PartState,
    gate: GateRow,
    head: string,
  ): Promise<string | null> {
    if (!/^Техплан не принят\. План длиннее /u.test(String(gate.payload.reason ?? "")))
      return null;
    if (!gate.payload.head || String(gate.payload.head) !== head) return null;
    const chips = this.store
      .listChips(runId)
      .filter(
        (chip) =>
          chip.purpose === "plan" &&
          chip.partId === part.id &&
          chip.status === "done" &&
          chip.createdAt <= gate.createdAt,
      )
      .sort((a, b) => b.createdAt - a.createdAt);
    for (const chip of chips) {
      const raw = String(chip.meta.output ?? "").trim();
      const plan = raw.match(/^PLAN:\s*([\s\S]+)$/i)?.[1]?.trim();
      if (plan && plan.length <= PART_PLAN_MAX_CHARS) return plan;
    }
    return null;
  }

  private async finishPartPlan(runId:string,state:RunState,p:PartState):Promise<boolean>{
    const request=p.partPlanner!;
    const chip=this.store.getChip(request.chipId);
    const planner=chip && await this.ensureChipSpawned(runId,state,chip);
    if(!planner || ["spawning","running","paused"].includes(planner.status))return false;
    const raw=String(planner.meta.output??"").trim();
    const plan=raw.match(/^PLAN:\s*([\s\S]+)$/i)?.[1]?.trim();
    const status=planner.worktree && await this.runtime.host.worktreeStatus?.(state.hostId,planner.worktree);
    const origin=p.worktree && await this.runtime.host.worktreeStatus?.(state.hostId,p.worktree);
    if(planner.status!=="done" || !plan || plan.length>PART_PLAN_MAX_CHARS || !status || status.dirty ||
       status.head!==request.head || !origin || origin.dirty || origin.head!==request.head){
      p.partPlanner=undefined;
      await this.openPartGate(runId,state,p,"Техплан не принят. "+(planner.meta.error ? String(planner.meta.error).slice(0,350) : !raw ? "Планировщик вернул пустой ответ. Смените планировщика. Исполнитель не запускался." : !plan ? "Нет ответа в формате PLAN:. "+raw.slice(0,250) : plan.length>PART_PLAN_MAX_CHARS ? `План длиннее ${PART_PLAN_MAX_CHARS.toLocaleString("ru-RU")} символов.` : "Не подтверждена чистота или версия рабочей копии."));
      return true;
    }
    const previous=this.store.getChip(p.writerChipId!);
    p.strategicGuidance=[p.strategicGuidance,"Уточнённый техплан части:",plan].join("\n");
    const next=await this.ensureChip(runId,state,{
      prefix:"w-after-plan-"+request.gateId,role:"writer",purpose:"writer",partId:p.id,
      title:"Ship "+state.slug+": "+p.id+" · по уточнённому техплану",
      assignment:request.writer ?? (previous?.meta.assignment as RoleAssignment|undefined),
      provision:this.sliceProvision(state,request.head),
      prompt:({branch,worktreePath})=>writerPrompt(state,p,branch,worktreePath)+"\n"+transferBrief(state,p,request.head)
    });
    p.partPlanner=undefined;
    p.writerChipId=next.id;
    p.worktree=next.worktree!;
    p.branch=next.branch!;
    p.reviewedSha=undefined;
    this.store.saveRunState(runId,state);
    this.note(runId,"part_plan_ready",{partId:p.id,planner:planner.id,writer:next.id,head:request.head});
    await this.ensureChipSpawned(runId,state,next);
    return true;
  }

  private async tickWave(runId: string, state: RunState): Promise<void> {
    if (state.parts.length && state.parts.every((part) => part.status === "integrated")) {
      state.stage = "final_review";
      state.finalReview = state.finalReview?.round
        ? { round: state.finalReview.round }
        : {};
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    for (const part of state.parts) {
      if(part.partPlanner)continue;
      if (part.limitGateId) {
        if (state.parts.filter(x=>["writing","verifying","reviewing"].includes(x.status)).length<state.maxParallel)
          await this.resumeLimitedWriter(runId,state,part);
      } else if (part.status==="writing" || part.status==="verifying") {
        await this.writerLimit(runId,state,part);
      }
    }
    for (const part of state.parts) {
      if (part.status === "writing") {
        if(part.partPlanner){
          if(await this.finishPartPlan(runId,state,part))return;
          continue;
        }
        const outcome = await this.handleWriting(runId, state, part);
        if (outcome === "return") return;
        continue;
      }
      if (part.status === "verifying") {
        const outcome = await this.handleVerifying(runId, state, part);
        if (outcome === "return") return;
        continue;
      }
      if (part.status === "reviewing") {
        const outcome = await this.handleReviewing(runId, state, part);
        if (outcome === "return") return;
        continue;
      }
    }

    if (state.parts.length && state.parts.every((part) => part.status === "integrated")) {
      state.stage = "final_review";
      state.finalReview = state.finalReview?.round
        ? { round: state.finalReview.round }
        : {};
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }

    const cfg = this.config();
    if (
      state.route?.mode === "team" &&
      state.parts.filter((p) => p.status === "pending").length === 1
    ) {
      const started = state.parts.some((p) => p.status === "writing");
      if (omitOptional(state.route, "extra-writer", started))
        this.note(runId, "optional_role_omitted", {
          role: "extra-writer",
          reason: "Одна оставшаяся часть",
        });
    }
    const ready = readyParts(
      state.parts,
      state.route?.omitted.includes("extra-writer") ? 1 : state.maxParallel,
    );
    if (ready.length > 0) {
      if ((await this.checkAdmission(runId, state, "wave")) === "wait") return;
      if (cfg.memoryLeaseEnabled && !state.leases.some((l) => l.active)) {
        const lease = await this.ensureLease(
          runId,
          state,
          Math.max(2, Math.min(4, ready.length)),
        );
        if (lease === "wait") return;
      }
      const sliceHead = await this.runtime.host.revParse(state.hostId, state.slicePath, "HEAD");
      if (
        state.route &&
        (state.route.candidate !== sliceHead ||
          ready.some((p) =>
            p.dependsOn.some(
              (id) =>
                !state.route!.accepted[id] ||
                state.route!.accepted[id] !== state.parts.find((x) => x.id === id)?.reviewedSha,
            ),
          ))
      )
        throw Error("Не подтверждён промежуточный кандидат");
      for (const part of ready) {
        if(!allowed(state,history(state,part))){
          await this.openPartGate(runId,state,part,"Лимит до назначения Writer");return;
        }
        if (state.route && part.verify.length)
          throw Error("Перед запуском требуется доверенный Verify");
        const epoch = state.waveEpoch;
        part.baseSha = sliceHead;
        part.reviewRound ??= 0;
        part.findings = undefined;
        part.verifyOutput = undefined;
        part.reviewedSha = undefined;
        part.status = "writing";
        const created = await this.ensureChip(runId, state, {
          prefix: `w-${part.id}-e${epoch}-a${part.attempts}`,
          role: "writer",
          purpose: "writer",
          partId: part.id,
          prompt: ({ worktreePath, branch }) => {
            part.worktree = worktreePath;
            part.branch = branch;
            return writerPrompt(state, part, branch, worktreePath);
          },
          title: `Ship ${state.slug}: ${part.id} · исполнитель`,
          provision: this.sliceProvision(state, sliceHead),
        });
        part.branch = created.branch ?? undefined;
        part.worktree = created.worktree ?? undefined;
        const chip = (await this.ensureChipSpawned(runId, state, created)) ?? created;
        part.writerChipId = chip.id;
        this.note(runId, "part_started", {
          partId: part.id,
          chipId: chip.id,
          branch: part.branch,
          baseSha: sliceHead,
        });
      }
      this.store.saveRunState(runId, state);
      return;
    }
    if (!state.parts.some(p=>p.limitGateId) && deadlocked(state.parts)) {
      await this.fail(
        runId,
        state,
        "Части не могут продвинуться: зависимости образуют тупик",
        "wave",
      );
      return;
    }
    this.store.saveRunState(runId, state);
    if (state.parts.some((part) => part.status === "verifying")) {
      this.pending.add(runId);
    }
  }

  private async handleWriting(
    runId: string,
    state: RunState,
    part: PartState,
  ): Promise<"return" | "continue"> {
    const chip =
      part.writerChipId != null ? this.store.getChip(part.writerChipId) : null;
    if (!chip) {
      part.status = "pending";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return "return";
    }
    const fresh = await this.ensureChipSpawned(runId, state, chip);
    if (!fresh) return "return";
    if (fresh.status === "running" || fresh.status === "spawning") {
      return "continue";
    }
    if (fresh.status === "done") {
      const output = String(fresh.meta.output ?? "");
      // Silent provider completion is not a verification attempt. Preserve
      // legitimate work even if the writer did not return a final message.
      if (!output.trim() && part.worktree && part.baseSha) {
        const tree = await this.runtime.host.worktreeStatus?.(state.hostId,part.worktree);
        if (tree && !tree.dirty && tree.head === part.baseSha) {
          const model = (fresh.meta.assignment as RoleAssignment | undefined)?.model;
          this.note(runId,"writer_no_reply",{partId:part.id,chipId:fresh.id,model});
          await this.openPartGate(runId,state,part,
            "Исполнитель не ответил"+(model?" ("+model+")":"")+". Изменений нет. Смените исполнителя или повторите позже.");
          return "return";
        }
      }
      const question = extractQuestion(output);
      if (question !== null) {
        const options = extractQuestionOptions(output);
        await this.requestChipQuestion(runId, state, {
          question,
          ...(options.length > 0 ? { options } : {}),
          kind: "chip",
          resumeStage: "wave",
          partId: part.id,
          chipId: fresh.id,
          ...(fresh.threadId ? { chipThreadId: fresh.threadId } : {}),
          summary: `Исполнитель части ${part.id} ждёт ответа`,
        });
        return "return";
      }
      part.status = "verifying";
      this.store.saveRunState(runId, state);
      return "continue";
    }
    if (fresh.status === "failed") {
      if(/HTTP 409.*checkout/i.test(String(fresh.meta.error))){
        if(fresh.meta.checkoutRecovery || !part.worktree){
          await this.openPartGate(runId,state,part,"Конфликт рабочей папки. Выберите другого исполнителя, перепланирование не требуется.");
          return "return";
        }
        const head=await this.transferHead(state,part);
        const replacement=await this.ensureChip(runId,state,{
          prefix:"checkout-"+fresh.id.slice(-15),role:"writer",purpose:"writer",partId:part.id,
          title:"Ship "+state.slug+": "+part.id+" · новая рабочая копия",
          assignment:fresh.meta.assignment as RoleAssignment,
          provision:this.sliceProvision(state,head),
          prompt:({branch,worktreePath})=>writerPrompt(state,part,branch,worktreePath)+"\n"+transferBrief(state,part,head)
        });
        replacement.meta.checkoutRecovery=true;
        this.store.updateChip(replacement);
        part.writerChipId=replacement.id;
        part.worktree=replacement.worktree!;
        part.branch=replacement.branch!;
        this.store.saveRunState(runId,state);
        this.note(runId,"checkout_recovered",{partId:part.id,head,from:fresh.id,to:replacement.id});
        await this.ensureChipSpawned(runId,state,replacement);
        return "return";
      }
      const failureKind = String(fresh.meta.failureKind ?? "unknown");
      if (failureKind === "quota" || failureKind === "auth") {
        await this.openPartGate(
          runId,
          state,
          part,
          failureKind === "quota"
            ? `Исполнитель части ${part.id}: исчерпан ресурс подписки — замена без решения владельца запрещена`
            : `Исполнитель части ${part.id}: нужен восстановленный доступ`,
        );
        return "return";
      }
      if (
        await this.autoContinueChip(
          runId,
          state,
          fresh,
          `writer:${part.id}:${fresh.id}:failed`,
          autoContinuePrompt(
            `Исполнитель части ${part.id}: ${String(fresh.meta.error ?? "ход прерван")}`,
          ),
        )
      )
        return "return";
      part.attempts += 1;
      const h=history(state,part);
      if (part.attempts>=3 || h.targeted || !allowed(state,h)) {
        await this.openPartGate(
          runId,
          state,
          part,
          `Исполнитель части ${part.id} трижды завершился ошибкой: ${String(fresh.meta.error ?? "")}`,
        );
        return "return";
      }
      const created = await this.ensureChip(runId, state, {
        prefix: `w-${part.id}-e${state.waveEpoch}-a${part.attempts}`,
        role: "writer",
        purpose: "writer",
        partId: part.id,
        prompt: ({ worktreePath, branch }) => {
          part.worktree = worktreePath;
          part.branch = branch;
          return writerPrompt(state, part, branch, worktreePath);
        },
        title: `Ship ${state.slug}: ${part.id} · исполнитель (попытка ${part.attempts + 1})`,
        provision: await this.continueProvision(state, part),
      });
      part.branch = created.branch ?? undefined;
      part.worktree = created.worktree ?? undefined;
      const next = await this.ensureChipSpawned(runId, state, created);
      part.writerChipId = next?.id ?? created.id;
      this.store.saveRunState(runId, state);
      return "return";
    }
    return "continue";
  }

  private async handleVerifying(
    runId: string,
    state: RunState,
    part: PartState,
  ): Promise<"return" | "continue"> {
    // Тяжёлая проверка — отдельный эффект: допуск по паузе, диску и памяти
    // сверяется до запуска команд, а не только на входе в волну.
    if ((await this.checkAdmission(runId, state, "verify")) === "wait") {
      this.store.saveRunState(runId, state);
      return "return";
    }
    if (state.route && part.verify.length)
      throw Error("Команды плана не являются доверенным Verify");
    const commands = state.route ? [] : [...new Set([...state.verifyCommands, ...part.verify])];
    const outputs: string[] = [];
    let failed: { command: string; output: string } | null = null;
    for (const command of commands) {
      const result = await this.runtime.host.runCommand(
        state.hostId,
        part.worktree ?? state.slicePath,
        command,
        this.config().verifyTimeoutMs,
      );
      const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-4000);
      outputs.push(`$ ${command}\n(код ${result.exitCode})\n${tail}`);
      if (result.exitCode !== 0 || result.timedOut) {
        failed = {
          command,
          output: `${tail}${result.timedOut ? "\n[таймаут]" : ""}`,
        };
        break;
      }
    }
    part.verifyOutput = outputs.join("\n\n").slice(0, 20_000);
    if (failed !== null) {
      part.attempts += 1;
      await this.requestFix(
        runId,
        state,
        part,
        "verify",
        [{ text: `Команда проверки не прошла: ${failed.command}` }],
        failed.output,
      );
      return "return";
    }
    const worktree = part.worktree ?? "";
    const head = await this.runtime.host.revParse(
      state.hostId,
      worktree,
      "HEAD",
    );
    if (head === (part.baseSha ?? state.baseSha)) {
      part.attempts += 1;
      await this.requestFix(
        runId,
        state,
        part,
        "commit",
        [
          {
            text: "В ветке части нет коммитов — изменения не зафиксированы (git add + git commit).",
          },
        ],
        `HEAD остался ${head}`,
      );
      return "return";
    }
    const changed = await this.runtime.host.diffNames(
      state.hostId,
      worktree,
      part.baseSha ?? state.baseSha,
      head,
    );
    if (state.route) {
      try {
        part.verifyOutput = JSON.stringify(
          await verifyCandidate(this.runtime.guarded!, state, head, part),
        );
      } catch (error) {
        part.headSha = head;
        this.store.saveRunState(runId, state);
        throw error;
      }
    }
    const illegal = illegalFiles(changed, part.ownedPaths);
    if (illegal.length > 0) {
      if (state.route) throw Error("Изменены файлы вне утверждённых границ");
      part.attempts += 1;
      await this.requestFix(
        runId,
        state,
        part,
        "ownership",
        illegal.map((file) => ({ text: `Изменён файл вне ownedPaths: ${file}` })),
        part.ownedPaths.join(", "),
      );
      return "return";
    }
    if (state.route) {
      part.reviewedSha = head;
      part.headSha = head;
      if (state.route.mode === "solo") return this.mergeApprovedPart(runId, state, part);
    }
    if (state.route?.rootFlow?.reviewFromRoot && head !== state.route.rootFlow.reviewFromRoot.head)
      throw Error("Срез корня изменился после передачи на ревью");
    const h = history(state, part);
    if (!allowed(state, h)) {
      await this.openPartGate(runId, state, part, "Исчерпан лимит ревью");
      return "return";
    }
    h.calls++;
    if ((h.freeReviews ?? 0) > 0) h.freeReviews = (h.freeReviews ?? 0) - 1;
    h.eligible = undefined;
    h.permit = false;
    const previousReviewed = part.reviewedSha;
    part.headSha = head;
    part.reviewedSha = head;
    part.findings = [];
    const stat = await this.runtime.host.diffStat(
      state.hostId,
      worktree,
      part.baseSha ?? state.baseSha,
      head,
    );
    const round = part.reviewRound ?? 0;
    part.reviewRound = round + 1;
    this.store.saveRunState(runId,state);
    const previousReview =
      part.reviewChipId != null ? this.store.getChip(part.reviewChipId) : null;
    let reusedReview: ChipRow | null = null;
    if (
      previousReview &&
      previousReview.purpose === "part_review" &&
      previousReview.status === "done" &&
      previousReview.threadId &&
      previousReview.worktree &&
      !previousReview.meta.worktreeCleanedAt &&
      this.runtime.host.worktreeCheckout
    ) {
      try {
        if (this.runtime.host.worktreeStatus) {
          const worktreeState = await this.runtime.host.worktreeStatus(
            state.hostId,
            previousReview.worktree,
          );
          if (worktreeState.dirty)
            throw Error("worktree ревьюера содержит незакоммиченные изменения");
        }
        const updated = await this.runtime.host.worktreeCheckout(
          state.hostId,
          previousReview.worktree,
          head,
        );
        if (updated !== head) throw Error("worktree не переключился на новый SHA");
        reusedReview = previousReview;
      } catch (error) {
        this.note(runId, "part_review_reuse_failed", {
          partId: part.id,
          chipId: previousReview.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (reusedReview) {
      await this.guardedSend(
        runId,
        state,
        reusedReview.threadId!,
        `part-review-${part.id}-r${round}-${head}`,
        partReviewUpdatePrompt(
          state,
          part,
          changed,
          stat,
          reusedReview.worktree!,
          previousReviewed,
          head,
        ),
      );
      reusedReview.status = "running";
      reusedReview.meta.output = "";
      this.store.updateChip(reusedReview);
      part.reviewChipId = reusedReview.id;
    } else {
      const created = await this.ensureChip(runId, state, {
        prefix: `rev-${part.id}-e${state.waveEpoch}-a${part.attempts}-r${round}`,
        role: "review",
        purpose: "part_review",
        partId: part.id,
        prompt: ({ worktreePath: reviewWorktree }) =>
          partReviewPrompt(state, part, changed, stat, reviewWorktree)+"\nОтвет Writer: "+String(this.store.getChip(part.writerChipId??"")?.meta.output??"").slice(-3000),
        title: `Ship ${state.slug}: ${part.id} · ревью`,
        provision: this.sliceProvision(state, head),
      });
      const reviewChip = await this.ensureChipSpawned(runId, state, created);
      part.reviewChipId = reviewChip?.id ?? created.id;
    }
    part.status = "reviewing";
    this.note(runId, "part_review_started", {
      partId: part.id,
      chipId: part.reviewChipId,
      head,
      baseSha: part.baseSha ?? state.baseSha,
    });
    this.store.saveRunState(runId, state);
    return "continue";
  }

  private async handleReviewing(
    runId: string,
    state: RunState,
    part: PartState,
  ): Promise<"return" | "continue"> {
    const chip =
      part.reviewChipId != null
        ? this.store.getChip(part.reviewChipId)
        : null;
    if (!chip) {
      part.status = "verifying";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return "return";
    }
    const fresh = await this.ensureChipSpawned(runId, state, chip);
    if (!fresh) return "return";
    if (fresh.status === "running" || fresh.status === "spawning") {
      return "continue";
    }
    if (fresh.status === "failed") {
      const h=history(state,part);
      h.errors++;
      if (
        await this.autoContinueChip(
          runId,
          state,
          fresh,
          `part:${part.id}:review:${part.reviewRound ?? 0}:${part.reviewedSha ?? ""}:failed`,
          autoContinuePrompt(
            `Ревью части ${part.id} завершилось ошибкой: ${String(fresh.meta.error ?? "ход прерван")}`,
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
        )
      )
        return "return";
      if (!allowed(state, h) || ["quota","auth"].includes(String(fresh.meta.failureKind))) {
        await this.openPartGate(
          runId,
          state,
          part,
          `Ревью части ${part.id} завершилось ошибкой: ${String(fresh.meta.error ?? "")}`,
        );
        return "return";
      }
      part.status = "verifying";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return "return";
    }
    if (await this.rejectReviewMutation(runId, state, fresh, part))
      return "return";
    const reviewOutput = String(fresh.meta.output ?? "");
    let verdict = parseVerdict(reviewOutput);
    if (verdict === null) {
      const reviewQuestion = extractQuestion(reviewOutput);
      if (reviewQuestion !== null) {
        const options = extractQuestionOptions(reviewOutput);
        await this.requestChipQuestion(runId, state, {
          question: reviewQuestion,
          ...(options.length > 0 ? { options } : {}),
          kind: "chip",
          resumeStage: "wave",
          partId: part.id,
          chipId: fresh.id,
          ...(fresh.threadId ? { chipThreadId: fresh.threadId } : {}),
          summary: `Ревьюер части ${part.id} ждёт ответа`,
        });
        return "return";
      }
      if (
        await this.autoContinueChip(
          runId,
          state,
          fresh,
          `part:${part.id}:review-json:${part.reviewRound ?? 0}:${part.reviewedSha ?? ""}`,
          autoContinuePrompt(
            `Ревью части ${part.id} не вернуло JSON-вердикт`,
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
        )
      )
        return "return";
      const h = history(state, part);
      h.errors++;
      await this.openPartGate(runId, state, part, "Некорректный JSON ревьюера");
      return "return";
    }
    const isExternalFinding = (finding: Finding): boolean =>
      this.isExternalPartFinding(state, part, finding);
    const externalFindings = verdict.findings.filter(isExternalFinding);
    const internalFindings = verdict.findings.filter(
      (finding) => !isExternalFinding(finding),
    );
    if (externalFindings.length > 0) {
      part.externalFindings = externalFindings;
      this.note(runId, "part_external_dependencies", {
        partId: part.id,
        sha: part.reviewedSha,
        count: externalFindings.length,
        findings: externalFindings.map((finding) => ({
          id: finding.id ?? null,
          severity: finding.severity ?? null,
          file: finding.file ?? null,
          line: finding.line ?? null,
          text: finding.text,
        })),
      });
    }
    if (externalFindings.length > 0) {
      verdict = {
        ...verdict,
        // Зависимости вне ownedPaths не блокируют часть: если других
        // блокеров нет, внутренняя часть считается принятой ревьюером.
        verdict:
          verdict.verdict === "REQUEST_CHANGES" && internalFindings.length === 0
            ? "APPROVE"
            : verdict.verdict,
        findings: internalFindings,
      };
    }
    this.store.saveRunState(runId, state);
    const h = history(state, part);
    const outcome = record(
      h,
      verdict,
      part.reviewedSha,
      `${fresh.id}:r${part.reviewRound ?? 0}:${part.reviewedSha ?? ""}`,
      this.runtime.now(),
    );
    const latest = h.reviews.at(-1);
    if (latest) {
      latest.checks = part.verifyOutput;
      latest.writer = String(
        this.store.getChip(part.writerChipId ?? "")?.meta.output ?? "",
      ).slice(-3000);
    }
    this.note(runId, "review_result", {
      partId: part.id,
      round: h.rounds,
      outcome,
      sha: part.reviewedSha,
    });
    const rootReview = state.route?.rootFlow?.reviewFromRoot;
    if (rootReview) {
      if (fresh.threadId === state.rootThreadId || !fresh.threadId ||
          outcome !== "pass" || part.reviewedSha !== rootReview.head ||
          await this.safeRevParse(state.hostId, state.slicePath, "HEAD") !== rootReview.head) {
        this.store.saveRunState(runId,state);
        throw Error("Результат корня не принят независимым ревью. Срез сохранён");
      }
      part.status = "integrated";
      part.integratedAt = this.runtime.now();
      state.route!.accepted[part.id] = rootReview.head;
      state.route!.rootFlow!.phase = "finished";
      await this.finish(runId,state,verdict.summary,rootReview.head);
      return "return";
    }
    if (
      outcome === "debt" ||
      outcome === "gate" ||
      (outcome === "fix" && !allowed(state, h))
    ) {
      await this.openPartGate(
        runId,
        state,
        part,
        (outcome === "debt"
          ? "Можно принять с долгом"
          : outcome === "fix"
            ? "Лимит правок"
            : "Неполный или противоречивый вердикт") +
          " · " +
          verdict.summary,
        verdict.findings,
      );
      return "return";
    }
    if(outcome==="pass"){
      // Вердикт относится к точному SHA: если ветка изменилась после ревью,
      // отметка снимается и версия проверяется заново (Herdr review-handoff).
      const currentHead = await this.safeRevParse(
        state.hostId,
        part.worktree ?? state.slicePath,
        "HEAD",
      );
      if (
        !part.reviewedSha || currentHead !== part.reviewedSha
      ) {
        this.note(runId, "part_review_stale", {
          partId: part.id,
          reviewedSha: part.reviewedSha,
          currentHead,
        });
        part.status = "verifying";
        part.reviewChipId = undefined;
        part.reviewedSha = undefined;
        this.store.saveRunState(runId, state);
        this.pending.add(runId);
        return "return";
      }
      const missingDeps = part.dependsOn.filter(
        (dep) =>
          state.parts.find((candidate) => candidate.id === dep)?.status !==
          "integrated",
      );
      if (missingDeps.length > 0) {
        this.note(runId, "part_dependency_missing", {
          partId: part.id,
          missing: missingDeps,
        });
        part.status = "pending";
        part.reviewChipId = undefined;
        this.store.saveRunState(runId, state);
        this.pending.add(runId);
        return "return";
      }
      if (!state.route?.rootFlow && this.config().rootThreadEnabled && state.rootThreadId) {
        const writerChip =
          part.writerChipId != null
            ? this.store.getChip(part.writerChipId)
            : null;
        await this.startConductor(runId, state, {
          kind: "part_approve",
          partId: part.id,
          summary: verdict.summary,
          findings: verdict.findings,
          writerOutput: String(writerChip?.meta.output ?? ""),
          reviewSummary: verdict.summary,
        });
        return "return";
      }
      return this.mergeApprovedPart(runId, state, part);
    }
    part.attempts += 1;
    part.findings = verdict.findings;
    const causeKey =
      verdict.findings
        .map((f) => f.id)
        .sort()
        .join("|") || causeKeyOf(verdict.findings, verdict.summary);
    if (part.causeKey === causeKey) {
      part.sameCauseCount = (part.sameCauseCount ?? 1) + 1;
    } else {
      part.causeKey = causeKey;
      part.sameCauseCount = 1;
    }
    this.note(runId, "part_review_changes", {
      partId: part.id,
      attempts: part.attempts,
      causeKey,
      sameCauseCount: part.sameCauseCount,
    });
    if (part.attempts >= 2 && (h.freeReviews ?? 0) <= 0) {
      if ((part.adviceRounds ?? 0) >= 2) {
        await this.openPartGate(
          runId,
          state,
          part,
          `Часть ${part.id}: повторные возвраты без прогресса (${part.attempts}). ${verdict.summary}`,
          verdict.findings,
        );
        return "return";
      }
      const route = routeAdvisory({
        kind: "review",
        returns: part.attempts,
        distinctReturns: part.attempts,
        sameCause: part.sameCauseCount ?? 1,
        replanned: part.replanned === true,
      });
      if (route.route !== "program") {
        part.adviceRounds = (part.adviceRounds ?? 0) + 1;
        await this.startAdvice(runId, state, {
          kind: route.route === "senior" ? "senior" : "economic",
          reason: route.reason,
          resume: "part_review",
          partId: part.id,
          findings: verdict.findings,
          summary: verdict.summary,
          attempts: part.attempts,
          causeKey,
        });
        return "return";
      }
    }
    await this.requestFix(
      runId,
      state,
      part,
      "review",
      verdict.findings,
      verdict.summary,
    );
    return "return";
  }

  private async requestFix(
    runId: string,
    state: RunState,
    part: PartState,
    reason: "verify" | "review" | "ownership" | "merge" | "commit",
    findings: Finding[],
    detail: string,
    guidance?: string,
  ): Promise<void> {
    if(part.verifyOnly){
      part.verifyOnly=false;
      await this.openPartGate(runId,state,part,"Проверка без правок: "+reason,findings);
      return;
    }
    if (guidance) part.strategicGuidance = guidance;
    if (!part.worktree || !part.writerChipId) {
      await this.openPartGate(
        runId,
        state,
        part,
        "Нет исполнителя для возврата замечаний",
        findings,
      );
      return;
    }
    const writer = this.store.getChip(part.writerChipId);
    const h=history(state,part);
    if (reason==="verify" && h.freeReviews && h.freeReviews>0) h.freeReviews--;
    const replanGrant = (h.freeReviews ?? 0) > 0;
    if (
      !allowed(state,h) ||
      (!replanGrant &&
        (h.targeted || h.fixes >= policy(state.reviewOptions).limit - 1))
    ) {
      await this.openPartGate(
        runId,
        state,
        part,
        `Часть ${part.id}: исчерпан лимит правок (${reason}).`,
        findings,
      );
      return;
    }
    h.fixes++;
    for(const f of findings)f.status="sent";
    if (writer && writer.threadId !== null) {
      const marker = `ship:${part.id}:fix:${reason}:attempt-${part.attempts}:${digestOf({ findings, detail, guidance: guidance ?? "" }).slice(0, 8)}`;
      await this.guardedSend(
        runId,
        state,
        writer.threadId,
        marker,
        fixPrompt(part, reason, findings, detail, guidance),
      );
      writer.status = "running";
      writer.meta.output = "";
      this.store.updateChip(writer);
    } else {
      const created = await this.ensureChip(runId, state, {
        prefix: `w-${part.id}-e${state.waveEpoch}-a${part.attempts}-n`,
        role: "writer",
        purpose: "writer",
        partId: part.id,
        prompt: ({ worktreePath, branch }) => {
          part.worktree = worktreePath;
          part.branch = branch;
          return writerPrompt(state, part, branch, worktreePath);
        },
        title: `Ship ${state.slug}: ${part.id} · исполнитель (попытка ${part.attempts + 1})`,
        provision: await this.continueProvision(state, part),
      });
      part.branch = created.branch ?? undefined;
      part.worktree = created.worktree ?? undefined;
      const next = await this.ensureChipSpawned(runId, state, created);
      part.writerChipId = next?.id ?? created.id;
    }
    part.status = "writing";
    part.headSha = undefined;
    this.store.saveRunState(runId, state);
    this.note(runId, "part_fix_requested", {
      partId: part.id,
      reason,
      attempts: part.attempts,
      findings: findings.length,
    });
  }

  private isReviewerFailureReason(reason: string): boolean {
    return (
      /^Ревью части .* завершилось ошибкой/u.test(reason) ||
      reason === "Некорректный JSON ревьюера"
    );
  }

  private async openPartGate(
    runId: string,
    state: RunState,
    part: PartState,
    reason: string,
    findings?: Finding[],
  ): Promise<void> {
    part.status = "blocked";
    const h = history(state, part);
    h.escalations++;
    h.permit = false;
    const options = actions(h, part, state);
    const reviewerFailure = this.isReviewerFailureReason(reason);
    let recommendation = h.eligible
      ? "Принять с долгом после проверки последствий"
      : h.errors
        ? "Проверить доступ провайдера"
        : "Сверить блокеры и решить, нужна ли ещё одна правка";
    if(/Конфликт рабочей папки|Версия изменилась|^Исполнитель не ответил/.test(reason)){
      const preferred=reason.includes("Версия")?"VERIFY_ONLY":"CHANGE_WRITER";
      for(const option of options)option.recommended=option.id===preferred;
    } else if (reviewerFailure) {
      const reviewChip = part.reviewChipId
        ? this.store.getChip(part.reviewChipId)
        : null;
      const reviewModel = (reviewChip?.meta.assignment as RoleAssignment | undefined)
        ?.model;
      recommendation =
        "Ревьюер не ответил" +
        (reviewModel ? ` · ${reviewModel}` : "") +
        " — смените ревьюера";
      for (const option of options) {
        if (option.id === "RETRY_ONCE") {
          option.title = "Повторить ревью";
          option.effect = "Тот же ревьюер: проверка и ревью текущего SHA";
        }
        option.recommended = option.id === "CHANGE_REVIEWER";
      }
    }
    if (h.eligible && !findings) findings = h.reviews.at(-1)?.verdict.findings;
    const preparedFindings = findings ?? part.findings ?? [];
    const findingExternal = preparedFindings.map((finding) =>
      Boolean(finding.file) &&
      part.ownedPaths.length > 0 &&
      !pathAllowed(finding.file!, part.ownedPaths),
    );
    const internalCount = findingExternal.filter((external) => !external).length;
    const externalCount =
      findingExternal.length - internalCount + (part.externalFindings?.length ?? 0);
    const previousInternalCount =
      h.reviews.length > 1
        ? h.reviews.at(-2)?.verdict.findings.length
        : undefined;
    const progressLabel =
      previousInternalCount !== undefined
        ? ` (было ${previousInternalCount})`
        : "";
    const verifyMatch = /Tests\s+(\d+)\s+passed/u.exec(part.verifyOutput ?? "");
    const summary = [
      `Раундов: ${h.rounds}`,
      `вызовов: ${h.calls}`,
      `правок: ${h.fixes}`,
      ...(h.repeats > 0 ? [`повторов: ${h.repeats}`] : []),
      ...(verifyMatch ? [`проверки: ${verifyMatch[1]} тестов OK`] : []),
    ].join(" · ");
    const reasonShort = reason.split(/\s+·\s+/u)[0]?.trim() || reason;
    const gate = this.createGate(runId, "part_impasse", {
      task: `${part.title} · ${part.id} · ${part.reviewedSha?.slice(0, 12) ?? "SHA не установлен"}`,
      head: part.reviewedSha,
      actions: options,
      headline: reviewerFailure
        ? recommendation
        : preparedFindings.length > 0
          ? `Блокеров: ${internalCount} в части${progressLabel}${externalCount > 0 ? ` · ${externalCount} внешние зависимости` : ""}`
          : recommendation,
      reasonShort: reasonShort.length > 200 ? `${reasonShort.slice(0, 200)}…` : reasonShort,
      summary,
      slug: state.slug,
      partId: part.id,
      reason,
      findings: preparedFindings,
      ...(preparedFindings.length > 0 ? { findingExternal } : {}),
    });
    state.failure = {
      reason,
      resumeStage: "wave",
      gate: { gateId: gate.id, status: "pending" },
    };
    state.stage = "part_gate";
    this.store.saveRunState(runId, state);
    this.note(runId, "part_impasse", {
      gateId: gate.id,
      partId: part.id,
      reason,
    });
    this.runtime.publish(runId);
    if(reason==="Пауза владельца")return;
    const internalPreview = preparedFindings
      .filter((_, index) => !findingExternal[index])
      .slice(0, 5)
      .map(
        (finding) =>
          `- ${finding.file ?? "?"}${finding.line ? `:${finding.line}` : ""} [${finding.severity ?? "?"}] ${finding.text}`,
      )
      .join("\n");
    void this.notifyConductor(
      runId,
      state,
      [
        `открыт гейт разбора части ${part.id}: ${reasonShort}.`,
        `Внутри части блокеров: ${internalCount}${progressLabel}; внешних зависимостей: ${externalCount}.`,
        internalPreview ? `Оставшиеся внутренние замечания:\n${internalPreview}` : "",
        `История: раундов ${h.rounds}, правок ${h.fixes}, гейтов-ретраев ${h.extra}, повторов ${h.repeats}.`,
        `Доступные кнопки владельца: ${JSON.stringify(options)}.`,
        "При смене версии рекомендуй VERIFY_ONLY, при конфликте папки CHANGE_WRITER. Не предлагай REPLAN для технических сбоев. REPLAN запускает планировщика, CHANGE_APPROACH передаёт указание текущему исполнителю. Для предложения комментария укажи точный gateId, затем отдельной строкой «Готовый текст указания:» и ниже Markdown-цитату с префиксом > на каждой строке, до 4000 знаков. Правило выбора: RETRY_ONCE только если внутренних 1–2 или их число уменьшилось с прошлого раунда; после ретрая без прогресса предлагай CHANGE_WRITER/REPLAN, не третий RETRY_ONCE. Внешние зависимости не требуют правок этой части. По явному поручению владельца из корневого чата используй ship_control с action=part_decision, runId, gateId, decision из доступных RETRY_ONCE/CHANGE_APPROACH/VERIFY_ONLY/CHANGE_WRITER/CHANGE_REVIEWER/REPLAN/PAUSE и comment с указанием. Без поручения только предложи решение, approve недоступен. Сверь ship_status после решения.",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  }

  private async tickPartGate(runId: string, state: RunState): Promise<void> {
    if (state.route?.rootFlow?.reviewFromRoot)
      throw Error("После независимого ревью корня нужен отдельный выбор владельца. Повторная реализация не запускается");
    const ref = state.failure?.gate;
    if (!ref) {
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    const gate = this.store.getGate(ref.gateId);
    if (!gate || gate.status === "pending" || !gate.response) return;
    const response = gate.response;
    this.runtime.gateClosed?.(gate.id);
    const action = response.decision;
    const partId = String(gate.payload.partId ?? "");
    const part = state.parts.find((p) => p.id === partId);
    if (!part) throw Error("Часть отсутствует");
    const h = history(state, part);
    if (gate.runId !== runId || part.status !== "blocked")
      throw Error("Устаревший гейт части");
    if (h.decisions.some((d) => d.gate === gate.id)) {
      h.eligible = undefined;
      await this.openPartGate(
        runId,
        state,
        part,
        "Прерывание при применении решения. Проверьте срез.",
      );
      return;
    }
    if (
      action !== "stop" &&
      !actions(h, part, state).some((a) => a.id === action)
    ) {
      await this.openPartGate(
        runId,
        state,
        part,
        "Нужно явное решение владельца",
      );
      return;
    }
    const reviewerFailure = this.isReviewerFailureReason(
      String(gate.payload.reason ?? ""),
    );
    h.decisions.push({
      gate: gate.id,
      action,
      sha: part.reviewedSha,
      time: this.runtime.now(),
      reason: response.comment,
    });
    if (action === "PAUSE") {
      await this.openPartGate(
        runId,
        state,
        part,
        "Пауза владельца",
        gate.payload.findings as Finding[],
      );
      return;
    }
    if (action !== "stop") {
      if (
        action==="ACCEPT_WITH_DEBT" && part.worktree &&
        part.reviewedSha &&
        (await this.safeRevParse(state.hostId, part.worktree, "HEAD")) !==
          part.reviewedSha
      ) {
        h.eligible = undefined;
        part.reviewedSha = undefined;
        await this.openPartGate(
          runId,
          state,
          part,
          "Версия изменилась, нужна проверка",
        );
        return;
      }
      if (
        this.config().systemPaused ||
        this.store.getRun(runId)?.state.stage !== "part_gate"
      )
        return;
      // Persist the receipt before a side effect. Restart must not send a second Writer.
      this.store.saveRunState(runId, state);
      state.failure = undefined;
      state.stage = "wave";
      if (action === "ACCEPT_WITH_DEBT") {
        if (
          !h.eligible ||
          gate.payload.head !== h.eligible ||
          digestOf(gate.payload.findings) !==
            digestOf(h.reviews.at(-1)?.verdict.findings) ||
          classify(h.reviews.at(-1)!.verdict) !== "debt" ||
          part.dependsOn.some(
            (id) =>
              !state.parts.some(
                (p) => p.id === id && p.status === "integrated",
              ),
          )
        ) {
          h.eligible = undefined;
          await this.openPartGate(
            runId,
            state,
            part,
            "Нет подтверждения версии или зависимостей",
          );
          return;
        }
        h.debt = {
          project: state.projectId,
          run: runId,
          task: state.task,
          part: part.id,
          sha: h.eligible,
          gate: gate.id,
          owner: "owner",
          time: this.runtime.now(),
          reason: response.comment || "Принято по карточке",
          findings: h.reviews
            .at(-1)!
            .verdict.findings.filter((f) => f.severity === "P2")
            .map((f) => ({ ...f, status: "debt" })),
          revisit: "Новые доказательства, изменение риска или критерия",
        };
        h.eligible = undefined;
        state.stage = "part_gate";
        state.failure = {
          reason: "Интеграция",
          resumeStage: "wave",
          gate: { gateId: gate.id, status: "resolved" },
        };
        this.store.saveRunState(runId, state);
        state.stage = "wave";
        state.failure = undefined;
        await this.mergeApprovedPart(runId, state, part, h.debt.sha);
        this.runtime.publish(runId);
        return;
      }
      h.eligible = undefined;
      if(action!=="VERIFY_ONLY")h.extra++;
      h.targeted = true;
      h.permit = true;
      part.verifyOnly=action==="VERIFY_ONLY";
      h.freeReviews=0;
      if (
        action === "CHANGE_REVIEWER" ||
        action === "VERIFY_ONLY" ||
        (action === "RETRY_ONCE" && reviewerFailure)
      ) {
        if(part.worktree && (await this.runtime.host.worktreeStatus?.(state.hostId,part.worktree))?.dirty){
          await this.openPartGate(runId,state,part,"Есть незакоммиченные изменения. Завершите правки перед проверкой.");
          return;
        }
        // Меняется ревьюер — его поток и рабочая копия больше не нужны.
        if(action==="CHANGE_REVIEWER")part.reviewChipId = undefined;
        if (action === "RETRY_ONCE" && reviewerFailure) part.findings = [];
        part.status = "verifying";
      } else {
        // Правка, смена исполнителя или пересмотр подхода продолжают работу
        // с тем же ревьюером: его поток, контекст и worktree сохраняются.
        h.fixes++;
        const gateFindings = (gate.payload.findings as Finding[] | undefined) ?? [];
        const ownedGateFindings = gateFindings.filter(
          (finding) => !this.isExternalPartFinding(state, part, finding),
        );
        const externalGateFindings = gateFindings.filter((finding) =>
          this.isExternalPartFinding(state, part, finding),
        );
        if (externalGateFindings.length > 0) {
          part.externalFindings = externalGateFindings;
        }
        part.findings = ownedGateFindings;
        part.strategicGuidance =
          response.comment || String(gate.payload.reason);
        if (action === "REPLAN") {
          part.replanned = true;
          // После смены подхода владелец даёт ещё три попытки исправления:
          // первая проверка нового результата + три автоматических раунда правок.
          h.freeReviews = 4;
        }
        part.status = "writing";
        const writer =
          (action === "RETRY_ONCE" || action==="CHANGE_APPROACH") && part.writerChipId != null
            ? this.store.getChip(part.writerChipId)
            : null;
        if(action==="REPLAN"){
          const head=await this.transferHead(state,part);
          const reusedPlan=await this.recoverRejectedPartPlan(runId,part,gate,head);
          if(reusedPlan){
            const previous=this.store.getChip(part.writerChipId!);
            part.strategicGuidance=[part.strategicGuidance,"Уточнённый техплан части:",reusedPlan].join("\n");
            const next=await this.ensureChip(runId,state,{
              prefix:"w-after-plan-"+gate.id,role:"writer",purpose:"writer",partId:part.id,
              title:"Ship "+state.slug+": "+part.id+" · по уточнённому техплану",
              assignment:response.assignments?.writer ?? (previous?.meta.assignment as RoleAssignment|undefined),
              provision:this.sliceProvision(state,head),
              prompt:({branch,worktreePath})=>writerPrompt(state,part,branch,worktreePath)+"\n"+transferBrief(state,part,head,response.comment)
            });
            part.partPlanner=undefined;
            part.writerChipId=next.id;
            part.worktree=next.worktree!;
            part.branch=next.branch!;
            part.reviewedSha=undefined;
            this.store.saveRunState(runId,state);
            this.note(runId,"part_plan_reused",{partId:part.id,gateId:gate.id,head,writer:next.id});
            await this.ensureChipSpawned(runId,state,next);
          } else {
            const planner=await this.ensureChip(runId,state,{
              prefix:"part-plan-"+gate.id, assignment:response.assignments?.architect, role:"architect", purpose:"plan",partId:part.id,
              title:"Ship "+state.slug+": техплан части "+part.id,
              provision:this.sliceProvision(state,head),
              prompt:["Пересмотри только техплан этой части. Только чтение. Дай выполнимый план для исполнителя с шагами проверки и без пересказа ТЗ. Не меняй файлы. Начни ответ с PLAN: или BLOCKED:. Объём — до 40 000 символов (жёсткий предел 60 000).",
                state.task,part.title,part.brief,JSON.stringify(part.ownedPaths),JSON.stringify(part.verify),
                transferBrief(state,part,head,response.comment)].join("\n")
            });
            part.partPlanner={chipId:planner.id,gateId:gate.id,head,writer:response.assignments?.writer};
            this.store.saveRunState(runId,state);
            this.note(runId,"part_planner_requested",{partId:part.id,chipId:planner.id,head});
          }
        } else if (writer && writer.threadId !== null) {
          await this.guardedSend(
            runId,
            state,
            writer.threadId,
            `ship:${part.id}:owner-retry:${gate.id}`,
            fixPrompt(
              part,
              "review",
              ownedGateFindings,
              `Владелец вернул часть в работу: ${response.comment ?? ""}`,
            ),
          );
          writer.status = "running";
          writer.meta.output = "";
          this.store.updateChip(writer);
        } else {
          const sourceHead=await this.transferHead(state,part);
          const created = await this.ensureChip(runId, state, {
            prefix: `w-${part.id}-e${state.waveEpoch}-owner-${gate.id}`,
            role: "writer",
            purpose: "writer",
            partId: part.id,
            prompt: ({ worktreePath, branch }) => writerPrompt(state,part,branch,worktreePath)+"\n"+transferBrief(state,part,sourceHead,response.comment),
            title: `Ship ${state.slug}: ${part.id} · исполнитель (возврат владельца)`,
            provision: this.sliceProvision(state,sourceHead),
          });
          part.branch = created.branch ?? undefined;
          part.worktree = created.worktree ?? undefined;
          const next = await this.ensureChipSpawned(runId, state, created);
          part.writerChipId = next?.id ?? created.id;
        }
      }
      state.failure = undefined;
      state.stage = "wave";
      this.note(runId, "part_gate_approved", { gateId: gate.id, partId });
    } else {
      state.error = `Остановлено владельцем на разборе части: ${response.comment ?? ""}`;
      state.resumeStage = "wave";
      state.stage = "stopped";
      await this.releaseLeases(state);
    }
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    if (!TERMINAL.includes(state.stage)) this.pending.add(runId);
  }

  // ---------------------------------------------------------------- final review

  private async tickFinalReview(runId: string, state: RunState): Promise<void> {
    if (!state.finalReview) state.finalReview = {};
    const final = state.finalReview;
    const head = await this.runtime.host.revParse(
      state.hostId,
      state.slicePath,
      "HEAD",
    );
    if (
      final.chipId &&
      final.headReviewed !== undefined &&
      final.headReviewed !== head
    ) {
      this.note(runId, "final_review_stale", {
        reviewedSha: final.headReviewed,
        currentHead: head,
      });
      final.chipId = undefined;
      final.headReviewed = undefined;
      final.verdict = undefined;
      final.gate = undefined;
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    if (final.verifyOk === undefined || final.headChecked !== head) {
      if ((await this.checkAdmission(runId, state, "verify")) === "wait") {
        this.store.saveRunState(runId, state);
        return;
      }
      if (state.route) {
        if (head !== state.route.candidate) throw Error("Итоговый SHA изменился");
        await verifyCandidate(this.runtime.guarded!, state, head);
        if (["solo", "solo_review"].includes(state.route.mode)) {
          await this.finish(runId, state, "Проверено на точном SHA", head);
          return;
        }
      }
      const commands = state.route ? [] : state.verifyCommands;
      const outputs: string[] = [];
      let failed = false;
      for (const command of commands) {
        const result = await this.runtime.host.runCommand(
          state.hostId,
          state.slicePath,
          command,
          this.config().verifyTimeoutMs,
        );
        outputs.push(
          `$ ${command}\n(код ${result.exitCode})\n${`${result.stdout}\n${result.stderr}`.trim().slice(-4000)}`,
        );
        if (result.exitCode !== 0 || result.timedOut) {
          failed = true;
          break;
        }
      }
      final.verifyOutput = outputs.join("\n\n").slice(0, 20_000);
      final.verifyOk = !failed;
      final.headChecked = head;
      this.store.saveRunState(runId, state);
      if (failed) {
        const gate = this.createGate(runId, "final_verify_failed", {
          slug: state.slug,
          head,
          verifyOutput: final.verifyOutput,
        });
        final.gate = { gateId: gate.id, status: "pending" };
        state.stage = "final_gate";
        this.store.saveRunState(runId, state);
        this.note(runId, "final_verify_failed", { gateId: gate.id });
        this.runtime.publish(runId);
        return;
      }
    }
    let chip: ChipRow | null =
      final.chipId != null ? this.store.getChip(final.chipId) : null;
    if (!chip) {
      const changed = await this.runtime.host.diffNames(
        state.hostId,
        state.slicePath,
        state.baseSha,
        head,
      );
      const stat = await this.runtime.host.diffStat(
        state.hostId,
        state.slicePath,
        state.baseSha,
        head,
      );
      const round = final.round ?? 0;
      const count = state.finalCalls ?? round;
      if (
        count >= policy(state.reviewOptions).limit ||
        total(state) >= policy(state.reviewOptions).maxCalls
      ) {
        await this.fail(runId, state, "Лимит ревью final", "final_review");
        return;
      }
      state.finalCalls = count + 1;
      this.store.saveRunState(runId, state);
      const created = await this.ensureChip(runId, state, {
        prefix: `final-review-r${round}`,
        role: "review",
        purpose: "final_review",
        partId: null,
        prompt: ({ worktreePath: reviewWorktree }) =>
          finalReviewPrompt(state, changed, stat, head, reviewWorktree),
        title: `Ship ${state.slug}: итоговое ревью`,
        provision: this.sliceProvision(state, head),
      });
      final.round = round + 1;
      final.headReviewed = head;
      chip = await this.ensureChipSpawned(runId, state, created);
      final.chipId = chip?.id ?? created.id;
      this.store.saveRunState(runId, state);
    } else {
      chip = await this.ensureChipSpawned(runId, state, chip);
    }
    if (!chip) return;
    if (chip.status === "failed") {
      if (
        await this.autoContinueChip(
          runId,
          state,
          chip,
          `final_review:${chip.id}:failed`,
          autoContinuePrompt(
            `Итоговое ревью завершилось ошибкой: ${String(chip.meta.error ?? "ход прерван")}`,
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
        )
      )
        return;
      await this.fail(
        runId,
        state,
        `Итоговое ревью завершилось ошибкой: ${String(chip.meta.error ?? "")}`,
        "final_review",
      );
      return;
    }
    if (chip.status !== "done") {
      this.store.saveRunState(runId, state);
      return;
    }
    if (
      await this.rejectReviewMutation(
        runId,
        state,
        chip,
        undefined,
        final.headReviewed,
      )
    )
      return;
    const finalOutput = String(chip.meta.output ?? "");
    const verdict = parseVerdict(finalOutput);
    if (verdict === null) {
      const finalQuestion = extractQuestion(finalOutput);
      if (finalQuestion !== null) {
        const options = extractQuestionOptions(finalOutput);
        await this.requestChipQuestion(runId, state, {
          question: finalQuestion,
          ...(options.length > 0 ? { options } : {}),
          kind: "chip",
          resumeStage: "final_review",
          chipId: chip.id,
          ...(chip.threadId ? { chipThreadId: chip.threadId } : {}),
          summary: "Итоговый ревьюер ждёт ответа",
        });
        return;
      }
      if (
        await this.autoContinueChip(
          runId,
          state,
          chip,
          `final_review:json:${chip.id}:${head}`,
          autoContinuePrompt(
            "Итоговое ревью не вернуло JSON-вердикт",
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...],"sha":"..."}',
          ),
        )
      )
        return;
      await this.fail(
        runId,
        state,
        "Итоговое ревью не вернуло JSON-вердикт",
        "final_review",
      );
      return;
    }
    if(verdict.sha && verdict.sha!==head){
      await this.fail(runId,state,"Итоговое ревью другой версии","final_review");return;
    }
    final.verdict = verdict;
    if (finalOutcome(state,verdict) === "pass") {
      await this.finish(runId, state, "Принято итоговым ревью", head);
      return;
    }
    const gate = this.createGate(runId, "final_review_changes", {
      slug: state.slug,
      head,
      allowApproval:classify(verdict)==="debt",
      summary: verdict.summary,
      findings: verdict.findings,
    });
    final.gate = { gateId: gate.id, status: "pending" };
    state.stage = "final_gate";
    this.store.saveRunState(runId, state);
    this.note(runId, "final_review_changes", {
      gateId: gate.id,
      findings: verdict.findings.length,
    });
    this.runtime.publish(runId);
    void this.notifyConductor(
      runId,
      state,
      `итоговое ревью вернуло замечания (${verdict.findings.length}): ${verdict.summary}. Открыт гейт владельца.`,
    );
  }

  private async requestFinalFix(
    runId: string,
    state: RunState,
    gate: GateRow,
    comment?: string,
  ): Promise<boolean> {
    const verdict = state.finalReview?.verdict;
    if (!verdict || verdict.findings.length === 0) return false;
    const index =
      state.parts.filter((part) => part.id.startsWith("final-fix-")).length + 1;
    const id = `final-fix-${index}`;
    const findingsText = verdict.findings
      .map((finding, i) =>
        [
          `${i + 1}. ${finding.severity ? `[${finding.severity}] ` : ""}${
            finding.required ? "обязательное " : ""
          }${finding.id ? finding.id + " · " : ""}${
            finding.file
              ? finding.file + (finding.line ? ":" + finding.line : "") + " — "
              : ""
          }${finding.text}`,
          finding.effect ? `   Влияние: ${finding.effect}` : "",
          finding.criterion ? `   Критерий: ${finding.criterion}` : "",
          finding.fix ? `   Что сделать: ${finding.fix}` : "",
          finding.evidence ? `   Доказательство: ${finding.evidence}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n");
    const brief = [
      "Итоговое ревью вернуло замечания — исправь их в этой ветке.",
      verdict.summary ? `Резюме ревью: ${verdict.summary}` : "",
      comment?.trim() ? `Комментарий владельца: ${comment.trim()}` : "",
      "Замечания:",
      findingsText,
      "",
      "Меняй только необходимое для этих замечаний. Прогони проверки и закоммить изменения.",
    ]
      .filter(Boolean)
      .join("\n");
    state.parts.push({
      id,
      title: "Исправление замечаний итогового ревью",
      brief,
      ownedPaths: [],
      verify: [],
      dependsOn: [],
      status: "pending",
      attempts: 0,
    });
    state.finalReview = state.finalReview?.round
      ? { round: state.finalReview.round }
      : {};
    state.stage = "wave";
    state.error = undefined;
    this.store.saveRunState(runId, state);
    this.note(runId, "final_fix_requested", {
      gateId: gate.id,
      partId: id,
      findings: verdict.findings.length,
      comment: comment ?? null,
    });
    this.runtime.publish(runId);
    this.pending.add(runId);
    return true;
  }

  private async tickFinalGate(runId: string, state: RunState): Promise<void> {
    const ref = state.finalReview?.gate;
    if (!ref) {
      state.stage = "final_review";
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return;
    }
    const gate = this.store.getGate(ref.gateId);
    if (!gate || gate.status === "pending" || !gate.response) return;
    const response = gate.response;
    this.runtime.gateClosed?.(gate.id);
    const gateHead =
      typeof gate.payload.head === "string" ? gate.payload.head : undefined;
    if(response.decision==="approve" && (gate.kind==="final_verify_failed" || !state.finalReview?.verdict || classify(state.finalReview.verdict)!=="debt")){
      await this.fail(runId,state,"Нужна проверка обязательных критериев","final_review");return;
    }
    if (response.decision === "approve") {
      if (
        !gateHead ||
        (await this.safeRevParse(state.hostId, state.slicePath, "HEAD")) !==
          gateHead
      ) {
        await this.fail(runId, state, "Изменился итоговый SHA", "final_review");
        return;
      }
      const finalHistory = history(state, {
        id: "@final",
        attempts: 0,
      } as PartState);
      finalHistory.debt = {
        run: runId,
        project: state.projectId,
        part: "@final",
        task: state.task,
        gate: gate.id,
        owner: "owner",
        time: this.runtime.now(),
        sha: gateHead,
        integrated: gateHead,
        reason: response.comment || "Принято на итоговом ревью",
        findings: state.finalReview!.verdict!.findings,
        revisit: "Изменение риска или новые доказательства",
      };
      this.note(runId, "final_changes_accepted", {
        gateId: gate.id,
        payloadHash: digestOf(gate.payload),
      });
      await this.finish(
        runId,
        state,
        `Владелец принял с замечаниями: ${response.comment ?? ""}`,
        gateHead,
      );
      return;
    }
    if (
      response.decision === "reject" &&
      gate.kind === "final_review_changes" &&
      (await this.requestFinalFix(runId, state, gate, response.comment))
    ) {
      return;
    }
    state.error = `Остановлено на итоговом ревью: ${response.comment ?? ""}`;
    state.resumeStage = "final_review";
    state.stage = "stopped";
    await this.releaseLeases(state);
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
  }

  // ---------------------------------------------------------------- failure gate

  private async fail(
    runId: string,
    state: RunState,
    reason: string,
    resumeStage: RunStage,
  ): Promise<void> {
    // Не плодим одинаковые pending-гейты сбоя: повторный тик с той же
    // причиной переоткрывает существующий, а не создаёт новый вопрос.
    const existing = this.store
      .listGates(runId)
      .find(
        (gate) =>
          gate.kind === "failure" &&
          gate.status === "pending" &&
          gate.payload.reason === reason &&
          gate.payload.resumeStage === resumeStage,
      );
    const gate =
      existing ??
      this.createGate(runId, "failure", {
        slug: state.slug,
        reason,
        resumeStage,
      });
    state.failure = {
      reason,
      resumeStage,
      gate: { gateId: gate.id, status: "pending" },
    };
    state.error = reason;
    state.stage = "blocked";
    this.store.saveRunState(runId, state);
    if (!existing) {
      this.note(runId, "run_blocked", { gateId: gate.id, reason, resumeStage });
      this.runtime.gateOpened?.(gate);
    }
    this.runtime.publish(runId);
    if (!existing) {
      void this.notifyConductor(
        runId,
        state,
        `запуск заблокирован: ${reason} (возобновить в этапе ${resumeStage}). Нужно решение владельца или повтор.`,
      );
    }
  }

  private async tickFailureGate(runId: string, state: RunState): Promise<void> {
    const failure = state.failure;
    if (!failure?.gate) return;
    const gate = this.store.getGate(failure.gate.gateId);
    if (!gate || gate.status === "pending" || !gate.response) return;
    const response = gate.response;
    if (response.decision !== "approve") {
      state.error = failure.reason;
      state.resumeStage = failure.resumeStage;
      state.stage = "stopped";
      await this.releaseLeases(state);
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      return;
    }
    const resume = failure.resumeStage;
    state.failure = undefined;
    state.error = undefined;
    // Для route-режима эффект можно открыть только в рабочей стадии,
    // поэтому снимаем blocked до возможного продолжения в том же потоке.
    state.stage = resume;
    this.store.saveRunState(runId, state);
    if (resume === "design") {
      state.design.revision += 1;
      state.design.proposals = [];
      state.design.gate = undefined;
    } else if (resume === "plan") {
      if (state.plan) {
        state.plan.revision += 1;
        state.plan.plannerChipId = undefined;
      } else {
        state.plan = { revision: 1, reviewAttempts: 0 };
      }
    } else if (resume === "plan_review") {
      const existingChip = state.plan?.reviewChipId
        ? this.store.getChip(state.plan.reviewChipId)
        : null;
      // Если ответ уже получен и просто не разобрался старым парсером,
      // достаточно вернуться к разбору, не отправляя модели новый запрос.
      if (
        state.plan &&
        existingChip?.status === "done" &&
        parseVerdict(String(existingChip.meta.output ?? "")) !== null
      ) {
        this.note(runId, "run_retried", { resumeStage: resume, reparse: true });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      if (
        state.plan &&
        existingChip?.threadId &&
        (await this.autoContinueChip(
          runId,
          state,
          existingChip,
          `plan_review:owner:r${state.plan.revision}:a${state.plan.reviewRound ?? 0}`,
          autoContinuePrompt(
            "Продолжи ревью плана в этом же потоке и верни итоговый JSON-вердикт",
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...]}',
          ),
          { reset: true },
        ))
      ) {
        this.note(runId, "run_retried", { resumeStage: resume, sameThread: true });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      if (state.plan) {
        state.plan.revision += 1;
        state.plan.reviewChipId = undefined;
        state.plan.reviewRound = 0;
        state.plan.findings = undefined;
      }
      // Владелец явно нажал «Одобрить / повторить»: разрешаем ровно один
      // дополнительный вызов ревью плана, даже если лимит уже исчерпан.
      const limit = policy(state.reviewOptions).limit;
      state.planCalls = Math.max(
        0,
        Math.min(state.planCalls ?? 0, limit - 1),
      );
    } else if (resume === "wave") {
      state.waveEpoch += 1;
      for (const part of state.parts) {
        if (part.status !== "integrated") {
          part.status = "pending";
          history(state,part);
          part.branch = undefined;
          part.worktree = undefined;
          part.writerChipId = undefined;
          part.reviewChipId = undefined;
          part.reviewRound ??= 0;
        }
      }
    } else if (resume === "final_review") {
      const existingChip = state.finalReview?.chipId
        ? this.store.getChip(state.finalReview.chipId)
        : null;
      if (
        existingChip?.threadId &&
        (await this.autoContinueChip(
          runId,
          state,
          existingChip,
          `final_review:owner:${existingChip.id}:r${state.finalReview?.round ?? 0}`,
          autoContinuePrompt(
            "Продолжи итоговое ревью в этом же потоке и верни итоговый JSON-вердикт",
            '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[...],"sha":"..."}',
          ),
          { reset: true },
        ))
      ) {
        this.note(runId, "run_retried", { resumeStage: resume, sameThread: true });
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      state.finalReview = { round: (state.finalReview?.round ?? 0) + 1 };
    }
    state.stage = resume;
    this.note(runId, "run_retried", { resumeStage: resume });
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    this.pending.add(runId);
  }

  // ---------------------------------------------------------------- finish

  private async finish(
    runId: string,
    state: RunState,
    summary: string,
    reviewedHead?: string,
  ): Promise<void> {
    if (state.route?.rootFlow?.interactive && !state.route.rootFlow.reviewFromRoot) {
      const flow = state.route.rootFlow;
      if (!reviewedHead || flow.interactive!.accepted !== reviewedHead ||
          flow.interactive!.candidate !== reviewedHead || this.store.effects.unresolved(runId).length)
        throw Error("Не подтверждены версия или завершение хода Solo");
      await this.runtime.interactiveSolo!.checkRootProfile(state);
      await this.verifyInteractiveSolo(state, reviewedHead);
      this.assertDispatch(runId);
      flow.phase = "finished";
    } else if (state.route) {
      if (
        !reviewedHead ||
        state.route.candidate !== reviewedHead ||
        !state.route.evidence.some((e) => e.sha === reviewedHead) ||
        this.store.effects.unresolved(runId).length
      )
        throw Error("Не подтверждены версия или завершение действий");
      await verifyCandidate(this.runtime.guarded!, state, reviewedHead);
      if (state.route.rootFlow?.interactive)
        await this.runtime.interactiveSolo!.checkWorktree(state, reviewedHead);
      if ((await this.safeRevParse(state.hostId, state.slicePath, "HEAD")) !== reviewedHead)
        throw Error("Срез изменился до finish");
    }
    state.done = {
      finishedAt: this.runtime.now(),
      summary,
      ...(reviewedHead ? { resultSha: reviewedHead } : {}),
    };
    state.stage = "done";
    await this.releaseLeases(state);
    if (state.route)
      state.route.dossier = dossierMarkdown(
        state,
        this.store.listGates(runId).map((g) => g.id + " " + g.status),
      );
    const commit = state.route
      ? { committed: false, head: "" }
      : await this.writeDossier(runId, state);
    if (commit.committed) state.done.commit = commit.head;
    this.store.saveRunState(runId, state);
    this.note(runId, "run_done", {
      summary,
      commit: state.done.commit ?? null,
      resultSha: state.done.resultSha ?? reviewedHead ?? null,
      reviewedHead: reviewedHead ?? null,
      planDigest: state.plan?.digest ?? null,
      designDigest: state.design.digest ?? null,
    });
    this.runtime.publish(runId);
  }

  private async writeDossier(
    runId: string,
    state: RunState,
  ): Promise<{ committed: boolean; head: string; detail: string }> {
    const gates = this.store.listGates(runId);
    const notes = gates.map((gate) => {
      const decision = gate.response
        ? `${gate.response.decision}${gate.response.comment ? `: ${gate.response.comment}` : ""}`
        : gate.status;
      return `- ${gate.kind} (\`${gate.id}\`): ${decision}`;
    });
    const content = dossierMarkdown(state, notes);
    const path = `${state.slicePath}/docs/ship/${state.slug}/dossier.md`;
    await this.runtime.host.writeFile(state.hostId, path, content);
    return this.runtime.host.commitAll(
      state.hostId,
      state.slicePath,
      `Ship ${state.slug}: досье (${state.stage})`,
      [`docs/ship/${state.slug}`],
    );
  }

  /**
   * Допуск перед эффектом: пауза (hold), диск, доступность памяти.
   * Неизвестное состояние — ожидание, а не разрешение (как в Herdr Hsd).
   */
  private async checkAdmission(
    runId: string,
    state: RunState,
    phase: "prepare" | "wave" | "verify",
  ): Promise<"ok" | "wait"> {
    const cfg = this.config();
    if (cfg.systemPaused === true) return "wait";
    if (cfg.holdFilePath !== "") {
      const hold = await this.runtime.host.readTextFile(
        state.hostId,
        expandHome(cfg.holdFilePath),
      );
      if (hold.exists) {
        if (!state.holdSkipped) {
          state.holdSkipped = true;
          this.note(runId, "hold_active", {
            path: cfg.holdFilePath,
            phase,
          });
          this.store.saveRunState(runId, state);
        }
        return "wait";
      }
      state.holdSkipped = false;
    }
    const minDisk = cfg.minDiskFreeGb ?? 15;
    if (minDisk > 0 && this.runtime.host.admissionCheck) {
      try {
        const report = await this.runtime.host.admissionCheck(
          state.hostId,
          phase === "prepare" || state.baseSha === ""
            ? state.repoPath
            : state.slicePath,
        );
        if (report.diskFreeGb !== null && report.diskFreeGb < minDisk) {
          if (!state.diskWaitNoted) {
            state.diskWaitNoted = true;
            this.note(runId, "disk_wait", {
              freeGb: Number(report.diskFreeGb.toFixed(2)),
              minGb: minDisk,
              phase,
            });
            this.store.saveRunState(runId, state);
          }
          return "wait";
        }
        state.diskWaitNoted = false;
        if (cfg.memoryLeaseEnabled && !report.memoryAvailable) {
          if (!state.leaseWaitNoted) {
            state.leaseWaitNoted = true;
            this.note(runId, "lease_unverified", {
              message: report.memoryError ?? "mac-ram-lease недоступен",
              phase,
            });
            this.store.saveRunState(runId, state);
          }
          return "wait";
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!state.leaseWaitNoted) {
          state.leaseWaitNoted = true;
          this.note(runId, "admission_error", { message, phase });
          this.store.saveRunState(runId, state);
        }
        return "wait";
      }
    }
    return "ok";
  }

  private async ensureLease(
    runId: string,
    state: RunState,
    sessions: number,
  ): Promise<"ok" | "wait"> {
    if (!this.config().memoryLeaseEnabled) return "ok";
    if (state.leases.some((lease) => lease.active)) return "ok";
    const holder = state.route?.rootFlow?.interactive ? runId : `ship-${state.slug}`;
    const lease = await this.runtime.host.memoryLease(
      state.hostId,
      "acquire",
      holder,
      sessions,
      `Ship ${state.slug}`,
    );
    if (lease.grant !== "granted") {
      if (!state.leaseWaitNoted) {
        state.leaseWaitNoted = true;
        this.note(
          runId,
          lease.grant === "busy" ? "lease_busy" : "lease_unverified",
          { grant: lease.grant, message: lease.message },
        );
        this.store.saveRunState(runId, state);
      }
      return "wait";
    }
    state.leaseWaitNoted = false;
    // повторный acquire заменяет бронь той же сессии — держим одну запись
    state.leases = [{ holder, active: true }];
    this.note(runId, "lease_granted", { holder, sessions });
    return "ok";
  }

  private async releaseLeases(state: RunState): Promise<void> {
    for (const lease of state.leases) {
      if (!lease.active) continue;
      try {
        await this.runtime.host.memoryLease(
          state.hostId,
          "release",
          lease.holder,
        );
      } catch {
        // освобождение брони не должно отменять завершение
      }
      lease.active = false;
    }
  }

  /**
   * Снять брони памяти терминальных/архивных запусков, которые больше не
   * держат работу (например, после сбоя или старой остановки). Активные
   * запуски не трогаем. Возвращает имена снятых броней.
   */
  async releaseOrphanLeases(): Promise<string[]> {
    const activeHolders = new Set<string>();
    for (const row of this.store.listRuns(500)) {
      if (!row.state.route?.closedUnknown && (TERMINAL.includes(row.state.stage) || row.state.archivedAt)) continue;
      for (const lease of row.state.leases) {
        if (lease.active) activeHolders.add(lease.holder);
      }
    }
    const released: string[] = [];
    for (const row of this.store.listRuns(500)) {
      if (row.state.route?.closedUnknown || (!TERMINAL.includes(row.state.stage) && !row.state.archivedAt)) continue;
      const state = row.state;
      const releasedHere: string[] = [];
      for (const lease of state.leases) {
        if (!lease.active) continue;
        if (activeHolders.has(lease.holder)) continue;
        try {
          const result = await this.runtime.host.memoryLease(
            state.hostId,
            "release",
            lease.holder,
          );
          if (result.grant === "granted") {
            lease.active = false;
            releasedHere.push(lease.holder);
            released.push(lease.holder);
          }
        } catch {
          // повторяем на следующем проходе
        }
      }
      if (releasedHere.length > 0) {
        this.store.saveRunState(row.id, state);
        this.note(row.id, "lease_released_orphan", {
          holders: releasedHere,
        });
      }
    }
    return released;
  }

  /**
   * Убрать worktrees, которые движку больше не нужны: планы, ревью, советы,
   * дизайн после гейта, ревью частей после вердикта, исполнители влитых или
   * заменённых частей. Ветки и коммиты сохраняются; срез и корневой поток
   * команды не трогаем. Возвращает число удалённых копий и освобождённые МБ.
   */
  async cleanupRunWorktrees(
    runId: string,
  ): Promise<{ worktreesRemoved: number; freedMb: number }> {
    const empty = { worktreesRemoved: 0, freedMb: 0 };
    if (this.config().autoCleanupWorktrees === false || this.store.getRun(runId)?.state.route)
      return empty;
    const row = this.store.getRun(runId);
    if (!row) return empty;
    const removeWorktree = this.runtime.host.worktreeRemove;
    if (!removeWorktree) return empty;
    const state = row.state;
    const chips = this.store.listChips(runId);
    const root = expandHome(state.worktreesRoot);
    let worktreesRemoved = 0;
    let freedMb = 0;
    for (const chip of chips) {
      const path = chip.worktree?.trim();
      if (!path || chip.meta.worktreeCleanedAt) continue;
      if (
        chip.status === "running" ||
        chip.status === "spawning" ||
        chip.status === "paused"
      ) {
        continue;
      }
      if (path === state.slicePath || path.endsWith("-root")) continue;
      if (!worktreeAllowed(path, root)) continue;
      if (this.chipWorktreeProtected(state, chip)) continue;
      try {
        const result = await removeWorktree.call(
          this.runtime.host,
          state.hostId,
          state.repoPath,
          path,
        );
        chip.meta.worktreeCleanedAt = this.runtime.now();
        if (result.removed && result.existed !== false) {
          if (result.existed === true && result.savedHead && this.config().codexArchiveEnabled &&
              canRecordCodexCleanup(state, chip) && !chip.meta.codexCleanupAt &&
              chips.filter(other => other.worktree === path).length === 1) {
            chip.meta.codexCleanupAt = this.runtime.now();
            chip.meta.codexCleanupHead = result.savedHead;
            const since = this.config().codexAutoArchiveSince;
            if (since && row.createdAt >= since && chip.createdAt >= since)
              chip.meta.codexAutoArchiveSince = since;
          }
          worktreesRemoved += 1;
          freedMb += result.freedMb;
          if (result.preservedCommit) {
            this.note(runId, "worktree_dirty_preserved", {
              chipId: chip.id,
              purpose: chip.purpose,
              partId: chip.partId,
              path,
              commit: result.preservedCommit,
              files: result.preservedFiles ?? null,
              branch: chip.branch ?? null,
            });
          }
          this.note(runId, "worktree_cleaned", {
            chipId: chip.id,
            purpose: chip.purpose,
            partId: chip.partId,
            path,
            freedMb: result.freedMb,
            ...(result.preservedCommit
              ? { preservedCommit: result.preservedCommit }
              : {}),
          });
        } else if (!result.removed) {
          this.note(runId, "worktree_cleanup_error", {
            chipId: chip.id,
            path,
            error: result.error ?? "не удалён",
          });
        }
        this.store.updateChip(chip);
      } catch (error) {
        this.note(runId, "worktree_cleanup_error", {
          chipId: chip.id,
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (worktreesRemoved > 0) this.runtime.publish(runId);
    return { worktreesRemoved, freedMb };
  }

  async cleanupWorktreesAll(): Promise<{
    worktreesRemoved: number;
    freedMb: number;
  }> {
    let worktreesRemoved = 0;
    let freedMb = 0;
    for (const row of this.store.listRuns(500)) {
      const result = await this.cleanupRunWorktrees(row.id);
      worktreesRemoved += result.worktreesRemoved;
      freedMb += result.freedMb;
    }
    return { worktreesRemoved, freedMb };
  }

  private chipWorktreeProtected(state: RunState, chip: ChipRow): boolean {
    // Во время гейта сбоя роли чипы должны сохранять worktree: владелец может
    // продолжить работу в том же потоке, и каталог ещё понадобится.
    if (state.stage === "blocked") return true;
    if (
      state.question &&
      (state.question.chipId === chip.id ||
        (chip.threadId !== null && state.question.chipThreadId === chip.threadId))
    ) {
      // Чип ждёт ответа владельца: поток продолжит работу в этом каталоге.
      return true;
    }
    const part =
      chip.partId !== undefined && chip.partId !== null
        ? state.parts.find((candidate) => candidate.id === chip.partId)
        : undefined;
    if (chip.purpose === "writer") {
      if (part && (part.status === "integrated" || part.writerChipId !== chip.id)) {
        return false;
      }
      return true;
    }
    if (chip.purpose === "part_review") {
      return Boolean(
        part &&
          part.reviewChipId === chip.id &&
          part.status !== "integrated" &&
          !["done", "stopped"].includes(state.stage),
      );
    }
    if (state.stage === "done") return false;
    if (chip.purpose === "plan") {
      return part?.partPlanner?.chipId===chip.id || (state.stage === "plan" && state.plan?.plannerChipId === chip.id);
    }
    if (chip.purpose === "plan_review") {
      return Boolean(
        state.plan?.reviewChipId === chip.id &&
          ["plan", "plan_review", "plan_gate"].includes(state.stage),
      );
    }
    if (chip.purpose === "advice") {
      return state.advice?.chipId === chip.id;
    }
    if (chip.purpose === "design") {
      return ["design", "design_gate"].includes(state.stage);
    }
    if (chip.purpose === "final_review") {
      return state.stage === "final_review" && state.finalReview?.chipId === chip.id;
    }
    return true;
  }

  // ---------------------------------------------------------------- root thread

  private async ensureRootThread(runId: string, state: RunState): Promise<void> {
    if (state.route || !this.config().rootThreadEnabled) return;
    if (state.rootThreadId) return;
    const found = await this.runtime.findThreadByChip(runId, "root");
    if (found !== null) {
      state.rootThreadId = found;
      this.note(runId, "root_thread_adopted", { threadId: found });
      return;
    }
    try {
      const head = await this.runtime.host.revParse(
        state.hostId,
        state.slicePath,
        "HEAD",
      );
      const provisioned = await this.sliceProvision(state, head)("root");
      const assignment =
        state.assignments.conductor ?? DEFAULT_ASSIGNMENTS.conductor!;
      const threadId = await this.runtime.spawnThread({
        projectId: state.projectId,
        role: "conductor",
        prompt: rootConductorPrompt(state, runId),
        title: `Ship ${state.slug}: команда`,
        hostId: state.hostId,
        worktreePath: provisioned.worktreePath,
        branch: provisioned.branch,
        assignment,
        visible: true,
        metadata: {
          shipRunId: runId,
          shipChipId: "root",
          shipPurpose: "root",
        },
      });
      state.rootThreadId = threadId;
      state.rootBriefedVersion = 2;
      this.note(runId, "root_thread_spawned", { threadId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.note(runId, "root_thread_error", { message });
    }
  }

  // ---------------------------------------------------------------- chips

  private async ensureChip(
    runId: string,
    state: RunState,
    spec: {
      prefix: string;
      role: RoleName;
      purpose: ChipPurpose;
      partId: string | null;
      prompt: string | ((env: { worktreePath: string; branch: string }) => string);
      title: string;
      assignment?: RoleAssignment;
      worktreePath?: string;
      branch?: string;
      provision?: (chipId: string) => Promise<{
        worktreePath: string;
        branch: string;
      }>;
    },
  ): Promise<ChipRow> {
    const existing = this.store
      .listChips(runId)
      .filter(
        (chip) =>
          chip.purpose === spec.purpose &&
          chip.partId === spec.partId &&
          chip.role === spec.role &&
          chip.meta.prefix === spec.prefix,
      )
      .at(-1);
    if (existing) return existing;
    const seq = state.chipCounter + 1;
    state.chipCounter = seq;
    const id = `${spec.prefix}-${String(seq).padStart(3, "0")}-${runId.replace(/^ship-/u, "")}`;
    let worktreePath = spec.worktreePath ?? "";
    let branch = spec.branch ?? "";
    if (spec.provision) {
      const provisioned = await spec.provision(id);
      worktreePath = provisioned.worktreePath;
      branch = provisioned.branch;
    }
    const promptText =
      typeof spec.prompt === "function"
        ? spec.prompt({ worktreePath, branch })
        : spec.prompt;
    const now = this.runtime.now();
    const assignment: RoleAssignment =
      spec.assignment ?? state.assignments[spec.role] ?? DEFAULT_ASSIGNMENTS[spec.role]!;
    const chip: ChipRow = {
      id,
      runId,
      role: spec.role,
      purpose: spec.purpose,
      partId: spec.partId,
      threadId: null,
      branch: branch || null,
      worktree: worktreePath || null,
      status: "spawning",
      attempts: 0,
      meta: {
        prefix: spec.prefix,
        prompt: promptText,
        title: spec.title,
        assignment,
        worktreePath,
        branch,
      },
      createdAt: now,
      updatedAt: now,
    };
    if(state.route){
      // Keep the owner of an in-flight dispatch addressable across a restart.
      const part=state.parts.find(p=>p.id===chip.partId);
      if(part && chip.purpose==="writer")part.writerChipId=id;
      if(part && chip.purpose==="part_review"){part.reviewChipId=id;part.status="reviewing"}
      if(state.plan && chip.purpose==="plan" && !chip.partId)state.plan.plannerChipId=id;
      if(state.plan && chip.purpose==="plan_review")state.plan.reviewChipId=id;
      if(state.finalReview && chip.purpose==="final_review")state.finalReview.chipId=id;
    }
    this.store.insertChip(chip);
    this.store.saveRunState(runId, state);
    return chip;
  }

  /** Отдельный git worktree для чипа от указанной версии среза. */
  private sliceProvision(state: RunState, baseRef: string) {
    return async (chipId: string) => {
      const worktreePath = `${state.worktreesRoot}/${state.slug}-${chipId}`;
      const branch = `ship/${state.slug}-c-${chipId}`;
      await this.runtime.host.worktreeAdd(
        state.hostId,
        state.repoPath,
        worktreePath,
        branch,
        baseRef,
      );
      return { worktreePath, branch };
    };
  }

  /** Продолжение работы части в новом worktree от текущей HEAD старого. */
  private async transferHead(state:RunState,part:PartState):Promise<string>{
    const path=part.worktree;
    if (!path) throw Error("Нет рабочей копии для передачи");
    const host=this.runtime.host;
    const status=await host.worktreeStatus?.(state.hostId,path);
    if(status?.dirty){
      const paths=status.paths;
      if(!paths?.length || paths.length!==status.files || illegalFiles(paths,part.ownedPaths).length ||
         paths.some(f=>/(^|\/)(?:\.env(?:\.|$)|\.ssh|credentials\.json|[^/]+\.pem$)/i.test(f) || f.startsWith(":")))
        throw Error("Нужно проверить состав изменений перед передачей. Рабочая копия сохранена");
      const saved=await host.commitAll(state.hostId,path,"Ship: сохранить изменения "+part.id+" при передаче",paths);
      const after=await host.worktreeStatus?.(state.hostId,path);
      if(!after || after.dirty || after.head!==saved.head)throw Error("Не удалось подтвердить сохранение изменений");
      return saved.head;
    }
    return host.revParse(state.hostId,path,"HEAD");
  }

  private async continueProvision(state:RunState,part:PartState){
    const head=part.worktree ? await this.transferHead(state,part) : part.headSha ?? part.baseSha ?? state.baseSha;
    return this.sliceProvision(state,head);
  }

  private async ensureChipSpawned(
    runId: string,
    state: RunState,
    chip: ChipRow,
  ): Promise<ChipRow | null> {
    if (this.config().systemPaused === true) return chip;
    if (chip.threadId !== null || chip.status==="failed") return chip;
    if(state.route&&this.store.effects.unresolved(runId).some(e=>e.id===chip.id))throw Error("Сначала сверить предыдущую выдачу");
    // Если бронь снята (например, общей паузой), запрашиваем её заново перед
    // спавном чипа, а не оставляем его навсегда в статусе spawning.
    if (!state.leases.some(l=>l.active)) {
      const lease = await this.ensureLease(
        runId,
        state,
        state.route ? 2 : Math.max(2, Math.min(4, state.maxParallel)),
      );
      if (lease === "wait") {
        this.note(runId, "spawn_wait_lease", { chipId: chip.id });
        this.store.saveRunState(runId, state);
        return chip;
      }
    }
    const recent = Number(chip.meta.spawnStartedAt ?? 0);
    if (this.runtime.now() - recent < 15_000) return chip;
    await this.spawnChip(runId, state, chip);
    return this.store.getChip(chip.id);
  }

  private async spawnChip(
    runId: string,
    state: RunState,
    chip: ChipRow,
  ): Promise<void> {
    try {
      const found = await this.runtime.findThreadByChip(runId, chip.id);
      if (
        found !== null &&
        state.route &&
        !this.store.effects.list(runId).some((e) => e.id === chip.id && e.thread === found)
      )
        throw Error("Нет подтверждения принадлежности потока");
      if (found !== null) {
        chip.threadId = found;
        chip.status = "running";
        this.store.updateChip(chip);
        return;
      }
      chip.meta.spawnStartedAt = this.runtime.now();
      this.store.updateChip(chip);
      const assignment =
        (chip.meta.assignment as RoleAssignment | undefined) ??
        state.assignments[chip.role] ??
        DEFAULT_ASSIGNMENTS[chip.role]!;
      if (state.route) {
        const deny = accessFailure(this.runtime.guarded, chip.role, assignment);
        if (deny) throw Error(deny);
        this.beginEffect(runId, state, chip.id, chip.purpose);
      }
      const threadId = await this.runtime.spawnThread({
        projectId: state.projectId,
        role: chip.role,
        ...(state.rootThreadId ? { parentThreadId: state.rootThreadId } : {}),
        prompt: String(chip.meta.prompt ?? ""),
        title: String(chip.meta.title ?? `Ship ${state.slug}: ${chip.role}`),
        hostId: state.hostId,
        worktreePath: String(chip.meta.worktreePath ?? state.slicePath),
        branch: String(chip.meta.branch ?? state.sliceBranch),
        assignment,
        visible: this.config().visible,
        ...(state.attachments && state.attachments.length > 0
          ? { attachments: promptAttachments(state.attachments) }
          : {}),
        metadata: {
          shipRunId: runId,
          shipChipId: chip.id,
          shipPurpose: chip.purpose,
          ...(chip.partId ? { shipPartId: chip.partId } : {}),
        },
      });
      if (state.route) this.store.effects.running(runId, chip.id, threadId);
      chip.threadId = threadId;
      chip.status = "running";
      this.store.updateChip(chip);
      if (state.route && this.store.getRun(runId)?.state.stage === "stop_requested") {
        await this.confirmStop(runId);
        return;
      }
      this.note(runId, "chip_spawned", {
        chipId: chip.id,
        role: chip.role,
        purpose: chip.purpose,
        partId: chip.partId,
        threadId,
      });
      this.runtime.publish(runId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state.route) {
        if(error instanceof NotSent){
          this.store.effects.notSent(runId,chip.id);
          chip.meta.spawnStartedAt=0;
          this.store.updateChip(chip);
          this.note(runId,"effect_not_sent",{chipId:chip.id,reason:message});
        }else{
          this.store.effects.unknown(runId, chip.id);
          const pending=this.store.effects.unresolved(runId).find(e=>e.id===chip.id);
          if(pending&&!pending.thread){
            const found=await this.discoverEffect(runId,chip.id);
            this.note(runId,"effect_reconciliation_required",{effectId:chip.id,match:found,automaticRetry:false});
          }
        }
        throw error;
      }
      chip.meta.spawnError = message;
      chip.meta.spawnStartedAt = 0;
      const attempts = Number(chip.meta.spawnAttempts ?? 0) + 1;
      chip.meta.spawnAttempts = attempts;
      this.store.updateChip(chip);
      this.note(runId, "chip_spawn_error", { chipId: chip.id, message });
      if (attempts >= 3 || (chip.purpose==="writer" && /HTTP 409.*checkout/i.test(message))) {
        chip.status = "failed";
        chip.meta.error = message;
        this.store.updateChip(chip);
      }
    }
  }

  // ---------------------------------------------------------------- советники и вопросы

  private async startConductor(
    runId: string,
    state: RunState,
    spec: {
      kind: ConductorKind;
      question?: string;
      resumeStage?: RunStage;
      partId?: string;
      chipId?: string;
      chipThreadId?: string;
      chipRole?: RoleName;
      chipPurpose?: string;
      options?: QuestionState["options"];
      summary?: string;
      findings?: Finding[];
      attempts?: number;
      causeKey?: string;
      writerOutput?: string;
      reviewSummary?: string;
    },
  ): Promise<void> {
    if (state.route?.rootFlow || !state.rootThreadId || !this.config().rootThreadEnabled) {
      await this.fallbackConductor(runId, state, {
        id: "none",
        marker: "",
        prompt: "",
        askedAt: this.runtime.now(),
        beforeOutput: "",
        timeoutMs: 0,
        ...spec,
        kind: spec.kind,
      });
      return;
    }
    const id = randomUUID().slice(0, 8);
    const prompt =
      spec.kind === "design"
        ? conductorDesignPrompt(state, id)
        : spec.kind === "plan_ready"
          ? conductorPlanReadyPrompt(state, id, spec.summary ?? "")
          : spec.kind === "part_approve"
            ? (() => {
                const part = state.parts.find(
                  (candidate) => candidate.id === spec.partId,
                );
                return part
                  ? conductorPartApprovePrompt(
                      state,
                      id,
                      part,
                      spec.writerOutput ?? "",
                      spec.reviewSummary ?? spec.summary ?? "",
                    )
                  : conductorQuestionPrompt(state, id, {
                      question: spec.summary ?? "",
                      resumeStage: state.stage,
                      ...(spec.partId ? { partId: spec.partId } : {}),
                    });
              })()
              : spec.kind === "plan_review"
                ? conductorPlanPrompt(state, id, {
                    findings: spec.findings ?? [],
                    summary: spec.summary ?? "",
                    attempts: spec.attempts ?? state.plan?.reviewAttempts ?? 1,
                  })
                : conductorQuestionPrompt(state, id, {
                    question: spec.question ?? "",
                    resumeStage: spec.resumeStage ?? state.stage,
                    ...(spec.partId ? { partId: spec.partId } : {}),
                    ...(spec.summary ? { summary: spec.summary } : {}),
                    ...(spec.chipRole ? { chipRole: spec.chipRole } : {}),
                    ...(spec.chipPurpose
                      ? { chipPurpose: spec.chipPurpose }
                      : {}),
                    ...(spec.options ? { options: spec.options } : {}),
                  });
    let beforeOutput = "";
    try {
      beforeOutput = await this.runtime.threadOutput(state.rootThreadId);
    } catch {
      beforeOutput = "";
    }
    const request: ConductorRequest = {
      id,
      kind: spec.kind,
      marker: `ship:conductor:${id}`,
      prompt,
      askedAt: this.runtime.now(),
      beforeOutput,
      timeoutMs: 120_000,
      ...(spec.question ? { question: spec.question } : {}),
      ...(spec.resumeStage ? { resumeStage: spec.resumeStage } : {}),
      ...(spec.partId ? { partId: spec.partId } : {}),
      ...(spec.chipId ? { chipId: spec.chipId } : {}),
      ...(spec.chipThreadId ? { chipThreadId: spec.chipThreadId } : {}),
      ...(spec.chipRole ? { chipRole: spec.chipRole } : {}),
      ...(spec.chipPurpose ? { chipPurpose: spec.chipPurpose } : {}),
      ...(spec.options ? { options: spec.options } : {}),
      ...(spec.summary ? { summary: spec.summary } : {}),
      ...(spec.findings ? { findings: spec.findings } : {}),
      ...(spec.attempts !== undefined ? { attempts: spec.attempts } : {}),
      ...(spec.causeKey ? { causeKey: spec.causeKey } : {}),
    };
    state.conductor = request;
    this.note(runId, "conductor_requested", {
      requestId: id,
      kind: spec.kind,
      summary: spec.summary ?? null,
      question: spec.question ?? null,
      partId: spec.partId ?? null,
    });
    this.store.saveRunState(runId, state);
    this.pending.add(runId);
  }

  private async tickConductor(
    runId: string,
    state: RunState,
  ): Promise<void> {
    const request = state.conductor;
    if (!request) return;
    if (!state.rootThreadId || !this.config().rootThreadEnabled) {
      state.conductor = undefined;
      await this.fallbackConductor(runId, state, request);
      return;
    }
    if (!request.sentAt) {
      try {
        await this.guardedSend(
          runId,
          state,
          state.rootThreadId,
          request.marker,
          request.prompt,
        );
        request.sentAt = this.runtime.now();
        this.store.saveRunState(runId, state);
        this.note(runId, "conductor_card_sent", {
          requestId: request.id,
          kind: request.kind,
        });
      } catch (error) {
        this.note(runId, "conductor_send_failed", {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
        state.conductor = undefined;
        await this.fallbackConductor(runId, state, request);
      }
      return;
    }
    if (request.reply === undefined) {
      if (this.runtime.now() - request.sentAt > request.timeoutMs) {
        this.note(runId, "conductor_timeout", {
          requestId: request.id,
          kind: request.kind,
        });
        state.conductor = undefined;
        await this.fallbackConductor(runId, state, request);
        return;
      }
      this.store.saveRunState(runId, state);
      return;
    }
    const reply = request.reply;
    const parsed = parseConductorReply(reply, request.id);
    state.conductor = undefined;
    this.note(runId, "conductor_reply", {
      requestId: request.id,
      kind: request.kind,
      action: parsed?.action ?? null,
      reason: parsed?.reason ?? request.error ?? null,
      outcome: request.outcome ?? null,
    });
    if (!parsed) {
      await this.fallbackConductor(runId, state, request);
      return;
    }
    await this.applyConductor(runId, state, request, parsed);
  }

  private async fallbackConductor(
    runId: string,
    state: RunState,
    request: ConductorRequest,
  ): Promise<void> {
    if (request.kind === "design") {
      this.openDesignGate(
        runId,
        state,
        "Дирижёр не дал применимого ответа по дизайну — решение за владельцем.",
      );
      return;
    }
    if (request.kind === "plan_review") {
      await this.openPlanGate(
        runId,
        state,
        "Дирижёр не дал применимого ответа по техплану — нужно решение владельца",
        request.summary ?? "",
        request.findings ?? state.plan?.findings ?? [],
      );
      return;
    }
    if (request.kind === "plan_ready") {
      this.note(runId, "plan_approved", {
        revision: state.plan?.revision ?? null,
        digest: state.plan?.digest ?? null,
        summary: request.summary ?? "",
        fallback: true,
      });
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (request.kind === "part_approve") {
      const part = request.partId
        ? state.parts.find((candidate) => candidate.id === request.partId)
        : undefined;
      if (part) {
        await this.mergeApprovedPart(runId, state, part);
        return;
      }
    }
    await this.openQuestionGate(runId, state, {
      question:
        request.question ??
        "Дирижёр не дал применимого ответа — вопрос владельцу.",
      kind: "chip",
      resumeStage: request.resumeStage ?? "wave",
      ...(request.partId ? { partId: request.partId } : {}),
      ...(request.chipId ? { chipId: request.chipId } : {}),
      ...(request.chipThreadId
        ? { chipThreadId: request.chipThreadId }
        : {}),
      ...(request.chipRole ? { chipRole: request.chipRole } : {}),
      ...(request.chipPurpose ? { chipPurpose: request.chipPurpose } : {}),
      ...(request.options ? { options: request.options } : {}),
      ...(request.summary ? { summary: request.summary } : {}),
    });
  }

  private async applyConductor(
    runId: string,
    state: RunState,
    request: ConductorRequest,
    parsed: {
      action: AdviceAction;
      reason: string;
      guidance?: string;
      question?: string;
      answer?: string;
    },
  ): Promise<void> {
    this.note(runId, "conductor_applied", {
      requestId: request.id,
      kind: request.kind,
      action: parsed.action,
      reason: parsed.reason,
      guidance: parsed.guidance ?? null,
      question: parsed.question ?? null,
    });
    if (parsed.action === "senior") {
      await this.startAdvice(runId, state, {
        kind: "senior",
        reason: parsed.reason || "Экономичный дирижёр передал вопрос стратегическому",
        resume:
          request.kind === "design"
            ? "design"
            : request.kind === "question"
              ? "question"
              : "plan_review",
        ...(request.partId ? { partId: request.partId } : {}),
        ...(request.findings ? { findings: request.findings } : {}),
        ...(request.summary ? { summary: request.summary } : {}),
        ...(request.attempts !== undefined ? { attempts: request.attempts } : {}),
        ...(request.causeKey ? { causeKey: request.causeKey } : {}),
        ...(request.question ? { question: request.question } : {}),
        ...(request.resumeStage ? { resumeStage: request.resumeStage } : {}),
        ...(request.chipId ? { chipIdForAnswer: request.chipId } : {}),
        ...(request.chipThreadId
          ? { chipThreadId: request.chipThreadId }
          : {}),
        ...(request.chipRole ? { chipRole: request.chipRole } : {}),
        ...(request.chipPurpose ? { chipPurpose: request.chipPurpose } : {}),
        ...(request.options ? { options: request.options } : {}),
      });
      return;
    }
    if (parsed.action === "stop") {
      state.error = `Дирижёр остановил работу: ${parsed.reason}`;
      state.resumeStage =
        request.kind === "design"
          ? "design"
          : request.kind === "question"
            ? (request.resumeStage ?? "wave")
            : "plan";
      state.stage = "stopped";
      await this.releaseLeases(state);
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      return;
    }
    const guidance = parsed.guidance ?? parsed.reason;
    if (request.kind === "design") {
      if (parsed.action === "replan") {
        state.design.revision += 1;
        state.design.proposals = [];
        state.design.feedback = guidance;
        state.design.gate = undefined;
        state.stage = "design";
        this.store.saveRunState(runId, state);
        this.note(runId, "design_replanned", {
          revision: state.design.revision,
          guidance,
        });
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      const note =
        parsed.question !== undefined
          ? `${parsed.reason ?? ""}${parsed.reason ? "\n" : ""}${parsed.question}`.trim()
          : guidance;
      this.openDesignGate(runId, state, note || undefined);
      return;
    }
    if (request.kind === "question") {
      if (parsed.action === "owner") {
        await this.openQuestionGate(runId, state, {
          question:
            parsed.question ??
            request.question ??
            "Нужно решение владельца по вопросу команды.",
          kind: "chip",
          resumeStage: request.resumeStage ?? "wave",
          ...(request.partId ? { partId: request.partId } : {}),
          ...(request.chipId ? { chipId: request.chipId } : {}),
          ...(request.chipThreadId
            ? { chipThreadId: request.chipThreadId }
            : {}),
          ...(request.chipRole ? { chipRole: request.chipRole } : {}),
          ...(request.chipPurpose ? { chipPurpose: request.chipPurpose } : {}),
          ...(request.options ? { options: request.options } : {}),
          ...(request.summary ? { summary: request.summary } : {}),
        });
        return;
      }
      const answer =
        parsed.answer ??
        parsed.guidance ??
        parsed.reason ??
        "Продолжай по своему усмотрению в пределах задачи.";
      await this.deliverChipAnswer(
        runId,
        state,
        {
          resumeStage: request.resumeStage ?? "wave",
          ...(request.partId ? { partId: request.partId } : {}),
          ...(request.chipId ? { chipId: request.chipId } : {}),
          ...(request.chipThreadId
            ? { chipThreadId: request.chipThreadId }
            : {}),
          answerKey: request.id,
        },
        answer,
      );
      return;
    }
    if (request.kind === "plan_ready") {
      if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
      const plan = state.plan;
      if (parsed.action === "replan") {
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
        plan.strategicGuidance = guidance;
        state.stage = "plan";
        this.store.saveRunState(runId, state);
        this.note(runId, "plan_replanned", {
          revision: plan.revision,
          guidance,
          by: "conductor",
        });
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      if (parsed.action === "owner") {
        await this.openPlanGate(
          runId,
          state,
          parsed.reason || "Дирижёр вынес вопрос по плану владельцу",
          parsed.question ?? parsed.reason ?? "",
          [],
        );
        return;
      }
      this.note(runId, "plan_approved", {
        revision: plan.revision,
        digest: plan.digest ?? null,
        summary: request.summary ?? "",
        conductorReason: parsed.reason ?? null,
      });
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (request.kind === "part_approve") {
      const part = request.partId
        ? state.parts.find((candidate) => candidate.id === request.partId)
        : undefined;
      if (!part) {
        await this.fail(
          runId,
          state,
          `Дирижёр ссылается на неизвестную часть ${request.partId ?? "?"}`,
          "wave",
        );
        return;
      }
      if (parsed.action === "replan") {
        await this.replanPart(
          runId,
          state,
          part,
          guidance,
          request.findings ?? part.findings ?? [],
        );
        return;
      }
      if (parsed.action === "owner") {
        await this.openPartGate(
          runId,
          state,
          part,
          parsed.question ?? parsed.reason ?? `Дирижёр вынес вопрос по части ${part.id}`,
          request.findings ?? part.findings,
        );
        return;
      }
      await this.mergeApprovedPart(runId, state, part);
      return;
    }
    // plan_review
    if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
    const plan = state.plan;
    if (parsed.action === "replan") {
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
      plan.strategicGuidance = guidance;
      state.stage = "plan";
      this.store.saveRunState(runId, state);
      this.note(runId, "plan_replanned", {
        revision: plan.revision,
        guidance,
      });
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (parsed.action === "owner") {
      const question =
        parsed.question ??
        parsed.reason ??
        "Нужно решение владельца по техплану.";
      const gate = this.createGate(runId, "advice_question", {
        slug: state.slug,
        task: state.task,
        kind: "conductor",
        reason: parsed.reason,
        question,
        summary: request.summary ?? null,
        findings: request.findings ?? [],
        partId: null,
        ...(request.options ? { options: request.options } : {}),
      });
      state.question = {
        gateId: gate.id,
        kind: "advice",
        question,
        resumeStage: "plan",
        ...(request.summary ? { summary: request.summary } : {}),
        ...(request.options ? { options: request.options } : {}),
        advice: {
          resume: "plan_review",
          ...(request.findings ? { findings: request.findings } : {}),
          ...(request.attempts !== undefined
            ? { attempts: request.attempts }
            : {}),
          ...(request.causeKey ? { causeKey: request.causeKey } : {}),
          ...(request.summary ? { summary: request.summary } : {}),
        },
      };
      state.stage = "question_gate";
      this.store.saveRunState(runId, state);
      this.note(runId, "question_gate_opened", {
        gateId: gate.id,
        kind: "advice",
        resumeStage: "plan",
        partId: null,
      });
      this.runtime.publish(runId);
      return;
    }
    await this.returnPlanToPlanner(
      runId,
      state,
      plan,
      request.findings ?? plan.findings ?? [],
      request.summary ?? "",
      guidance,
    );
  }

  private findQuestionChip(
    runId: string,
    chipId?: string,
    chipThreadId?: string,
  ): ChipRow | null {
    if (chipId) return this.store.getChip(chipId);
    if (!chipThreadId) return null;
    return (
      this.store.listChips(runId).find((chip) => chip.threadId === chipThreadId) ??
      null
    );
  }

  private isExternalPartFinding(
    state: RunState,
    part: PartState,
    finding: Finding,
  ): boolean {
    if (!finding.file || part.ownedPaths.length === 0) return false;
    if (pathAllowed(finding.file, part.ownedPaths)) return false;
    return state.parts.some(
      (candidate) =>
        candidate.id !== part.id &&
        candidate.ownedPaths.length > 0 &&
        pathAllowed(finding.file!, candidate.ownedPaths),
    );
  }

  private isReviewPurpose(purpose: string | undefined): boolean {
    return (
      purpose === "part_review" ||
      purpose === "plan_review" ||
      purpose === "final_review"
    );
  }

  private questionAnswerText(chip: ChipRow | null, answer: string): string {
    if (chip && this.isReviewPurpose(chip.purpose)) {
      return [
        `Ответ владельца/дирижёра: ${answer}`,
        "Ты ревьюер. Только чтение: файлы не меняй, ничего не коммить, код не исправляй.",
        "Если нужны исправления — перечисли их в findings и верни итоговый JSON-блок вердикта (APPROVE или REQUEST_CHANGES) без поля question.",
      ].join("\n");
    }
    return [
      `Ответ владельца/дирижёра: ${answer}`,
      "Продолжи работу по исходному заданию и верни итоговый JSON-блок.",
    ].join("\n");
  }

  private restorePartAfterQuestion(
    state: RunState,
    partId: string | undefined,
    chip: ChipRow | null,
  ): void {
    if (!partId) return;
    const part = state.parts.find((candidate) => candidate.id === partId);
    if (!part) return;
    part.status = chip?.purpose === "part_review" ? "reviewing" : "writing";
  }

  private async reviewWorktreeMutation(
    state: RunState,
    chip: ChipRow,
    expectedHead?: string,
  ): Promise<{
    mutated: boolean;
    head?: string;
    dirty?: boolean;
    files?: number;
  }> {
    if (!chip.worktree) return { mutated: false };
    let status: { head: string; dirty: boolean; files: number; paths?: string[] } | null = null;
    if (this.runtime.host.worktreeStatus) {
      try {
        status = await this.runtime.host.worktreeStatus(
          state.hostId,
          chip.worktree,
        );
      } catch {
        status = null;
      }
    }
    const expected = expectedHead;
    const head =
      status?.head ??
      (expected
        ? ((await this.safeRevParse(state.hostId, chip.worktree, "HEAD")) ??
          undefined)
        : undefined);
    const dirty = status?.dirty === true;
    const headChanged = Boolean(expected && head && head !== expected);
    return {
      mutated: dirty || headChanged,
      ...(head ? { head } : {}),
      dirty,
      ...(status ? { files: status.files } : {}),
    };
  }

  private async rejectReviewMutation(
    runId: string,
    state: RunState,
    chip: ChipRow,
    part?: PartState,
    expectedHead?: string,
  ): Promise<boolean> {
    if (!this.isReviewPurpose(chip.purpose)) return false;
    const check = await this.reviewWorktreeMutation(
      state,
      chip,
      expectedHead ?? part?.reviewedSha,
    );
    if (!check.mutated) return false;
    let preservedCommit: string | null = null;
    if (check.dirty && chip.worktree) {
      try {
        const saved = await this.runtime.host.commitAll(
          state.hostId,
          chip.worktree,
          `Ship: сохранить изменения ревьюера ${chip.id} перед отклонением`,
        );
        if (saved.committed) preservedCommit = saved.head;
      } catch (error) {
        this.note(runId, "review_mutation_preserve_error", {
          chipId: chip.id,
          partId: chip.partId ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.note(runId, "review_mutation_rejected", {
      chipId: chip.id,
      role: chip.role,
      purpose: chip.purpose,
      partId: chip.partId ?? null,
      expected: part?.reviewedSha ?? null,
      head: check.head ?? null,
      dirty: check.dirty === true,
      files: check.files ?? null,
      preservedCommit,
      branch: chip.branch ?? null,
    });
    const reason =
      chip.purpose === "part_review" && part
        ? `Ревьюер части ${part.id} изменил проверяемый код — ревью отклонено; правки ревьюера сохранены${preservedCommit ? ` в ветке ${chip.branch ?? chip.id} (${preservedCommit.slice(0, 12)})` : ""}. Замечания должен вносить исполнитель.`
        : `Ревьюер изменил проверяемый код — ревью отклонено${preservedCommit ? `; правки сохранены (${preservedCommit.slice(0, 12)})` : ""}.`;
    if (chip.purpose === "part_review" && part) {
      await this.openPartGate(runId, state, part, reason);
    } else if (chip.purpose === "plan_review") {
      await this.openPlanGate(runId, state, reason, "", []);
    } else {
      await this.fail(runId, state, reason, "final_review");
    }
    return true;
  }

  private async deliverChipAnswer(
    runId: string,
    state: RunState,
    context: {
      resumeStage: RunStage;
      partId?: string;
      chipId?: string;
      chipThreadId?: string;
      answerKey: string;
    },
    answer: string,
  ): Promise<void> {
    const chip = this.findQuestionChip(
      runId,
      context.chipId,
      context.chipThreadId,
    );
    const chipThreadId = context.chipThreadId ?? chip?.threadId ?? undefined;
    if (chipThreadId) {
      await this.guardedSend(
        runId,
        state,
        chipThreadId,
        `ship:${runId}:answer:${context.answerKey}`,
        this.questionAnswerText(chip, answer),
      );
    }
    if (chip) {
      chip.status = "running";
      chip.meta.output = "";
      if (typeof chip.meta.lastQuestionDigest === "string") {
        chip.meta.answeredQuestionDigest = chip.meta.lastQuestionDigest;
      }
      this.store.updateChip(chip);
    }
    if (context.resumeStage === "wave" && context.partId) {
      this.restorePartAfterQuestion(state, context.partId, chip);
    }
    state.stage = context.resumeStage;
    this.store.saveRunState(runId, state);
    this.note(runId, "question_answered", {
      resumeStage: context.resumeStage,
      partId: context.partId ?? null,
      chipId: context.chipId ?? chip?.id ?? null,
      answerDigest: digestOf(answer).slice(0, 16),
    });
    this.runtime.publish(runId);
    this.pending.add(runId);
  }

  private async requestChipQuestion(
    runId: string,
    state: RunState,
    question: Omit<QuestionState, "gateId">,
  ): Promise<void> {
    const chip = this.findQuestionChip(
      runId,
      question.chipId,
      question.chipThreadId,
    );
    const questionDigest = digestOf(
      `${question.question.trim()}\n${JSON.stringify(question.options ?? [])}`,
    );
    if (
      chip &&
      this.isReviewPurpose(chip.purpose) &&
      chip.meta.answeredQuestionDigest === questionDigest
    ) {
      const repeatText = `Ревьюер повторяет один и тот же вопрос после ответа: ${question.question.slice(0, 500)}`;
      if (chip.purpose === "part_review" && question.partId) {
        const part = state.parts.find((candidate) => candidate.id === question.partId);
        if (part) {
          await this.openPartGate(runId, state, part, repeatText);
          return;
        }
      }
      if (chip.purpose === "plan_review") {
        await this.openPlanGate(runId, state, repeatText, "", []);
        return;
      }
      if (chip.purpose === "final_review") {
        await this.fail(runId, state, repeatText, "final_review");
        return;
      }
    }
    if (chip) {
      chip.meta.lastQuestionDigest = questionDigest;
      this.store.updateChip(chip);
    }
    const enriched: Omit<QuestionState, "gateId"> = {
      ...question,
      ...(question.chipRole ?? chip?.role
        ? { chipRole: question.chipRole ?? chip?.role }
        : {}),
      ...(question.chipPurpose ?? chip?.purpose
        ? { chipPurpose: question.chipPurpose ?? chip?.purpose }
        : {}),
    };
    if (!state.route?.rootFlow && this.config().rootThreadEnabled && state.rootThreadId) {
      await this.startConductor(runId, state, {
        kind: "question",
        question: enriched.question,
        resumeStage: enriched.resumeStage,
        ...(enriched.partId ? { partId: enriched.partId } : {}),
        ...(enriched.chipId ? { chipId: enriched.chipId } : {}),
        ...(enriched.chipThreadId
          ? { chipThreadId: enriched.chipThreadId }
          : {}),
        ...(enriched.chipRole ? { chipRole: enriched.chipRole } : {}),
        ...(enriched.chipPurpose
          ? { chipPurpose: enriched.chipPurpose }
          : {}),
        ...(enriched.options ? { options: enriched.options } : {}),
        ...(enriched.summary ? { summary: enriched.summary } : {}),
      });
      return;
    }
    await this.openQuestionGate(runId, state, enriched);
  }

  private async startAdvice(
    runId: string,
    state: RunState,
    spec: {
      kind: AdviceKind;
      reason: string;
      resume: AdviceResume;
      partId?: string;
      findings?: Finding[];
      summary?: string;
      attempts?: number;
      causeKey?: string;
      question?: string;
      resumeStage?: RunStage;
      chipIdForAnswer?: string;
      chipThreadId?: string;
      chipRole?: RoleName;
      chipPurpose?: string;
      options?: QuestionState["options"];
    },
  ): Promise<void> {
    const advice: AdviceState = {
      kind: spec.kind,
      reason: spec.reason,
      chipId: "",
      createdAt: this.runtime.now(),
      resume: spec.resume,
      ...(spec.partId ? { partId: spec.partId } : {}),
      ...(spec.findings ? { findings: spec.findings } : {}),
      ...(spec.summary ? { summary: spec.summary } : {}),
      ...(spec.attempts !== undefined ? { attempts: spec.attempts } : {}),
      ...(spec.causeKey ? { causeKey: spec.causeKey } : {}),
      ...(spec.question ? { question: spec.question } : {}),
      ...(spec.resumeStage ? { resumeStage: spec.resumeStage } : {}),
      ...(spec.chipIdForAnswer
        ? { chipIdForAnswer: spec.chipIdForAnswer }
        : {}),
      ...(spec.chipThreadId ? { chipThreadId: spec.chipThreadId } : {}),
      ...(spec.chipRole ? { chipRole: spec.chipRole } : {}),
      ...(spec.chipPurpose ? { chipPurpose: spec.chipPurpose } : {}),
      ...(spec.options ? { options: spec.options } : {}),
    };
    state.advice = advice;
    this.note(runId, "advice_requested", {
      kind: advice.kind,
      reason: advice.reason,
      resume: advice.resume,
      partId: advice.partId ?? null,
      attempts: advice.attempts ?? null,
      causeKey: advice.causeKey ?? null,
    });
    this.store.saveRunState(runId, state);
    this.pending.add(runId);
  }

  private async tickAdvice(runId: string, state: RunState): Promise<void> {
    const advice = state.advice;
    if (!advice) return;
    let chip = advice.chipId !== "" ? this.store.getChip(advice.chipId) : null;
    if (!chip) {
      const sliceHead =
        (await this.safeRevParse(state.hostId, state.slicePath, "HEAD")) ??
        state.baseSha;
      const role: RoleName = advice.kind === "economic" ? "conductor" : "senior";
      const created = await this.ensureChip(runId, state, {
        prefix: `advice-${advice.kind}-${advice.resume}-${advice.partId ?? "plan"}-n${state.chipCounter + 1}`,
        role,
        purpose: "advice",
        partId: advice.partId ?? null,
        prompt: advicePrompt(state, advice.kind, advice.reason, {
          ...(advice.partId ? { partId: advice.partId } : {}),
          ...(advice.findings ? { findings: advice.findings } : {}),
          ...(advice.summary ? { summary: advice.summary } : {}),
          ...(advice.attempts !== undefined ? { attempts: advice.attempts } : {}),
          ...(advice.causeKey ? { causeKey: advice.causeKey } : {}),
          ...(advice.question ? { question: advice.question } : {}),
          ...(advice.chipRole ? { chipRole: advice.chipRole } : {}),
          ...(advice.chipPurpose ? { chipPurpose: advice.chipPurpose } : {}),
          ...(advice.options ? { options: advice.options } : {}),
        }),
        title: `Ship ${state.slug}: ${advice.kind === "economic" ? "экономичный дирижёр" : "стратегический советник"} (${advice.resume})`,
        provision: this.sliceProvision(state, sliceHead),
      });
      advice.chipId = created.id;
      this.store.saveRunState(runId, state);
      chip = await this.ensureChipSpawned(runId, state, created);
    } else {
      chip = await this.ensureChipSpawned(runId, state, chip);
    }
    if (!chip) return;
    if (chip.status === "failed") {
      this.note(runId, "advice_failed", {
        kind: advice.kind,
        chipId: chip.id,
        error: String(chip.meta.error ?? ""),
        failureKind: String(chip.meta.failureKind ?? "unknown"),
      });
      state.advice = undefined;
      await this.fallbackAdvice(runId, state, advice);
      return;
    }
    if (chip.status !== "done") {
      this.store.saveRunState(runId, state);
      return;
    }
    const text = String(chip.meta.output ?? "");
    const parsed = parseAdvice(text);
    this.note(runId, "advice_received", {
      kind: advice.kind,
      chipId: chip.id,
      action: parsed?.action ?? null,
      reason: parsed?.reason ?? null,
      textDigest: digestOf(text).slice(0, 16),
    });
    if (parsed === null) {
      state.advice = undefined;
      await this.fallbackAdvice(runId, state, advice);
      return;
    }
    await this.applyAdvice(runId, state, advice, parsed);
  }

  private async fallbackAdvice(
    runId: string,
    state: RunState,
    advice: AdviceState,
  ): Promise<void> {
    if (advice.resume === "plan_review") {
      await this.openPlanGate(
        runId,
        state,
        `Советник (${advice.kind}) не дал применимого ответа — нужно решение владельца`,
        advice.summary ?? advice.reason,
        advice.findings ?? state.plan?.findings ?? [],
      );
      return;
    }
    if (advice.resume === "plan_ready") {
      this.note(runId, "plan_approved", {
        revision: state.plan?.revision ?? null,
        digest: state.plan?.digest ?? null,
        summary: advice.summary ?? "",
        fallback: true,
      });
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (advice.resume === "part_approve") {
      const partByAdvice = advice.partId
        ? state.parts.find((candidate) => candidate.id === advice.partId)
        : undefined;
      if (partByAdvice) {
        await this.mergeApprovedPart(runId, state, partByAdvice);
        return;
      }
    }
    if (advice.resume === "design") {
      this.openDesignGate(
        runId,
        state,
        `Советник (${advice.kind}) не дал ответа — решение за владельцем.`,
      );
      return;
    }
    if (advice.resume === "question") {
      await this.openQuestionGate(runId, state, {
        question:
          advice.question ??
          advice.reason ??
          "Советник не дал ответа — вопрос владельцу.",
        kind: "chip",
        resumeStage: advice.resumeStage ?? "wave",
        ...(advice.partId ? { partId: advice.partId } : {}),
        ...(advice.chipIdForAnswer
          ? { chipId: advice.chipIdForAnswer }
          : {}),
        ...(advice.chipThreadId
          ? { chipThreadId: advice.chipThreadId }
          : {}),
        ...(advice.options ? { options: advice.options } : {}),
        ...(advice.summary ? { summary: advice.summary } : {}),
      });
      return;
    }
    const part = advice.partId
      ? state.parts.find((candidate) => candidate.id === advice.partId)
      : undefined;
    if (!part) {
      await this.fail(
        runId,
        state,
        `Советник не дал ответа, часть ${advice.partId ?? "?"} не найдена`,
        "wave",
      );
      return;
    }
    await this.openPartGate(
      runId,
      state,
      part,
      `Советник (${advice.kind}) не дал применимого ответа по части ${part.id}`,
      advice.findings ?? part.findings,
    );
  }

  private async applyAdvice(
    runId: string,
    state: RunState,
    advice: AdviceState,
    parsed: {
      action: AdviceAction;
      reason: string;
      question?: string;
      guidance?: string;
    },
  ): Promise<void> {
    state.advice = undefined;
    this.note(runId, "advice_applied", {
      kind: advice.kind,
      chipId: advice.chipId,
      action: parsed.action,
      reason: parsed.reason,
      guidance: parsed.guidance ?? null,
      question: parsed.question ?? null,
    });
    if (parsed.action === "senior" && advice.kind === "economic") {
      await this.startAdvice(runId, state, {
        kind: "senior",
        reason: parsed.reason || advice.reason,
        resume: advice.resume,
        ...(advice.partId ? { partId: advice.partId } : {}),
        ...(advice.findings ? { findings: advice.findings } : {}),
        ...(advice.summary ? { summary: advice.summary } : {}),
        ...(advice.attempts !== undefined ? { attempts: advice.attempts } : {}),
        ...(advice.causeKey ? { causeKey: advice.causeKey } : {}),
        ...(advice.question ? { question: advice.question } : {}),
        ...(advice.resumeStage ? { resumeStage: advice.resumeStage } : {}),
        ...(advice.chipIdForAnswer
          ? { chipIdForAnswer: advice.chipIdForAnswer }
          : {}),
        ...(advice.chipThreadId
          ? { chipThreadId: advice.chipThreadId }
          : {}),
        ...(advice.options ? { options: advice.options } : {}),
      });
      return;
    }
    if (parsed.action === "stop") {
      state.error = `Советник остановил работу: ${parsed.reason}`;
      state.resumeStage =
        advice.resume === "design"
          ? "design"
          : advice.resume === "question"
            ? (advice.resumeStage ?? "wave")
            : advice.resume === "plan_review"
              ? "plan"
              : "wave";
      state.stage = "stopped";
      await this.releaseLeases(state);
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      return;
    }
    if (parsed.action === "owner") {
      const question =
        parsed.question ??
        parsed.reason ??
        "Нужно решение владельца по исключению в задаче Ship.";
      if (advice.resume === "design") {
        this.openDesignGate(
          runId,
          state,
          `${parsed.reason ?? ""}${parsed.reason ? "\n" : ""}${question}`.trim(),
        );
        return;
      }
      if (advice.resume === "question") {
        await this.openQuestionGate(runId, state, {
          question,
          kind: "chip",
          resumeStage: advice.resumeStage ?? "wave",
          ...(advice.partId ? { partId: advice.partId } : {}),
          ...(advice.chipIdForAnswer
            ? { chipId: advice.chipIdForAnswer }
            : {}),
          ...(advice.chipThreadId
            ? { chipThreadId: advice.chipThreadId }
            : {}),
          ...(advice.options ? { options: advice.options } : {}),
          ...(advice.summary ? { summary: advice.summary } : {}),
        });
        return;
      }
      if (advice.resume === "plan_ready") {
        await this.openPlanGate(
          runId,
          state,
          parsed.reason || "Советник вынес вопрос по плану владельцу",
          question,
          advice.findings ?? [],
        );
        return;
      }
      if (advice.resume === "part_approve") {
        const partByOwner = advice.partId
          ? state.parts.find((candidate) => candidate.id === advice.partId)
          : undefined;
        if (partByOwner) {
          await this.openPartGate(
            runId,
            state,
            partByOwner,
            parsed.reason ?? question,
            advice.findings ?? partByOwner.findings,
          );
          return;
        }
      }
      const gate = this.createGate(runId, "advice_question", {
        slug: state.slug,
        task: state.task,
        kind: advice.kind,
        reason: parsed.reason,
        question,
        summary: advice.summary ?? null,
        findings: advice.findings ?? [],
        partId: advice.partId ?? null,
        ...(advice.options ? { options: advice.options } : {}),
      });
      state.question = {
        gateId: gate.id,
        kind: "advice",
        question,
        resumeStage: advice.resume === "plan_review" ? "plan" : "wave",
        ...(advice.summary ? { summary: advice.summary } : {}),
        ...(advice.options ? { options: advice.options } : {}),
        ...(advice.partId ? { partId: advice.partId } : {}),
        advice: {
          resume: advice.resume,
          ...(advice.findings ? { findings: advice.findings } : {}),
          ...(advice.attempts !== undefined ? { attempts: advice.attempts } : {}),
          ...(advice.partId ? { partId: advice.partId } : {}),
          ...(advice.causeKey ? { causeKey: advice.causeKey } : {}),
          ...(advice.summary ? { summary: advice.summary } : {}),
          ...(advice.question ? { question: advice.question } : {}),
          ...(advice.resumeStage ? { resumeStage: advice.resumeStage } : {}),
          ...(advice.chipIdForAnswer
            ? { chipIdForAnswer: advice.chipIdForAnswer }
            : {}),
          ...(advice.chipThreadId
            ? { chipThreadId: advice.chipThreadId }
            : {}),
          ...(advice.options ? { options: advice.options } : {}),
        },
      };
      state.stage = "question_gate";
      this.store.saveRunState(runId, state);
      this.note(runId, "question_gate_opened", {
        gateId: gate.id,
        kind: "advice",
        resumeStage: state.question.resumeStage,
        partId: advice.partId ?? null,
      });
      this.runtime.publish(runId);
      return;
    }
    if (advice.resume === "design") {
      const guidance = parsed.guidance ?? parsed.reason;
      if (parsed.action === "replan") {
        state.design.revision += 1;
        state.design.proposals = [];
        state.design.feedback = guidance;
        state.design.gate = undefined;
        state.stage = "design";
        this.store.saveRunState(runId, state);
        this.note(runId, "design_replanned", {
          revision: state.design.revision,
          guidance,
        });
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      this.openDesignGate(runId, state, guidance);
      return;
    }
    if (advice.resume === "question") {
      await this.deliverChipAnswer(
        runId,
        state,
        {
          resumeStage: advice.resumeStage ?? "wave",
          ...(advice.partId ? { partId: advice.partId } : {}),
          ...(advice.chipIdForAnswer
            ? { chipId: advice.chipIdForAnswer }
            : {}),
          ...(advice.chipThreadId
            ? { chipThreadId: advice.chipThreadId }
            : {}),
          answerKey: `advice-${advice.chipId}`,
        },
        parsed.guidance ?? parsed.reason ?? "Продолжай по своему усмотрению.",
      );
      return;
    }
    if (advice.resume === "plan_ready") {
      if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
      const plan = state.plan;
      const guidance = parsed.guidance ?? parsed.reason;
      if (parsed.action === "replan") {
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
        plan.strategicGuidance = guidance;
        state.stage = "plan";
        this.store.saveRunState(runId, state);
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      this.note(runId, "plan_approved", {
        revision: plan.revision,
        digest: plan.digest ?? null,
        summary: advice.summary ?? "",
        advisorReason: parsed.reason ?? null,
      });
      state.stage = "wave";
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (advice.resume === "part_approve") {
      const partByApprove = advice.partId
        ? state.parts.find((candidate) => candidate.id === advice.partId)
        : undefined;
      if (!partByApprove) {
        await this.fail(
          runId,
          state,
          `Советник ссылается на неизвестную часть ${advice.partId ?? "?"}`,
          "wave",
        );
        return;
      }
      if (parsed.action === "replan") {
        await this.replanPart(
          runId,
          state,
          partByApprove,
          parsed.guidance ?? parsed.reason,
          advice.findings ?? partByApprove.findings ?? [],
        );
        return;
      }
      await this.mergeApprovedPart(runId, state, partByApprove);
      return;
    }
    if (advice.resume === "plan_review") {
      if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
      const plan = state.plan;
      const guidance = parsed.guidance ?? parsed.reason;
      if (parsed.action === "replan") {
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
        plan.strategicGuidance = guidance;
        state.stage = "plan";
        this.store.saveRunState(runId, state);
        this.note(runId, "plan_replanned", {
          revision: plan.revision,
          guidance,
        });
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
      await this.returnPlanToPlanner(
        runId,
        state,
        plan,
        advice.findings ?? plan.findings ?? [],
        advice.summary ?? "",
        guidance,
      );
      return;
    }
    const part = advice.partId
      ? state.parts.find((candidate) => candidate.id === advice.partId)
      : undefined;
    if (!part) {
      await this.fail(
        runId,
        state,
        `Советник ссылается на неизвестную часть ${advice.partId ?? "?"}`,
        "wave",
      );
      return;
    }
    const guidance = parsed.guidance ?? parsed.reason;
    if (parsed.action === "replan") {
      await this.replanPart(
        runId,
        state,
        part,
        guidance,
        advice.findings ?? part.findings ?? [],
      );
      return;
    }
    await this.continuePartWith(
      runId,
      state,
      part,
      advice.findings ?? part.findings ?? [],
      advice.summary ?? "",
      guidance,
      true,
    );
  }

  /** Recover a private slice only from a saved SHA or an exact two-parent merge. */
  private async verifyIntegration(runId:string,state:RunState):Promise<void>{
    const route=state.route!;
    const intent=route.integration!;
    const part=state.parts.find(p=>p.id===intent.partId);
    if(!part || part.reviewedSha!==intent.writer || route.candidate!==intent.before)
      throw Error("Разошлись намерение и проверенная версия части");
    if((await this.checkAdmission(runId,state,"verify"))==="wait")return;
    if((await this.ensureLease(runId,state,2))==="wait"){
      this.store.saveRunState(runId,state);return;
    }
    const read=(ref:string)=>this.runtime.host.revParse(state.hostId,state.slicePath,ref);
    const head=await read("HEAD");
    if(!intent.merged){
      if(head===intent.before)throw Error("Слияние не подтверждено. Сверьте срез и выполните повторную проверку после восстановления коммита.");
      const parents=(await read(head+"^@")).trim().split(/\s+/);
      if(parents.length!==2 || parents[0]!==intent.before || parents[1]!==intent.writer)
        throw Error("Неизвестное изменение среза. Восстановите ожидаемый merge и повторите сверку.");
      intent.merged=head;
      this.store.saveRunState(runId,state);
      this.note(runId,"merge_recovered",{...intent});
    }
    if(head!==intent.merged)throw Error("HEAD среза отличается от сохранённого merge "+intent.merged);
    await verifyCandidate(this.runtime.guarded!,state,head);
    if(await read("HEAD")!==head)throw Error("Срез изменился во время Verify");
    this.assertDispatch(runId);
    if(intent.debt){
      const debt=history(state,part).debt;
      if(!debt||debt.sha!==intent.writer)throw Error("Долг не соответствует версии");
      debt.integrated=head;
    }
    route.candidate=head;
    route.accepted[part.id]=intent.writer;
    delete route.integration;
    part.status="integrated";part.integratedAt=this.runtime.now();part.headSha=head;part.findings=[];
    state.stage="wave";state.failure=undefined;
    this.store.saveRunState(runId,state);
    this.note(runId,"part_integrated",{partId:part.id,head,reviewedSha:intent.writer,branch:part.branch});
    this.pending.add(runId);
  }

  private async mergeApprovedPart(
    runId: string,
    state: RunState,
    part: PartState,
    pinned?:string,
  ): Promise<"return" | "continue"> {
    if (
      !part.reviewedSha ||
      !part.worktree ||
      (await this.safeRevParse(state.hostId, part.worktree, "HEAD")) !== part.reviewedSha
    ) {
      await this.openPartGate(runId, state, part, "SHA перед слиянием не подтверждён");
      return "return";
    }
    if (state.route) {
      if (
        state.route.review &&
        !history(state, part).reviews.some(
          (r) =>
            r.sha === part.reviewedSha &&
            (classify(r.verdict) === "pass" || (pinned && classify(r.verdict) === "debt")),
        )
      )
        throw Error("Нет вердикта по применяемой версии");
      this.assertDispatch(runId);
      if (
        state.route.candidate !==
        (await this.safeRevParse(state.hostId, state.slicePath, "HEAD"))
      )
        throw Error("Кандидат изменился перед слиянием");
      await verifyCandidate(this.runtime.guarded!, state, part.reviewedSha, part);
      this.assertDispatch(runId);
    }
    if(state.route){
      if(state.route.integration || !state.route.candidate)throw Error("Не завершена предыдущая интеграция");
      state.route.integration={before:state.route.candidate,partId:part.id,writer:part.reviewedSha,debt:!!pinned};
      this.store.saveRunState(runId,state);
      this.note(runId,"merge_intent",{...state.route.integration});
    }
    const merged = await this.runtime.host.mergeBranch(
      state.hostId,
      state.slicePath,
      part.reviewedSha,
      `Ship ${state.slug}: слить ${part.id}`,
    );
    if(state.route){
      if(!merged.merged || !merged.head)throw Error("Слияние не подтверждено. Нужна сверка Git: "+merged.output.slice(0,500));
      state.route.integration!.merged=merged.head;
      this.store.saveRunState(runId,state);
      this.note(runId,"merge_pending_verify",{...state.route.integration});
      await this.verifyIntegration(runId,state);
      return "return";
    }
    if (pinned) {
      const h = history(state, part);
      if (!merged.merged) {
        await this.openPartGate(
          runId,
          state,
          part,
          "Интеграция не выполнена: " + merged.output,
        );
        return "return";
      }
      for (const cmd of new Set([...state.verifyCommands, ...part.verify])) {
        const result = await this.runtime.host.runCommand(
          state.hostId,
          state.slicePath,
          cmd,
          this.config().verifyTimeoutMs,
        );
        if (result.timedOut || result.exitCode !== 0) {
          await this.openPartGate(
            runId,
            state,
            part,
            "Срез после слияния не прошёл " + cmd,
          );
          return "return";
        }
      }
      if (
        (await this.safeRevParse(state.hostId, state.slicePath, "HEAD")) !==
        merged.head
      ) {
        await this.openPartGate(
          runId,
          state,
          part,
          "Изменился SHA среза после интеграции",
        );
        return "return";
      }
      if (h.debt) h.debt.integrated = merged.head;
    }
    if (merged.merged) {
      part.status = "integrated";
      part.headSha = merged.head;
      part.integratedAt = this.runtime.now();
      part.findings = [];
      this.note(runId, "part_integrated", {
        partId: part.id,
        head: merged.head,
        reviewedSha: part.reviewedSha ?? null,
        branch: part.branch,
      });
      this.store.saveRunState(runId, state);
      this.pending.add(runId);
      return "continue";
    }
    if (merged.conflict) {
      part.attempts += 1;
      await this.requestFix(
        runId,
        state,
        part,
        "merge",
        [{ text: `Конфликт слияния ветки ${part.branch} в срез` }],
        merged.output,
      );
      return "return";
    }
    await this.fail(
      runId,
      state,
      `Слияние ${part.id} не удалось: ${merged.output.slice(0, 600)}`,
      "wave",
    );
    return "return";
  }

  private async notifyConductor(
    runId: string,
    state: RunState,
    text: string,
  ): Promise<void> {
    if (!this.config().rootThreadEnabled || !state.rootThreadId || state.reviewOptions?.singlePass) return;
    try {
      await this.guardedSend(
        runId,
        state,
        state.rootThreadId,
        `ship:notice:${runId}:${digestOf(text).slice(0, 8)}`,
        [
          `[Ship] Событие запуска ${runId}: ${text}`,
          `Проверь статус (ship_status или bb ship status ${runId} --json) и помоги владельцу разобраться.`,
          "Без явной просьбы владельца состояние не меняй. Если владелец отвечает «да, давай» на вопрос или лимит — проверь статус и примени решение (approve_gate / resume_run / revise_plan) с понятной причиной; при необходимости ответь на гейт или переоткрой разбор.",
        ].join("\n"),
      );
    } catch {
      // уведомление дирижёра не должно ломать конвейер
    }
  }

  private async continuePartWith(
    runId: string,
    state: RunState,
    part: PartState,
    findings: Finding[],
    summary: string,
    guidance?: string,
    fromAdvice = false,
  ): Promise<void> {
    if (guidance) part.strategicGuidance = guidance;


    await this.requestFix(
      runId,
      state,
      part,
      "review",
      findings,
      summary,
      guidance,
    );
    this.store.saveRunState(runId, state);
  }

  private async replanPart(
    runId: string,
    state: RunState,
    part: PartState,
    guidance: string,
    findings: Finding[],
  ): Promise<void> {
    const h = history(state, part);
    if (
      !allowed(state, h) ||
      h.targeted ||
      h.fixes >= policy(state.reviewOptions).limit - 1
    ) {
      await this.openPartGate(
        runId,
        state,
        part,
        "Лимит перепланирования",
        findings,
      );
      return;
    }
    const provision = await this.continueProvision(state, part);
    part.status = "writing";
    history(state,part).fixes++;
    part.replanned = true;
    history(state,part).freeReviews = 4;
    part.strategicGuidance = guidance;
    part.findings = findings;
    // Ревьюер сохраняет поток и контекст прошлых раундов; при следующем
    // ревью его worktree будет переключён на новый SHA.
    part.headSha = undefined;
    part.reviewedSha = undefined;
    part.causeKey = undefined;
    part.sameCauseCount = 0;

    const created = await this.ensureChip(runId, state, {
      prefix: `w-${part.id}-replan-${state.waveEpoch}-n${state.chipCounter + 1}`,
      role: "writer",
      purpose: "writer",
      partId: part.id,
      prompt: ({ worktreePath, branch }) => {
        part.worktree = worktreePath;
        part.branch = branch;
        return writerPrompt(state, part, branch, worktreePath);
      },
      title: `Ship ${state.slug}: ${part.id} · исполнитель (новый техплан)`,
      provision,
    });
    part.branch = created.branch ?? undefined;
    part.worktree = created.worktree ?? undefined;
    const next = await this.ensureChipSpawned(runId, state, created);
    part.writerChipId = next?.id ?? created.id;
    this.store.saveRunState(runId, state);
    this.note(runId, "part_replanned", {
      partId: part.id,
      chipId: part.writerChipId,
      guidance,
    });
    this.runtime.publish(runId);
    this.pending.add(runId);
  }

  private async openQuestionGate(
    runId: string,
    state: RunState,
    question: Omit<QuestionState, "gateId">,
  ): Promise<void> {
    const gate = this.createGate(runId, "question", {
      slug: state.slug,
      task: state.task,
      question: question.question,
      summary: question.summary ?? null,
      kind: question.kind,
      resumeStage: question.resumeStage,
      partId: question.partId ?? null,
      ...(question.options ? { options: question.options } : {}),
    });
    state.question = { ...question, gateId: gate.id };
    state.stage = "question_gate";
    this.store.saveRunState(runId, state);
    this.note(runId, "question_gate_opened", {
      gateId: gate.id,
      kind: question.kind,
      resumeStage: question.resumeStage,
      partId: question.partId ?? null,
      chipId: question.chipId ?? null,
    });
    this.runtime.publish(runId);
  }

  private async tickQuestionGate(runId: string, state: RunState): Promise<void> {
    const question = state.question;
    if (!question) {
      this.store.saveRunState(runId, state);
      return;
    }
    const gate = this.store.getGate(question.gateId);
    if (!gate || gate.status === "pending" || !gate.response) return;
    const response = gate.response;
    this.runtime.gateClosed?.(gate.id);
    if (response.decision !== "approve") {
      state.resumeStage = question.resumeStage;
      state.question = undefined;
      state.error = `Остановлено владельцем на вопросе: ${response.comment ?? ""}`;
      state.stage = "stopped";
      await this.releaseLeases(state);
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      return;
    }
    const answer =
      (response.comment ?? "").trim() || "Владелец согласовал продолжение.";
    state.question = undefined;
    this.note(runId, "question_answered", {
      gateId: gate.id,
      kind: question.kind,
      resumeStage: question.resumeStage,
      partId: question.partId ?? null,
      chipId: question.chipId ?? null,
      answerDigest: digestOf(answer).slice(0, 16),
    });
    if (question.kind === "chip") {
      const chip = this.findQuestionChip(
        runId,
        question.chipId,
        question.chipThreadId,
      );
      const chipThreadId =
        question.chipThreadId ?? chip?.threadId ?? undefined;
      if (chipThreadId) {
        await this.guardedSend(
          runId,
          state,
          chipThreadId,
          `ship:${runId}:answer:${question.gateId}`,
          this.questionAnswerText(chip, answer),
        );
      }
      if (chip) {
        chip.status = "running";
        chip.meta.output = "";
        if (typeof chip.meta.lastQuestionDigest === "string") {
          chip.meta.answeredQuestionDigest = chip.meta.lastQuestionDigest;
        }
        this.store.updateChip(chip);
      }
      if (question.resumeStage === "wave" && question.partId) {
        this.restorePartAfterQuestion(state, question.partId, chip);
      }
      state.stage = question.resumeStage;
      this.store.saveRunState(runId, state);
      this.runtime.publish(runId);
      this.pending.add(runId);
      return;
    }
    if (question.advice) {
      if (question.advice.resume === "plan_review") {
        if (!state.plan) state.plan = { revision: 1, reviewAttempts: 0 };
        await this.returnPlanToPlanner(
          runId,
          state,
          state.plan,
          question.advice.findings ?? [],
          question.advice.summary ?? "",
          answer,
        );
        return;
      }
      if (question.advice.resume === "design") {
        this.openDesignGate(runId, state, answer);
        return;
      }
      if (question.advice.resume === "question") {
        await this.deliverChipAnswer(
          runId,
          state,
          {
            resumeStage: question.advice.resumeStage ?? "wave",
            ...(question.advice.partId
              ? { partId: question.advice.partId }
              : {}),
            ...(question.advice.chipIdForAnswer
              ? { chipId: question.advice.chipIdForAnswer }
              : {}),
            ...(question.advice.chipThreadId
              ? { chipThreadId: question.advice.chipThreadId }
              : {}),
            answerKey: `gate-${question.gateId}`,
          },
          answer,
        );
        return;
      }
      const part = question.advice.partId
        ? state.parts.find(
            (candidate) => candidate.id === question.advice?.partId,
          )
        : undefined;
      if (part) {
        state.stage = "wave";
        await this.continuePartWith(
          runId,
          state,
          part,
          question.advice.findings ?? [],
          question.advice.summary ?? "",
          answer,
          true,
        );
        this.runtime.publish(runId);
        this.pending.add(runId);
        return;
      }
    }
    state.stage = question.resumeStage;
    this.store.saveRunState(runId, state);
    this.runtime.publish(runId);
    this.pending.add(runId);
  }

  // ---------------------------------------------------------------- gates / notes

  private createGate(
    runId: string,
    kind: string,
    payload: Record<string, unknown>,
  ): GateRow {
    const gate: GateRow = {
      id: `gate-${randomUUID().slice(0, 8)}`,
      runId,
      kind,
      status: "pending",
      payload,
      response: null,
      createdAt: this.runtime.now(),
      resolvedAt: null,
    };
    this.store.insertGate(gate);
    this.runtime.gateOpened?.(gate);
    return gate;
  }

  private note(runId: string, type: string, data: Record<string, unknown>): void {
    this.store.appendEvent(runId, type, data);
  }
}

export function expandHome(path: string): string {
  if (path === "~") return process.env.HOME ?? path;
  if (path.startsWith("~/")) {
    return `${process.env.HOME ?? "~"}/${path.slice(2)}`;
  }
  return path;
}
