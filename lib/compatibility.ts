import { z } from "zod";
export const capability = z
  .object({
    sdk: z.literal("0.6.255"),
    client: z.literal("pi-ai@1.10.0"),
    assignment: z.literal("deepseek/deepseek-flash"),
    host: z.string().min(1),
    operation: z.enum(["research", "classification"]),
    effect: z.string().min(1),
    live: z.literal(true),
    tools: z.literal(false),
    unchanged: z.literal(true),
    calls: z.literal(1),
    authorized: z.literal(true),
    cost: z.number().nonnegative().nullable(),
    timestamp: z.number().int().positive(),
  })
  .strict();
export function compatible(evidence: unknown, host: string) {
  const parsed = z.array(capability).length(2).safeParse(evidence);
  return (
    parsed.success &&
    parsed.data.every((e) => e.host === host) &&
    new Set(parsed.data.map((e) => e.operation)).size === 2 &&
    new Set(parsed.data.map((e) => e.effect)).size === 2
  );
}
// No owner-approved live probe has taken place. No RPC or model can self-certify.
export const liveEvidence: readonly unknown[] = [];
