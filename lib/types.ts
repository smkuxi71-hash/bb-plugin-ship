import { controlSchema } from "./controls";
import { modeSchema } from "./routing";
// Типы детерминированного дирижёра Ship.
// Всё состояние задачи — чистый JSON, который хранится в plugin DB и
// дублируется в досье docs/ship/<slug>/dossier.md рабочей ветки.
import { z } from "zod";

export const ROLE_NAMES = [
  "conductor",
  "architect",
  "co-pilot",
  "writer",
  "review",
  "senior",
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const roleAssignmentSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    reasoningLevel: z.string().min(1).optional(),
    permissionMode: permissionModeSchema.optional(),
  })
  .strict();
export type RoleAssignment = z.infer<typeof roleAssignmentSchema>;

export const assignmentsSchema = z.partialRecord(
  z.enum(ROLE_NAMES),
  roleAssignmentSchema,
);
export type Assignments = Partial<Record<RoleName, RoleAssignment>>;

export const attachmentInputSchema = z
  .object({
    path: z.string().trim().min(1).max(2000),
    name: z.string().trim().min(1).max(255),
    relativePath: z.string().trim().min(1).max(1000).optional(),
    type: z.enum(["localFile", "localImage"]).optional(),
    mimeType: z.string().trim().min(1).max(200).optional(),
    sizeBytes: z
      .number()
      .int()
      .min(0)
      .max(100 * 1024 * 1024)
      .optional(),
    sourceProjectId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

export type AttachmentState = {
  name: string;
  uploadedPath: string;
  relativePath: string;
  repoPath: string;
  type: "localFile" | "localImage";
  mimeType?: string;
  sizeBytes?: number;
  sourceProjectId?: string;
};

export const MAX_SHIP_TASK_CHARS = 100_000;

export const startInputSchema = z
  .object({
    task: z.string().trim().min(1).max(MAX_SHIP_TASK_CHARS),
    executionMode: modeSchema.optional(),
    fullShipSinglePass: z.literal(true).optional(),
    controls: z.array(controlSchema).max(100).optional(),
    approvedPlan: z.lazy(() => planSchema).optional(),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{1,40}$/u)
      .optional(),
    projectId: z.string().min(1).optional(),
    assignments: assignmentsSchema.optional(),
    verifyCommands: z.array(z.string().trim().min(1)).max(50).optional(),
    maxParallel: z.number().int().min(1).max(4).optional(),
    baseBranch: z.string().trim().min(1).optional(),
    attachments: z.array(attachmentInputSchema).max(100).optional(),
  })
  .strict();
export type StartInput = z.infer<typeof startInputSchema>;

export const gateDecisionSchema = z.enum([
  "approve",
  "reject",
  "stop",
  "ACCEPT_WITH_DEBT",
  "RETRY_ONCE",
  "CHANGE_WRITER",
  "CHANGE_REVIEWER",
  "REPLAN",
  "CHANGE_APPROACH",
  "VERIFY_ONLY",
  "PAUSE",
]);
export type GateDecision = z.infer<typeof gateDecisionSchema>;

export const gateResponseSchema = z
  .object({
    decision: gateDecisionSchema,
    comment: z.string().max(4000).optional(),
    assignments: assignmentsSchema.optional(),
  })
  .strict();
export type GateResponse = z.infer<typeof gateResponseSchema>;

export const findingSchema = z
  .object({
    id: z.string().optional(),
    category: z.string().optional(),
    effect: z.string().optional(),
    evidence: z.string().optional(),
    criterion: z.string().optional(),
    required: z.boolean().optional(),
    fix: z.string().optional(),
    firstRound: z.number().optional(),
    status: z.string().optional(),
    severity: z.string().optional(),
    file: z.string().optional(),
    line: z.number().optional(),
    text: z.string(),
  })
  .strict();
export type Finding = z.infer<typeof findingSchema>;

export const verdictSchema = z
  .object({
    verdict: z.enum(["APPROVE", "REQUEST_CHANGES", "INCONCLUSIVE"]),
    summary: z.string().default(""),
    findings: z.array(findingSchema).default([]),
    sha: z.string().optional(),
  })
  .strict();
export type Verdict = z.infer<typeof verdictSchema>;

export const planPartSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/u),
    title: z.string().min(1),
    brief: z.string().min(1),
    ownedPaths: z.array(z.string()).default([]),
    verify: z.array(z.string()).default([]),
    dependsOn: z.array(z.string()).default([]),
  })
  .strict();
export type PlanPart = z.infer<typeof planPartSchema>;

export const planSchema = z
  .object({
    summary: z.string().default(""),
    risks: z.array(z.string()).default([]),
    parts: z.array(planPartSchema).min(1).max(12),
  })
  .strict();
export type ShipPlan = z.infer<typeof planSchema>;

export type PartStatus =
  "pending" | "writing" | "verifying" | "reviewing" | "integrated" | "blocked";

export type PartState = {
  id: string;
  title: string;
  brief: string;
  ownedPaths: string[];
  verify: string[];
  dependsOn: string[];
  status: PartStatus;
  attempts: number;
  branch?: string;
  worktree?: string;
  baseSha?: string;
  limitGateId?: string;
  partPlanner?: {chipId:string; gateId:string; head:string; writer?:RoleAssignment};
  verifyOnly?: boolean;
  writerChipId?: string;
  reviewChipId?: string;
  reviewRound?: number;
  headSha?: string;
  reviewedSha?: string;
  findings?: Finding[];
  /** Замечания ревьюера к файлам вне ownedPaths: не блокируют эту часть, а идут зависимостям. */
  externalFindings?: Finding[];
  verifyOutput?: string;
  integratedAt?: number;
  causeKey?: string;
  sameCauseCount?: number;
  replanned?: boolean;
  adviceRounds?: number;
  strategicGuidance?: string;
};

export type Proposal = {
  role: string;
  chipId: string;
  threadId: string;
  text: string;
  parsed?: Record<string, unknown>;
};

export type RunStage =
  | "prepare"
  | "design"
  | "design_gate"
  | "plan"
  | "plan_review"
  | "plan_gate"
  | "question_gate"
  | "wave"
  | "part_gate"
  | "final_review"
  | "final_gate"
  | "blocked"
  | "stop_requested"
  | "done"
  | "stopped";

export type QuestionOption = {
  id: string;
  text: string;
  recommended?: boolean;
};

export type AdviceKind = "economic" | "senior";
export type AdviceResume =
  "plan_review" | "plan_ready" | "part_review" | "part_approve" | "design" | "question";
export type AdviceState = {
  kind: AdviceKind;
  reason: string;
  chipId: string;
  createdAt: number;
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
  options?: QuestionOption[];
};

export type ConductorKind =
  "design" | "plan_review" | "plan_ready" | "part_approve" | "question";
export type ConductorRequest = {
  id: string;
  kind: ConductorKind;
  marker: string;
  prompt: string;
  askedAt: number;
  sentAt?: number;
  beforeOutput: string;
  timeoutMs: number;
  reply?: string;
  outcome?: "completed" | "failed";
  error?: string;
  repliedAt?: number;
  // Контекст вопроса чипа (kind === "question")
  question?: string;
  resumeStage?: RunStage;
  partId?: string;
  chipId?: string;
  chipThreadId?: string;
  chipRole?: RoleName;
  chipPurpose?: string;
  options?: QuestionOption[];
  summary?: string;
  findings?: Finding[];
  attempts?: number;
  causeKey?: string;
};

export type QuestionKind = "chip" | "advice";
export type QuestionState = {
  gateId: string;
  kind: QuestionKind;
  question: string;
  summary?: string;
  resumeStage: RunStage;
  partId?: string;
  chipId?: string;
  chipThreadId?: string;
  chipRole?: RoleName;
  chipPurpose?: string;
  options?: QuestionOption[];
  chipOutput?: string;
  advice?: {
    resume: AdviceResume;
    findings?: Finding[];
    attempts?: number;
    partId?: string;
    causeKey?: string;
    summary?: string;
    question?: string;
    resumeStage?: RunStage;
    chipIdForAnswer?: string;
    chipThreadId?: string;
    options?: QuestionOption[];
  };
};
export type AdviceAction = "continue" | "replan" | "senior" | "owner" | "stop";

export type GateRecordRef = {
  gateId: string;
  status: "pending" | "resolved";
  response?: GateResponse;
};

export type RunState = {
  route?: import("./routing").RouteState;
  reviewHistory?: Record<string, import("./review-policy").History>;
  reviewOptions?: import("./review-policy").Options;
  planCalls?: number;
  finalCalls?: number;
  version: 1;
  slug: string;
  task: string;
  projectId: string;
  hostId: string;
  repoPath: string;
  worktreesRoot: string;
  slicePath: string;
  sliceBranch: string;
  baseBranch: string;
  baseSha: string;
  assignments: Assignments;
  verifyCommands: string[];
  maxParallel: number;
  stage: RunStage;
  design: {
    revision: number;
    proposals: Proposal[];
    feedback?: string;
    digest?: string;
    gate?: GateRecordRef;
  };
  plan?: {
    json?: ShipPlan;
    digest?: string;
    revision: number;
    reviewAttempts: number;
    reviewRound?: number;
    advisedAttempt?: number;
    advisorCalls?: number;
    findings?: Finding[];
    /** Владелец принял обязательные замечания и вышел из планирования в волну. */
    ownerAcceptedFindings?: Finding[];
    ownerAcceptedAt?: number;
    ownerAcceptanceComment?: string;
    strategicGuidance?: string;
    plannerChipId?: string;
    reviewChipId?: string;
    reviewedRevision?: number;
    previousFindings?: Finding[];
    gate?: GateRecordRef;
  };
  parts: PartState[];
  advice?: AdviceState;
  conductor?: ConductorRequest;
  question?: QuestionState;
  finalReview?: {
    round?: number;
    chipId?: string;
    headChecked?: string;
    headReviewed?: string;
    verifyOutput?: string;
    verifyOk?: boolean;
    verdict?: Verdict;
    gate?: GateRecordRef;
  };
  failure?: {
    reason: string;
    resumeStage: RunStage;
    gate?: GateRecordRef;
  };
  attachments?: AttachmentState[];
  leases: Array<{ holder: string; active: boolean }>;
  rootThreadId?: string;
  chipCounter: number;
  waveEpoch: number;
  holdSkipped?: boolean;
  leaseWaitNoted?: boolean;
  diskWaitNoted?: boolean;
  error?: string;
  done?: {
    finishedAt: number;
    summary: string;
    commit?: string;
    resultSha?: string;
  };
  resumeStage?: RunStage;
  rootBriefedVersion?: number;
  archivedAt?: number;
  archive?: {
    at: number;
    by: "owner" | "auto" | "cli";
    worktreesRemoved: number;
    freedMb: number;
    keptBranch: string;
    errors?: string[];
  };
  /** Время общей паузы Ship: сдвигаем таймеры ожидания после продолжения. */
  pausedAt?: number;
};

export type ChipStatus =
  "spawning" | "running" | "paused" | "done" | "failed" | "blocked";

export type ChipPurpose =
  "design" | "plan" | "plan_review" | "writer" | "part_review" | "final_review" | "advice";

export type ChipRow = {
  id: string;
  runId: string;
  role: RoleName;
  purpose: ChipPurpose;
  partId: string | null;
  threadId: string | null;
  branch: string | null;
  worktree: string | null;
  status: ChipStatus;
  attempts: number;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
};

export type GateRow = {
  id: string;
  runId: string;
  kind: string;
  status: "pending" | "resolved";
  payload: Record<string, unknown>;
  response: GateResponse | null;
  createdAt: number;
  resolvedAt: number | null;
};

export type RunRow = {
  id: string;
  slug: string;
  projectId: string;
  title: string;
  stage: RunStage;
  state: RunState;
  createdAt: number;
  updatedAt: number;
};

export type ShipEvent = {
  runId: string;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  at: number;
};
