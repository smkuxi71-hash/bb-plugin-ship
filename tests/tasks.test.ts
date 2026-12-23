import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  bdPriorityToNumber,
  dedupeBdTasks,
  explainNextTask,
  mapRunToTaskStatus,
  parseBdList,
  parseMemoryLeaseStatus,
  pickNextTask,
  priorityRank,
  shellQuote,
  sortQueued,
} from "../lib/tasks";
import { ShipStore, migrate, type DbLike, type TaskRow } from "../lib/store";

let seq = 0;
const BASE_TS = 1_700_000_000_000;

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  seq += 1;
  const ts = BASE_TS + seq;
  return {
    id: `task_${seq}`,
    title: `Задача ${seq}`,
    description: "",
    projectId: "proj_1",
    bdId: null,
    priority: "P2",
    status: "backlog",
    runId: null,
    verifyCommands: [],
    baseBranch: null,
    maxParallel: null,
    assignments: null,
    error: null,
    createdAt: ts,
    updatedAt: ts,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

describe("приоритеты и очередь", () => {
  it("priorityRank: P0 младший ранг, P4 старший, неизвестное — как P2", () => {
    expect(priorityRank("P0")).toBe(0);
    expect(priorityRank("P1")).toBe(1);
    expect(priorityRank("P2")).toBe(2);
    expect(priorityRank("P3")).toBe(3);
    expect(priorityRank("P4")).toBe(4);
    expect(priorityRank("P9")).toBe(2);
    expect(priorityRank("срочно")).toBe(2);
    expect(priorityRank("")).toBe(2);
  });

  it("bdPriorityToNumber: понимает и числа 0–4, и строки P0–P4", () => {
    expect(bdPriorityToNumber("P0")).toBe(0);
    expect(bdPriorityToNumber("P4")).toBe(4);
    expect(bdPriorityToNumber("p2")).toBe(2);
    expect(bdPriorityToNumber(" P3 ")).toBe(3);
    expect(bdPriorityToNumber("3")).toBe(3);
    expect(bdPriorityToNumber(0)).toBe(0);
    expect(bdPriorityToNumber(4)).toBe(4);
    expect(bdPriorityToNumber(7)).toBe(2);
    expect(bdPriorityToNumber(-1)).toBe(2);
    expect(bdPriorityToNumber("P7")).toBe(2);
    expect(bdPriorityToNumber(null)).toBe(2);
    expect(bdPriorityToNumber(undefined)).toBe(2);
  });

  it("sortQueued: только queued, по приоритету, затем по createdAt", () => {
    const tasks = [
      task({ id: "old-p2", status: "queued", priority: "P2", createdAt: 100 }),
      task({ id: "backlog", status: "backlog", priority: "P0", createdAt: 200 }),
      task({ id: "new-p2", status: "queued", priority: "P2", createdAt: 300 }),
      task({ id: "p1", status: "queued", priority: "P1", createdAt: 400 }),
      task({ id: "p4-late", status: "queued", priority: "P4", createdAt: 150 }),
      task({ id: "p4-early", status: "queued", priority: "P4", createdAt: 120 }),
    ];
    const sorted = sortQueued(tasks);
    expect(sorted.map((t) => t.id)).toEqual([
      "p1",
      "old-p2",
      "new-p2",
      "p4-early",
      "p4-late",
    ]);
    // Входной массив не мутируется.
    expect(tasks.map((t) => t.id)).toEqual([
      "old-p2",
      "backlog",
      "new-p2",
      "p1",
      "p4-late",
      "p4-early",
    ]);
  });

  it("pickNextTask: первая из очереди или null", () => {
    const p0 = task({ id: "p0-early", status: "queued", priority: "P0", createdAt: 5 });
    const first = pickNextTask([
      task({ id: "p3", status: "queued", priority: "P3" }),
      p0,
      task({ id: "backlog-p0", status: "backlog", priority: "P0" }),
    ]);
    expect(first?.id).toBe("p0-early");
    expect(pickNextTask([task({ status: "backlog" })])).toBeNull();
    expect(pickNextTask([])).toBeNull();
  });

  it("explainNextTask объясняет выбор и причину ожидания (как автопорядок Herdr)", () => {
    const p0 = task({ id: "p0", status: "queued", priority: "P0", createdAt: 5, bdId: "hdr-1" });
    const p1 = task({ id: "p1", status: "queued", priority: "P1", createdAt: 1 });
    const decision = explainNextTask([p1, p0], { activeCount: 0, maxActiveRuns: 2 });
    expect(decision.next?.id).toBe("p0");
    expect(decision.waitReason).toBeNull();
    expect(decision.reason).toContain("P0");
    expect(decision.skipped).toEqual([
      { taskId: "p1", title: p1.title, reason: expect.stringContaining("P1") },
    ]);
    expect(explainNextTask([p0], { paused: true }).waitReason).toContain("паузе");
    expect(explainNextTask([p0], { holdActive: true }).waitReason).toContain("hold");
    expect(
      explainNextTask([p0], { activeCount: 2, maxActiveRuns: 2 }).waitReason,
    ).toContain("лимит");
    expect(explainNextTask([]).reason).toContain("пуста");
  });
});

describe("mapRunToTaskStatus", () => {
  it("маппит стадии запуска на статусы задачи", () => {
    expect(mapRunToTaskStatus({ stage: "done" })).toBe("done");
    expect(mapRunToTaskStatus({ stage: "wave" })).toBe("running");
    expect(mapRunToTaskStatus({ stage: "prepare" })).toBe("running");
    expect(mapRunToTaskStatus({ stage: "blocked" })).toBe("waiting_gate");
    expect(mapRunToTaskStatus({ stage: "wave", pendingGates: 1 })).toBe(
      "waiting_gate",
    );
    expect(mapRunToTaskStatus({ stage: "wave", pendingGates: 0 })).toBe(
      "running",
    );
    expect(mapRunToTaskStatus({ stage: "wave" })).toBe("running");
  });

  it("stopped важнее ожидающего гейта", () => {
    expect(mapRunToTaskStatus({ stage: "stopped" })).toBe("stopped");
    expect(mapRunToTaskStatus({ stage: "stopped", pendingGates: 2 })).toBe(
      "stopped",
    );
  });
});

describe("parseBdList", () => {
  it("разбирает валидный JSON с числовыми и строковыми приоритетами", () => {
    const stdout = JSON.stringify([
      {
        id: "hdr-4pt.42",
        title: "Починить пульт",
        description: "Подробности тут",
        priority: 1,
        labels: ["ship"],
      },
      {
        id: "hdr-7m2",
        title: "Добавить очередь",
        description: "",
        priority: "P0",
      },
    ]);
    expect(parseBdList(stdout)).toEqual([
      {
        bdId: "hdr-4pt.42",
        title: "Починить пульт",
        description: "Подробности тут",
        priority: 1,
      },
      { bdId: "hdr-7m2", title: "Добавить очередь", description: "", priority: 0 },
    ]);
  });

  it("терпим к пустому, битому и не-массивному JSON, пропускает строки без id", () => {
    expect(parseBdList("")).toEqual([]);
    expect(parseBdList("   \n")).toEqual([]);
    expect(parseBdList("не json {")).toEqual([]);
    expect(parseBdList(JSON.stringify({ id: "x" }))).toEqual([]);
    expect(
      parseBdList(
        JSON.stringify([
          { title: "без id", priority: 2 },
          { id: "ok", priority: 3 },
        ]),
      ),
    ).toEqual([{ bdId: "ok", title: "", description: "", priority: 3 }]);
  });
});

describe("dedupeBdTasks", () => {
  it("оставляет только задачи, которых ещё нет в проекте", () => {
    const existing = [
      task({ projectId: "proj_1", bdId: "hdr-1" }),
      task({ projectId: "proj_2", bdId: "hdr-2" }),
      task({ projectId: "proj_1", bdId: null }),
    ];
    const rows = [
      { bdId: "hdr-1", title: "есть", description: "", priority: 2 },
      { bdId: "hdr-2", title: "другой проект", description: "", priority: 2 },
      { bdId: "hdr-3", title: "новая", description: "", priority: 1 },
    ];
    expect(dedupeBdTasks(existing, rows, "proj_1")).toEqual([
      { bdId: "hdr-2", title: "другой проект", description: "", priority: 2 },
      { bdId: "hdr-3", title: "новая", description: "", priority: 1 },
    ]);
    expect(dedupeBdTasks(existing, rows, "proj_2")).toEqual([
      { bdId: "hdr-1", title: "есть", description: "", priority: 2 },
      { bdId: "hdr-3", title: "новая", description: "", priority: 1 },
    ]);
    expect(dedupeBdTasks([], rows, "proj_1")).toEqual(rows);
  });
});

describe("shellQuote", () => {
  it("экранирует спецсимволы, кавычки и подстановки", () => {
    expect(shellQuote("echo ok")).toBe("'echo ok'");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
    expect(shellQuote("`whoami`; ls")).toBe("'`whoami`; ls'");
    expect(shellQuote("a 'b' 'c")).toBe("'a '\\''b'\\'' '\\''c'");
    expect(shellQuote("с пробелами и \"двойными\"")).toBe(
      "'с пробелами и \"двойными\"'",
    );
  });
});

describe("parseMemoryLeaseStatus", () => {
  it("разбирает полный вывод с памятью и бронями", () => {
    const stdout = JSON.stringify({
      budget_gb: 24,
      booked_gb: 8,
      memory: { available_gb: 16, total_gb: 32, pressure_level: 1, disk_free_gb: 14.5 },
      leases: [
        { holder: "ship/run-abc", gb: 4, note: "Ship: фича" },
        { holder: "manual", gb: 4 },
      ],
    });
    const state = parseMemoryLeaseStatus(stdout);
    expect(state.available).toBe(true);
    expect(state.budgetGb).toBe(24);
    expect(state.bookedGb).toBe(8);
    expect(state.availableGb).toBe(16);
    expect(state.totalGb).toBe(32);
    expect(state.pressureLevel).toBe(1);
    expect(state.diskFreeGb).toBe(14.5);
    expect(state.leases).toEqual([
      { holder: "ship/run-abc", gb: 4, note: "Ship: фича" },
      { holder: "manual", gb: 4 },
    ]);
    expect(state.error).toBeUndefined();
  });

  it("терпит отсутствие блоков memory и leases", () => {
    const state = parseMemoryLeaseStatus(JSON.stringify({ budget_gb: 8 }));
    expect(state.available).toBe(true);
    expect(state.budgetGb).toBe(8);
    expect(state.leases).toEqual([]);
    expect(state.availableGb).toBeUndefined();
  });

  it("пустой и битый вывод → available: false с ошибкой", () => {
    const empty = parseMemoryLeaseStatus("");
    expect(empty.available).toBe(false);
    expect(empty.error).toBeTruthy();
    expect(empty.leases).toEqual([]);
    const broken = parseMemoryLeaseStatus("{битый json");
    expect(broken.available).toBe(false);
    expect(broken.error).toBeTruthy();
    const weird = parseMemoryLeaseStatus("[1,2,3]");
    expect(weird.available).toBe(false);
  });
});

describe("ShipStore: задачи", () => {
  it("миграция создаёт таблицу, CRUD-методы сохраняют и читают задачу", () => {
    const db = new Database(":memory:");
    migrate(db as unknown as DbLike);
    const store = new ShipStore(db as unknown as DbLike);

    const created: TaskRow = task({
      title: "Починить пульт",
      description: "Шаг data-layer",
      projectId: "proj_1",
      bdId: "hdr-4pt.42",
      priority: "P1",
      status: "queued",
      verifyCommands: ["npx tsc --noEmit", "npx vitest run"],
      baseBranch: "main",
      maxParallel: 2,
      assignments: { writer: { provider: "codex" } },
    });
    store.insertTask(created);

    const loaded = store.getTask(created.id);
    expect(loaded).toEqual(created);

    const updated = { ...loaded!, status: "running" as const, runId: "run_1", startedAt: 123 };
    store.updateTask(updated);
    expect(store.getTask(created.id)?.status).toBe("running");
    expect(store.getTask(created.id)?.runId).toBe("run_1");
    expect(store.getTask(created.id)?.updatedAt).toBeGreaterThanOrEqual(
      created.updatedAt,
    );

    expect(store.listTasks("proj_1").map((t) => t.id)).toEqual([created.id]);
    expect(store.listTasks("proj_other")).toEqual([]);
    expect(store.listTasks()).toHaveLength(1);

    store.deleteTask(created.id);
    expect(store.getTask(created.id)).toBeNull();
    expect(store.listTasks()).toEqual([]);
  });

  it("битые JSON-поля в строке не роняют чтение", () => {
    const db = new Database(":memory:");
    migrate(db as unknown as DbLike);
    const store = new ShipStore(db as unknown as DbLike);
    db
      .prepare(
        "INSERT INTO tasks (id, title, project_id, priority, status, verify_commands_json, assignments_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("t1", "битая строка", "proj_1", "P2", "backlog", "{не json", "{тоже", 1, 1);
    const row = store.getTask("t1");
    expect(row?.verifyCommands).toEqual([]);
    expect(row?.assignments).toBeNull();
  });
});
