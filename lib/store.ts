import {Effects,atomic} from "./effects";
// Хранилище Ship поверх SQLite плагина (bb.storage.database()).
// Состояние задачи — JSON в runs.state_json; события — append-only журнал.
import type {
  Assignments,
  ChipRow,
  ChipPurpose,
  ChipStatus,
  GateResponse,
  GateRow,
  RoleName,
  RunRow,
  RunStage,
  RunState,
  ShipEvent,
} from "./types";
import type { WatchdogState } from "./watchdog";

// --- задачи (доска задач Ship) ---
export type TaskStatus =
  | "backlog"
  | "queued"
  | "running"
  | "waiting_gate"
  | "done"
  | "stopped"
  | "failed";

export type TaskPriority = "P0" | "P1" | "P2" | "P3" | "P4";

export type TaskRow = {
  executionMode?: import("./routing").Mode;
  id: string;
  title: string;
  description: string;
  projectId: string;
  bdId: string | null;
  priority: TaskPriority;
  status: TaskStatus;
  runId: string | null;
  verifyCommands: string[];
  baseBranch: string | null;
  maxParallel: number | null;
  assignments: Assignments | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  bdSyncedAt?: number | null;
  bdSyncError?: string | null;
};

export interface DbLike {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    stage TEXT NOT NULL,
    state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chips (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    role TEXT NOT NULL,
    purpose TEXT NOT NULL,
    part_id TEXT,
    thread_id TEXT,
    branch TEXT,
    worktree TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chips_run ON chips(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_chips_thread ON chips(thread_id)`,
  `CREATE TABLE IF NOT EXISTS events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    data_json TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS gates (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    response_json TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_gates_run ON gates(run_id)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL,
    bd_id TEXT,
    priority TEXT NOT NULL DEFAULT 'P2',
    status TEXT NOT NULL DEFAULT 'backlog',
    run_id TEXT,
    verify_commands_json TEXT NOT NULL DEFAULT '[]',
    base_branch TEXT,
    max_parallel INTEGER,
    assignments_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status)`,
  `ALTER TABLE tasks ADD COLUMN bd_synced_at INTEGER`,
  `ALTER TABLE tasks ADD COLUMN bd_sync_error TEXT`,
  `CREATE TABLE IF NOT EXISTS watchdog_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS route_effects(run_id TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,thread TEXT,reserved REAL,actual REAL,tokens INTEGER,started INTEGER NOT NULL,finished INTEGER,PRIMARY KEY(run_id,id))`,
  `CREATE TABLE IF NOT EXISTS route_locks(id TEXT PRIMARY KEY,owner TEXT)`,
  `ALTER TABLE tasks ADD COLUMN execution_mode TEXT`,
];

type RunDbRow = {
  id: string;
  slug: string;
  project_id: string;
  title: string;
  stage: string;
  state_json: string;
  created_at: number;
  updated_at: number;
};

type ChipDbRow = {
  id: string;
  run_id: string;
  role: string;
  purpose: string;
  part_id: string | null;
  thread_id: string | null;
  branch: string | null;
  worktree: string | null;
  status: string;
  attempts: number;
  meta_json: string;
  created_at: number;
  updated_at: number;
};

type GateDbRow = {
  id: string;
  run_id: string;
  kind: string;
  status: string;
  payload_json: string;
  response_json: string | null;
  created_at: number;
  resolved_at: number | null;
};

type EventDbRow = {
  run_id: string;
  seq: number;
  type: string;
  data_json: string;
  at: number;
};

type TaskDbRow = {
  execution_mode?: import("./routing").Mode;
  id: string;
  title: string;
  description: string;
  project_id: string;
  bd_id: string | null;
  priority: string;
  status: string;
  run_id: string | null;
  verify_commands_json: string;
  base_branch: string | null;
  max_parallel: number | null;
  assignments_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  bd_synced_at?: number | null;
  bd_sync_error?: string | null;
};

export function migrate(db: DbLike, statements: string[] = MIGRATIONS): void {
  // Append-only: индекс оператора = id миграции. bb.storage.migrate делает то же,
  // но здесь свой минимальный учёт, чтобы store можно было тестировать отдельно.
  db.exec(
    "CREATE TABLE IF NOT EXISTS ship_migrations (id INTEGER PRIMARY KEY);",
  );
  const applied = new Set(
    (db.prepare("SELECT id FROM ship_migrations ORDER BY id").all() as Array<{
      id: number;
    }>).map((row) => row.id),
  );
  statements.forEach((statement, index) => {
    if (applied.has(index)) return;
    db.exec("BEGIN");
    try {
      db.exec(statement);
      db.prepare("INSERT INTO ship_migrations (id) VALUES (?)").run(index);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

export class ShipStore {
  constructor(
    private readonly db: DbLike,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get effects() {
    return new Effects(this.db);
  }
  bindRecovered(id:string,chipId:string,thread:string,revision:number,actor:string){
    atomic(this.db,()=>{
      const s=this.getRun(id)?.state;
      const chip=this.getChip(chipId);
      if(!s?.route||s.route.revision!==revision||
        (s.route.closedUnknown && s.stage!=="stopped")||!chip||chip.runId!==id||
        chip.status!=="spawning"||chip.threadId||this.getChipByThread(thread))
        throw Error("Состояние потока изменилось");
      const linked=this.db.prepare("UPDATE route_effects SET thread=?,state='running' WHERE run_id=? AND id=? AND thread IS NULL AND state IN ('unknown','sending') RETURNING id").get(thread,id,chipId);
      if(!linked)throw Error("Операция уже обработана");
      chip.threadId=thread;chip.status="running";this.updateChip(chip);
      const part=s.parts.find(p=>p.id===chip.partId);
      if(part && chip.purpose==="writer"){part.writerChipId=chipId;part.status="writing"}
      if(part && chip.purpose==="part_review"){part.reviewChipId=chipId;part.status="reviewing"}
      s.route.suspendedEffect=undefined;
      if(s.stage==="blocked"){
        s.stage=s.resumeStage??"wave";s.route.blocked=undefined;s.error=undefined;
      }
      this.saveRunState(id,s);
      this.appendEvent(id,"effect_linked",{chipId,thread,actor,revision});
    });
  }
  activeRuns(): number {
    // A suspended route frees its slot only after all processes and leases have settled.
    return (this.db.prepare(`SELECT count(*) AS n FROM runs r WHERE
      (stage NOT IN ('done','stopped') AND NOT (stage='blocked' AND json_extract(state_json,'$.route.blocked') IS NOT NULL))
      OR EXISTS (SELECT 1 FROM route_effects e WHERE e.run_id=r.id AND e.state NOT IN ('cancelled','settled'))
      OR (json_extract(state_json,'$.route') IS NOT NULL AND (
        EXISTS (SELECT 1 FROM chips c WHERE c.run_id=r.id AND c.status='running')
        OR EXISTS (SELECT 1 FROM json_each(state_json,'$.leases') WHERE json_extract(value,'$.active')=1)
      ))`).get() as {n:number}).n;
  }
  claimTaskAndCreateRun(
    row: RunRow,
    claim?: { id: string; updatedAt: number; maxActive: number },
    maxActive?: number,
  ) {
    atomic(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM route_locks WHERE id='*'").get())
        throw Error("Действует барьер отката");
      if (maxActive !== undefined && this.activeRuns() >= maxActive)
        throw Error("Все слоты Ship заняты");
      if (claim) {
        const t = this.getTask(claim.id);
        const count=this.activeRuns();
        if (
          !t ||
          t.updatedAt !== claim.updatedAt ||
          (t.runId && this.getRun(t.runId)?.state.route?.closedUnknown) ||
          t.projectId !== row.projectId ||
          !["backlog", "queued", "failed", "stopped"].includes(t.status) ||
          count >= claim.maxActive
        )
          throw Error("Изменилась задача или занят слот");
        this.updateTask({
          ...t,
          runId: row.id,
          status: "running",
          startedAt: this.now(),
          finishedAt: null,
          error: null,
        });
      }
      this.insertRun(row);
    });
  }
  // --- runs ---
  insertRun(row: RunRow): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, slug, project_id, title, stage, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.slug,
        row.projectId,
        row.title,
        row.stage,
        JSON.stringify(row.state),
        row.createdAt,
        row.updatedAt,
      );
  }

  getRun(runId: string): RunRow | null {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(runId) as RunDbRow | undefined;
    return row ? toRunRow(row) : null;
  }

  getRunByRoot(threadId: string): RunRow | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE json_extract(state_json,'$.rootThreadId')=? LIMIT 1")
      .get(threadId) as RunDbRow | undefined;
    return row ? toRunRow(row) : null;
  }

  listRuns(limit = 50, includeClosedUnknown = false): RunRow[] {
    if (includeClosedUnknown) {
      // Outstanding liabilities must not age out of the dispatcher or the UI.
      return (this.db.prepare(`SELECT * FROM runs WHERE
        id IN (SELECT id FROM runs ORDER BY created_at DESC LIMIT ?)
        OR json_extract(state_json,'$.route.closedUnknown') IS NOT NULL
        ORDER BY created_at DESC`).all(limit) as RunDbRow[]).map(toRunRow);
    }
    const rows = this.db
      .prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as RunDbRow[];
    return rows.map(toRunRow);
  }

  saveRunState(runId: string, state: RunState): void {
    if (state.route) {
      const route = state.route;
      const next = { ...state, route: { ...route, revision: route.revision + 1 } };
      const changed = this.db
        .prepare(
          "UPDATE runs SET stage=?, state_json=?,updated_at=? WHERE id=? AND json_extract(state_json,'$.route.revision')=? RETURNING id",
        )
        .get(state.stage, JSON.stringify(next), this.now(), runId, route.revision);
      if (!changed) throw Error("Устаревшая ревизия запуска");
      route.revision++;
      return;
    }
    this.db
      .prepare(
        "UPDATE runs SET stage = ?, state_json = ?, updated_at = ? WHERE id = ? AND json_extract(state_json,'$.route') IS NULL",
      )
      .run(state.stage, JSON.stringify(state), this.now(), runId);
  }

  // --- chips ---
  insertChip(chip: ChipRow): void {
    this.db
      .prepare(
        `INSERT INTO chips (id, run_id, role, purpose, part_id, thread_id, branch, worktree, status, attempts, meta_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chip.id,
        chip.runId,
        chip.role,
        chip.purpose,
        chip.partId,
        chip.threadId,
        chip.branch,
        chip.worktree,
        chip.status,
        chip.attempts,
        JSON.stringify(chip.meta),
        chip.createdAt,
        chip.updatedAt,
      );
  }

  updateChip(chip: ChipRow): void {
    const now = Math.max(this.now(), chip.updatedAt + 1);
    const current = this.db
      .prepare(
        `UPDATE chips SET thread_id=?,branch=?,worktree=?,status=?,attempts=?,meta_json=?,updated_at=?
       WHERE id=? AND run_id=? AND updated_at=? RETURNING id`,
      )
      .get(
        chip.threadId,
        chip.branch,
        chip.worktree,
        chip.status,
        chip.attempts,
        JSON.stringify(chip.meta),
        now,
        chip.id,
        chip.runId,
        chip.updatedAt,
      );
    if (!current) throw Error("Устаревшее состояние чипа");
    chip.updatedAt = now;
  }

  getChip(chipId: string): ChipRow | null {
    const row = this.db
      .prepare("SELECT * FROM chips WHERE id = ?")
      .get(chipId) as ChipDbRow | undefined;
    return row ? toChipRow(row) : null;
  }

  listChips(runId: string): ChipRow[] {
    const rows = this.db
      .prepare("SELECT * FROM chips WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as ChipDbRow[];
    return rows.map(toChipRow);
  }

  getChipByThread(threadId: string): ChipRow | null {
    const row = this.db
      .prepare("SELECT * FROM chips WHERE thread_id = ? LIMIT 1")
      .get(threadId) as ChipDbRow | undefined;
    return row ? toChipRow(row) : null;
  }

  // --- gates ---
  insertGate(gate: GateRow): void {
    this.db
      .prepare(
        `INSERT INTO gates (id, run_id, kind, status, payload_json, response_json, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        gate.id,
        gate.runId,
        gate.kind,
        gate.status,
        JSON.stringify(gate.payload),
        gate.response ? JSON.stringify(gate.response) : null,
        gate.createdAt,
        gate.resolvedAt,
      );
  }

  getGate(gateId: string): GateRow | null {
    const row = this.db
      .prepare("SELECT * FROM gates WHERE id = ?")
      .get(gateId) as GateDbRow | undefined;
    return row ? toGateRow(row) : null;
  }

  listGates(runId: string): GateRow[] {
    const rows = this.db
      .prepare("SELECT * FROM gates WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as GateDbRow[];
    return rows.map(toGateRow);
  }

  findPendingGate(runId: string, kind: string): GateRow | null {
    const row = this.db
      .prepare(
        "SELECT * FROM gates WHERE run_id = ? AND kind = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      )
      .get(runId, kind) as GateDbRow | undefined;
    return row ? toGateRow(row) : null;
  }

  resolveGate(gateId: string, response: GateResponse): GateRow | null {
    const gate = this.getGate(gateId);
    if (!gate || gate.status !== "pending") return null;
    const result=this.db
      .prepare(
        "UPDATE gates SET status = 'resolved', response_json = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(JSON.stringify(response), this.now(), gateId);
    if((result as {changes?:number}|undefined)?.changes===0)return null;
    return this.getGate(gateId);
  }

  // --- tasks ---
  insertTask(task: TaskRow): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, description, project_id, bd_id, priority, status, run_id, verify_commands_json, base_branch, max_parallel, assignments_json, error, created_at, updated_at, started_at, finished_at, bd_synced_at, bd_sync_error, execution_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.title,
        task.description,
        task.projectId,
        task.bdId,
        task.priority,
        task.status,
        task.runId,
        JSON.stringify(task.verifyCommands),
        task.baseBranch,
        task.maxParallel,
        task.assignments ? JSON.stringify(task.assignments) : null,
        task.error,
        task.createdAt,
        task.updatedAt,
        task.startedAt,
        task.finishedAt,
        task.bdSyncedAt ?? null,
        task.bdSyncError ?? null,
        task.executionMode ?? null,
      );
  }

  getTask(taskId: string): TaskRow | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskDbRow | undefined;
    return row ? toTaskRow(row) : null;
  }

  // Полная замена полей по объекту; updated_at ставится автоматически.
  updateTask(task: TaskRow): void {
    const now = Math.max(this.now(), task.updatedAt + 1);
    const result = this.db
      .prepare(
        `UPDATE tasks SET title = ?, description = ?, project_id = ?, bd_id = ?, priority = ?, status = ?, run_id = ?, verify_commands_json = ?, base_branch = ?, max_parallel = ?, assignments_json = ?, error = ?, updated_at = ?, started_at = ?, finished_at = ?, bd_synced_at = ?, bd_sync_error = ?, execution_mode = ?
         WHERE id = ? AND updated_at = ? RETURNING id`,
      )
      .get(
        task.title,
        task.description,
        task.projectId,
        task.bdId,
        task.priority,
        task.status,
        task.runId,
        JSON.stringify(task.verifyCommands),
        task.baseBranch,
        task.maxParallel,
        task.assignments ? JSON.stringify(task.assignments) : null,
        task.error,
        now,
        task.startedAt,
        task.finishedAt,
        task.bdSyncedAt ?? null,
        task.bdSyncError ?? null,
        task.executionMode ?? null,
        task.id,
        task.updatedAt,
      );
    if (!result) throw Error("Устаревшая задача");
    task.updatedAt = now;
  }

  deleteTask(taskId: string): void {
    this.db
      .prepare(
        "DELETE FROM tasks WHERE id = ? AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.id=tasks.run_id AND json_extract(state_json,'$.route') IS NOT NULL AND stage NOT IN ('done','stopped'))",
      )
      .run(taskId);
  }

  listTasks(projectId?: string): TaskRow[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC",
            )
            .all(projectId)
        : this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all()
    ) as TaskDbRow[];
    return rows.map(toTaskRow);
  }

  // --- events ---
  appendEvent(runId: string, type: string, data: Record<string, unknown>): void {
    const row = this.db
      .prepare("SELECT MAX(seq) AS max_seq FROM events WHERE run_id = ?")
      .get(runId) as { max_seq: number | null } | undefined;
    const seq = (row?.max_seq ?? 0) + 1;
    this.db
      .prepare(
        "INSERT INTO events (run_id, seq, type, data_json, at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(runId, seq, type, JSON.stringify(data), this.now());
  }

  listEvents(runId: string, limit = 100): ShipEvent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?",
      )
      .all(runId, limit) as EventDbRow[];
    return rows.reverse().map(toEvent);
  }

  // --- сторож процесса ---
  getWatchdogState(): WatchdogState | null {
    const row = this.db
      .prepare("SELECT value_json FROM watchdog_state WHERE key = 'state'")
      .get() as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as WatchdogState;
    } catch {
      return null;
    }
  }

  saveWatchdogState(state: WatchdogState): void {
    this.db
      .prepare(
        "INSERT INTO watchdog_state (key, value_json, updated_at) VALUES ('state', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
      )
      .run(JSON.stringify(state), this.now());
  }
}

function toRunRow(row: RunDbRow): RunRow {
  return {
    id: row.id,
    slug: row.slug,
    projectId: row.project_id,
    title: row.title,
    stage: row.stage as RunStage,
    state: JSON.parse(row.state_json) as RunState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toChipRow(row: ChipDbRow): ChipRow {
  return {
    id: row.id,
    runId: row.run_id,
    role: row.role as RoleName,
    purpose: row.purpose as ChipPurpose,
    partId: row.part_id,
    threadId: row.thread_id,
    branch: row.branch,
    worktree: row.worktree,
    status: row.status as ChipStatus,
    attempts: row.attempts,
    meta: JSON.parse(row.meta_json || "{}") as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toGateRow(row: GateDbRow): GateRow {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    status: row.status as "pending" | "resolved",
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    response: row.response_json
      ? (JSON.parse(row.response_json) as GateResponse)
      : null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function toEvent(row: EventDbRow): ShipEvent {
  return {
    runId: row.run_id,
    seq: row.seq,
    type: row.type,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
    at: row.at,
  };
}

function toTaskRow(row: TaskDbRow): TaskRow {
  return {
    id: row.id,
    ...(row.execution_mode?{executionMode:row.execution_mode}:{}),
    title: row.title,
    description: row.description,
    projectId: row.project_id,
    bdId: row.bd_id,
    priority: row.priority as TaskPriority,
    status: row.status as TaskStatus,
    runId: row.run_id,
    verifyCommands: parseStringArray(row.verify_commands_json),
    baseBranch: row.base_branch,
    maxParallel: row.max_parallel,
    assignments: parseAssignments(row.assignments_json),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...(row.bd_synced_at !== null && row.bd_synced_at !== undefined
      ? { bdSyncedAt: row.bd_synced_at }
      : {}),
    ...(row.bd_sync_error !== null && row.bd_sync_error !== undefined
      ? { bdSyncError: row.bd_sync_error }
      : {}),
  };
}

function parseStringArray(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseAssignments(raw: string | null): Assignments | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Assignments;
  } catch {
    return null;
  }
}
