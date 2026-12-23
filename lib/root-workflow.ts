import { soloEditSchema, type SoloTextIntent } from "./solo-text";
import { z } from "zod";
import { modes } from "./routing";
import { assignmentsSchema, type RoleAssignment, type RoleName, type RunState } from "./types";

export const selectableMode = z.enum(modes.filter(mode => mode !== "auto"));
export type RootMode = z.infer<typeof selectableMode>;
export const rootChecks = z.enum(["configured-controls", "independent-review", "sources"]);
const verificationNotes = z.array(z.string().trim().min(1).max(300)).max(8);
export const rootDecisionSchema = z.object({
  request: z.string().min(1),
  mode: selectableMode,
  reason: z.string().min(1).max(1000),
  team: z.array(z.enum(["conductor", "architect", "co-pilot", "writer", "review", "senior"])).max(6),
  assignments: assignmentsSchema.optional(),
  checks: z.array(rootChecks).max(3),
  verificationNotes: verificationNotes.optional(),
  limits: z.array(z.string().min(1).max(300)).max(8),
  edit: soloEditSchema.optional(),
  question: z.string().min(1).max(1000).optional(),
}).strict();
// Legacy replies sometimes put prose inside checks. Preserve it for the
// owner as notes and keep recognized control flags in the typed field.
export function recoverRootDecision(value: unknown) {
  const legacy = rootDecisionSchema.extend({checks:verificationNotes}).safeParse(value);
  if (!legacy.success) throw Error("Сохранённый ответ не соответствует формату выбора режима");
  const checks: z.infer<typeof rootChecks>[] = [];
  const notes = [...(legacy.data.verificationNotes ?? [])];
  for (const item of legacy.data.checks) {
    const typed = rootChecks.safeParse(item);
    if (typed.success) checks.push(typed.data);
    else notes.push(item);
  }
  return rootDecisionSchema.parse({...legacy.data, checks, verificationNotes:notes});
}

export const rootReviewRequest = z.object({
  request:z.string().min(1), next:z.literal("solo_review"), reason:z.string().trim().min(1).max(1000),
}).strict();
export type RootDecision = z.infer<typeof rootDecisionSchema>;

export const rootMatrix = {
  solo: { team: ["conductor"], commands: ["inspect", "result", "request-review"] },
  solo_review: { team: ["conductor", "writer", "review"], commands: ["inspect", "handoff"] },
  team: { team: ["conductor", "writer", "review"], commands: ["inspect", "handoff"] },
  full_ship: { team: ["conductor", "architect", "co-pilot", "writer", "review"], commands: ["inspect", "handoff"] },
  research: { team: ["conductor"], commands: ["inspect", "report"] },
} as const;

export const interactiveSoloInput = z.object({
  consent: z.literal("ordinary-bb-session"),
  complex: z.boolean(),
  paths: z.array(z.string().max(240).regex(/^[\p{L}\p{N}_. /-]+$/u)
    .refine(path => path.split("/").every(part => part && part !== "." && part !== ".." &&
      part.toLowerCase() !== ".git"))).min(1).max(30),
  permissionMode: z.enum(["auto", "accept-edits", "full"]),
}).strict();
export type InteractiveSoloInput = z.infer<typeof interactiveSoloInput>;
type RootPhase = "read" | "write" | "interactive";

// Issued only by the interactive client path and persisted with the launch.
export type AutoGrant = {
  runId: string;
  projectId: string;
  assignment: RoleAssignment;
  policy: string;
  revoked?: boolean;
};

export function autoGrantMatches(grant: AutoGrant | undefined, runId: string, state: RunState, policy: string) {
  const assignment = state.assignments.conductor;
  return !!grant && !grant.revoked && grant.runId === runId && grant.projectId === state.projectId &&
    grant.policy === policy && !!assignment &&
    (["provider", "model", "reasoningLevel", "permissionMode"] as const)
      .every(key => grant.assignment[key] === assignment[key]);
}

export type RootWorkflow = {
  request: string;
  phase: "choice" | "selected" | "executing" | "finished";
  selected?: RootMode;
  decisions: RootDecision[];
  autoGrant?: AutoGrant;
  question?: string;
  answer?: string;
  verified?: { head: string; summary: string };
  proposalBase?: string;
  soloText?: SoloTextIntent;
  interactive?: InteractiveSoloInput & { candidate?: string; summary?: string; accepted?: string; executionEffect?: string; retry?: number; interrupted?: boolean; notSent?: boolean; reviewRequired?: boolean };
  reviewFromRoot?: { head: string; reason: string };
};

export function rootCanHandoff(mode: RootMode | undefined) {
  return !!mode && (rootMatrix[mode].commands as readonly string[]).includes("handoff");
}

export function rootChildHistory(rows: {seq:number; type:string; createdAt:number; threadId:string; data?:unknown}[], threadId:string) {
  const types = new Set(["turn/started","turn/completed","turn/input/accepted","item/started","item/completed","provider/error","system/error","system/thread/interrupted"]);
  return rows.filter(row=>row.threadId===threadId && types.has(row.type))
    .map(row=>{
      const status = (row.data as {status?:unknown} | undefined)?.status;
      return {seq:row.seq,type:row.type,createdAt:row.createdAt,
        ...(row.type === "turn/completed" && (status === "completed" || status === "failed" || status === "interrupted")
          ? {status} : {})};
    });
}

// Protected phases require a provider-boundary attestation. Interactive uses
// ordinary provider permissions. Effects are reconciled by their durable IDs.
export interface RootWorkflowPort {
  permits(phase: RootPhase, state: RunState, assignment: RoleAssignment): boolean;
  create(runId: string, effect: string, state: RunState, prompt?: string): Promise<string>;
  turn(thread: string, effect: string, phase: RootPhase, state: RunState, prompt: string): Promise<void>;
  lookup(runId: string, effect: string): Promise<string | null>;
  receipt(thread: string, effect: string): Promise<{ status: "completed" | "cancelled"; output?: string; readOnly: boolean; interactive?: boolean; cost?: number; tokens?: number } | null>;
}

export const codeRoot = (a?: RoleAssignment) =>
  a?.provider === "codex" && a.permissionMode !== "full" &&
  ((a.model === "gpt-6.1-terra" && a.reasoningLevel === "high") ||
   (a.model === "gpt-6.2-sol" && a.reasoningLevel === "medium"));

export function rootRoles(mode: RootMode, planned: boolean): RoleName[] {
  if (mode === "team" && !planned) return [...rootMatrix.team.team, "architect"];
  return [...rootMatrix[mode].team].filter(role => !planned || (role !== "architect" && role !== "co-pilot"));
}

export type ChildLink = {id:string; projectId:string; parentThreadId:string|null; status:string};

export async function listRootChildren(
  root: string,
  projectId: string,
  list: (parent: string) => Promise<ChildLink[]>,
  foreign: (id: string) => boolean,
) {
  const queue = [root];
  const seen = new Set(queue);
  const children: ChildLink[] = [];
  let complete = true;
  for (let index = 0; index < queue.length; index++) {
    if (index >= 200) { complete = false; break; }
    const parent = queue[index];
    let page: ChildLink[];
    try { page = await list(parent); }
    catch { complete = false; continue; }
    for (const child of page) {
      if (child.projectId !== projectId || child.parentThreadId !== parent ||
          seen.has(child.id) || foreign(child.id)) continue;
      if (children.length >= 200) { complete = false; break; }
      children.push(child);
      seen.add(child.id);
      queue.push(child.id);
    }
  }
  return {children, complete};
}
