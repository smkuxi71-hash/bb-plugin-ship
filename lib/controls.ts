import { z } from "zod";
import { risky } from "./routing";
export const controlSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("text"),
      path: z.string(),
      before: z.string().min(1),
      after: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("css"),
      path: z.string(),
      selector: z.string(),
      property: z.string(),
      value: z.string(),
    })
    .strict(),
  z.object({ kind: z.literal("logic"), path: z.string(), suite: z.string().min(1) }).strict(),
]);
export type Control = z.infer<typeof controlSchema>;
export const changeSchema = z
  .object({
    path: z.string(),
    status: z.string(),
    mode: z.string(),
    oldMode: z.string(),
    before: z.string().nullable(),
    after: z.string().nullable(),
  })
  .strict();
export type Change = z.infer<typeof changeSchema>;
export type Proof = { sha: string; control: string; scope: string };
export function reassess(changes: Change[]) {
  if (!changes.length) return "unknown";
  if (
    changes.some(
      (c) =>
        risky([c.path, c.before, c.after].join(" ")) ||
        /(^|\/)(\.env|\.github|\.git|package(-lock)?\.json|Dockerfile|pnpm-lock|yarn.lock|.*\.sql)/iu.test(
          c.path,
        ),
    )
  )
    return "high";
  if (
    changes.some(
      (c) =>
        c.status !== "M" ||
        c.mode !== "100644" ||
        c.oldMode !== c.mode ||
        c.before === null ||
        c.after === null ||
        c.path.split("/").some((p) => !p || p === ".." || p === "."),
    )
  )
    return "unknown";
  return changes.every((c) => /\.(css|txt|md)$/iu.test(c.path)) ? "low" : "normal";
}
const cssValue = (name: string, value: string) =>
  /^(color|background-color)$/.test(name)
    ? /^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(value)
    : /^(padding|margin|gap)$/.test(name) && /^(0|[1-9]\d{0,2}px)$/.test(value);
export function checkReplacement(c: Change, rule: Control) {
  if (
    c.path !== rule.path ||
    reassess([c]) !== "low" ||
    !c.before ||
    !c.after ||
    c.before === c.after
  )
    return false;
  if (rule.kind === "text")
    return (
      /\.(txt|md)$/i.test(rule.path) &&
      c.before.split(rule.before).length === 2 &&
      c.before.replace(rule.before, () => rule.after) === c.after
    );
  if (
    rule.kind !== "css" ||
    !rule.path.endsWith(".css") ||
    !cssValue(rule.property, rule.value)
  )
    return false;
  // Only the supported CSS grammar is accepted. An unfamiliar construct requires a project verifier.
  const grammar =
    /\s*([.#]?[a-zA-Z][\w-]*)\s*\{\s*((?:[a-z-]+\s*:\s*(?:#[a-fA-F0-9]+|\d+(?:px)?)\s*;\s*)+)\}\s*/gy;
  let m: RegExpExecArray | null,
    expected = c.before,
    offset = 0,
    hits = 0;
  while ((m = grammar.exec(c.before))) {
    offset = grammar.lastIndex;
    for (const decl of m[2].matchAll(/([a-z-]+)\s*:\s*([^;\s]+)/g)) {
      if (!cssValue(decl[1], decl[2])) return false;
      if (m[1] !== rule.selector || decl[1] !== rule.property) continue;
      hits++;
      const pos = m.index + m[0].indexOf(m[2]) + decl.index! + decl[0].lastIndexOf(decl[2]);
      expected = c.before.slice(0, pos) + rule.value + c.before.slice(pos + decl[2].length);
    }
  }
  return offset === c.before.length && hits === 1 && expected === c.after;
}
export function verifyChanges(sha: string, changes: Change[], controls: Control[]) {
  if (
    !changes.length ||
    changes.length !== controls.length ||
    new Set(changes.map((c) => c.path)).size !== changes.length
  )
    throw Error("Нет точного покрытия изменений");
  return changes.map((c) => {
    const control = controls.find((r) => r.path === c.path);
    if (!control || !checkReplacement(c, control))
      throw Error("Нет подтверждения для " + c.path);
    return { sha, control: control.kind + "-v1", scope: c.path };
  });
}

// Trusted evaluator for a bounded pure JS expression. Never load a candidate,
// resolve an import or run its configuration in the host process.
export function verifyRestore(sha: string, changes: Change[], controls: Control[]): Proof[] {
  if (changes.length !== 1 || controls.length !== 1 || reassess(changes) !== "normal")
    throw Error("Нужен изолированный проверяющий проекта");
  const [c] = changes,
    [rule] = controls;
  if (
    rule.kind !== "logic" ||
    rule.suite !== "restore-count-v1" ||
    rule.path !== c.path ||
    !c.path.endsWith(".js")
  )
    throw Error("Неизвестный контроль");
  const match =
    /^export function restore\(state\)\s*\{\s*return state\?\.([a-z]+)\s*(\?\?|\|\|)\s*(-?\d+);\s*\}\s*$/.exec(
      c.after ?? "",
    );
  if (!match) throw Error("Функция вне разрешённой грамматики");
  const [, field, op, def] = match;
  for (const [state, expected] of [
    [null, 0],
    [{}, 0],
    [{ count: 7 }, 7],
    [{ count: 0 }, 0],
    [{ count: 23 }, 23],
  ] as const) {
    const value = (state as Record<string, number> | null)?.[field];
    const actual = op === "??" ? (value ?? Number(def)) : value || Number(def);
    if (actual !== expected) throw Error("Восстановлен неверный счётчик");
  }
  return [{ sha, control: rule.suite, scope: c.path }];
}
