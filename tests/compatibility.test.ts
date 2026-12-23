import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ShipStore, migrate, type DbLike } from "../lib/store";
import { discovery, boundedText, type GuardedPort } from "../lib/route-runtime";
import { compatible, liveEvidence } from "../lib/compatibility";
import { checkReplacement, reassess } from "../lib/controls";
import { policy } from "../lib/review-policy";
it("refuses incomplete or ambiguous discovery", () => {
  expect(() => discovery(["1"], false)).toThrow();
  expect(() => discovery(["1", "2"], true)).toThrow();
  expect(discovery(["1"], true)).toBe("1");
  expect(compatible(liveEvidence, "host")).toBe(false);
});
it("one classifier call, bounded input and timeout without a retry", async () => {
  let calls = 0;
  const port: GuardedPort = {
    allowed: () => false,
    inspect: async () => [],
    text: async () => {
      calls++;
      return { text: JSON.stringify({ mode: "team", reason: "части" }) };
    },
  };
  await boundedText(port, "classification", "Критерии", new AbortController());
  await expect(
    boundedText(port, "research", "x".repeat(4000), new AbortController()),
  ).rejects.toThrow();
  expect(calls).toBe(1);
  port.text = async () => new Promise(() => {});
  await expect(
    boundedText(port, "research", "test", new AbortController(), 5),
  ).rejects.toThrow();
});
it("CSS checks the selector, exact diff, safe values and mode", () => {
  const c = {
    path: "app.css",
    mode: "100644",
    oldMode: "100644",
    status: "M",
    before: ".btn {color:#000;}",
    after: ".btn {color:#fff;}",
  };
  const rule = {
    kind: "css" as const,
    path: c.path,
    selector: ".btn",
    property: "color",
    value: "#fff",
  };
  expect(checkReplacement(c, rule)).toBe(true);
  expect(checkReplacement({ ...c, after: c.after + "a{color:#000;}" }, rule)).toBe(false);
  expect(checkReplacement(c, { ...rule, selector: "a" })).toBe(false);
  expect(reassess([{ ...c, path: "auth.ts" }])).toBe("high");
  expect(reassess([{ ...c, mode: "120000" }])).toBe("unknown");
});
it("two SQLite connections fence stop and hold unknown cost", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ship-cost-")), "test.db");
  const a = new Database(f),
    b = new Database(f);
  try {
    migrate(a as unknown as DbLike);
    migrate(b as unknown as DbLike);
    const x = new ShipStore(a as unknown as DbLike).effects,
      y = new ShipStore(b as unknown as DbLike).effects;
    a.prepare("INSERT INTO runs VALUES ('r','s','p','t','wave','{}',0,0)").run();
    x.reserve("r", "1", "writer", 2, 0.2, 0.3);
    expect(() => y.reserve("r", "2", "writer", 2, 0.2, 0.3)).toThrow();
    y.requestStop("r");
    expect(() => x.begin("r", "1")).toThrow();
    y.reopen("r");
    x.reserve("r", "2", "writer", 1);
    x.begin("r", "2");
    y.requestStop("r");
    x.unknown("r", "2");
    expect(() => y.reopen("r")).toThrow();
    x.settle("r", "2");
    y.reopen("r");
    expect(() => y.reserve("r", "3", "review", 1)).toThrow();
    expect(() => y.reserve("r", "3", "review", 3, 0.1, 1)).toThrow();
    expect(() => y.barrier("owner")).toThrow();
  } finally {
    a.close();
    b.close();
  }
});
it("owner and project ceilings do not overwrite automatic selection", () => {
  expect(policy({ risk: "high" }).limit).toBe(4);
  expect(policy({ risk: "low" }).limit).toBe(2);
  expect(policy({ risk: "normal", rounds: 4, projectMaxRounds: 2 }).limit).toBe(2);
});

import { execFileSync } from "node:child_process";
import { writeFileSync, realpathSync } from "node:fs";
import { inspectGit } from "../lib/route-host";
import { verifyRestore } from "../lib/controls";
it("reads committed JS blobs and evaluates the exact restore contract without executing the checkout", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "auto-git-")));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@local",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  git("init", "-q");
  const file = join(dir, "state.js");
  const commit = (body: string) => {
    writeFileSync(file, body);
    git("add", "state.js");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const base = commit("export function restore(state){ return 0; }");
  const sha = commit("export function restore(state){ return state?.count ?? 0; }");
  writeFileSync(file, "uncommitted unrelated text");
  const changes = await inspectGit(dir, base, sha);
  const rules = [{ kind: "logic" as const, path: "state.js", suite: "restore-count-v1" }];
  expect(verifyRestore(sha, changes, rules)[0].sha).toBe(sha);
  const wrong = commit("export function restore(state){ return state?.other ?? 0; }");
  const incorrect = await inspectGit(dir, base, wrong);
  expect(() => verifyRestore(wrong, incorrect, rules)).toThrow("счётчик");
  const extra = commit(
    "export function restore(state){ return state?.count ?? 0; }\nconsole.log(42)",
  );
  const unsupported = await inspectGit(dir, base, extra);
  expect(() => verifyRestore(extra, unsupported, rules)).toThrow("грамматики");
});
it("downgrade barrier survives a stale release and disallows dispatch", () => {
  const db = new Database(":memory:");
  migrate(db as unknown as DbLike);
  const store = new ShipStore(db as unknown as DbLike);
  store.effects.barrier("current");
  store.effects.releaseBarrier("stale");
  expect(() => store.effects.barrier("second")).toThrow();
  store.effects.releaseBarrier("current");
  store.effects.barrier("second");
  db.close();
});
