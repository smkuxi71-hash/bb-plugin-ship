import { createHash } from "node:crypto";
import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const soloEditSchema = z.object({
  path: z.string().regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.txt$/),
  before: z.string().min(1).max(256),
  after: z.string().min(1).max(256),
}).strict().refine(edit => edit.before !== edit.after &&
  !/[\u0000-\u001f\u007f]/.test(edit.before + edit.after), "Только точная замена строки текста");

export const soloOperationSchema = z.object({
  runId: z.string().regex(/^ship-[a-f0-9]{8}$/),
  request: z.string().uuid(),
  projectId: z.string().min(1),
  hostId: z.string().min(1),
  repoPath: z.string().min(1),
  threadId: z.string().min(1),
  base: sha,
  baseRef: z.string().regex(/^refs\/heads\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/),
  taskDigest: z.string().regex(/^[a-f0-9]{64}$/),
  provider: z.literal("codex"),
  model: z.literal("gpt-6.1-terra"),
  reasoning: z.literal("high"),
  edit: soloEditSchema,
}).strict();
export type SoloOperation = z.infer<typeof soloOperationSchema>;
export type SoloTextIntent = {
  operation: SoloOperation;
  status: "pending" | "approved" | "publishing" | "declined" | "verified";
  result?: string;
};

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function soloOperationId(operation: SoloOperation) {
  return digest(JSON.stringify(soloOperationSchema.parse(operation)));
}

export function codeAssignmentAllowed(provider: string, model: string, reasoning: string, complex: boolean) {
  return provider === "codex" &&
    (complex ? model === "gpt-6.2-sol" && reasoning === "medium" : model === "gpt-6.1-terra" && reasoning === "high");
}
