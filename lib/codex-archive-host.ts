import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { archiveRestMs, nativeArchiveInput } from "./codex-archive";

type Input = z.infer<typeof nativeArchiveInput>;
type Call = (method: string, params: object) => Promise<unknown>;
const sourceKinds = ["cli","vscode","exec","appServer","subAgent","subAgentReview",
  "subAgentCompact","subAgentThreadSpawn","subAgentOther","unknown"];
const threadSchema = z.object({
  id: z.string(), cwd: z.string(), path: z.string(), updatedAt: z.number().int().positive(),
  status: z.object({type: z.enum(["idle", "notLoaded", "active", "systemError"])}),
  forkedFromId: z.null().optional(), parentThreadId: z.null().optional(),
  attachedToThreadId: z.null().optional(), ephemeral: z.literal(false),
});
const turnsSchema = z.object({
  data: z.array(z.object({id: z.string(), status: z.string(), completedAt: z.number().int().positive()})).max(1),
  nextCursor: z.null(),
});
const listSchema = z.object({data: z.array(z.object({id: z.string(), cwd: z.string()})), nextCursor: z.null()});

export async function withLocalCodex<T>(repoPath: string, action: (call: Call) => Promise<T>, fixtureRoot?: string) {
  if (process.platform !== "darwin") throw Error("Нативная проверка доступна на macOS");
  const home = fixtureRoot ?? homedir();
  const policy = "(version 1)(allow default)(deny network*)" + (fixtureRoot
    ? `(deny file-read* (subpath ${JSON.stringify(join(homedir(),".codex"))}))(deny file-write*)(allow file-write* (subpath ${JSON.stringify(fixtureRoot)}) (literal "/dev/null"))`
    : "");
  const child = spawn("/usr/bin/sandbox-exec", [
    "-p", policy,
    "/opt/homebrew/bin/codex", "app-server", "--listen", "stdio://",
  ], {
    cwd: repoPath,
    env: { HOME: home, CODEX_HOME:join(home,".codex"), PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin", RUST_LOG: "off",
      ...(fixtureRoot ? {TMPDIR:fixtureRoot} : {}) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (!child.stdin || !child.stdout) throw Error("Нет stdio Codex");
  const pending = new Map<number, (message: unknown) => void>();
  let id = 0;
  let bytes = 0;
  let failed = false;
  const abort = () => {
    failed = true;
    for (const dispatch of pending.values()) dispatch(null);
    pending.clear();
    child.kill("SIGKILL");
  };
  const timeout = setTimeout(abort, 12_000);
  child.on("error", abort);
  child.on("exit", abort);
  child.stdin.on("error", abort);
  child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) abort(); });
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  lines.on("line", line => {
    try {
      const msg = JSON.parse(line);
      if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
    } catch { abort(); }
  });
  function call(method: string, params: object): Promise<unknown> {
    if (failed) return Promise.reject(Error("Локальный Codex недоступен"));
    const request = ++id;
    return new Promise((ok, fail) => {
      pending.set(request, value => {
        pending.delete(request);
        if (value && typeof value === "object" && "result" in value && !("error" in value)) ok(value.result);
        else fail(Error("Codex не подтвердил " + method));
      });
      child.stdin!.write(JSON.stringify({id: request, method, params}) + "\n");
    });
  }
  try {
    await call("initialize", {clientInfo:{name:"ship-codex-maintenance",version:"1"},capabilities:{experimentalApi:true}});
    child.stdin.write(JSON.stringify({method:"initialized"}) + "\n");
    return await action(call);
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    const kill = setTimeout(()=>child.kill("SIGKILL"),500);
    kill.unref();
    child.once("close",()=>clearTimeout(kill));
  }
}

type ArchiveHost = {
  now: () => number;
  assertRemoved: () => Promise<string>;
  fingerprintHistory: (path: string) => Promise<string>;
  completedRollout?: (path: string, archived: boolean) => Promise<string>;
};

export async function archiveNativeCodex(input: Input, call: Call, host: ArchiveHost) {
  const branch = await host.assertRemoved();
  const list = async (archived: boolean, byPath = false) => {
    const result = listSchema.parse(await call("thread/list", {archived, limit:2, sourceKinds,modelProviders:[],
      ...(byPath ? {cwd:input.worktree} : {includedThreadIds:[input.threadId]})}));
    if (result.data.length > 1 || result.data.some(row => row.id !== input.threadId || row.cwd !== input.worktree))
      throw Error("Codex вернул неоднозначную историю");
    return result.data.length === 1;
  };
  const read = async () => threadSchema.parse(z.object({thread:z.unknown()}).parse(
    await call("thread/read", {threadId:input.threadId,includeTurns:false})).thread);
  const checkTurn = async (path: string, archived = false) => {
    const {data:[turn]} = turnsSchema.parse(await call("thread/turns/list",
      {threadId:input.threadId, limit:2, sortDirection:"desc",itemsView:"notLoaded"}));
    if (!turn && host.completedRollout) return host.completedRollout(path, archived);
    if (!turn || turn.id !== input.turnId || turn.status !== "completed" ||
        Math.abs(turn.completedAt * 1000 - input.completedAt) > 60_000 ||
        turn.completedAt * 1000 > host.now() - archiveRestMs)
      throw Error("Последний ход Codex отличается от завершённого хода Ship");
  };
  const first = await read();
  if (first.id !== input.threadId || first.cwd !== input.worktree)
    throw Error("Нативная сессия не соответствует чипу Ship");
  if (await list(true)) {
    if (await list(false)) throw Error("Противоречивое состояние архива Codex");
    return {status:"already" as const};
  }
  if (!await list(false) || !await list(false,true) || await list(true,true))
    throw Error("Нативная сессия недоступна или каталог переиспользован");
  if (first.status.type === "active" || first.status.type === "systemError" ||
      first.updatedAt * 1000 > host.now() - archiveRestMs ||
      first.updatedAt * 1000 > input.completedAt + 60_000)
    throw Error("Codex сообщил иной каталог, активность или ошибку сессии");
  const history = await host.fingerprintHistory(first.path);
  const rollout = await checkTurn(first.path);
  const second = await read();
  if (JSON.stringify(second) !== JSON.stringify(first) ||
      await host.assertRemoved() !== branch || !await list(false,true) || await list(true,true) ||
      await host.fingerprintHistory(first.path) !== history)
    throw Error("Нативная сессия или рабочая копия изменились при проверке");
  const proof = createHash("sha256").update(JSON.stringify({
    thread:first, history, rollout, branch, turn:input.turnId, completedAt:input.completedAt,
  })).digest("hex");
  if (!input.confirm) return {status:"ready" as const, proof};
  if (proof !== input.confirm) throw Error("Сессия изменилась после предпросмотра");
  z.object({}).strict().parse(await call("thread/archive", {threadId:input.threadId}));
  if (!await list(true) || await list(false)) throw Error("Codex не подтвердил запись в архиве");
  const archived = await read();
  if (archived.id !== input.threadId || archived.cwd !== input.worktree)
    throw Error("Нативная история недоступна после архивации");
  if (rollout !== await checkTurn(archived.path, true))
    throw Error("Сохранённая история Codex отличается от исходной");
  return {status:"archived" as const};
}

export async function historyIdentity(path: string, now: number, completedAt: number,
  closed: (path: string) => Promise<boolean>, home = homedir()) {
  const sessions = join(home, ".codex", "sessions");
  const inside = relative(sessions,path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || resolve(path) !== path ||
      await realpath(path) !== path || !path.endsWith(".jsonl"))
    throw Error("Неподтверждённый путь истории Codex");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs > Math.min(now - archiveRestMs, completedAt + 60_000) || !await closed(path))
    throw Error("История открыта или её покой не подтверждён");
  return JSON.stringify([path,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs]);
}

export async function assertWorktreeAbsent(worktree: string) {
  if (!isAbsolute(worktree) || resolve(worktree) !== worktree || await realpath(dirname(worktree)) !== dirname(worktree))
    throw Error("Неподтверждённый путь временной копии");
  try { await lstat(worktree); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw Error("Рабочая копия существует");
}


// Paginated Codex histories can have a visible thread and an empty turn index.
// In that case require the exact, complete, single-turn rollout and match its
// contents again under archived_sessions. This path never edits the rollout.
export async function completedCodexRollout(path: string, archived: boolean, input: Input, home = homedir()) {
  const root = join(home, ".codex", archived ? "archived_sessions" : "sessions");
  const inside = relative(root,path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || await realpath(path) !== path ||
      !path.endsWith("-" + input.threadId + ".jsonl"))
    throw Error("Codex не подтвердил расположение журнала хода");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
      throw Error("Неподтверждённый журнал хода Codex");
    const contents = Buffer.alloc(stat.size);
    const {bytesRead} = await file.read(contents, 0, contents.length, 0);
    const fresh = await file.stat();
    if (bytesRead !== stat.size || fresh.size !== stat.size || fresh.mtimeMs !== stat.mtimeMs)
      throw Error("Журнал изменился при чтении");
    const lines = contents.toString("utf8").trimEnd().split("\n");
    const rows = lines.map(line => JSON.parse(line) as {type?:string;payload?:{
      type?:string; role?:string; turn_id?:string; root_turn_id?:string; completed_at?:number;
      history_mode?:string; id?:string; cwd?:string;
    }});
    const [meta] = rows;
    const starts = rows.filter(row => row.type === "event_msg" && row.payload?.type === "task_started");
    const ends = rows.filter(row => row.type === "event_msg" && row.payload?.type === "task_complete");
    const userMessages = rows.filter(row => row.type === "response_item" && row.payload?.type === "message" &&
      row.payload.role === "user");
    const start = starts[0]?.payload;
    const end = ends[0]?.payload;
    if (meta?.type !== "session_meta" || meta.payload?.id !== input.threadId ||
        meta.payload.cwd !== input.worktree || meta.payload.history_mode !== "paginated" ||
        rows.filter(row => row.type === "session_meta").length !== 1 ||
        starts.length !== 1 || ends.length !== 1 || userMessages.length !== 1 ||
        rows.indexOf(starts[0]) >= rows.indexOf(userMessages[0]) || rows.at(-1) !== ends[0] ||
        start?.turn_id !== input.turnId || start.root_turn_id !== input.turnId ||
        end?.turn_id !== input.turnId || end.root_turn_id !== input.turnId ||
        typeof end.completed_at !== "number" || !Number.isSafeInteger(end.completed_at) ||
        Math.abs(end.completed_at * 1000 - input.completedAt) > 60_000 ||
        end.completed_at * 1000 > Date.now() - archiveRestMs ||
        rows.some(row => row.type === "event_msg" &&
          ["turn_aborted","error","thread_rolled_back"].includes(row.payload?.type ?? "")))
      throw Error("История Codex не подтверждает единственный завершённый ход");
    return createHash("sha256").update(contents).digest("hex");
  } finally {
    await file.close();
  }
}
