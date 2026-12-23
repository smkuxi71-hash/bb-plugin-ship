import type { DbLike } from "./store";
// Only throw before invoking the external adapter. Timeouts are never NotSent.
export class NotSent extends Error {}
export function checkSendAdmission(checkOpen: () => void, systemPaused: boolean) {
  try { checkOpen(); }
  catch { throw new NotSent("Выдача уже остановлена"); }
  if (systemPaused) throw new NotSent("Ship на паузе");
}
export type Effect = {
  run_id: string;
  id: string;
  kind: string;
  state: "held" | "sending" | "running" | "unknown" | "settled" | "cancelled";
  thread: string | null;
  reserved: number | null;
  actual: number | null;
  tokens: number | null;
  started: number;
  finished: number | null;
};
export function atomic<T>(db: DbLike, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export class Effects {
  constructor(private db: DbLike) {}
  list(id: string) {
    return this.db
      .prepare("SELECT * FROM route_effects WHERE run_id=? ORDER BY started,rowid")
      .all(id) as Effect[];
  }
  unresolved(id: string) {
    return this.list(id).filter((e) => !["settled", "cancelled"].includes(e.state));
  }
  checkOpen(id: string) {
    const row = this.db.prepare("SELECT stage FROM runs WHERE id=?").get(id) as
      { stage: string } | undefined;
    if (
      !row ||
      ["stopped", "stop_requested", "done", "blocked"].includes(row.stage) ||
      this.db.prepare("SELECT 1 FROM route_locks WHERE id IN (?, '*')").get(id)
    )
      throw Error("Выдача остановлена");
  }
  reserve(
    id: string,
    key: string,
    kind: string,
    max: number,
    ceiling?: number,
    budget?: number,
  ) {
    atomic(this.db, () => {
      this.checkOpen(id);
      const rows = this.list(id);
      if (
        !Number.isSafeInteger(max) ||
        rows.filter((e) => e.state !== "cancelled").length >= max
      )
        throw Error("Исчерпан предел вызовов");
      if (rows.some((e) => e.state === "unknown"))
        throw Error("Нужна сверка предыдущего вызова");
      const cost = rows.reduce(
        (a, e) => a + (e.state === "cancelled" ? 0 : (e.actual ?? e.reserved ?? Infinity)),
        0,
      );
      if (
        budget !== undefined &&
        (!Number.isFinite(budget) ||
          ceiling === undefined ||
          !Number.isFinite(ceiling) ||
          ceiling < 0 ||
          cost + ceiling > budget)
      )
        throw Error("Нет подтверждённого денежного резерва");
      this.db
        .prepare(
          "INSERT INTO route_effects(run_id,id,kind,state,reserved,started) VALUES(?,?,?,'held',?,?) ON CONFLICT(run_id,id) DO UPDATE SET state='held',started=excluded.started,reserved=excluded.reserved,finished=NULL WHERE state='cancelled' AND thread IS NULL",
        )
        .run(id, key, kind, ceiling ?? null, Date.now());
    });
  }
  begin(id: string, key: string) {
    atomic(this.db, () => {
      this.checkOpen(id);
      if (!this.list(id).some((e) => e.id === key && e.state === "held"))
        throw Error("Право уже использовано");
      this.db
        .prepare("UPDATE route_effects SET state='sending' WHERE run_id=? AND id=?")
        .run(id, key);
    });
  }
  bindRoot(id: string, key: string, thread: string) {
    this.db.prepare("UPDATE route_effects SET state='running',thread=? WHERE run_id=? AND id=? AND kind='root' AND state IN ('sending','running','unknown') AND (thread IS NULL OR thread=?)")
      .run(thread, id, key, thread);
  }
  running(id: string, key: string, thread: string) {
    this.db
      .prepare(
        "UPDATE route_effects SET state='running',thread=? WHERE run_id=? AND id=? AND state='sending'",
      )
      .run(thread, id, key);
  }
  notSent(id:string,key:string){
    this.db.prepare("UPDATE route_effects SET state='cancelled',reserved=NULL,finished=? WHERE run_id=? AND id=? AND state IN ('held','sending')").run(Date.now(),id,key);
  }
  rootNotSent(id: string, key: string) {
    this.db.prepare("UPDATE route_effects SET state='cancelled',thread=NULL,reserved=NULL,finished=? WHERE run_id=? AND id=? AND kind='root' AND state IN ('sending','running')")
      .run(Date.now(), id, key);
  }
  followupNotSent(id:string,key:string){
    this.db.prepare("UPDATE route_effects SET state='cancelled',thread=NULL,reserved=NULL,finished=? WHERE run_id=? AND id=? AND kind='followup' AND state='running'").run(Date.now(),id,key);
  }
  unknown(id: string, key: string) {
    this.db
      .prepare(
        "UPDATE route_effects SET state='unknown' WHERE run_id=? AND id=? AND state IN ('running','sending')",
      )
      .run(id, key);
  }
  settle(id: string, key: string, actual?: number, tokens?: number) {
    if ([actual, tokens].some((x) => x !== undefined && (!Number.isFinite(x) || x < 0)))
      throw Error("Некорректное использование");
    this.db
      .prepare(
        "UPDATE route_effects SET state='settled',actual=?,tokens=?,finished=? WHERE run_id=? AND id=? AND state IN ('sending','running','unknown')",
      )
      .run(actual ?? null, tokens ?? null, Date.now(), id, key);
  }
  requestStop(id: string) {
    atomic(this.db, () => {
      this.db.prepare("INSERT OR IGNORE INTO route_locks(id) VALUES(?)").run(id);
      this.db
        .prepare(
          "UPDATE route_effects SET state='cancelled',finished=? WHERE run_id=? AND state='held'",
        )
        .run(Date.now(), id);
    });
  }
  reopen(id: string) {
    atomic(this.db, () => {
      if (this.unresolved(id).length) throw Error("Ожидается подтверждение остановки");
      this.db.prepare("DELETE FROM route_locks WHERE id=? AND id<>'*'").run(id);
    });
  }
  barrier(owner: string) {
    if (!owner.trim()) throw Error("Нужен владелец");
    atomic(this.db, () => {
      if (
        this.db
          .prepare(
            "SELECT 1 FROM runs WHERE stage NOT IN ('stopped','done') OR json_extract(state_json,'$.route') IS NOT NULL AND stage='stopped' LIMIT 1",
          )
          .get() ||
        this.db
          .prepare(
            "SELECT 1 FROM route_effects WHERE state NOT IN ('cancelled','settled') LIMIT 1",
          )
          .get() ||
        this.db.prepare("SELECT 1 FROM gates WHERE status='pending' LIMIT 1").get() ||
        this.db
          .prepare("SELECT 1 FROM tasks WHERE status IN ('running','queued') LIMIT 1")
          .get()
      )
        throw Error("Есть незавершённые действия");
      this.db.prepare("INSERT INTO route_locks(id,owner) VALUES('*',?)").run(owner);
    });
  }
  releaseBarrier(owner: string) {
    this.db.prepare("DELETE FROM route_locks WHERE id='*' AND owner=?").run(owner);
  }
}
