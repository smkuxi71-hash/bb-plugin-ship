import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ShipStore, migrate, type DbLike } from "../lib/store";
import {
  buildWatchdogSnapshot,
  detectWatchdogSignals,
  parseSupervisorVerdict,
  supervisorPrompt,
  watchdogSignature,
  type WatchdogRunFacts,
} from "../lib/watchdog";

const NOW = 1_800_000_000_000;

function run(overrides: Partial<WatchdogRunFacts> = {}): WatchdogRunFacts {
  return {
    id: "ship-test",
    slug: "test",
    title: "Тестовая задача",
    projectId: "proj_1",
    stage: "wave",
    waitReason: null,
    error: null,
    updatedAt: NOW - 60_000,
    lastEventAt: NOW - 60_000,
    lastEventType: "chip_spawned",
    recentEventTypes: ["chip_spawned"],
    chipActivityAt: null,
    activeChips: [
      {
        id: "w-part-1-001",
        purpose: "writer",
        partId: "part-1",
        status: "running",
        updatedAt: NOW - 60_000,
        threadUpdatedAt: NOW - 30_000,
      },
    ],
    pendingGates: [],
    parts: [{ id: "part-1", status: "writing", attempts: 0 }],
    planReviewAttempts: 0,
    failureEventsRecent: 0,
    taskExcerpt: "Сделать простую вещь",
    verifyCommands: ["npx tsc --noEmit"],
    ...overrides,
  };
}

const BASE = {
  now: NOW,
  stallMs: 15 * 60_000,
  gateWaitMs: 30 * 60_000,
  runs: [run()],
  queue: {
    paused: false,
    holdActive: false,
    activeCount: 1,
    maxActiveRuns: 2,
    queuedCount: 0,
    waitReason: null,
    nextTaskTitle: null,
  },
  disk: { freeGb: 20, minFreeGb: 15, ok: true },
  memory: {
    available: true,
    availableGb: 24,
    bookedGb: 4,
    budgetGb: 32,
    leaseHolders: ["ship-test"],
  },
};

describe("сторож Ship: детерминированные сигналы", () => {
  it("молчит, когда активный поток недавно подавал признаки жизни", () => {
    expect(detectWatchdogSignals(BASE)).toEqual([]);
  });

  it("замечает застой по событиям и активности потока", () => {
    const signals = detectWatchdogSignals({
      ...BASE,
      runs: [
        run({
          lastEventAt: NOW - 25 * 60_000,
          activeChips: [
            {
              id: "w-1",
              purpose: "writer",
              partId: "part-1",
              status: "running",
              updatedAt: NOW - 25 * 60_000,
              threadUpdatedAt: NOW - 25 * 60_000,
            },
          ],
        }),
      ],
    });
    expect(signals.some((signal) => signal.kind === "stalled" && signal.severity === "critical")).toBe(true);
  });

  it("гейт владельца — ожидание, а не застой", () => {
    const signals = detectWatchdogSignals({
      ...BASE,
      runs: [
        run({
          stage: "design_gate",
          waitReason: "Ждёт решения владельца",
          lastEventAt: NOW - 40 * 60_000,
          activeChips: [],
          pendingGates: [{ id: "gate-1", kind: "design", createdAt: NOW - 40 * 60_000 }],
        }),
      ],
    });
    expect(signals.some((signal) => signal.kind === "stalled")).toBe(false);
    const gate = signals.find((signal) => signal.kind === "waiting_owner");
    expect(gate?.severity).toBe("warn");
  });

  it("замечает повторные возвраты, ошибки, ресурсы и очередь", () => {
    const signals = detectWatchdogSignals({
      ...BASE,
      runs: [
        run({
          error: "tick упал",
          waitReason: "Мало свободного диска",
          failureEventsRecent: 3,
          planReviewAttempts: 2,
          parts: [{ id: "part-1", status: "writing", attempts: 2 }],
        }),
      ],
      queue: { ...BASE.queue, queuedCount: 2, waitReason: "Мало свободного диска" },
    });
    const kinds = signals.map((signal) => signal.kind);
    expect(kinds).toContain("error");
    expect(kinds).toContain("waiting_resource");
    expect(kinds).toContain("repeated_failures");
    expect(kinds).toContain("queue_blocked");
  });

  it("забытые возвраты плана не считаются циклом после выхода в волну", () => {
    const signals = detectWatchdogSignals({
      ...BASE,
      runs: [run({ stage: "wave", planReviewAttempts: 3, failureEventsRecent: 1 })],
    });
    expect(signals.some((signal) => signal.kind === "repeated_failures")).toBe(false);
    const planSignals = detectWatchdogSignals({
      ...BASE,
      runs: [run({ stage: "plan_review", planReviewAttempts: 3, failureEventsRecent: 1 })],
    });
    expect(planSignals.some((signal) => signal.kind === "repeated_failures")).toBe(true);
  });


  it("замечает предупреждение провайдера и переполнение окна контекста", () => {
    const signals = detectWatchdogSignals({
      ...BASE,
      runs: [
        run({
          activeChips: [
            {
              id: "w-1",
              purpose: "writer",
              partId: "part-1",
              status: "running",
              updatedAt: NOW - 10_000,
              threadUpdatedAt: NOW - 5_000,
              issue:
                "provider/warning: zcode-acp could not restore the previous session",
            },
          ],
        }),
      ],
    });
    expect(
      signals.some(
        (signal) =>
          signal.kind === "provider_issue" && /restore the previous session/u.test(signal.reason),
      ),
    ).toBe(true);

    const contextSignals = detectWatchdogSignals({
      ...BASE,
      runs: [
        run({
          activeChips: [
            {
              id: "w-2",
              purpose: "writer",
              partId: "part-1",
              status: "running",
              updatedAt: NOW - 10_000,
              threadUpdatedAt: NOW - 5_000,
              contextUsed: 190_000,
              contextWindow: 200_000,
            },
          ],
        }),
      ],
    });
    const contextSignal = contextSignals.find((signal) => signal.kind === "provider_issue");
    expect(contextSignal?.severity).toBe("critical");
    expect(contextSignal?.reason).toContain("190");
  });

  it("собирает снимок, подпись и компактный промпт", () => {
    const snapshot = buildWatchdogSnapshot(BASE);
    expect(snapshot.signals).toEqual([]);
    expect(watchdogSignature(snapshot.signals)).toBe("");
    const prompt = supervisorPrompt({
      ...snapshot,
      runs: [{ ...run(), taskExcerpt: "x".repeat(2000) }],
    });
    expect(prompt).toContain("супервайзер Ship");
    expect(prompt).toContain("```json");
    expect(prompt.length).toBeLessThan(12_000);
    expect(prompt).toContain('"status":"ok|attention|stuck"');
  });

  it("разбирает строгий JSON и не принимает опасные действия", () => {
    const verdict = parseSupervisorVerdict(`Проверено.
\`\`\`json
{"status":"attention","summary":"Один запуск требует внимания","runs":[{"runId":"ship-test","state":"risk","note":"долгий ревью"}],"processNote":"уменьшить лимит","actions":[{"type":"notify_root","runId":"ship-test","comment":"проверь"}]}
\`\`\``);
    expect(verdict?.status).toBe("attention");
    expect(verdict?.actions[0]?.type).toBe("notify_root");
    expect(parseSupervisorVerdict("просто текст") ).toBeNull();
    expect(
      parseSupervisorVerdict(
        '```json\n{"status":"ok","summary":"ок","actions":[{"type":"stop_run","runId":"ship-test"}]}\n```',
      ),
    ).toBeNull();
  });

  it("хранит и читает состояние сторожа в БД", () => {
    const db = new Database(":memory:");
    migrate(db as unknown as DbLike);
    const store = new ShipStore(db as unknown as DbLike);
    expect(store.getWatchdogState()).toBeNull();
    store.saveWatchdogState({
      at: NOW,
      outcome: "ok",
      summary: "всё идёт",
      signals: [],
      runs: [],
      actionsApplied: [],
    });
    expect(store.getWatchdogState()?.summary).toBe("всё идёт");
    store.saveWatchdogState({
      at: NOW + 1,
      outcome: "attention",
      summary: "проверить",
      signals: [],
      runs: [],
      actionsApplied: ["kick"],
    });
    expect(store.getWatchdogState()?.outcome).toBe("attention");
  });
});
