import { z } from "zod";
import type { RoleAssignment, RoleName } from "./types";
import type { Route, RouteState } from "./routing";
import { verifyRestore, type Change, type Control, type Proof } from "./controls";
export const prediction = z
  .object({
    mode: z.enum(["solo_review", "team", "full_ship"]),
    reason: z.string().min(1).max(500),
  })
  .strict();
export type TextKind = "classification" | "research" | "audit";
export type Metered = { text: string; cost?: number; tokens?: number };
export interface GuardedPort {
  allowed: (role: RoleName, assignment: RoleAssignment) => boolean;
  inspect: (hostId: string, cwd: string, base: string, head: string) => Promise<Change[]>;
  verifyLogic?: (
    hostId: string,
    cwd: string,
    base: string,
    sha: string,
    changes: Change[],
    controls: Control[],
  ) => Promise<Proof[]>;
  text?: (
    kind: TextKind,
    input: string,
    signal: AbortSignal,
    hostId: string,
  ) => Promise<Metered>;
}
type LogicVerifier = NonNullable<GuardedPort["verifyLogic"]>;
const trustedLogic = new WeakSet<LogicVerifier>();

// The host adapter selects the fixed evaluator. Request objects and proof
// payloads cannot register themselves as an authority.
export function trustLogicVerifier(verifier: LogicVerifier): LogicVerifier {
  trustedLogic.add(verifier);
  return verifier;
}
export const builtinLogicVerifier = trustLogicVerifier(
  async (_host, _cwd, _base, sha, changes, controls) => verifyRestore(sha, changes, controls),
);

export async function verifyTrustedLogic(port: GuardedPort, ...args: Parameters<LogicVerifier>) {
  const verify = port.verifyLogic;
  if (!verify || !trustedLogic.has(verify)) throw Error("Нет доверенного источника Verify");
  return verify(...args);
}

export function rolesFor(mode: Route): RoleName[] {
  switch (mode) {
    case "research":
      return [];
    case "solo":
      return ["writer"];
    case "solo_review":
      return ["writer", "review"];
    case "team":
      return ["architect", "writer", "review"];
    case "full_ship":
      return ["architect", "co-pilot", "writer", "review", "conductor"];
  }
}
export function accessFailure(
  p: GuardedPort | undefined,
  role: RoleName,
  a: RoleAssignment | undefined,
) {
  if (!a?.model || !a.permissionMode || a.permissionMode === "full")
    return "Нужно ограниченное назначение роли " + role;
  if (!p?.allowed(role, a)) return "Нет доказательства изоляции для " + role;
}
export async function boundedText(
  port: GuardedPort,
  kind: TextKind,
  text: string,
  abort: AbortController,
  timeout = 30000,
  hostId = "",
) {
  if (!port.text) throw Error("Нет подтверждения доступа без инструментов");
  if (
    Buffer.byteLength(text) > 3500 ||
    !text.trim() ||
    /PRIVATE KEY|Bearer\s|(?:password|secret|api[_-]?key|token)\s*[:=]/i.test(text)
  )
    throw Error("Вход недопустим");
  const signal = abort.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => abort.abort(), Math.min(timeout, 30000));
  try {
    const result = await Promise.race([
      port.text(kind, text, signal, hostId),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(Error("Остановлено или истекло время")), {
          once: true,
        }),
      ),
    ]);
    if (!result.text.trim() || Buffer.byteLength(result.text) > 16000)
      throw Error("Недопустимый ответ");
    if (kind === "classification") prediction.parse(JSON.parse(result.text));
    return result;
  } finally {
    clearTimeout(timer);
  }
}
export function checkModel(r: RouteState, model?: RoleAssignment) {
  if (!model || model.provider !== "pi" || model.model !== "deepseek/deepseek-flash")
    throw Error("Не подтверждено назначение Pi для " + r.mode);
}
export function discovery(matches: string[], complete: boolean) {
  const ids = [...new Set(matches)];
  if (!complete || ids.length > 1) throw Error("Нужна сверка потоков");
  return ids[0] ?? null;
}
