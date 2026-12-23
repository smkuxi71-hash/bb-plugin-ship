import {partActivity} from "../lib/part-activity";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASSIGNMENTS,
  ShipDriver,
  type ChipSpawnRequest,
  type DriverConfig,
  type HostOps,
  type ProjectInfo,
  type ShipRuntime,
} from "../lib/driver";
import { ShipStore, migrate, type DbLike } from "../lib/store";
import type { RunState } from "../lib/types";

const PROJECT: ProjectInfo = {
  projectId: "proj_test",
  name: "test",
  repoPath: "/repo",
  hostId: "host_1",
};

class FakeHost implements HostOps {
  heads = new Map<string, string>();
  worktrees: Array<{ path: string; branch: string; baseRef: string }> = [];
  merges: Array<{ cwd: string; branch: string }> = [];
  commands: Array<{ cwd: string; command: string }> = [];
  writes: Array<{ path: string; content: string; encoding?: string }> = [];
  leases: Array<{ action: "acquire" | "release"; holder: string }> = [];
  removedWorktrees: Array<{ path: string; freedMb: number }> = [];
  liveWorktrees = new Set<string>();
  changed = new Map<string, string[]>();
  dirtyWorktrees = new Set<string>();
  holdExists = false;
  holdContent: string | null = null;
  leaseMode: "granted" | "busy" | "missing" = "granted";
  diskFreeGb = 100;
  memoryAvailable = true;
  private counter = 0;

  async runCommand(_hostId: string, cwd: string, command: string) {
    this.commands.push({ cwd, command });
    if (command.includes("FAIL")) {
      return { exitCode: 1, stdout: "", stderr: "проверка упала", timedOut: false };
    }
    return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  }

  async worktreeAdd(
    _hostId: string,
    _repoPath: string,
    path: string,
    branch: string,
    baseRef: string,
  ) {
    this.worktrees.push({ path, branch, baseRef });
    this.heads.set(path, baseRef);
    this.liveWorktrees.add(path);
    return { path, created: true };
  }

  async worktreeRemove(_hostId: string, _repoPath: string, path: string) {
    const existed = this.liveWorktrees.has(path);
    if (existed) {
      this.liveWorktrees.delete(path);
      this.removedWorktrees.push({ path, freedMb: 120 });
    }
    return { removed: true, freedMb: existed ? 120 : 0, existed };
  }

  async writeFile(
    _hostId: string,
    path: string,
    content: string,
    encoding?: "utf8" | "base64",
  ) {
    this.writes.push({ path, content, ...(encoding ? { encoding } : {}) });
  }

  async readTextFile(_hostId: string, _path: string) {
    return this.holdExists
      ? { exists: true, content: this.holdContent ?? "{}" }
      : { exists: false, content: null };
  }

  async commitAll(_hostId: string, cwd: string, _message: string) {
    this.counter += 1;
    const head = `commit-${this.counter}`;
    this.heads.set(cwd, head);
    this.dirtyWorktrees.delete(cwd);
    return { committed: true, head, detail: "" };
  }

  async mergeBranch(_hostId: string, cwd: string, branch: string) {
    this.counter += 1;
    const head = `merge-${this.counter}`;
    this.merges.push({ cwd, branch });
    this.heads.set(cwd, head);
    return { merged: true, conflict: false, output: "merged", head };
  }

  async diffNames(_hostId: string, cwd: string) {
    return this.changed.get(cwd) ?? [];
  }

  async diffStat() {
    return "1 file changed";
  }

  async revParse(_hostId: string, cwd: string, ref: string) {
    if (ref !== "HEAD") return ref;
    return this.heads.get(cwd) ?? "base-sha";
  }

  async worktreeStatus(_hostId: string, cwd: string) {
    const dirty = this.dirtyWorktrees.has(cwd);
    return {
      head: this.heads.get(cwd) ?? "base-sha",
      dirty,
      files: dirty ? 1 : 0,
    };
  }

  async admissionCheck(_hostId: string, _cwd: string) {
    return {
      diskFreeGb: this.diskFreeGb,
      memoryAvailable: this.memoryAvailable,
      ...(this.memoryAvailable ? {} : { memoryError: "mac-ram-lease недоступен" }),
      leaseHolders: [],
    };
  }

  async memoryLease(
    _hostId: string,
    action: "acquire" | "release",
    holder: string,
  ) {
    this.leases.push({ action, holder });
    if (action === "release") return { grant: "granted" as const, message: "" };
    if (this.leaseMode === "busy") return { grant: "busy" as const, message: "занято" };
    if (this.leaseMode === "missing") {
      return { grant: "missing" as const, message: "нет команды" };
    }
    return { grant: "granted" as const, message: "ок" };
  }
}

class FakeRuntime implements ShipRuntime {
  host: FakeHost;
  validateAssignment?: ShipRuntime["validateAssignment"];
  readAttachment?: (
    projectId: string,
    path: string,
  ) => Promise<{ base64: string } | null>;
  spawns: Array<{ threadId: string; request: ChipSpawnRequest }> = [];
  sends: Array<{ threadId: string; marker: string; text: string }> = [];
  threads = new Map<
    string,
    { status: string; output: string; failedTurn: boolean }
  >();
  private markers = new Set<string>();
  private seq = 0;

  constructor(host: FakeHost) {
    this.host = host;
  }

  now() {
    return Date.now();
  }

  log() {}

  async spawnThread(request: ChipSpawnRequest) {
    this.seq += 1;
    const threadId = `thr_${this.seq}`;
    this.spawns.push({ threadId, request });
    this.threads.set(threadId, {
      status: "running",
      output: "",
      failedTurn: false,
    });
    return threadId;
  }

  async sendOnce(threadId: string, marker: string, text: string, beforeSend?: () => Promise<void>) {
    if (this.markers.has(marker)) return;
    if (beforeSend) await beforeSend();
    this.markers.add(marker);
    this.sends.push({ threadId, marker, text });
  }

  async findThreadByChip(runId: string, chipId: string) {
    const found = this.spawns.find(
      (spawn) =>
        spawn.request.metadata.shipRunId === runId &&
        spawn.request.metadata.shipChipId === chipId,
    );
    return found?.threadId ?? null;
  }

  async threadStatus(threadId: string) {
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    return { status: thread.status, failedTurn: thread.failedTurn };
  }

  async threadOutput(threadId: string) {
    return this.threads.get(threadId)?.output ?? "";
  }

  stoppedThreads: string[] = [];

  async stopThread(threadId: string) {
    this.stoppedThreads.push(threadId);
  }

  publish() {}

  gatesOpened: string[] = [];
  gatesClosed: string[] = [];

  gateOpened(gate: { id: string }) {
    this.gatesOpened.push(gate.id);
  }

  gateClosed(gateId: string) {
    this.gatesClosed.push(gateId);
  }

  settle(threadId: string, output: string) {
    this.threads.set(threadId, {
      status: "idle",
      output,
      failedTurn: false,
    });
  }
}

const DESIGN = (role: string) => `Предложение ${role} сделано.
\`\`\`json
{"summary":"${role}: делаем фичу","architecture":["модуль"],"parts":["a"],"risks":[],"openQuestions":[]}
\`\`\``;

const PLAN = (parts: Array<{ id: string; dependsOn?: string[] }>) =>
  `План готов.
\`\`\`json
${JSON.stringify({
  summary: "план",
  risks: ["риск"],
  parts: parts.map((part) => ({
    id: part.id,
    title: `Часть ${part.id}`,
    brief: `Сделать ${part.id}`,
    ownedPaths: [`src/${part.id}/**`],
    verify: ["echo ok"],
    dependsOn: part.dependsOn ?? [],
  })),
})}
\`\`\``;

const VERDICT = (verdict: "APPROVE" | "REQUEST_CHANGES", text = "ок") =>
  `Ревью завершено.
\`\`\`json
${JSON.stringify({
  verdict,
  summary: text,
  findings: verdict === "APPROVE" ? [] : [{ id:text,category:"logic",file:"src/x",criterion:"spec",required:true,effect:"broken",evidence:"test fails",fix:"test passes",severity: "P1", text }],
})}
\`\`\``;

const WRITER_REPORT = `Работа сделана.
\`\`\`json
{"status":"DONE","summary":"готово","files":["src/x"],"checks":["echo ok"]}
\`\`\``;

function makeWorld(overrides: Partial<DriverConfig> = {}, db: DbLike = new Database(":memory:") as unknown as DbLike) {
  migrate(db);
  const store = new ShipStore(db);
  const host = new FakeHost();
  const runtime = new FakeRuntime(host);
  const config: DriverConfig = {
    rootThreadEnabled: false,
    worktreesRoot: "/work",
    holdFilePath: "",
    memoryLeaseEnabled: true,
    visible: true,
    verifyTimeoutMs: 60_000,
    defaultAssignments: DEFAULT_ASSIGNMENTS,
    defaultVerifyCommands: [],
    defaultMaxParallel: 4,
    ...overrides,
  };
  const driver = new ShipDriver(store, runtime, () => config);
  return { store, host, runtime, driver, config };
}

type World = ReturnType<typeof makeWorld>;

function stateOf(world: World, runId: string): RunState {
  const row = world.store.getRun(runId);
  if (!row) throw new Error("run not found");
  return row.state;
}

async function settle(
  world: World,
  runId: string,
  purpose: string,
  output: string,
  partId?: string,
) {
  const chips = world.store
    .listChips(runId)
    .filter(
      (chip) =>
        chip.purpose === purpose &&
        chip.status === "running" &&
        (partId === undefined || chip.partId === partId),
    );
  const chip = chips.at(-1);
  if (!chip?.threadId) {
    throw new Error(`нет живого чипа ${purpose} (${partId ?? "-"})`);
  }
  world.runtime.settle(chip.threadId, output);
  if (purpose === "writer" && chip.worktree) {
    world.host.heads.set(chip.worktree, `writer-head-${chip.id}`);
  }
  await world.driver.onChipSettled(chip.threadId, "completed", output, null);
  await world.driver.idle();
  return chip;
}

async function startRun(world: World, task = "Сделай фичу") {
  const runId = await world.driver.start(
    { task, verifyCommands: ["echo ok"] },
    PROJECT,
  );
  await world.driver.idle();
  return runId;
}

async function toWave(
  world: World,
  parts: Array<{ id: string; dependsOn?: string[] }>,
) {
  const runId = await startRun(world);
  await settle(world, runId, "design", DESIGN("architect"));
  await settle(world, runId, "design", DESIGN("co-pilot"));
  let state = stateOf(world, runId);
  expect(state.stage).toBe("design_gate");
  const designGate = world.store.findPendingGate(runId, "design");
  expect(designGate).not.toBeNull();
  await world.driver.resolveGate(runId, designGate!.id, { decision: "approve" });
  await world.driver.idle();
  await settle(world, runId, "plan", PLAN(parts));
  await settle(world, runId, "plan_review", VERDICT("APPROVE"));
  state = stateOf(world, runId);
  expect(state.stage).toBe("wave");
  return runId;
}

async function passPart(world: World, runId: string, partId: string) {
  const part = stateOf(world, runId).parts.find((p) => p.id === partId)!;
  world.host.changed.set(part.worktree!, [`src/${partId}/a.ts`]);
  await settle(world, runId, "writer", WRITER_REPORT, partId);
  await settle(world, runId, "part_review", VERDICT("APPROVE"), partId);
}

describe("ShipDriver: полный счастливый путь", () => {
  it("проходит дизайн, гейт, план, волны, ревью, слияние и итог", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [
      { id: "part-1" },
      { id: "part-2", dependsOn: ["part-1"] },
    ]);
    let state = stateOf(world, runId);

    // Первая волна: только part-1 (part-2 зависит от неё).
    expect(state.parts.map((p) => [p.id, p.status])).toEqual([
      ["part-1", "writing"],
      ["part-2", "pending"],
    ]);
    expect(world.host.worktrees.some((w) => w.path === state.parts[0]?.worktree)).toBe(
      true,
    );
    expect(world.host.leases[0]?.action).toBe("acquire");

    await passPart(world, runId, "part-1");
    state = stateOf(world, runId);
    expect(state.parts[0]?.status).toBe("integrated");
    expect(state.parts[1]?.status).toBe("writing");
    expect(world.host.merges).toHaveLength(1);
    expect(world.host.merges[0]?.branch).toBe(stateOf(world,runId).parts[0]?.reviewedSha);

    // Ревью part-2 просит правки: замечания уходят тому же потоку исполнителя.
    const writerChip = world.store
      .listChips(runId)
      .filter((chip) => chip.purpose === "writer" && chip.partId === "part-2")
      .at(-1)!;
    const writerThread = writerChip.threadId!;
    world.host.changed.set(
      stateOf(world, runId).parts[1]!.worktree!,
      ["src/part-2/a.ts"],
    );
    await settle(world, runId, "writer", WRITER_REPORT, "part-2");
    await settle(world, runId, "part_review", VERDICT("REQUEST_CHANGES", "поправь"), "part-2");
    expect(world.runtime.sends).toHaveLength(1);
    expect(world.runtime.sends[0]?.threadId).toBe(writerThread);
    expect(stateOf(world, runId).parts[1]?.attempts).toBe(1);

    // Тот же поток исправил и снова прошёл проверку и ревью.
    world.runtime.settle(writerThread, WRITER_REPORT);
    await world.driver.onChipSettled(
      writerThread,
      "completed",
      WRITER_REPORT,
      null,
    );
    await world.driver.idle();
    await settle(world, runId, "part_review", VERDICT("APPROVE"), "part-2");
    state = stateOf(world, runId);
    expect(state.parts[1]?.status).toBe("integrated");
    expect(state.stage).toBe("final_review");

    // Итоговое ревью и завершение.
    await settle(world, runId, "final_review", VERDICT("APPROVE"));
    state = stateOf(world, runId);
    expect(state.stage).toBe("done");
    expect(state.done?.summary).toContain("итоговым ревью");
    expect(world.host.merges).toHaveLength(2);
    expect(
      world.host.leases.some(
        (lease) => lease.action === "release" && lease.holder.includes(state.slug),
      ),
    ).toBe(true);
    const dossier = world.host.writes.find((write) =>
      write.path.endsWith("/docs/ship/" + state.slug + "/dossier.md"),
    );
    expect(dossier).toBeDefined();
    expect(dossier?.content).toContain("# Ship");

    // Повторное событие завершения уже закрытого чипа ничего не меняет.
    const spawnsBefore = world.runtime.spawns.length;
    const finalChip = world.store
      .listChips(runId)
      .filter((chip) => chip.purpose === "final_review")
      .at(-1)!;
    await world.driver.onChipSettled(
      finalChip.threadId!,
      "completed",
      VERDICT("APPROVE"),
      null,
    );
    await world.driver.idle();
    expect(world.runtime.spawns.length).toBe(spawnsBefore);
  });
});

describe("ShipDriver: гейты и лимиты", () => {
  it("повторные возвраты: экономичный дирижёр → стратегический → вопрос владельцу", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const state = stateOf(world, runId);
    world.host.changed.set(state.parts[0]!.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");

    // 1-й возврат: обычная правка тому же исполнителю.
    await settle(
      world,
      runId,
      "part_review",
      VERDICT("REQUEST_CHANGES", "круг 1"),
      "part-1",
    );
    expect(stateOf(world, runId).parts[0]?.status).toBe("writing");
    let writer = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    world.runtime.settle(writer.threadId!, WRITER_REPORT);
    await world.driver.onChipSettled(writer.threadId!, "completed", WRITER_REPORT, null);
    await world.driver.idle();

    // 2-й возврат: экономичный дирижёр получает короткую карточку,
    // передаёт стратегу, стратег продолжает с указанием.
    await settle(
      world,
      runId,
      "part_review",
      VERDICT("REQUEST_CHANGES", "круг 2"),
      "part-1",
    );
    expect(stateOf(world, runId).advice?.kind).toBe("economic");
    await settle(
      world,
      runId,
      "advice",
      '```json\n{"action":"senior","reason":"повторный возврат"}\n```',
    );
    expect(stateOf(world, runId).advice?.kind).toBe("senior");
    await settle(
      world,
      runId,
      "advice",
      '```json\n{"action":"continue","reason":"продолжить","guidance":"проверь границы"}\n```',
    );
    expect(stateOf(world, runId).parts[0]?.status).toBe("writing");
    writer = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    world.runtime.settle(writer.threadId!, WRITER_REPORT);
    await world.driver.onChipSettled(writer.threadId!, "completed", WRITER_REPORT, null);
    await world.driver.idle();

    await settle(world,runId,"part_review",VERDICT("REQUEST_CHANGES","круг 3"),"part-1");
    expect(stateOf(world,runId).stage).toBe("part_gate");
    expect(world.store.findPendingGate(runId,"part_impasse")).not.toBeNull();
  });

  it("вопрос исполнителя открывает гейт question и ответ уходит в тот же поток", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(
      world,
      runId,
      "writer",
      '```json\n{"status":"BLOCKED","summary":"нужно имя","question":"Какое имя использовать?"}\n```',
      "part-1",
    );
    let after = stateOf(world, runId);
    expect(after.stage).toBe("question_gate");
    const gate = world.store.findPendingGate(runId, "question");
    expect(gate).not.toBeNull();
    expect(gate?.payload.question).toBe("Какое имя использовать?");
    const chip = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    await world.driver.resolveGate(runId, gate!.id, {
      decision: "approve",
      comment: "Используй имя X",
    });
    await world.driver.idle();
    after = stateOf(world, runId);
    expect(after.stage).toBe("wave");
    expect(after.parts[0]?.status).toBe("writing");
    expect(world.runtime.sends.some((send) => send.threadId === chip.threadId && send.text.includes("Используй имя X"))).toBe(true);
    expect(world.store.getChip(chip.id)?.status).toBe("running");
  });

  it("вопрос ревьюера возвращает часть в reviewing, а не в writing", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");
    await settle(
      world,
      runId,
      "part_review",
      '```json\n{"status":"BLOCKED","question":"Нужно ли учитывать X?"}\n```',
      "part-1",
    );
    let after = stateOf(world, runId);
    expect(after.stage).toBe("question_gate");
    expect(after.parts[0]?.status).toBe("reviewing");
    const reviewChip = world.store
      .listChips(runId)
      .filter((chip) => chip.purpose === "part_review" && chip.partId === "part-1")
      .at(-1)!;
    const gate = world.store.findPendingGate(runId, "question")!;
    await world.driver.resolveGate(runId, gate.id, {
      decision: "approve",
      comment: "Учитывай X",
    });
    await world.driver.idle();
    after = stateOf(world, runId);
    expect(after.stage).toBe("wave");
    expect(after.parts[0]?.status).toBe("reviewing");
    expect(after.parts[0]?.reviewChipId).toBe(reviewChip.id);
    const sent = world.runtime.sends.find(
      (item) => item.threadId === reviewChip.threadId,
    );
    expect(sent?.text).toContain("Учитывай X");
    expect(sent?.text).toContain("Ты ревьюер");
    expect(sent?.text).toContain("файлы не меняй");
    expect(world.store.getChip(reviewChip.id)?.status).toBe("running");
    world.runtime.settle(reviewChip.threadId!, VERDICT("APPROVE"));
    await world.driver.onChipSettled(
      reviewChip.threadId!,
      "completed",
      VERDICT("APPROVE"),
      null,
    );
    await world.driver.idle();
    expect(stateOf(world, runId).parts[0]?.status).toBe("integrated");
  });

  it("правки ревьюера отклоняются, сохраняются в коммите и не сливаются", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");
    const reviewChip = world.store
      .listChips(runId)
      .filter((chip) => chip.purpose === "part_review" && chip.partId === "part-1")
      .at(-1)!;
    world.host.dirtyWorktrees.add(reviewChip.worktree!);
    world.runtime.settle(reviewChip.threadId!, VERDICT("APPROVE"));
    await world.driver.onChipSettled(
      reviewChip.threadId!,
      "completed",
      VERDICT("APPROVE"),
      null,
    );
    await world.driver.idle();
    const after = stateOf(world, runId);
    expect(after.stage).toBe("part_gate");
    expect(after.parts[0]?.status).toBe("blocked");
    expect(world.host.merges).toHaveLength(0);
    const event = world.store
      .listEvents(runId, 100)
      .find((item) => item.type === "review_mutation_rejected");
    expect(event).toBeDefined();
    expect(event?.data.dirty).toBe(true);
    expect(event?.data.preservedCommit).toBeTruthy();
    expect(world.host.dirtyWorktrees.has(reviewChip.worktree!)).toBe(false);
  });

  it("ждёт диск и бронь: при нехватке не запускает чипы", async () => {
    const world = makeWorld();
    world.host.diskFreeGb = 2;
    const runId = await startRun(world);
    expect(stateOf(world, runId).stage).toBe("prepare");
    expect(world.runtime.spawns).toHaveLength(0);
    expect(world.store.listEvents(runId, 20).some((e) => e.type === "disk_wait")).toBe(true);
    world.host.diskFreeGb = 100;
    await world.driver.reconcileAll();
    await world.driver.idle();
    expect(stateOf(world, runId).stage).toBe("design");

    const world2 = makeWorld();
    world2.host.leaseMode = "missing";
    const run2 = await startRun(world2);
    expect(stateOf(world2, run2).stage).toBe("prepare");
    expect(world2.runtime.spawns).toHaveLength(0);
    expect(
      world2.store.listEvents(run2, 20).some((e) => e.type === "lease_unverified"),
    ).toBe(true);
  });

  it("стратегический советник может отправить часть на новый техплан", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");
    const sameFinding = VERDICT("REQUEST_CHANGES", "один и тот же дефект");
    await settle(world, runId, "part_review", sameFinding, "part-1");
    const writer1 = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    world.runtime.settle(writer1.threadId!, WRITER_REPORT);
    await world.driver.onChipSettled(writer1.threadId!, "completed", WRITER_REPORT, null);
    await world.driver.idle();
    // Второй такой же дефект → сразу стратег (same cause >= 2).
    await settle(world, runId, "part_review", sameFinding, "part-1");
    expect(stateOf(world, runId).advice?.kind).toBe("senior");
    await settle(
      world,
      runId,
      "advice",
      '```json\n{"action":"replan","reason":"сменить способ","guidance":"разбей на два шага"}\n```',
    );
    const after = stateOf(world, runId);
    const updated = after.parts[0]!;
    expect(updated.replanned).toBe(true);
    expect(updated.attempts).toBe(2);
    expect(updated.status).toBe("writing");
    expect(updated.strategicGuidance).toContain("разбей на два шага");
    const newWriter = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    expect(newWriter.id).not.toBe(writer1.id);
    expect(String(newWriter.meta.prompt)).toContain("разбей на два шага");
  });

  it("возвращает исполнителю, если в ветке части нет коммитов", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    const chip = world.store
      .listChips(runId)
      .filter((c) => c.purpose === "writer" && c.partId === "part-1")
      .at(-1)!;
    world.runtime.settle(chip.threadId!, WRITER_REPORT);
    await world.driver.onChipSettled(
      chip.threadId!,
      "completed",
      WRITER_REPORT,
      null,
    );
    await world.driver.idle();
    const after = stateOf(world, runId);
    expect(after.parts[0]?.status).toBe("writing");
    expect(after.parts[0]?.attempts).toBe(1);
    expect(world.runtime.sends).toHaveLength(1);
    expect(world.runtime.sends[0]?.text).toContain("нет коммитов");
  });

  it("не запускает волну, пока существует hold.json", async () => {
    const world = makeWorld({
      holdFilePath: "~/.config/herdr-app/workday/hold.json",
    });
    world.host.holdExists = true;
    const runId = await startRun(world);
    expect(stateOf(world, runId).stage).toBe("prepare");
    expect(world.runtime.spawns).toHaveLength(0);
    expect(world.host.worktrees).toHaveLength(0);

    world.host.holdExists = false;
    await world.driver.reconcileAll();
    await world.driver.idle();
    expect(stateOf(world, runId).stage).toBe("design");
    expect(world.runtime.spawns).toHaveLength(2);
  });

  it("ждёт бронь памяти, если mac-ram-lease занят (BUSY)", async () => {
    const world = makeWorld();
    world.host.leaseMode = "busy";
    const runId = await startRun(world);
    expect(stateOf(world, runId).stage).toBe("prepare");
    expect(world.runtime.spawns).toHaveLength(0);
    expect(
      world.store.listEvents(runId, 20).some((e) => e.type === "lease_busy"),
    ).toBe(true);

    world.host.leaseMode = "granted";
    await world.driver.reconcileAll();
    await world.driver.idle();
    expect(stateOf(world, runId).stage).toBe("design");
    expect(world.runtime.spawns).toHaveLength(2);
  });
});

describe("ShipDriver: восстановление после перезапуска", () => {
  it("подхватывает завершившийся поток и потерянное поручение по метаданным", async () => {
    const world = makeWorld();
    const runId = await startRun(world);
    const chips = world.store.listChips(runId);
    expect(chips).toHaveLength(2);
    const architect = chips.find((chip) => chip.role === "architect")!;
    const copilot = chips.find((chip) => chip.role === "co-pilot")!;

    // Архитектор завершился, пока плагин был выгружен (событие потеряно).
    world.runtime.settle(architect.threadId!, DESIGN("architect"));
    // У второго чипа потеряли threadId (сбой между spawn и записью в БД).
    copilot.threadId = null;
    copilot.status = "spawning";
    world.store.updateChip(copilot);

    // Перезапуск: новый драйвер на том же хранилище и runtime.
    const driver = new ShipDriver(
      world.store,
      world.runtime,
      () => world.config,
    );
    await driver.reconcileAll();
    await driver.idle();

    const chipsAfter = world.store.listChips(runId);
    const copilotAfter = chipsAfter.find((chip) => chip.id === copilot.id)!;
    expect(copilotAfter.threadId).not.toBeNull();
    expect(copilotAfter.status).toBe("running");
    // Дубликата запуска нет: по-прежнему два потока дизайна.
    expect(world.runtime.spawns).toHaveLength(2);
    expect(stateOf(world, runId).stage).toBe("design");

    // Второй дизайнер завершился — собираются предложения и открывается гейт.
    await settle(world, runId, "design", DESIGN("co-pilot"));
    const state = stateOf(world, runId);
    expect(state.stage).toBe("design_gate");
    expect(state.design.proposals).toHaveLength(2);
    expect(state.design.proposals.map((p) => p.role)).toEqual([
      "architect",
      "co-pilot",
    ]);
  });

  it("создаёт видимый корневой поток и привязывает чипы к нему (Agent Graph)", async () => {
    const world = makeWorld({ rootThreadEnabled: true });
    const runId = await startRun(world);
    const state = stateOf(world, runId);
    expect(state.rootThreadId).toBeTruthy();
    const rootSpawn = world.runtime.spawns.find(
      (spawn) => spawn.request.metadata.shipChipId === "root",
    );
    expect(rootSpawn).toBeDefined();
    expect(rootSpawn?.request.visible).toBe(true);
    expect(rootSpawn?.request.parentThreadId).toBeUndefined();
    expect(rootSpawn?.request.title).toContain("команда");
    const designSpawns = world.runtime.spawns.filter(
      (spawn) => spawn.request.metadata.shipPurpose === "design",
    );
    expect(designSpawns).toHaveLength(2);
    for (const spawn of designSpawns) {
      expect(spawn.request.parentThreadId).toBe(state.rootThreadId);
    }
  });

  it("открывает и закрывает интерактивный гейт (форма в потоке и Agent Board)", async () => {
    const world = makeWorld();
    const runId = await startRun(world);
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    const gate = world.store.findPendingGate(runId, "design")!;
    expect(world.runtime.gatesOpened).toContain(gate.id);
    expect(world.runtime.gatesClosed).not.toContain(gate.id);
    await world.driver.resolveGate(runId, gate.id, { decision: "approve" });
    await world.driver.idle();
    expect(world.runtime.gatesClosed).toContain(gate.id);
  });

  it("вложения копируются в ветку среза, досье и первое сообщение ролей", async () => {
    const world = makeWorld();
    world.runtime.readAttachment = async (projectId, path) => ({
      base64: Buffer.from(`data:${projectId}:${path}`).toString("base64"),
    });
    const runId = await world.driver.start(
      {
        task: "Сделай фичу с макетом",
        verifyCommands: ["echo ok"],
        attachments: [
          {
            path: "p/a.png",
            name: "a.png",
            relativePath: "папка/a.png",
            mimeType: "image/png",
            sizeBytes: 10,
            sourceProjectId: "proj_test",
          },
        ],
      },
      PROJECT,
    );
    await world.driver.idle();
    const state = stateOf(world, runId);
    expect(state.stage).toBe("design");
    expect(state.attachments).toHaveLength(1);
    expect(state.attachments?.[0]).toMatchObject({
      name: "a.png",
      uploadedPath: "p/a.png",
      relativePath: "папка/a.png",
      repoPath: `docs/ship/${state.slug}/attachments/папка/a.png`,
      type: "localImage",
      sourceProjectId: "proj_test",
    });
    const write = world.host.writes.find((item) =>
      item.path.endsWith(`/attachments/папка/a.png`),
    );
    expect(write).toBeDefined();
    expect(write?.encoding).toBe("base64");
    expect(write?.content).toBe(
      Buffer.from("data:proj_test:p/a.png").toString("base64"),
    );
    const designSpawns = world.runtime.spawns.filter(
      (spawn) => spawn.request.metadata.shipPurpose === "design",
    );
    expect(designSpawns).toHaveLength(2);
    for (const spawn of designSpawns) {
      expect(spawn.request.attachments).toEqual([
        {
          type: "localImage",
          path: "p/a.png",
          sourceProjectId: "proj_test",
        },
      ]);
      expect(spawn.request.prompt).toContain(
        `docs/ship/${state.slug}/attachments/папка/a.png`,
      );
    }
    const dossier = world.host.writes.find((item) =>
      item.path.endsWith(`/docs/ship/${state.slug}/dossier.md`),
    );
    expect(dossier?.content).toContain("## Вложения");
  });

  it("отклонение дизайна владельцем запускает новый проход с комментарием", async () => {
    const world = makeWorld();
    const runId = await startRun(world);
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    const gate = world.store.findPendingGate(runId, "design")!;
    await world.driver.resolveGate(runId, gate.id, {
      decision: "reject",
      comment: "ужми границы",
    });
    await world.driver.idle();
    const state = stateOf(world, runId);
    expect(state.stage).toBe("design");
    expect(state.design.revision).toBe(2);
    expect(state.design.feedback).toBe("ужми границы");
    const newSpawns = world.runtime.spawns.filter(
      (spawn) => spawn.request.title.includes("r2"),
    );
    expect(newSpawns).toHaveLength(2);
    expect(newSpawns[0]?.request.prompt).toContain("ужми границы");
  });
});

describe("ShipDriver: продолжение остановленного запуска", () => {
  it("resumeRun возвращает остановленный wave в работу и не перескакивает гейты", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    expect(stateOf(world, runId).parts[0]?.status).toBe("writing");
    await world.driver.stop(runId, "проверка остановки");
    expect(stateOf(world, runId).stage).toBe("stopped");
    expect(stateOf(world, runId).resumeStage).toBe("wave");
    await world.driver.resumeRun(runId, "владелец просил продолжить");
    await world.driver.idle();
    const after = stateOf(world, runId);
    expect(after.stage).toBe("wave");
    expect(after.error).toBeUndefined();
    expect(after.parts[0]?.status).toBe("writing");
  });
});

describe("ShipDriver: постоянный экономичный дирижёр", () => {
  it("синтезирует дизайн через корневой поток и открывает гейт с рекомендацией", async () => {
    const world = makeWorld({ rootThreadEnabled: true });
    const runId = await startRun(world);
    const rootSpawn = world.runtime.spawns.find(
      (spawn) => spawn.request.metadata.shipChipId === "root",
    );
    expect(rootSpawn?.request.prompt).toContain("постоянный экономичный дирижёр");
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    let state = stateOf(world, runId);
    expect(state.stage).toBe("design");
    expect(state.conductor?.kind).toBe("design");
    expect(state.conductor?.sentAt).toBeTruthy();
    expect(state.design.proposals).toHaveLength(2);
    const requestId = state.conductor!.id;
    const rootThreadId = state.rootThreadId!;
    const cardSend = world.runtime.sends.find((send) =>
      send.text.includes(requestId),
    );
    expect(cardSend?.threadId).toBe(rootThreadId);
    await world.driver.onRootSettled(
      rootThreadId,
      "completed",
      `Готово.\n\`\`\`json\n${JSON.stringify({
        requestId,
        action: "continue",
        reason: "оба предложения согласуются",
        guidance: "рекомендую вариант с отдельным модулем",
      })}\n\`\`\``,
      null,
    );
    await world.driver.idle();
    state = stateOf(world, runId);
    expect(state.stage).toBe("design_gate");
    expect(state.conductor).toBeUndefined();
    const gate = world.store.findPendingGate(runId, "design");
    expect(gate?.payload.conductorNote).toContain("рекомендую вариант");
  });


  it("дирижёр проверяет план перед волной и каждую часть перед слиянием", async () => {
    const world = makeWorld({ rootThreadEnabled: true });
    const runId = await startRun(world);
    const root = stateOf(world, runId).rootThreadId!;
    const reply = async (payload: Record<string, unknown>) => {
      const state = stateOf(world, runId);
      expect(state.conductor).toBeDefined();
      const requestId = state.conductor!.id;
      await world.driver.onRootSettled(
        root,
        "completed",
        `\`\`\`json\n${JSON.stringify({ requestId, ...payload })}\n\`\`\``,
        null,
      );
      await world.driver.idle();
    };
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    await reply({ action: "continue", reason: "дизайн ок" });
    expect(stateOf(world, runId).stage).toBe("design_gate");
    const designGate = world.store.findPendingGate(runId, "design")!;
    await world.driver.resolveGate(runId, designGate.id, { decision: "approve" });
    await world.driver.idle();
    await settle(world, runId, "plan", PLAN([{ id: "part-1" }]));
    await settle(world, runId, "plan_review", VERDICT("APPROVE"));
    let state = stateOf(world, runId);
    expect(state.conductor?.kind).toBe("plan_ready");
    expect(state.stage).toBe("plan_review");
    await reply({ action: "continue", reason: "план соответствует критериям" });
    state = stateOf(world, runId);
    expect(state.stage).toBe("wave");
    expect(state.parts[0]?.status).toBe("writing");

    const part = stateOf(world, runId).parts[0]!;
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");
    await settle(world, runId, "part_review", VERDICT("APPROVE"), "part-1");
    state = stateOf(world, runId);
    expect(state.conductor?.kind).toBe("part_approve");
    expect(state.parts[0]?.status).toBe("reviewing");
    await reply({ action: "continue", reason: "результат полный" });
    state = stateOf(world, runId);
    expect(state.parts[0]?.status).toBe("integrated");
    expect(state.stage).toBe("final_review");
  });

  it("ответ без requestId (болтовня владельца) не считается ответом на карточку", async () => {
    const world = makeWorld({ rootThreadEnabled: true });
    const runId = await startRun(world);
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    const state = stateOf(world, runId);
    expect(state.conductor?.kind).toBe("design");
    await world.driver.onRootSettled(
      state.rootThreadId!,
      "completed",
      "Сейчас проверю статус запуска.",
      null,
    );
    await world.driver.idle();
    expect(stateOf(world, runId).conductor?.reply).toBeUndefined();
    expect(stateOf(world, runId).stage).toBe("design");
  });
});

describe("ShipDriver: очистка worktrees, остановка потоков и брони", () => {
  it("убирает worktrees планов, ревью и влитых частей, сохраняя срез и активного исполнителя", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [
      { id: "part-1" },
      { id: "part-2", dependsOn: ["part-1"] },
    ]);
    const slicePath = stateOf(world, runId).slicePath;
    const planChips = world.store
      .listChips(runId)
      .filter((chip) => chip.purpose === "plan" || chip.purpose === "plan_review");
    expect(planChips.length).toBeGreaterThanOrEqual(2);
    for (const chip of planChips) {
      expect(world.host.removedWorktrees.some((item) => item.path === chip.worktree)).toBe(true);
    }
    expect(world.host.liveWorktrees.has(slicePath)).toBe(true);

    const part1Writer = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "writer" && chip.partId === "part-1")!;
    expect(world.host.liveWorktrees.has(part1Writer.worktree!)).toBe(true);

    await passPart(world, runId, "part-1");
    expect(stateOf(world, runId).parts[0]?.status).toBe("integrated");
    expect(world.host.removedWorktrees.some((item) => item.path === part1Writer.worktree)).toBe(true);
    const part2Writer = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "writer" && chip.partId === "part-2")!;
    expect(world.host.liveWorktrees.has(part2Writer.worktree!)).toBe(true);
    expect(world.host.liveWorktrees.has(slicePath)).toBe(true);
  });

  it("остановка закрывает активные потоки-чипы и снимает бронь памяти", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const writer = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "writer" && chip.status === "running")!;
    await world.driver.stop(runId);
    expect(world.runtime.stoppedThreads).toContain(writer.threadId);
    const stoppedChip = world.store.getChip(writer.id)!;
    expect(stoppedChip.status).toBe("failed");
    expect(stateOf(world, runId).stage).toBe("stopped");
    expect(
      world.host.leases.some(
        (lease) => lease.action === "release" && lease.holder.includes(stateOf(world, runId).slug),
      ),
    ).toBe(true);
    expect(stateOf(world, runId).leases.every((lease) => !lease.active)).toBe(true);
  });

  it("releaseOrphanLeases снимает забытую бронь остановленного запуска, но не активного", async () => {
    const world = makeWorld();
    const stoppedRun = await toWave(world, [{ id: "part-1" }]);
    await world.driver.stop(stoppedRun);
    const stoppedRow = world.store.getRun(stoppedRun)!;
    stoppedRow.state.leases = [{ holder: "ship-forgotten", active: true }];
    world.store.saveRunState(stoppedRun, stoppedRow.state);

    const activeRun = await startRun(world, "Другая активная задача");
    const activeLease = stateOf(world, activeRun).leases.find((lease) => lease.active)!;
    const released = await world.driver.releaseOrphanLeases();
    expect(released).toContain("ship-forgotten");
    expect(released).not.toContain(activeLease.holder);
    expect(stateOf(world, stoppedRun).leases.some((lease) => lease.active)).toBe(false);
    expect(stateOf(world, activeRun).leases.some((lease) => lease.active && lease.holder === activeLease.holder)).toBe(true);
  });
});


describe("ShipDriver: общая пауза Ship", () => {
  it("останавливает активный чип, снимает бронь и продолжает поток после снятия паузы", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const writer = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "writer" && chip.status === "running")!;
    expect(stateOf(world, runId).leases.some((lease) => lease.active)).toBe(true);

    world.config.systemPaused = true;
    const paused = await world.driver.pauseAll();
    expect(paused.stoppedChips).toBeGreaterThan(0);
    expect(paused.releasedLeases).toBeGreaterThan(0);
    expect(world.runtime.stoppedThreads).toContain(writer.threadId);
    expect(world.store.getChip(writer.id)?.status).toBe("paused");
    expect(stateOf(world, runId).leases.every((lease) => !lease.active)).toBe(true);

    // Пока пауза включена, движок не запускает и не продолжает чипы.
    await world.driver.reconcileAll();
    await world.driver.idle();
    expect(world.store.getChip(writer.id)?.status).toBe("paused");

    world.config.systemPaused = false;
    await world.driver.reconcileAll();
    await world.driver.idle();
    expect(world.store.getChip(writer.id)?.status).toBe("running");
    expect(stateOf(world, runId).leases.some((lease) => lease.active)).toBe(true);
    expect(
      world.runtime.sends.some(
        (send) =>
          send.threadId === writer.threadId &&
          send.marker.startsWith(`ship:paused-resume:${writer.id}`),
      ),
    ).toBe(true);
  });
});

const issue = {
  id: "report",
  category: "logging",
  severity: "P2",
  required: false,
  file: "check.mjs",
  text: "reuse",
  effect: "report overwritten",
  criterion: "optional",
  evidence: "same path",
  fix: "unique name",
};
function review(f = issue) {
  return (
    "```json\n" +
    JSON.stringify({ verdict: "REQUEST_CHANGES", findings: [f] }) +
    "\n```"
  );
}
async function impasse() {
  const w = makeWorld();
  const id = await toWave(w, [{ id: "a" }]);
  w.host.changed.set(stateOf(w, id).parts[0]!.worktree!, ["src/a/a.ts"]);
  await settle(w, id, "writer", WRITER_REPORT, "a");
  await settle(w, id, "part_review", review(), "a");
  const gate = w.store.findPendingGate(id, "part_impasse")!;
  expect(gate.payload.actions).toContainEqual(
    expect.objectContaining({ id: "ACCEPT_WITH_DEBT" }),
  );
  return { w, id, g: gate.id };
}
describe("решение владельца", () => {
  it("после перезапуска принимает точный SHA, не повторяет Writer и блокирует дубль", async () => {
    const { w, id, g } = await impasse();
    const driver = new ShipDriver(w.store, w.runtime, () => w.config);
    const sha = stateOf(w, id).parts[0].reviewedSha;
    await driver.resolveGate(id, g, { decision: "ACCEPT_WITH_DEBT" });
    await driver.idle();
    expect(stateOf(w, id).parts[0].status).toBe("integrated");
    expect(w.host.merges.map((m) => m.branch)).toEqual([sha]);
    expect(
      w.store.listChips(id).filter((c) => c.purpose === "writer"),
    ).toHaveLength(1);
    expect(
      stateOf(w, id).reviewHistory?.["part:a"].debt?.integrated,
    ).toBeTruthy();
    await expect(
      driver.resolveGate(id, g, { decision: "RETRY_ONCE" }),
    ).rejects.toThrow();
  });
  it("отклоняет approve даже с комментарием, чужой запуск и устаревший SHA", async () => {
    const { w, id, g } = await impasse();
    await expect(
      w.driver.resolveGate(id, g, {
        decision: "approve",
        comment: "принять с долгом",
      }),
    ).rejects.toThrow();
    await expect(
      w.driver.resolveGate("other", g, { decision: "ACCEPT_WITH_DEBT" }),
    ).rejects.toThrow();
    w.host.heads.set(stateOf(w, id).parts[0].worktree!, "changed");
    await expect(
      w.driver.resolveGate(id, g, { decision: "ACCEPT_WITH_DEBT" }),
    ).rejects.toThrow("переход");
    await w.driver.idle();
    expect(w.host.merges).toHaveLength(0);
    expect(w.store.findPendingGate(id, "part_impasse")?.id).not.toBe(g);
  });
  it.each([
    "CHANGE_WRITER",
    "RETRY_ONCE",
    "CHANGE_REVIEWER",
  ] as const)("%s даёт только одну проверку", async (decision) => {
    const { w, id, g } = await impasse();
    const before = stateOf(w, id).parts[0];
    await w.driver.resolveGate(id, g, { decision, comment: "другой подход" });
    await w.driver.idle();
    const next = stateOf(w, id).parts[0];
    if (decision === "CHANGE_WRITER")
      expect(next.writerChipId).not.toBe(before.writerChipId);
    if (decision !== "CHANGE_REVIEWER") {
      w.host.changed.set(next.worktree!, ["src/a/a.ts"]);
      await settle(w, id, "writer", WRITER_REPORT, "a");
    }
    await settle(
      w,
      id,
      "part_review",
      review({ ...issue, severity: "P0" }),
      "a",
    );
    expect(stateOf(w, id).stage).toBe("part_gate");
    expect(stateOf(w, id).reviewHistory?.["part:a"]).toMatchObject({
      extra: 1,
      rounds: 2,
      repeats: 1,
    });
    expect(
      w.store.findPendingGate(id, "part_impasse")?.payload.actions,
    ).not.toContainEqual(expect.objectContaining({ id: "ACCEPT_WITH_DEBT" }));
  });
  it("REPLAN validates the writer and applies it only after the plan, only to this part", async()=>{
    const {w,id,g}=await impasse();
    const original=structuredClone(stateOf(w,id).assignments);
    const writer={provider:"pi",model:"new-writer",reasoningLevel:"high"};
    w.runtime.validateAssignment=async a=>a.model===writer.model;
    await expect(w.driver.resolveGate(id,g,{decision:"REPLAN",assignments:{writer:{...writer,model:"missing"}}})).rejects.toThrow();
    await expect(w.driver.resolveGate(id,g,{decision:"REPLAN",assignments:{review:writer}})).rejects.toThrow();
    await w.driver.resolveGate(id,g,{decision:"REPLAN",comment:"проверить границы",assignments:{writer}});
    await w.driver.idle();
    const planner=stateOf(w,id).parts[0]!.partPlanner!;
    expect(w.store.getChip(planner.chipId)?.meta.assignment).not.toMatchObject(writer);
    expect(planner.writer).toMatchObject(writer);
    await settle(w,id,"plan","PLAN: проверить границы","a");
    const after=stateOf(w,id);
    expect(w.store.getChip(after.parts[0]!.writerChipId!)?.meta.assignment).toMatchObject(writer);
    expect(after.assignments).toEqual(original);
  });
  it("REPLAN даёт три автоматические попытки исправления без нового гейта", async () => {
    const { w, id, g } = await impasse();
    const previous = stateOf(w,id).parts[0]!.writerChipId;
    const activity = () => partActivity(stateOf(w,id).parts[0]!,w.store.listChips(id).map(c=>({...c,partId:c.partId??null})));
    await w.driver.resolveGate(id, g, {
      decision: "REPLAN",
      comment: "новый подход к аттестации",
    });
    await w.driver.idle();
    expect(w.store.listChips(id).filter(c=>c.purpose==="writer" && c.status==="running")).toHaveLength(0);
    expect(activity().label).toContain("Планировщик");
    expect(activity().current?.threadId).toBeTruthy();
    await settle(w,id,"plan","PLAN: проверить источник и затем восстановление","a");
    const part = stateOf(w, id).parts[0]!;
    expect(part.writerChipId).not.toBe(previous);
    expect(activity().label).toContain("Исполнитель");
    expect(activity().current?.threadId).toBe(w.store.getChip(part.writerChipId!)?.threadId);
    expect(w.store.getChip(part.writerChipId!)?.meta.prompt).toContain("проверить источник");
    w.host.changed.set(part.worktree!, ["src/a/a.ts"]);
    await settle(w, id, "writer", WRITER_REPORT, "a");
    for (let round = 1; round <= 4; round++) {
      await settle(
        w,
        id,
        "part_review",
        review({ ...issue, severity: "P0" }),
        "a",
      );
      if (round < 4) {
        expect(stateOf(w, id).stage).not.toBe("part_gate");
        expect(stateOf(w, id).parts[0]!.status).toBe("writing");
        await settle(w, id, "writer", WRITER_REPORT, "a");
      }
    }
    expect(stateOf(w, id).stage).toBe("part_gate");
    expect(stateOf(w, id).reviewHistory?.["part:a"]?.freeReviews).toBe(0);
  });
  it("CHANGE_WRITER применяет выбранное назначение к новому чипу", async () => {
    const { w, id, g } = await impasse();
    const before = stateOf(w, id).parts[0]!;
    const checked: Array<{ provider: string; model?: string }> = [];
    w.runtime.validateAssignment = async (assignment) => {
      checked.push(assignment);
      return assignment.provider === "pi" && assignment.model === "gpt-new";
    };
    await w.driver.resolveGate(id, g, {
      decision: "CHANGE_WRITER",
      comment: "другой агент",
      assignments: {
        writer: { provider: "pi", model: "gpt-new", reasoningLevel: "high" },
      },
    });
    await w.driver.idle();
    expect(checked).toHaveLength(1);
    const state = stateOf(w, id);
    expect(state.assignments.writer).toMatchObject({
      provider: "pi",
      model: "gpt-new",
      reasoningLevel: "high",
      permissionMode: DEFAULT_ASSIGNMENTS.writer?.permissionMode,
    });
    const writer = w.store
      .listChips(id)
      .filter((chip) => chip.purpose === "writer")
      .at(-1)!;
    expect(writer.id).not.toBe(before.writerChipId);
    expect(writer.meta.assignment).toMatchObject({
      provider: "pi",
      model: "gpt-new",
    });
    const spawn = w.runtime.spawns.find(
      (item) => item.request.metadata.shipChipId === writer.id,
    );
    expect(spawn?.request.assignment).toMatchObject({
      provider: "pi",
      model: "gpt-new",
    });
    expect(
      w.store
        .listEvents(id)
        .some(
          (event) =>
            event.type === "part_role_changed" && event.data.role === "writer",
        ),
    ).toBe(true);
  });
  it("CHANGE_REVIEWER меняет назначение ревьюера", async () => {
    const { w, id, g } = await impasse();
    w.runtime.validateAssignment = async (assignment) =>
      assignment.provider === "pi" && assignment.model === "review-new";
    await w.driver.resolveGate(id, g, {
      decision: "CHANGE_REVIEWER",
      comment: "другой ревьюер",
      assignments: {
        review: { provider: "pi", model: "review-new", reasoningLevel: "high" },
      },
    });
    await w.driver.idle();
    const state = stateOf(w, id);
    expect(state.assignments.review).toMatchObject({
      provider: "pi",
      model: "review-new",
    });
    const reviewChip = w.store
      .listChips(id)
      .filter((chip) => chip.purpose === "part_review")
      .at(-1)!;
    expect(reviewChip.meta.assignment).toMatchObject({
      provider: "pi",
      model: "review-new",
    });
    expect(reviewChip.threadId).toBeTruthy();
  });
  it("отклоняет невалидное назначение и оставляет гейт открытым", async () => {
    const { w, id, g } = await impasse();
    const writerBefore = stateOf(w, id).assignments.writer;
    w.runtime.validateAssignment = async () => false;
    await expect(
      w.driver.resolveGate(id, g, {
        decision: "CHANGE_WRITER",
        assignments: { writer: { provider: "missing", model: "none" } },
      }),
    ).rejects.toThrow("каталоге провайдеров");
    expect(w.store.getGate(g)?.status).toBe("pending");
    expect(stateOf(w, id).assignments.writer).toEqual(writerBefore);
    await expect(
      w.driver.resolveGate(id, g, {
        decision: "CHANGE_WRITER",
        assignments: { review: { provider: "pi", model: "x" } },
      }),
    ).rejects.toThrow("только роль writer");
    await expect(
      w.driver.resolveGate(id, g, {
        decision: "RETRY_ONCE",
        assignments: { writer: { provider: "pi", model: "x" } },
      }),
    ).rejects.toThrow("только для смены исполнителя или ревьюера");
    expect(w.store.getGate(g)?.status).toBe("pending");
  });
  it("пауза не выдаёт работу и сохраняет решение", async () => {
    const { w, id, g } = await impasse();
    await w.driver.resolveGate(id, g, { decision: "PAUSE" });
    await w.driver.idle();
    expect(stateOf(w, id).stage).toBe("part_gate");
    const gate = w.store.findPendingGate(id, "part_impasse")!;
    w.config.systemPaused = true;
    await expect(
      w.driver.resolveGate(id, gate.id, { decision: "RETRY_ONCE" }),
    ).rejects.toThrow();
    expect(w.host.merges).toHaveLength(0);
  });
  it("ошибка интеграции не завершает часть", async () => {
    const { w, id, g } = await impasse();
    const s = stateOf(w, id);
    s.verifyCommands = ["FAIL"];
    w.store.saveRunState(id, s);
    await expect(
      w.driver.resolveGate(id, g, { decision: "ACCEPT_WITH_DEBT" }),
    ).rejects.toThrow("переход");
    await w.driver.idle();
    expect(stateOf(w, id).parts[0].status).toBe("blocked");
    expect(
      stateOf(w, id).reviewHistory?.["part:a"].debt?.integrated,
    ).toBeUndefined();
  });
});

import { trace } from "./source-base";
import {
  history,
  record,
  allowed,
  policy,
  finalOutcome,
  classify,
} from "../lib/review-policy";
import type { PartState, Verdict } from "../lib/types";
describe("политика", () => {
  const v: Verdict = {
    verdict: "REQUEST_CHANGES",
    summary: "",
    findings: [issue],
  };
  const part = { id: "source-base", attempts: 0 } as PartState;
  it.each([
    ["P0", false, "fix"],
    ["P1", false, "fix"],
    ["P2", true, "fix"],
    ["P2", false, "debt"],
    ["P3", false, "pass"],
    ["P3", true, "fix"],
  ] as const)("%s обязательность %s", (severity, required, result) => {
    expect(
      classify({ ...v, findings: [{ ...issue, severity, required }] }),
    ).toBe(result);
  });
  it("не принимает неполные или противоречивые замечания", () => {
    expect(classify({ ...v, findings: [{ text: "?" }] })).toBe("gate");
    expect(
      classify({
        ...v,
        verdict: "APPROVE",
        findings: [{ ...issue, required: true }],
      }),
    ).toBe("gate");
  });
  it("различает дефекты одного файла и сохраняет ключ при переносе строки", () => {
    const h = history({} as RunState, part);
    for (const [i, id] of ["A", "A", "B"].entries())
      record(
        h,
        { ...v, findings: [{ ...issue, id, line: i, text: "вариант " + i }] },
        "head",
        "r" + i,
        i,
      );
    expect(h.repeats).toBe(1);
    expect(h.reviews.map((r) => r.verdict.findings[0].firstRound)).toEqual([
      1, 1, 3,
    ]);
  });
  it("source-base: лимит до перепланирования, прежние approve не дают новых раундов", () => {
    const s = {} as RunState;
    const h = history(s, part);
    let owner = 0;
    for (const [event, sha] of trace) {
      if (event === "part_review_started" && allowed(s, h)) {
        h.calls++;
        record(
          h,
          { ...v, findings: [{ ...issue, severity: "P1" }] },
          sha,
          "r" + h.calls,
          h.calls,
        );
      }
      if (event === "part_gate_approved") owner++;
      if (event === "part_replanned") expect(allowed(s, h)).toBe(false);
    }
    expect([
      owner,
      h.calls,
      trace.filter((t) => t[0] === "part_review_started").length,
    ]).toEqual([4, 3, 15]);
    const legacy = history({} as RunState, { ...part, reviewRound: 15 });
    expect(allowed(s, legacy)).toBe(false);
  });
  it("ограничивает инфраструктуру и общий бюджет даже при смене id", () => {
    const s = { reviewOptions: { maxCalls: 2 } } as RunState;
    const h = history(s, part);
    h.errors = 2;
    expect(allowed(s, h)).toBe(false);
    h.calls = 2;
    expect(allowed(s, history(s, { ...part, id: "other" }))).toBe(false);
    expect(
      ["low", "normal", "high"].map(
        (risk) => policy({ risk: risk as "low" | "normal" | "high" }).limit,
      ),
    ).toEqual([2, 3, 4]);
  });
  it("финал учитывает принятый долг, возвращает новый риск владельцу и блокирует P1", async () => {
    const { w, id, g } = await impasse();
    await w.driver.resolveGate(id, g, { decision: "ACCEPT_WITH_DEBT" });
    await w.driver.idle();
    const s = stateOf(w, id);
    expect(finalOutcome(s, v)).toBe("pass");
    expect(
      finalOutcome(s, { ...v, findings: [{ ...issue, evidence: "new" }] }),
    ).toBe("debt");
    expect(
      finalOutcome(s, { ...v, findings: [{ ...issue, severity: "P1" }] }),
    ).toBe("fix");
    await settle(w, id, "final_review", review());
    expect(stateOf(w, id).stage).toBe("done");
  });
});
it("восстановление legacy не вызывает Writer после 15 ревью", async () => {
  const w = makeWorld();
  const id = await toWave(w, [{ id: "source-base" }]);
  await w.driver.stop(id);
  const s = stateOf(w, id);
  delete s.reviewHistory;
  s.parts[0].reviewRound = 15;
  s.parts[0].status = "reviewing";
  w.store.saveRunState(id, s);
  const count = w.store.listChips(id).length;
  await w.driver.resumeRun(id);
  expect(stateOf(w, id).stage).toBe("part_gate");
  expect(w.store.listChips(id)).toHaveLength(count);
  expect(stateOf(w, id).reviewHistory?.["part:source-base"].calls).toBe(15);
});
it("сбой после записи решения не повторяет слияние", async () => {
  const { w, id, g } = await impasse();
  w.store.resolveGate(g, { decision: "ACCEPT_WITH_DEBT" });
  const s = stateOf(w, id);
  history(s, s.parts[0]).decisions.push({
    gate: g,
    action: "ACCEPT_WITH_DEBT",
    time: 1,
  });
  w.store.saveRunState(id, s);
  await new ShipDriver(w.store, w.runtime, () => w.config).kick(id);
  expect(w.host.merges).toHaveLength(0);
  expect(w.store.findPendingGate(id, "part_impasse")?.payload.reason).toContain(
    "Прерывание",
  );
});
it.each(["P2", "P3"])(
  "новое %s после правки не возвращается Writer",
  async (severity) => {
    const w = makeWorld();
    const id = await toWave(w, [{ id: "a" }]);
    w.host.changed.set(stateOf(w, id).parts[0].worktree!, ["src/a/a.ts"]);
    await settle(w, id, "writer", WRITER_REPORT, "a");
    await settle(
      w,
      id,
      "part_review",
      VERDICT("REQUEST_CHANGES", "block"),
      "a",
    );
    await settle(w, id, "writer", WRITER_REPORT, "a");
    await settle(w, id, "part_review", review({ ...issue, severity }), "a");
    expect(stateOf(w, id).parts[0].status).toBe(
      severity === "P2" ? "blocked" : "integrated",
    );
    expect(stateOf(w, id).reviewHistory?.["part:a"].fixes).toBe(1);
  },
);
it("две ошибки провайдера ведут к решению, не к Writer", async () => {
  const w = makeWorld();
  const id = await toWave(w, [{ id: "a" }]);
  w.host.changed.set(stateOf(w, id).parts[0].worktree!, ["src/a/a.ts"]);
  await settle(w, id, "writer", WRITER_REPORT, "a");
  for (let i = 0; i < 2; i++) {
    const chip = w.store.getChip(stateOf(w, id).parts[0].reviewChipId!)!;
    await w.driver.onChipSettled(
      chip.threadId!,
      "failed",
      "",
      "provider error",
    );
    await w.driver.idle();
  }
  expect(stateOf(w, id).stage).toBe("part_gate");
  expect(stateOf(w, id).reviewHistory?.["part:a"]).toMatchObject({
    errors: 2,
    fixes: 0,
  });
});

import { trustLogicVerifier, type GuardedPort } from "../lib/route-runtime";
import type { ShipPlan, StartInput } from "../lib/types";
import { decide, omitOptional } from "../lib/routing";
const routes = [
  ["Изменить цвет кнопки", "solo"],
  ["Исправить опечатку", "solo"],
  ["Изменить отступы интерфейса", "solo"],
  ["Добавить простой фильтр", "solo"],
  ["Исправить локальную ошибку отображения", "solo"],
  ["Исправить потерю состояния после перезапуска", "solo_review"],
  ["Исправить ошибку синхронизации задач", "solo_review"],
  ["Изменить логику блокировки повторного запуска", "solo_review"],
  ["Разработать связанный набор экранов по готовому ТЗ", "team"],
  ["Добавить несколько независимых компонентов", "team"],
  ["Разработать механизм актуализации задач", "team"],
  ["Изменить архитектуру диспетчера Ship", "full_ship"],
  ["Изменить архитектуру управления полномочиями агентов", "full_ship"],
  ["Провести аудит проекта", "research"],
  ["Проанализировать 92 задачи Herdr", "research"],
  ["Подготовить техническое задание", "research"],
  ["Выявить причину ошибки без внесения изменений", "research"],
  ["Проверить готовность проекта к передаче", "research"],
  ["Изменить одну строку авторизации", "full_ship"],
  [
    "Подробное ТЗ. " +
      "Оставить прочее без изменений интерфейса. ".repeat(100) +
      "Изменить цвет кнопки",
    "solo",
  ],
] as const;
function routed(db?: DbLike) {
  const w = makeWorld({
    routing: { rules: {}, maxCalls: 30 },
    defaultAssignments: Object.fromEntries(
      Object.entries(DEFAULT_ASSIGNMENTS).map(([k, v]) => [
        k,
        { ...v, permissionMode: "auto" },
      ]),
    ),
  }, db);
  const calls: string[] = [];
  const port: GuardedPort = {
    allowed: () => true,
    text: async (kind) => {
      calls.push(kind);
      return {
        text:
          kind === "classification"
            ? JSON.stringify({ mode: "team", reason: "Две части" })
            : "Отчёт",
        cost: 0.01,
        tokens: 10,
      };
    },
    inspect: async (_host, cwd) => [
      {
        path: w.host.changed.get(cwd)?.[0] ?? "src/a/a.ts",
        status: "M",
        mode: "100644",
        oldMode: "100644",
        before: "const x=1",
        after: "const x=2",
      },
    ],
    verifyLogic: trustLogicVerifier(async (_h, _c, _b, sha, changes) =>
      changes.map((c) => ({ sha, scope: c.path, control: "fixture" }))),
  };
  Object.assign(w.runtime, { guarded: port });
  return { w, calls, port };
}
const readyPlan: ShipPlan = {
  summary: "две части",
  risks: [],
  parts: ["a", "b"].map((id, i) => ({
    id,
    title: id,
    brief: "Экран " + id,
    verify: [],
    ownedPaths: ["src/" + id + "/**"],
    dependsOn: i ? ["a"] : [],
  })),
};
async function launch(w: World, input: StartInput) {
  const id = await w.driver.start(input, PROJECT);
  await w.driver.idle();
  return id;
}
function withCss(port: GuardedPort) {
  port.inspect = async () => [
    {
      path: "a.css",
      status: "M",
      mode: "100644",
      oldMode: "100644",
      before: ".btn { color:#000; }",
      after: ".btn { color:#fff; }",
    },
  ];
}
const css = {
  kind: "css" as const,
  path: "a.css",
  selector: ".btn",
  property: "color",
  value: "#fff",
};
describe("Auto execution", () => {
  it.each(routes.map(([text, mode], i) => ({ n: i + 1, text, mode })))(
    "scenario $n → $mode",
    async ({ n, text, mode }) => {
      const { w, calls, port } = routed();
      const solo = mode === "solo";
      if (solo) withCss(port);
      const id = await launch(w, {
        task: text,
        controls: solo ? [css] : [],
        approvedPlan: n === 9 ? readyPlan : undefined,
      });
      const state = () => stateOf(w, id);
      const purposes = () => w.runtime.spawns.map((x) => x.request.metadata.shipPurpose);
      expect(state().route?.mode).toBe(mode);
      if (mode === "research") {
        expect(calls).toEqual(n === 15 || n === 18 ? ["research", "audit"] : ["research"]);
        expect(purposes()).toEqual([]);
        expect(w.host.worktrees).toHaveLength(0);
        expect(state().stage).toBe("done");
        return;
      }
      expect(calls).toEqual([]);
      if (mode === "full_ship") {
        expect(purposes()).toEqual(["design", "design"]);
        await settle(w, id, "design", DESIGN("architect"));
        await settle(w, id, "design", DESIGN("co-pilot"));
        await w.driver.resolveGate(id, w.store.findPendingGate(id, "design")!.id, {
          decision: "approve",
        });
      }
      if ((mode === "team" && n !== 9) || mode === "full_ship") {
        expect(state().stage).toBe("plan");
        await settle(w, id, "plan", JSON.stringify(readyPlan));
        await settle(w, id, "plan_review", VERDICT("APPROVE"));
      }
      if (n === 9) expect(purposes()).toEqual(["writer"]);
      const parts = state().parts;
      for (const p of parts) {
        const cur = state().parts.find((x) => x.id === p.id)!;
        if (p.id === "b") expect(cur.baseSha).toBe(state().parts[0].headSha);
        w.host.changed.set(cur.worktree!, [
          solo ? "a.css" : "src/" + (p.id === "task" ? "a" : p.id) + "/a.ts",
        ]);
        await settle(w, id, "writer", WRITER_REPORT, p.id);
        if (!solo) await settle(w, id, "part_review", VERDICT("APPROVE"), p.id);
      }
      if (parts.length > 1) await settle(w, id, "final_review", VERDICT("APPROVE"));
      expect(state().stage, state().error).toBe("done");
      expect(state().done?.resultSha).toBe(w.host.heads.get(state().slicePath));
      expect(w.host.writes).toHaveLength(0);
      expect(purposes().filter((p) => p === "writer")).toHaveLength(
        solo || mode === "solo_review" ? 1 : 2,
      );
      expect(purposes()).toHaveLength(
        solo ? 1 : mode === "solo_review" ? 2 : mode === "full_ship" ? 9 : n === 9 ? 5 : 7,
      );
      expect(w.store.effects.unresolved(id)).toHaveLength(0);
    },
  );
  it("blocks full permissions, missing isolation and untrusted commands", async () => {
    for (const test of ["full", "isolation", "command"]) {
      const { w, port } = routed();
      if (test === "full") w.config.defaultAssignments = DEFAULT_ASSIGNMENTS;
      if (test === "isolation") port.allowed = () => false;
      await expect(launch(w, {task:"Исправить опечатку",verifyCommands:test==="command"?["echo unsafe"]:[]})).rejects.toThrow();
      expect(w.store.listRuns()).toHaveLength(0);
      expect(w.runtime.spawns).toHaveLength(0);
      expect(w.host.commands).toHaveLength(0);
    }
  });
  it("classifies once without a permanent root", async () => {
    const { w, calls } = routed();
    const id = await launch(w, { task: "Разобраться с модулем" });
    await w.driver.kick(id);
    expect(calls).toEqual(["classification"]);
    expect(stateOf(w, id).route?.mode).toBe("team");
    expect(w.runtime.spawns.map((x) => x.request.role)).toEqual(["architect"]);
  });
  it("does not merge an auth diff misclassified as Solo", async () => {
    const { w, port } = routed();
    const id = await launch(w, { task: "Изменить цвет кнопки" });
    port.inspect = async () => [
      {
        path: "auth.ts",
        before: "before",
        after: "after",
        status: "M",
        mode: "100644",
        oldMode: "100644",
      },
    ];
    await settle(w, id, "writer", WRITER_REPORT);
    expect(stateOf(w, id).route?.mode).toBe("full_ship");
    expect(w.host.merges).toHaveLength(0);
    expect(stateOf(w, id).stage).toBe("blocked");
  });
  it("holds a lost spawn response without replay", async () => {
    const { w } = routed();
    let n = 0;
    w.runtime.spawnThread = async () => {
      n++;
      throw Error("lost");
    };
    const id = await launch(w, { task: "Исправить опечатку" });
    expect(w.store.effects.unresolved(id)[0]?.state).toBe("unknown");
    await new ShipDriver(w.store, w.runtime, () => w.config).kick(id);
    expect(n).toBe(1);
  });
  it("retains stop until an in-flight thread is confirmed", async () => {
    const { w } = routed();
    const id = await launch(w, { task: "Исправить опечатку" });
    w.runtime.stopThread = async () => {};
    await w.driver.stop(id);
    expect(stateOf(w, id).stage).toBe("stop_requested");
    await w.driver.onChipSettled(w.runtime.spawns[0].threadId, "cancelled", "", null);
    expect(stateOf(w, id).stage).toBe("stopped");
    expect(w.host.merges).toHaveLength(0);
  });
  it("never lowers a mandatory floor and only omits optional roles before start", () => {
    expect(decide({ task: "Изменить авторизацию", executionMode: "solo" }).mode).toBe(
      "full_ship",
    );
    const r = decide({ task: "несколько независимых компонентов" });
    expect(omitOptional(r, "extra-writer", true)).toBe(false);
    expect(omitOptional(r, "extra-writer", false)).toBe(true);
    expect(r.review).toBe(true);
  });
});

it("Auto pause prevents dispatch, resume keeps the same chip", async () => {
  const { w } = routed();
  w.config.systemPaused = true;
  const id = await launch(w, { task: "Исправить опечатку" });
  expect(w.runtime.spawns).toHaveLength(0);
  w.config.systemPaused = false;
  await w.driver.kick(id);
  expect(w.runtime.spawns).toHaveLength(1);
  w.runtime.stopThread = async (tid) => {
    w.runtime.settle(tid, "");
  };
  w.config.systemPaused = true;
  await w.driver.pauseAll();
  const paused = stateOf(w, id);
  expect(paused.pausedAt).toBeDefined();
  await w.driver.kick(id);
  expect(w.runtime.sends).toHaveLength(0);
  w.config.systemPaused = false;
  await w.driver.kick(id);
  expect(w.runtime.spawns).toHaveLength(1);
  expect(w.runtime.sends).toHaveLength(1);
  expect(stateOf(w, id).parts[0].writerChipId).toBe(paused.parts[0].writerChipId);
});
it("Auto keeps reviewed debt on restart and pins the reviewed commit", async () => {
  const { w } = routed();
  const id = await launch(w, { task: "Исправить ошибку синхронизации задач" });
  await settle(w, id, "writer", WRITER_REPORT);
  await settle(w, id, "part_review", review());
  const gate = w.store.findPendingGate(id, "part_impasse")!;
  const sha = stateOf(w, id).parts[0].reviewedSha;
  const restart = new ShipDriver(w.store, w.runtime, () => w.config);
  await restart.resolveGate(id, gate.id, { decision: "ACCEPT_WITH_DEBT" });
  await restart.idle();
  expect(stateOf(w, id).stage).toBe("done");
  expect(stateOf(w, id).reviewHistory?.["part:task"].debt?.sha).toBe(sha);
  expect(w.host.merges.map((m) => m.branch)).toEqual([sha]);
  expect(w.runtime.spawns).toHaveLength(2);
});
it("Auto stop crossing dispatch holds the lease until confirmation", async () => {
  const { w } = routed();
  let release!: (s: string) => void, entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  w.runtime.spawnThread = async () => {
    entered();
    return new Promise<string>((r) => (release = r));
  };
  const id = await w.driver.start({ task: "Исправить опечатку" }, PROJECT);
  await started;
  await w.driver.stop(id);
  expect(stateOf(w, id).stage).toBe("stop_requested");
  expect(w.host.leases.some((x) => x.action === "release")).toBe(false);
  w.runtime.settle("late", "");
  release("late");
  await w.driver.idle();
  expect(stateOf(w, id).stage).toBe("stopped");
  expect(w.store.effects.unresolved(id)).toHaveLength(0);
});
it("Auto compare-and-swap rejects stale writes and a second queue claim", async () => {
  const { w } = routed();
  const id = await launch(w, { task: "Исправить опечатку" });
  const old = stateOf(w, id),
    fresh = stateOf(w, id);
  fresh.error = "new";
  w.store.saveRunState(id, fresh);
  expect(() => w.store.saveRunState(id, old)).toThrow();
  const task = {
    id: "q",
    title: "Задача",
    projectId: PROJECT.projectId,
    status: "queued" as const,
    description: "",
    bdId: null,
    priority: "P2" as const,
    runId: null,
    verifyCommands: [],
    baseBranch: null,
    maxParallel: null,
    assignments: null,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    finishedAt: null,
    executionMode: "research" as const,
  };
  w.store.insertTask(task);
  const claim = { id: "q", updatedAt: 1, maxActive: 3 };
  w.store.claimTaskAndCreateRun({ ...w.store.getRun(id)!, id: "x" }, claim);
  expect(() =>
    w.store.claimTaskAndCreateRun({ ...w.store.getRun(id)!, id: "y" }, claim),
  ).toThrow();
  expect(w.store.getRun("y")).toBeNull();
  expect(w.store.getTask("q")?.runId).toBe("x");
  expect(w.store.getTask("q")?.executionMode).toBe("research");
});

it("project review minimum and owner rounds survive selection", async () => {
  const { w } = routed();
  w.config.routing!.projects = { [PROJECT.projectId]: { review: true, maxRounds: 2 } };
  w.config.reviewOptions = { rounds: 4, maxCalls: 12 };
  const id = await launch(w, { task: "Исправить опечатку", executionMode: "solo" });
  const s = stateOf(w, id);
  expect(s.route?.mode).toBe("solo_review");
  expect(policy(s.reviewOptions).limit).toBe(2);
});
it("budget stops the next role without losing the writer SHA", async () => {
  const { w } = routed();
  w.config.routing!.maxCalls = 1;
  const id = await launch(w, { task: "Исправить потерю состояния после перезапуска" });
  await settle(w, id, "writer", WRITER_REPORT);
  expect(w.runtime.spawns).toHaveLength(1);
  expect(stateOf(w, id).stage).toBe("blocked");
  expect(stateOf(w, id).parts[0].reviewedSha).toBeTruthy();
});
it("a manual shortcut cannot bypass the risk floor under any flags", () => {
  for (const autoEnabled of [true, false])
    for (const adaptiveRoutesEnabled of [true, false]) {
      const r = decide({
        task: "Упростить права доступа",
        executionMode: "solo",
        autoEnabled,
        adaptiveRoutesEnabled,
      });
      expect(r.mode).toBe("full_ship");
      expect(r.review).toBe(true);
    }
});
it("an approved plan cannot create a cyclic wave", async () => {
  const { w } = routed();
  const p = structuredClone(readyPlan);
  p.parts[0].dependsOn = ["b"];
  await expect(launch(w, { task: "Два экрана", approvedPlan: p })).rejects.toThrow();
  expect(w.store.listRuns()).toHaveLength(0);
  expect(w.runtime.spawns).toHaveLength(0);
});
it("existing debt stays visible when a later independent review reopens a risk", async () => {
  const { w } = routed();
  const id = await launch(w, { task: "Исправить ошибку синхронизации задач" });
  await settle(w, id, "writer", WRITER_REPORT);
  await settle(w, id, "part_review", review());
  const g = w.store.findPendingGate(id, "part_impasse")!;
  await w.driver.resolveGate(id, g.id, { decision: "ACCEPT_WITH_DEBT" });
  const s = stateOf(w, id);
  expect(
    finalOutcome(s, {
      verdict: "REQUEST_CHANGES",
      summary: "now critical",
      findings: [{ ...issue, severity: "P0" }],
    }),
  ).toBe("fix");
  expect(s.reviewHistory!["part:task"].debt?.integrated).toBeTruthy();
});

it("B1 штатный Ship без Auto доходит до гейта дизайна и разрешает остановку",async()=>{
 const w=makeWorld({routing:{rules:{autoEnabled:false,adaptiveRoutesEnabled:false},maxCalls:0}});
 const id=await startRun(w);
 expect(stateOf(w,id).route).toBeUndefined();
 await settle(w,id,"design",DESIGN("architect"));await settle(w,id,"design",DESIGN("co-pilot"));
 expect(stateOf(w,id).stage).toBe("design_gate");
 await w.driver.stop(id);await w.driver.resumeRun(id);
 expect(stateOf(w,id).stage).toBe("design_gate");
 expect(w.runtime.spawns).toHaveLength(2);
});
it("B1 project protection survives disable, explicit requests never fall back",async()=>{
 const {w}=routed();const r=w.config.routing!;
 r.rules={autoEnabled:false,adaptiveRoutesEnabled:false};
 for(const executionMode of ["auto","research","solo"] as const)
  await expect(launch(w,{task:"Опечатка",executionMode})).rejects.toThrow();
 r.projects={[PROJECT.projectId]:{review:true}};
 await expect(launch(w,{task:"Опечатка"})).rejects.toThrow();
 await expect(launch(w,{task:"Опечатка",executionMode:"full_ship"})).rejects.toThrow();
 expect(w.store.listRuns()).toHaveLength(0);
 r.rules.adaptiveRoutesEnabled=true;
 const id=await launch(w,{task:"Исправить опечатку",executionMode:"solo"});
 expect(stateOf(w,id).route?.mode).toBe("solo_review");
});

async function interruptedMerge(crash=false){
 const {w,port}=routed();
 const id=await launch(w,{task:"Исправить потерю состояния после перезапуска"});
 const read=()=>stateOf(w,id);
 const verify=port.verifyLogic!;
 const merge=w.host.mergeBranch.bind(w.host);
 let fail=true,parents="";
 const original=w.host.revParse.bind(w.host);
 w.host.revParse=async(h,cwd,ref)=>ref.endsWith("^@")?parents:original(h,cwd,ref);
 w.host.mergeBranch=async(h,cwd,branch)=>{
  parents=read().route!.candidate+"\n"+branch;
  const result=await merge(h,cwd,branch);
  if(crash)throw Error("process terminated after git merge");
  return result;
 };
 port.verifyLogic=trustLogicVerifier(async(...args)=>{
   if(fail&&args[1]===read().slicePath)throw Error("integration verify failed");
   return verify(...args);
 });
 await settle(w,id,"writer",WRITER_REPORT);
 await settle(w,id,"part_review",VERDICT("APPROVE"));
 expect(read().stage).toBe("blocked");
 expect(read().route?.accepted).toEqual({});
 expect(read().parts[0].status).not.toBe("integrated");
 expect(w.store.activeRuns()).toBe(0);
 const merged=w.host.heads.get(read().slicePath)!;
 expect(read().route?.integration?.merged).toBe(crash?undefined:merged);
 expect(read().route!.candidate).not.toBe(merged);
 fail=false;
 return {w,id,read,merged,restart:()=>new ShipDriver(w.store,w.runtime,()=>w.config)};
}
it.each([true,false])("B2 successful recovery after merge, crash=%s",async crash=>{
 const {w,id,read,merged,restart}=await interruptedMerge(crash);
 const driver=restart();
 await driver.reconcileAll();
 expect(read().stage).toBe("blocked");
 await driver.resumeRun(id);
 await driver.idle();
 expect(read().stage).toBe("done");
 expect(read().route?.integration).toBeUndefined();
 expect(read().done?.resultSha).toBe(merged);
 expect(read().route?.evidence.some(e=>e.sha===merged)).toBe(true);
 expect(w.host.merges).toHaveLength(1);
 expect(w.runtime.spawns).toHaveLength(2);
});
it("B2 rejects a changed slice, supports stop and verifies after correction",async()=>{
 const {w,id,read,merged,restart}=await interruptedMerge();
 const driver=restart();
 w.host.heads.set(read().slicePath,"unrelated");
 await driver.resumeRun(id);
 expect(read().stage).toBe("blocked");
 expect(read().route?.accepted).toEqual({});
 await driver.stop(id);expect(read().stage).toBe("stopped");
 w.host.heads.set(read().slicePath,merged);
 await restart().resumeRun(id);
 expect(read().done?.resultSha).toBe(merged);
 expect(w.host.merges).toHaveLength(1);
});
it("B2 lost receipt never adopts an unrelated merge",async()=>{
 const {w,id,read,restart}=await interruptedMerge(true);
 w.host.revParse=async(_h,_cwd,ref)=>ref==="HEAD"?"foreign":"other\nparents";
 await restart().resumeRun(id);
 expect(read().stage).toBe("blocked");
 expect(read().route?.accepted).toEqual({});
 expect(w.host.merges).toHaveLength(1);
});

import {NotSent} from "../lib/effects";
it("B3 proven pre-dispatch rejection frees the reservation and permits explicit resume",async()=>{
 const {w}=routed();
 const spawn=w.runtime.spawnThread.bind(w.runtime);
 w.runtime.spawnThread=async()=>{throw new NotSent("closed locally")};
 const id=await launch(w,{task:"Исправить опечатку"});
 expect(w.store.effects.list(id)[0]).toMatchObject({state:"cancelled",reserved:null});
 expect(w.store.activeRuns()).toBe(0);
 await w.driver.reconcileAll();
 expect(w.runtime.spawns).toHaveLength(0);
 w.runtime.spawnThread=spawn;
 await w.driver.resumeRun(id);await w.driver.idle();
 expect(w.runtime.spawns).toHaveLength(1);
 expect(w.store.effects.unresolved(id)[0].state).toBe("running");
});
async function lostResponse(found:boolean){
 const {w}=routed();
 const spawn=w.runtime.spawnThread.bind(w.runtime);
 let calls=0;
 w.runtime.spawnThread=async r=>{calls++;if(found)await spawn(r);throw Error("lost reply")};
 const id=await launch(w,{task:"Исправить опечатку"});
 const key=w.store.effects.unresolved(id)[0].id;
 const read=()=>stateOf(w,id);
 expect(read().stage).toBe("blocked");
 expect(w.store.activeRuns()).toBe(1);
 const driver=new ShipDriver(w.store,w.runtime,()=>w.config);
 await driver.reconcileAll();
 expect(calls).toBe(1);
 return {id,key,driver,w,read,calls:()=>calls,rev:()=>read().route!.revision};
}
it("B3 reattaches only the existing thread after restart; repeated decision is stale",async()=>{
 const {id,key,driver,w,read,calls,rev}=await lostResponse(true);
 await expect(driver.resumeRun(id)).rejects.toThrow();
 const revision=rev();
 await driver.reconcileEffect(id,key,revision,"RECHECK");
 expect(w.store.getChip(key)?.threadId).toBe(w.runtime.spawns[0].threadId);
 expect(read().parts[0].writerChipId).toBe(key);
 await expect(driver.reconcileEffect(id,key,revision,"RECHECK")).rejects.toThrow();
 await driver.reconcileAll();
 expect(w.store.effects.unresolved(id)[0].state).toBe("running");
 expect(calls()).toBe(1);
});
it("B3 unknown is not absence; hold, stop and explicit closure preserve liability",async()=>{
 const {id,key,driver,w,read,calls,rev}=await lostResponse(false);
 await driver.reconcileEffect(id,key,rev(),"RECHECK");
 expect(w.store.effects.unresolved(id)[0].state).toBe("unknown");
 await driver.reconcileEffect(id,key,rev(),"HOLD");
 expect(read().route?.suspendedEffect).toBe(key);
 await driver.stop(id);
 expect(read().stage).toBe("stop_requested");
 const pending=read();
 pending.leases.push({holder:"uncertain",active:true});
 w.store.saveRunState(id,pending);
 const revision=rev();
 await driver.reconcileEffect(id,key,revision,"CLOSE_UNKNOWN");
 await driver.releaseOrphanLeases();
 expect(read().leases.find(l=>l.holder==="uncertain")?.active).toBe(true);
 expect(read().stage).toBe("stopped");
 expect(read().route?.closedUnknown).toBe(key);
 expect(w.store.activeRuns()).toBe(1);
 await expect(driver.reconcileEffect(id,key,revision,"CLOSE_UNKNOWN")).rejects.toThrow();
 await expect(driver.resumeRun(id)).rejects.toThrow();
 await driver.reconcileAll();
 expect(w.host.leases.some(l=>l.action==="release")).toBe(false);
 expect(w.store.effects.unresolved(id)).toHaveLength(1);
 expect(calls()).toBe(1);
});
it("B3 confirms a stopped recovered thread without a second dispatch",async()=>{
 const {id,key,driver,w,read,calls,rev}=await lostResponse(true);
 await driver.stop(id);
 w.runtime.settle(w.runtime.spawns[0].threadId,"");
 await driver.reconcileEffect(id,key,rev(),"RECHECK");
 expect(read().stage).toBe("stopped");
 expect(w.store.effects.unresolved(id)).toHaveLength(0);
 expect(w.store.activeRuns()).toBe(0);
 expect(calls()).toBe(1);
});

it("B2 confirms real Git merge parents after losing the receipt, preserves uncommitted files",async()=>{
 const {mkdtempSync,writeFileSync,readFileSync}=await import("node:fs");
 const {tmpdir}=await import("node:os");
 const {join}=await import("node:path");
 const {execFileSync}=await import("node:child_process");
 const dir=mkdtempSync(join(tmpdir(),"ship-b2-"));
 const git=(...args:string[])=>execFileSync("git",["-C",dir,"-c","user.name=Test","-c","user.email=test@local","-c","core.hooksPath=/dev/null",...args],{encoding:"utf8"}).trim();
 git("init","-q","-b","slice");
 writeFileSync(join(dir,"a.css"),".btn { color:#000; }");git("add","a.css");git("commit","-qm","base");
 const before=git("rev-parse","HEAD");
 git("switch","-qc","writer");writeFileSync(join(dir,"a.css"),".btn { color:#fff; }");
 git("commit","-qam","writer");const writer=git("rev-parse","HEAD");
 git("switch","-q","slice");git("merge","--no-ff","-qm","test",writer);
 const merged=git("rev-parse","HEAD");
 writeFileSync(join(dir,"local.txt"),"keep");
 const {w,port}=routed();
 const id=await launch(w,{task:"Изменить цвет кнопки",controls:[css]});
 const s=stateOf(w,id);
 const chip=w.store.getChip(s.parts[0].writerChipId!)!;
 chip.status="done";
 w.store.updateChip(chip);
 w.store.effects.settle(id,chip.id);
 s.baseSha=before;s.slicePath=dir;s.route!.candidate=before;
 s.parts[0].reviewedSha=writer;s.parts[0].status="verifying";
 s.route!.integration={partId:"task",before,writer,debt:false};
 w.store.saveRunState(id,s);
 const {inspectGit}=await import("../lib/route-host");
 const {realpathSync}=await import("node:fs");
 port.inspect=async(_h,cwd,base,head)=>inspectGit(realpathSync(cwd),base,head);
 w.host.revParse=async(_host,_cwd,ref)=>git("rev-parse",ref);
 const fresh=new ShipDriver(w.store,w.runtime,()=>w.config);
 await fresh.kick(id);
 expect(stateOf(w,id).route?.candidate).toBe(merged);
 expect(stateOf(w,id).route?.integration).toBeUndefined();
 expect(stateOf(w,id).done?.resultSha).toBe(merged);
 expect(git("rev-parse","HEAD")).toBe(merged);
 expect(w.host.merges).toHaveLength(0);
 expect(readFileSync(join(dir,"local.txt"),"utf8")).toBe("keep");
});

it("B4 reconciles two closed runs after restart and admits only one queued task per freed slot", async () => {
  const {createFakePluginHost} = await import("@get-bb/plugin-sdk/testing");
  const {default: plugin} = await import("../server");
  const {mkdtempSync} = await import("node:fs");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const statuses = new Map<string,string>();
  const {bb,harness} = createFakePluginHost({
    pluginId:"ship", dataDir:mkdtempSync(join(tmpdir(),"b4-")), experimental_hostEntry:true,
    settings:{maxActiveRuns:2, memoryLeaseEnabled:false, minDiskFreeGb:0, holdFilePath:"",
      watchdogEnabled:false, queuePaused:false, systemPaused:false},
    sdk:{
      projects:{get:async()=>({id:"local",name:"local",sources:[{isDefault:true,path:"/fixture",hostId:"fixture"}]}) as never},
      threads:{get:async({threadId})=>({status:statuses.get(threadId)}) as never},
    },
    experimental_callHostRpc:async c=>{
      if(c.method==="memoryLease")return {grant:"granted",message:""};
      throw Error("fixture: "+c.method);
    }
  });
  try {
    const {w}=routed(bb.storage.database() as unknown as DbLike);
    const spawn=w.runtime.spawnThread.bind(w.runtime);
    w.runtime.spawnThread=async r=>{await spawn(r);throw Error("lost")};
    const close=async()=>{
      const id=await launch(w,{task:"Исправить опечатку"});
      const key=w.store.effects.unresolved(id)[0].id;
      const rev=()=>stateOf(w,id).route!.revision;
      await w.driver.reconcileEffect(id,key,rev(),"CLOSE_UNKNOWN");
      return {id,key,rev,thread:w.runtime.spawns.at(-1)!.threadId};
    };
    const a=await close(), b=await close();
    const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
    await restarted.reconcileAll();
    expect(w.store.activeRuns()).toBe(2);
    expect(w.store.getChip(a.key)?.threadId).toBe(a.thread);
    expect(w.runtime.spawns).toHaveLength(2);
    await expect(restarted.resumeRun(b.id)).rejects.toThrow();
    await plugin(bb);
    const queue=async(title:string)=>{
      const item=await harness.callRpc("ship_tasks_create",{title,projectId:"local"}) as {id:string};
      await harness.callRpc("ship_tasks_queue",{taskId:item.id});
      return item.id;
    };
    const next=await queue("Первая"), later=await queue("Вторая");
    expect(w.store.getTask(next)?.runId).toBeNull();
    const view=await harness.callRpc("ship_state",null) as import("../lib/view").ShipStateOutput;
    expect(view.runs.find(r=>r.id===a.id)?.route?.uncertain).toEqual([a.key]);
    const revision=a.rev();
    const recheck=()=>harness.callRpc("ship_reconcile_effect",
      {runId:a.id,effectId:a.key,revision,action:"RECHECK"},
      {experimental_user:{id:"owner"},experimental_caller:{kind:"client"}});
    statuses.set(a.thread,"cancelled");
    await recheck();
    await expect(recheck()).rejects.toThrow();
    await expect.poll(()=>w.store.getTask(next)?.runId).toBeTruthy();
    expect(w.store.getTask(later)?.runId).toBeNull();
    expect(w.store.effects.unresolved(a.id)).toHaveLength(0);
    expect(w.store.effects.unresolved(b.id)).toHaveLength(1);
    expect(stateOf(w,b.id).leases.some(l=>l.active)).toBe(true);
    expect(harness.experimental_hostRpcCalls.filter(c=>c.method==="memoryLease")).toHaveLength(1);
    expect(w.store.listRuns()).toHaveLength(3);
  } finally {await harness.dispose()}
});

it("B4 late completion races manual recheck without duplicate release",async()=>{
  const {id,key,driver,w,read,calls,rev}=await lostResponse(true);
  await driver.reconcileEffect(id,key,rev(),"CLOSE_UNKNOWN");
  w.runtime.settle(w.runtime.spawns[0].threadId,"done");
  await Promise.all([driver.reconcileEffect(id,key,rev(),"RECHECK"),driver.reconcileAll()]);
  await driver.reconcileAll();
  await driver.releaseOrphanLeases();
  expect(read().stage).toBe("stopped");
  expect(read().route?.closedUnknown).toBeUndefined();
  expect(w.store.activeRuns()).toBe(0);
  expect(w.host.leases.filter(l=>l.action==="release")).toHaveLength(1);
  expect(calls()).toBe(1);
});

it("B4 retains an unconfirmed lease and retries only that holder after restart", async () => {
  const {id,key,driver,w,read,rev}=await lostResponse(true);
  const pending=read();
  pending.leases.push({holder:"retry",active:true});
  w.store.saveRunState(id,pending);
  await driver.reconcileEffect(id,key,rev(),"CLOSE_UNKNOWN");
  const release=w.host.memoryLease.bind(w.host);
  w.host.memoryLease=async (...args)=> {
    if(args[2]==="retry")throw Error("offline");
    return release(...args);
  };
  w.runtime.settle(w.runtime.spawns[0].threadId,"done");
  await driver.reconcileAll();
  expect(read().leases.filter(l=>l.active).map(l=>l.holder)).toEqual(["retry"]);
  expect(read().route?.closedUnknown).toBe(key);
  expect(w.store.activeRuns()).toBe(1);
  w.host.memoryLease=release;
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  expect(w.host.leases.filter(l=>l.action==="release")).toHaveLength(2);
  expect(w.store.activeRuns()).toBe(0);
});

it.each([false,true])("B4 followup response loss preserves evidence before and after close (%s)", async closed => {
  const {w}=routed();
  const id=await launch(w,{task:"Исправить опечатку"});
  const chip=w.store.listChips(id).find(c=>c.threadId)!;
  const thread=chip.threadId!;
  w.store.effects.settle(id,chip.id);
  let proof=false;
  let sends=0;
  Object.assign(w.runtime,{followupFinished:async (t:string,m:string)=>{
    expect(t).toBe(thread);
    expect(m).toBe(`ship-followup:${id}:followup-marker`);
    return proof;
  }});
  w.runtime.sendOnce=async()=>{
    sends++;
    expect(w.store.effects.unresolved(id).find(e=>e.id==="followup-marker")?.thread).toBe(thread);
    throw Error("lost response");
  };
  const privateDriver=w.driver as unknown as {guardedSend(id:string,s:RunState,t:string,k:string,text:string):Promise<void>};
  await expect(privateDriver.guardedSend(id,stateOf(w,id),thread,"followup-marker","fix")).rejects.toThrow();
  const state=stateOf(w,id);
  state.stage="blocked";
  w.store.saveRunState(id,state);
  const rev=()=>stateOf(w,id).route!.revision;
  await w.driver.reconcileEffect(id,"followup-marker",rev(),"RECHECK");
  expect(w.store.effects.unresolved(id)).toHaveLength(1);
  expect(w.store.activeRuns()).toBe(1);
  if(closed) await w.driver.reconcileEffect(id,"followup-marker",rev(),"CLOSE_UNKNOWN");
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  expect(w.store.effects.unresolved(id)).toHaveLength(1);
  proof=true;
  if(closed) await restarted.reconcileAll();
  else await restarted.reconcileEffect(id,"followup-marker",rev(),"RECHECK");
  expect(w.store.effects.unresolved(id)).toHaveLength(0);
  expect(sends).toBe(1);
  if(closed) {
    expect(w.store.activeRuns()).toBe(0);
    await restarted.reconcileAll();
    expect(w.host.leases.filter(l=>l.action==="release")).toHaveLength(1);
  }
});

it("B4 followup confirmation through SDK releases a queue slot once", async()=>{
  const {createFakePluginHost}=await import("@get-bb/plugin-sdk/testing");
  const {default:plugin}=await import("../server");
  const {mkdtempSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  let events: {seq:number; [key:string]:unknown}[]=[];
  let brokenPagination=false;
  let pages=0;
  let repeatPage=false;
  const {bb,harness}=createFakePluginHost({pluginId:"ship",dataDir:mkdtempSync(join(tmpdir(),"b4-followup-")),experimental_hostEntry:true,
    settings:{maxActiveRuns:1,memoryLeaseEnabled:false,minDiskFreeGb:0,holdFilePath:"",watchdogEnabled:false,queuePaused:false,systemPaused:false},
    sdk:{projects:{get:async()=>({id:"local",name:"local",sources:[{isDefault:true,path:"/fixture",hostId:"fixture"}]}) as never},
      threads:{get:async()=>({status:"idle"}) as never,events:{list:async(args)=>{pages++; if(brokenPagination && args.beforeSeq !== undefined) throw Error("page unavailable"); if(repeatPage && args.beforeSeq !== undefined) return events.filter(e=>e.seq>54).sort((a,b)=>b.seq-a.seq).slice(0,100) as never; return events.filter(e=>args.beforeSeq === undefined || e.seq < Number(args.beforeSeq)).sort((a,b)=>b.seq-a.seq).slice(0,100) as never}}}},
    experimental_callHostRpc:async c=>{if(c.method==="memoryLease")return {grant:"granted",message:""};throw Error("fixture "+c.method)}
  });
  try{
    const {w}=routed(bb.storage.database() as unknown as DbLike);
    const id=await launch(w,{task:"Исправить опечатку"});
    const chip=w.store.listChips(id).find(c=>c.threadId)!;
    w.store.effects.settle(id,chip.id);
    w.runtime.sendOnce=async()=>{throw Error("lost")};
    await expect((w.driver as unknown as {guardedSend(id:string,s:RunState,t:string,k:string,text:string):Promise<void>}).guardedSend(id,stateOf(w,id),chip.threadId!,"followup","fix")).rejects.toThrow();
    const state=stateOf(w,id);state.stage="blocked";w.store.saveRunState(id,state);
    await w.driver.reconcileEffect(id,"followup",stateOf(w,id).route!.revision,"CLOSE_UNKNOWN");
    await plugin(bb);
    const task=await harness.callRpc("ship_tasks_create",{title:"Следующая",projectId:"local"}) as {id:string};
    await harness.callRpc("ship_tasks_queue",{taskId:task.id});
    expect(w.store.getTask(task.id)?.runId).toBeNull();
    const revision=()=>stateOf(w,id).route!.revision;
    const recheck=()=>harness.callRpc("ship_reconcile_effect",{runId:id,effectId:"followup",revision:revision(),action:"RECHECK"},{experimental_user:{id:"owner"},experimental_caller:{kind:"client"}});
    events=[{type:"turn/completed",seq:1,scope:{kind:"turn",turnId:"old"},data:{status:"completed"}}];
    await recheck();
    expect(w.store.getTask(task.id)?.runId).toBeNull();
    const marker=`ship-followup:${id}:followup`;
    events.push({type:"item/completed",seq:2,scope:{kind:"turn",turnId:"new"},data:{item:{type:"userMessage",clientRequestId:"req",content:[{type:"text",text:`fix <!-- ${marker} -->`}]}}},
      {type:"turn/input/accepted",seq:3,scope:{kind:"turn",turnId:"new"},data:{clientRequestId:"req"}},
      {type:"turn/completed",seq:4,scope:{kind:"turn",turnId:"new"},data:{status:"completed"}});
    events.push(...Array.from({length:150},(_,i)=>({type:"item/agentMessage/delta",seq:i+5,scope:{kind:"turn",turnId:"new"},data:{}})));
    brokenPagination=true;
    await recheck();
    expect(w.store.activeRuns()).toBe(1);
    expect(w.store.getTask(task.id)?.runId).toBeNull();
    brokenPagination=false;
    repeatPage=true;
    const pagesBefore=pages;
    await recheck();
    expect(pages-pagesBefore).toBe(2);
    expect(w.store.activeRuns()).toBe(1);
    repeatPage=false;
    const oldRevision=revision();
    await recheck();
    expect(pages).toBeGreaterThan(2);
    await expect.poll(()=>w.store.getTask(task.id)?.runId).toBeTruthy();
    await expect(harness.callRpc("ship_reconcile_effect",{runId:id,effectId:"followup",revision:oldRevision,action:"RECHECK"},{experimental_user:{id:"owner"},experimental_caller:{kind:"client"}})).rejects.toThrow();
    expect(harness.experimental_hostRpcCalls.filter(c=>c.method==="memoryLease")).toHaveLength(1);
    expect(w.store.listRuns()).toHaveLength(2);
  }finally{await harness.dispose()}
});

it.each(["paused", "closed"]) ("B4-2 pre-send refusal %s releases the followup reservation",async reason=>{
  const {w}=routed();
  const id=await launch(w,{task:"Исправить опечатку"});
  const chip=w.store.listChips(id).find(c=>c.threadId)!;
  w.store.effects.settle(id,chip.id);
  let calls=0;
  w.runtime.sendOnce=async()=>{calls++; throw new NotSent(reason)};
  const send=()=> (w.driver as unknown as {guardedSend(id:string,s:RunState,t:string,k:string,text:string):Promise<void>}).guardedSend(id,stateOf(w,id),chip.threadId!,"rejected","fix");
  await expect(send()).rejects.toBeInstanceOf(NotSent);
  const effect=w.store.effects.list(id).find(e=>e.id==="rejected")!;
  expect(effect).toMatchObject({state:"cancelled",thread:null,reserved:null});
  expect(w.store.effects.unresolved(id)).toHaveLength(0);
  await expect(send()).rejects.toBeInstanceOf(NotSent);
  expect(calls).toBe(2);
});

function rootWorld() {
  const {w, port} = routed();
  w.config.routing!.persistentRoot = true;
  w.config.routing!.maxCalls = 6;
  w.config.defaultAssignments.conductor = {
    provider:"codex", model:"gpt-6.1-terra", reasoningLevel:"high", permissionMode:"accept-edits",
  };
  const requests: {effect:string; phase:string}[] = [];
  const receipts = new Map<string, NonNullable<Awaited<ReturnType<import("../lib/root-workflow").RootWorkflowPort["receipt"]>>>>();
  let created = false;
  const root: import("../lib/root-workflow").RootWorkflowPort = {
    permits: () => true,
    async create(_id, effect) { requests.push({effect,phase:"read"}); created=true; return "root-thread"; },
    async turn(_thread,effect,phase) { requests.push({effect,phase}); },
    async lookup() { return created ? "root-thread" : null; },
    async receipt(_thread,effect) { return receipts.get(effect) ?? null; },
  };
  Object.assign(w.runtime, {rootWorkflow:root});
  return {w, port, root, requests, receipts};
}

it.each(["solo", "solo_review", "team", "full_ship", "research"] as const)(
  "persistent root selects %s for the same task", async mode => {
    const {rootRoles}=await import("../lib/root-workflow");
    const {w,port,root,requests,receipts}=rootWorld();
    port.allowed=()=>false;
    root.permits=phase=>phase==="read";
    const id=await launch(w,{task:"Проверить подпись кнопки", executionMode:"auto"});
    const run=()=>stateOf(w,id);
    expect(run().route?.rootFlow?.selected).toBeUndefined();
    receipts.set("root-create",{status:"completed",readOnly:true,output:JSON.stringify({
      request:run().route!.rootFlow!.request,mode,reason:"Выбор по контексту",
      team:rootRoles(mode,false),checks:[],limits:[],
    })});
    const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
    await restarted.reconcileAll();
    expect(run().route?.rootFlow?.selected).toBe(mode);
    expect(run().rootThreadId).toBe("root-thread");
    expect(requests.filter(r=>r.effect==="root-create")).toHaveLength(1);
    expect(requests.every(r=>r.phase==="read")).toBe(true);
    expect(w.runtime.spawns).toHaveLength(0);
    if (mode==="research") expect(w.host.worktrees).toHaveLength(0);
  },
);

it("persistent Solo verifies the simulated edit made by the same root after revocation",async()=>{
  const {w,port,requests,receipts}=rootWorld();
  receipts.set("root-create",{status:"completed",readOnly:true});
  const id=await launch(w,{task:"Переименовать кнопку",executionMode:"solo",controls:[
    {kind:"text",path:"button-label.txt",before:"Открыть",after:"Посмотреть"},
  ]});
  const run=()=>stateOf(w,id);
  expect(run().rootThreadId).toBe("root-thread");
  expect(requests).toEqual([{effect:"root-create",phase:"read"},{effect:"root-execute",phase:"write"}]);
  const {execFileSync}=await import("node:child_process");
  const {mkdtempSync,realpathSync,writeFileSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {inspectGit}=await import("../lib/route-host");
  const repo=realpathSync(mkdtempSync(join(tmpdir(),"ship-root-solo-")));
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{encoding:"utf8",
    env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"}}).trim();
  git("init","-q");
  const commit=()=>{
    git("add","button-label.txt");
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","Fixture");
    return git("rev-parse","HEAD");
  };
  writeFileSync(join(repo,"button-label.txt"),"Открыть\n");
  const base=commit();
  writeFileSync(join(repo,"button-label.txt"),"Посмотреть\n");
  const candidate=commit();
  w.host.heads.set(run().slicePath,candidate);
  port.inspect=async(_host,_cwd,_base,head)=>inspectGit(repo,base,head);
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  receipts.set("root-execute",{status:"completed",readOnly:false});
  await restarted.reconcileAll();
  expect(run().stage).not.toBe("done");
  receipts.set("root-execute",{status:"completed",readOnly:true,output:"Подпись обновлена"});
  await restarted.reconcileAll();
  await restarted.reconcileAll();
  expect(run().stage).toBe("done");
  expect(run().done?.resultSha).toBe(candidate);
  expect(w.runtime.spawns).toHaveLength(0);
  expect(requests).toHaveLength(2);
});

it("persistent root retains the effect after a lost creation reply without a second create",async()=>{
  const {w,root,requests,receipts}=rootWorld();
  const create=root.create;
  root.create=async (...args)=>{await create(...args);throw Error("lost receipt")};
  const id=await launch(w,{task:"Подпись кнопки",executionMode:"auto"});
  const run=()=>stateOf(w,id);
  const revision=run().route!.revision;
  await expect(w.driver.chooseRootMode(id,revision,"solo")).rejects.toThrow();
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  expect(run().rootThreadId).toBe("root-thread");
  expect(requests).toHaveLength(1);
  receipts.set("root-create",{status:"completed",readOnly:true,output:JSON.stringify({
    request:"stale",mode:"solo",reason:"Устаревший ответ",team:["conductor"],checks:[],limits:[],
  })});
  await restarted.reconcileAll();
  expect(run().route?.rootFlow?.selected).toBeUndefined();
  expect(w.store.activeRuns()).toBe(0);
  expect(requests).toHaveLength(1);
});

it("persistent root clarification is owner-versioned and reuses the same root", async()=>{
  const {w,requests,receipts}=rootWorld();
  const id=await launch(w,{task:"Проверить задачу",executionMode:"auto"});
  const run=()=>stateOf(w,id);
  const before=run().route!.rootFlow!.request;
  receipts.set("root-create",{status:"completed",readOnly:true,output:JSON.stringify({
    request:before,mode:"research",reason:"Нужно уточнение",team:["conductor"],checks:[],limits:[],
    question:"Какой результат нужен?",
  })});
  await w.driver.reconcileAll();
  expect(run().stage).toBe("blocked");
  const revision=run().route!.revision;
  await expect(w.driver.answerRootQuestion(id,revision-1,"Только отчёт")).rejects.toThrow();
  await w.driver.answerRootQuestion(id,revision,"Только отчёт");
  expect(run().rootThreadId).toBe("root-thread");
  expect(requests.map(r=>r.effect)).toEqual(["root-create","root-clarify"]);
  await expect(w.driver.answerRootQuestion(id,revision,"Ещё один ответ")).rejects.toThrow();
  receipts.set("root-clarify",{status:"completed",readOnly:true,output:JSON.stringify({
    request:run().route!.rootFlow!.request,mode:"research",reason:"Достаточно отчёта",
    team:["conductor"],checks:["sources"],limits:[],
  })});
  await w.driver.reconcileAll();
  receipts.set("root-execute",{status:"completed",readOnly:true,output:"Отчёт по исходному проекту",cost:0.01});
  await w.driver.reconcileAll();
  expect(run().route?.report).toBe("Отчёт по исходному проекту");
  expect(w.store.effects.list(id).filter(e=>e.actual===0.01)).toHaveLength(1);
  expect(w.host.worktrees).toHaveLength(0);
});

it("mandatory review blocks both root and manual Solo decisions",async()=>{
  const {w,requests,receipts}=rootWorld();
  w.config.routing!.rules.mandatoryReview=true;
  const id=await launch(w,{task:"Проверить подпись",executionMode:"auto"});
  const run=()=>stateOf(w,id);
  receipts.set("root-create",{status:"completed",readOnly:true,output:JSON.stringify({
    request:run().route!.rootFlow!.request,mode:"solo",reason:"Простой случай",
    team:["conductor"],checks:[],limits:[],
  })});
  await w.driver.reconcileAll();
  expect(run().route?.rootFlow?.selected).toBeUndefined();
  expect(run().route?.blocked).toContain("обязательной политике");
  await expect(w.driver.chooseRootMode(id,run().route!.revision,"solo")).rejects.toThrow(/обязательной политике/);
  expect(w.store.activeRuns()).toBe(0);
  expect(requests).toHaveLength(1);
});

it("root Stop keeps the dispatch reservation until cancellation evidence", async()=>{
  const {w,requests,receipts}=rootWorld();
  const id=await launch(w,{task:"Анализ",executionMode:"auto"});
  await w.driver.stop(id);
  expect(stateOf(w,id).stage).toBe("stop_requested");
  expect(w.store.activeRuns()).toBe(1);
  receipts.set("root-create",{status:"cancelled",readOnly:true});
  await new ShipDriver(w.store,w.runtime,()=>w.config).reconcileAll();
  expect(stateOf(w,id).stage).toBe("stopped");
  expect(w.store.activeRuns()).toBe(0);
  expect(requests).toHaveLength(1);
});

it("root context traversal excludes foreign runs, projects and false parentage",async()=>{
  const {listRootChildren}=await import("../lib/root-workflow");
  const row=(id:string,parentThreadId:string,projectId="fixture")=>({id,parentThreadId,projectId,status:"completed"});
  const read=async (parent:string)=>parent==="root" ? [
    row("child","root"),row("alien","root","other"),row("peer","root"),row("unrelated","elsewhere"),
  ] : parent==="child" ? [row("nested","child"),row("root","child")] : [];
  const result=await listRootChildren("root","fixture",read,id=>id==="peer");
  expect(result.children.map(child=>child.id)).toEqual(["child","nested"]);
  expect(result.complete).toBe(true);
  const partial=await listRootChildren("root","fixture",async()=>{throw Error("SDK unavailable")},()=>false);
  expect(partial).toEqual({children:[],complete:false});
});

it("Solo can hand its pinned commit to independent Review without another Writer", async()=>{
  const {w,port,requests,receipts}=rootWorld();
  receipts.set("root-create",{status:"completed",readOnly:true});
  const id=await launch(w,{task:"Переименовать кнопку",executionMode:"solo",controls:[
    {kind:"text",path:"button-label.txt",before:"Открыть",after:"Посмотреть"},
  ]});
  const run=()=>stateOf(w,id);
  const candidate="a".repeat(40);
  w.host.heads.set(run().slicePath,candidate);
  port.inspect=async()=>[{path:"button-label.txt",status:"M",mode:"100644",oldMode:"100644",before:"Открыть\n",after:"Посмотреть\n"}];
  const output=JSON.stringify({request:run().route!.rootFlow!.request,next:"solo_review",reason:"Нужна независимая проверка"});
  receipts.set("root-execute",{status:"completed",readOnly:false,output});
  await w.driver.reconcileAll();
  expect(w.runtime.spawns).toHaveLength(0);
  receipts.set("root-execute",{status:"completed",readOnly:true,output});
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  expect(run().route?.rootFlow?.selected).toBe("solo_review");
  expect(run().route?.rootFlow?.reviewFromRoot?.head).toBe(candidate);
  expect(run().rootThreadId).toBe("root-thread");
  expect(w.runtime.spawns.map(item=>item.request.role)).toEqual(["review"]);
  const reviewer=w.runtime.spawns[0];
  expect(reviewer.request.parentThreadId).toBe("root-thread");
  w.runtime.settle(reviewer.threadId,VERDICT("APPROVE"));
  await restarted.onChipSettled(reviewer.threadId,"completed",VERDICT("APPROVE"),null);
  expect(run().stage).toBe("done");
  expect(run().done?.resultSha).toBe(candidate);
  expect(w.host.merges).toHaveLength(0);
  expect(requests).toHaveLength(2);
});

it("continues a finished interactive Solo turn with only a separately admitted reviewer", async () => {
  const {w, port, receipts} = rootWorld();
  w.config.rootThreadEnabled = true;
  w.config.routing!.rules.adaptiveRoutesEnabled = true;
  Object.assign(w.runtime, {interactiveSolo:{
    catalog:async () => true, checkRootProfile:async () => {}, checkWorktree:async () => true,
  }});
  receipts.set("root-init", {status:"completed", interactive:true, readOnly:false});
  const id = await w.driver.start({task:"Change the button", executionMode:"solo", controls:[
    {kind:"text", path:"button-label.txt", before:"Open", after:"View"},
  ]}, PROJECT, undefined, {consent:"ordinary-bb-session", complex:false,
    permissionMode:"accept-edits", paths:["button-label.txt"]});
  const run = () => stateOf(w,id);
  await w.driver.idle();
  const head = "c".repeat(40);
  w.host.heads.set(run().slicePath,head);
  port.inspect = async () => [{path:"button-label.txt",status:"M",mode:"100644",oldMode:"100644",before:"Open\n",after:"View\n"}];
  receipts.set("root-execute", {status:"completed", interactive:true, readOnly:false});
  await w.driver.reconcileAll();
  const revision = run().route!.revision;
  expect(run().route?.rootFlow?.interactive?.candidate).toBe(head);
  await expect(w.driver.requestInteractiveReview(id,revision,"d".repeat(40))).rejects.toThrow();
  const allowed = port.allowed;
  port.allowed = () => false;
  await expect(w.driver.requestInteractiveReview(id,revision,head)).rejects.toThrow("изоляции");
  expect(w.runtime.spawns).toHaveLength(0);
  port.allowed = allowed;
  await w.driver.requestInteractiveReview(id,revision,head);
  expect(w.runtime.spawns.map(chip=>chip.request.role)).toEqual(["review"]);
  const reviewer = w.runtime.spawns[0];
  expect(reviewer.request.parentThreadId).toBe("root-thread");
  const restarted = new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  w.runtime.settle(reviewer.threadId,VERDICT("APPROVE"));
  await restarted.onChipSettled(reviewer.threadId,"completed",VERDICT("APPROVE"),null);
  expect(run()).toMatchObject({stage:"done",rootThreadId:"root-thread",done:{resultSha:head}});
  expect(w.runtime.spawns).toHaveLength(1);
});

it("root sends only a stored assignment to an eligible child",async()=>{
  const {w,receipts}=rootWorld();
  receipts.set("root-create",{status:"completed",readOnly:true});
  const id=await launch(w,{task:"Ограниченная часть",executionMode:"solo_review"});
  const run=()=>stateOf(w,id);
  const writer=w.store.listChips(id).find(chip=>chip.role==="writer")!;
  expect(writer.threadId).toBeTruthy();
  await expect(w.driver.handoffFromRoot(id,"root-thread","foreign",writer.id)).rejects.toThrow();
  await expect(w.driver.handoffFromRoot(id,"another",PROJECT.projectId,writer.id)).rejects.toThrow();
  await expect(w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id)).rejects.toThrow(/подтверждённое поручение/);
  w.store.effects.settle(id,writer.id);
  await expect(w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id)).rejects.toThrow("проверенного SHA");
  const verified = run();
  const head = "a".repeat(40);
  verified.route!.rootFlow!.verified = {head,summary:"Проверено"};
  verified.route!.evidence = [{sha:head,scope:"src/a/a.ts",control:"fixture"}];
  w.store.saveRunState(id,verified);
  w.host.heads.set(verified.slicePath,"b".repeat(40));
  await expect(w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id)).rejects.toThrow("изменился");
  expect(w.runtime.sends).toHaveLength(0);
  w.host.heads.set(verified.slicePath,head);
  const sendOnce = w.runtime.sendOnce.bind(w.runtime);
  w.runtime.sendOnce = async (...args) => {
    w.host.heads.set(verified.slicePath,"b".repeat(40));
    await sendOnce(...args);
  };
  await expect(w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id)).rejects.toThrow("до отправки");
  expect(w.runtime.sends).toHaveLength(0);
  w.runtime.sendOnce = sendOnce;
  w.host.heads.set(verified.slicePath,head);
  await w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id);
  expect(w.runtime.sends.map(send=>send.threadId)).toEqual([writer.threadId]);
  expect(w.runtime.sends[0].text).toContain(run().parts[0].brief);
  expect(w.runtime.sends[0].text).toContain(head);
  await expect(w.driver.handoffFromRoot(id,"root-thread",PROJECT.projectId,writer.id)).rejects.toThrow();
  expect(w.runtime.sends).toHaveLength(1);
});

it("child event history drops foreign rows and secret-bearing payloads",async()=>{
  const {rootChildHistory}=await import("../lib/root-workflow");
  const event={seq:1,type:"item/completed",createdAt:1,threadId:"child",data:{text:"PRIVATE KEY"}};
  const history=rootChildHistory([event,{...event,threadId:"foreign"},{...event,type:"arbitrary"}],"child");
  expect(history).toEqual([{seq:1,type:"item/completed",createdAt:1}]);
});

it.each([false,true])("typed Solo uses one read-only root with explicit owner refusal=%s",async decline=>{
  const {applySoloText}=await import("../lib/solo-git");
  const {soloOperationId}=await import("../lib/solo-text");
  const {execFileSync}=await import("node:child_process");
  const {mkdtempSync,realpathSync,writeFileSync,readFileSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),"ship-solo-text-")));
  const git=(...args:string[])=>execFileSync("git",["-C",cwd,...args],{
    encoding:"utf8",env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"},
  }).trim();
  git("init","-q","-b","main");
  writeFileSync(join(cwd,"button-label.txt"),"Открыть\n");
  git("add","button-label.txt");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","Fixture");
  const base=git("rev-parse","HEAD");
  const {w,root,receipts,requests}=rootWorld();
  root.permits=phase=>phase==="read";
  let publishes=0;
  const authenticatedUi=Symbol("imitation of a verified owner response");
  Object.assign(w.runtime,{soloText:{
    catalog:async()=>true,
    confirmOwner:async(_operation:unknown,response:unknown)=>response===authenticatedUi?(decline?"decline":"approve"):null,
    offer:()=>{},
    apply:async (_state:RunState, operation:import("../lib/solo-text").SoloOperation,publish:boolean)=>{
      const result=await applySoloText(cwd,operation,publish);
      if (publish) {publishes++; throw Error("lost host reply");}
      return result;
    },
  }});
  w.host.revParse=async (_host,path,ref)=>path === cwd ? git("rev-parse",ref) : "unexpected";
  const edit={path:"button-label.txt",before:"Открыть",after:"Посмотреть"};
  const id=await w.driver.start({task:"Точная замена текста",executionMode:"auto",controls:[{kind:"text",...edit}]},
    {...PROJECT,repoPath:cwd});
  await w.driver.idle();
  const run=()=>stateOf(w,id);
  const flow=()=>run().route!.rootFlow!;
  receipts.set("root-create",{status:"completed",readOnly:true,output:JSON.stringify({
    request:flow().request,mode:"solo",reason:"Точная обратимая замена",team:["conductor"],checks:["configured-controls"],limits:[],edit,
  })});
  await w.driver.reconcileAll();
  expect(flow().soloText?.status).toBe("pending");
  expect(publishes).toBe(0);
  const operation=flow().soloText!.operation;
  await expect(w.driver.submitSoloText(id,soloOperationId(operation),{decision:"approve"})).rejects.toThrow(/не подтверждён/);
  await expect(w.driver.submitSoloText(id,"different",authenticatedUi)).rejects.toThrow(/устарело/);
  w.config.systemPaused=true;
  await w.driver.submitSoloText(id,soloOperationId(operation),authenticatedUi);
  expect(publishes).toBe(0);
  w.config.systemPaused=false;
  if (decline) {
    await w.driver.reconcileAll();
    expect(run().stage).toBe("stopped");
    expect(flow().soloText?.status).toBe("declined");
    expect(publishes).toBe(0);
    expect(git("branch","--list","ship/solo-*")).toBe("");
    return;
  }
  await w.driver.reconcileAll();
  expect(publishes).toBe(1);
  const restarted=new ShipDriver(w.store,w.runtime,()=>w.config);
  await restarted.reconcileAll();
  expect(run().stage).toBe("done");
  const result=await applySoloText(cwd,operation,false);
  expect(result.head).toBe(run().done?.resultSha);
  expect(git("show",`${result.head}:button-label.txt`)).toBe("Посмотреть");
  expect(git("rev-parse","main")).toBe(base);
  expect(readFileSync(join(cwd,"button-label.txt"),"utf8")).toBe("Открыть\n");
  expect(await applySoloText(cwd,operation,true)).toEqual(result);
  expect(run().rootThreadId).toBe("root-thread");
  expect(requests).toEqual([{effect:"root-create",phase:"read"}]);
  expect(w.runtime.spawns).toHaveLength(0);
  expect(publishes).toBe(1);
});

describe("ShipDriver: разбор техплана (plan_impasse)", () => {
  async function planGateWorld() {
    const world = makeWorld({ reviewOptions: { rounds: 1 } });
    const runId = await startRun(world);
    await settle(world, runId, "design", DESIGN("architect"));
    await settle(world, runId, "design", DESIGN("co-pilot"));
    await world.driver.resolveGate(
      runId,
      world.store.findPendingGate(runId, "design")!.id,
      { decision: "approve" },
    );
    await world.driver.idle();
    await settle(world, runId, "plan", PLAN([{ id: "part-1" }]));
    await settle(world, runId, "plan_review", VERDICT("REQUEST_CHANGES", "изоляция"));
    const gate = world.store.findPendingGate(runId, "plan_impasse")!;
    expect(gate).not.toBeNull();
    return { world, runId, gate };
  }

  it("approve с блокерами — владелец принимает замечания и выходит из планирования в волну", async () => {
    const { world, runId, gate } = await planGateWorld();
    await world.driver.resolveGate(runId, gate.id, {
      decision: "approve",
      comment: "принимаю замечания как обязательные требования",
    });
    await world.driver.idle();
    const state = stateOf(world, runId);
    expect(state.stage).toBe("wave");
    expect(state.plan?.ownerAcceptedFindings?.length).toBeGreaterThan(0);
    expect(state.plan?.ownerAcceptanceComment).toContain("принимаю замечания");
    expect(
      world.store
        .listEvents(runId, 100)
        .some((event) => event.type === "plan_impasse_owner_accepted"),
    ).toBe(true);
    expect(state.parts[0]?.status).toBe("writing");
  });

  it("reject возвращает техплан на доработку с указанием владельца", async () => {
    const { world, runId, gate } = await planGateWorld();
    await world.driver.resolveGate(runId, gate.id, {
      decision: "reject",
      comment: "уточни изоляцию и верни новый план",
    });
    await world.driver.idle();
    const state = stateOf(world, runId);
    expect(state.stage).toBe("plan");
    expect(state.plan?.revision).toBe(2);
    expect(state.plan?.strategicGuidance).toContain("уточни изоляцию");
    expect(state.planCalls).toBe(0);
    expect(
      world.store
        .listChips(runId)
        .some((chip) => chip.purpose === "plan" && chip.status === "running"),
    ).toBe(true);
  });
});


describe("ShipDriver: пауза во время гонки чипа", () => {
  it("pauseAll не падает, если чип завершился, пока останавливали поток, и снимает бронь", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const writer = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "writer" && chip.status === "running")!;
    const originalStop = world.runtime.stopThread?.bind(world.runtime);
    world.runtime.stopThread = async (threadId: string) => {
      if (threadId === writer.threadId) {
        const fresh = world.store.getChip(writer.id)!;
        fresh.status = "done";
        world.store.updateChip(fresh);
      }
      await originalStop?.(threadId);
    };

    const paused = await world.driver.pauseAll();
    expect(paused.releasedLeases).toBeGreaterThan(0);
    expect(world.store.getChip(writer.id)?.status).toBe("done");
    expect(stateOf(world, runId).leases.every((lease) => !lease.active)).toBe(true);
  });
});


describe("ShipDriver: бронь памяти после паузы", () => {
  it("перед спавном чипа сама запрашивает бронь, если она была снята", async () => {
    const world = makeWorld();
    const runId = await toWave(world, [{ id: "part-1" }]);
    const part = stateOf(world, runId).parts[0]!;
    const row = world.store.getRun(runId)!;
    row.state.leases = row.state.leases.map((lease) => ({ ...lease, active: false }));
    world.store.saveRunState(runId, row.state);
    world.host.changed.set(part.worktree!, ["src/part-1/a.ts"]);
    await settle(world, runId, "writer", WRITER_REPORT, "part-1");
    const state = stateOf(world, runId);
    expect(state.leases.some((lease) => lease.active)).toBe(true);
    const review = world.store
      .listChips(runId)
      .find((chip) => chip.purpose === "part_review" && chip.partId === "part-1");
    expect(review?.threadId).not.toBeNull();
    expect(review?.status).toBe("running");
  });
});

it("explicit ordinary Full Ship enters the existing design pipeline and protected projects keep their gate", async () => {
  const w = makeWorld();
  w.config.routing = {rules:{autoEnabled:false,adaptiveRoutesEnabled:false}, maxCalls:20};
  const id = await launch(w,{task:"Full pipeline",executionMode:"full_ship"});
  const state = stateOf(w,id);
  expect(state.route).toBeUndefined();
  expect(state.reviewOptions?.route).toBe("Full Ship");
  expect(w.runtime.spawns.some(item=>item.request.role==="architect")).toBe(true);
  w.config.routing.projects = {[PROJECT.projectId]:{review:true}};
  await expect(w.driver.start({task:"Protected",executionMode:"full_ship"},PROJECT))
    .rejects.toThrow(/Защищённые маршруты/);
});

it("rejects a Verify result from an unregistered adapter even with matching SHA and scope", async () => {
  const {verifyTrustedLogic} = await import("../lib/route-runtime");
  const sha = "a".repeat(40);
  const forged = async () => [{sha,scope:"src/a.js",control:"restore-count-v1"}];
  await expect(verifyTrustedLogic({allowed:()=>false,inspect:async()=>[],verifyLogic:forged},
    "host","/repo","b".repeat(40),sha,[],[])).rejects.toThrow("Нет доверенного источника");
});

it("limits explicitly requested Full Ship to one normal pass without returning a rejected part to Writer", async () => {
  const w = makeWorld();
  w.config.routing = {rules:{autoEnabled:false,adaptiveRoutesEnabled:false}, maxCalls:20};
  const id = await launch(w,{task:"One fixture edit",executionMode:"full_ship",fullShipSinglePass:true});
  await settle(w,id,"design",DESIGN("architect"));
  await settle(w,id,"design",DESIGN("co-pilot"));
  const gate = w.store.findPendingGate(id,"design")!;
  await w.driver.resolveGate(id,gate.id,{decision:"approve"});
  await settle(w,id,"plan",PLAN([{id:"part-1"}]));
  await settle(w,id,"plan_review",VERDICT("APPROVE"));
  const part = stateOf(w,id).parts[0];
  w.host.changed.set(part.worktree!,["src/part-1/a.ts"]);
  await settle(w,id,"writer",WRITER_REPORT,part.id);
  await settle(w,id,"part_review",VERDICT("REQUEST_CHANGES","Fixture rejection"),part.id);
  expect(stateOf(w,id).stage).toBe("part_gate");
  expect(w.runtime.spawns.filter(item=>item.request.role==="writer")).toHaveLength(1);
  expect(w.runtime.sends).toHaveLength(0);
});
