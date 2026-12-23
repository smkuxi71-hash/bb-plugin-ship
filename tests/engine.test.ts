import { describe, expect, it } from "vitest";
import {
  causeKeyOf,
  classifyFailure,
  deadlocked,
  digestOf,
  extractJsonBlock,
  extractQuestion,
  illegalFiles,
  isBlockedReport,
  parseAdvice,
  parseConductorReply,
  parsePlan,
  parseVerdict,
  pathAllowed,
  readyParts,
  routeAdvisory,
  slugify,
} from "../lib/engine";
import type { PartState } from "../lib/types";

function part(overrides: Partial<PartState> & { id: string }): PartState {
  return {
    title: overrides.id,
    brief: "brief",
    ownedPaths: [],
    verify: [],
    dependsOn: [],
    status: "pending",
    attempts: 0,
    ...overrides,
  };
}

describe("extractJsonBlock", () => {
  it("берет последний fenced json", () => {
    const text =
      'Анализ...\n```json\n{"a": 1}\n```\nЕщё текст\n```json\n{"verdict":"APPROVE"}\n```';
    expect(extractJsonBlock(text)).toEqual({ verdict: "APPROVE" });
  });

  it("падает обратно на последний объект в тексте", () => {
    expect(extractJsonBlock('Ответ: {"x": 2} и всё')).toEqual({ x: 2 });
  });

  it("возвращает null без JSON", () => {
    expect(extractJsonBlock("просто текст")).toBeNull();
    expect(extractJsonBlock("")).toBeNull();
  });
});

describe("parseVerdict", () => {
  it("принимает APPROVE и нормализует поля", () => {
    const verdict = parseVerdict(
      '```json\n{"verdict":"APPROVE","summary":"ок"}\n```',
    );
    expect(verdict).toEqual({ verdict: "APPROVE", summary: "ок", findings: [] });
  });

  it("принимает REQUEST_CHANGES с findings", () => {
    const verdict = parseVerdict(
      '```json\n{"verdict":"REQUEST_CHANGES","findings":[{"severity":"P1","file":"a.ts","line":3,"text":"баг"}]}\n```',
    );
    expect(verdict?.findings[0]?.text).toBe("баг");
  });

  it("отклоняет неизвестный вердикт", () => {
    expect(parseVerdict('```json\n{"verdict":"OK"}\n```')).toBeNull();
  });
});

describe("parsePlan", () => {
  const valid = {
    summary: "план",
    risks: [],
    parts: [
      {
        id: "part-1",
        title: "A",
        brief: "сделать A",
        ownedPaths: ["src/a.ts"],
        verify: ["echo ok"],
        dependsOn: [],
      },
      {
        id: "part-2",
        title: "B",
        brief: "сделать B",
        ownedPaths: ["src/b/**"],
        verify: [],
        dependsOn: ["part-1"],
      },
    ],
  };

  it("принимает корректный план", () => {
    const plan = parsePlan(`\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``);
    expect(plan?.parts.map((p) => p.id)).toEqual(["part-1", "part-2"]);
  });

  it("отклоняет дубли id", () => {
    const dup = {
      ...valid,
      parts: [valid.parts[0], { ...valid.parts[1], id: "part-1" }],
    };
    expect(parsePlan(`\`\`\`json\n${JSON.stringify(dup)}\n\`\`\``)).toBeNull();
  });

  it("отклоняет неизвестную зависимость", () => {
    const bad = {
      ...valid,
      parts: [{ ...valid.parts[0], dependsOn: ["nope"] }],
    };
    expect(parsePlan(`\`\`\`json\n${JSON.stringify(bad)}\n\`\`\``)).toBeNull();
  });

  it("отклоняет цикл зависимостей", () => {
    const cycle = {
      ...valid,
      parts: [
        { ...valid.parts[0], dependsOn: ["part-2"] },
        { ...valid.parts[1], dependsOn: ["part-1"] },
      ],
    };
    expect(parsePlan(`\`\`\`json\n${JSON.stringify(cycle)}\n\`\`\``)).toBeNull();
  });

  it("отклоняет план без частей", () => {
    expect(
      parsePlan('```json\n{"summary":"x","parts":[]}\n```'),
    ).toBeNull();
  });
});

describe("границы владения файлами", () => {
  it("точный файл, каталог и glob", () => {
    expect(pathAllowed("src/a.ts", ["src/a.ts"])).toBe(true);
    expect(pathAllowed("src/b.ts", ["src/a.ts"])).toBe(false);
    expect(pathAllowed("docs/x/y.md", ["docs/"])).toBe(true);
    expect(pathAllowed("src/lib/parse.ts", ["src/**"])).toBe(true);
    expect(pathAllowed("src/lib/parse.ts", ["src/lib/*.ts"])).toBe(true);
    expect(pathAllowed("src/lib/deep/x.ts", ["src/lib/*.ts"])).toBe(false);
    expect(pathAllowed("anything.ts", [])).toBe(true);
  });

  it("illegalFiles возвращает только нарушителей", () => {
    expect(
      illegalFiles(["src/a.ts", "README.md"], ["src/**"]),
    ).toEqual(["README.md"]);
  });
});

describe("волны и зависимости", () => {
  it("readyParts уважает зависимости и лимит параллельности", () => {
    const parts = [
      part({ id: "a" }),
      part({ id: "b" }),
      part({ id: "c", dependsOn: ["a"] }),
    ];
    expect(readyParts(parts, 1).map((p) => p.id)).toEqual(["a"]);
    expect(readyParts(parts, 4).map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("readyParts не превышает свободные слоты", () => {
    const parts = [
      part({ id: "a", status: "writing" }),
      part({ id: "b" }),
      part({ id: "c" }),
    ];
    expect(readyParts(parts, 2).map((p) => p.id)).toEqual(["b"]);
    expect(readyParts(parts, 1)).toEqual([]);
  });

  it("deadlocked видит тупик зависимостей", () => {
    expect(
      deadlocked([part({ id: "a" }), part({ id: "b", dependsOn: ["a"] })]),
    ).toBe(false);
    expect(
      deadlocked([
        part({ id: "a", status: "integrated" }),
        part({ id: "b", dependsOn: ["a"] }),
      ]),
    ).toBe(false);
    expect(
      deadlocked([
        part({ id: "a", status: "blocked" }),
        part({ id: "b", dependsOn: ["a"] }),
      ]),
    ).toBe(true);
  });
});

describe("карточки постоянного дирижёра", () => {
  it("parseConductorReply требует точный requestId и понимает действия", () => {
    const id = "abc12345";
    expect(
      parseConductorReply(
        '```json\n{"requestId":"abc12345","action":"proceed","reason":"итог","guidance":"совет"}\n```',
        id,
      ),
    ).toEqual({ action: "continue", reason: "итог", guidance: "совет" });
    expect(
      parseConductorReply(
        '{"requestId":"other","action":"continue","reason":"x"}',
        id,
      ),
    ).toBeNull();
    expect(
      parseConductorReply(
        '{"requestId":"abc12345","action":"answer","answer":"делай так"}',
        id,
      ),
    ).toMatchObject({ action: "continue", answer: "делай так" });
    expect(parseConductorReply("без json", id)).toBeNull();
  });
});

describe("slugify", () => {
  it("транслитерирует и добавляет суффикс", () => {
    const slug = slugify("Сделай новую фичу!");
    expect(slug).toMatch(/^sdelay-novuyu-fichu-[0-9a-f]{6}$/u);
  });
});

describe("решения советников и вопросы (перенос Herdr)", () => {
  it("digestOf стабилен к порядку ключей и меняется с версией", () => {
    expect(digestOf({ a: 1, b: [{ x: 1, y: 2 }] })).toBe(
      digestOf({ b: [{ y: 2, x: 1 }], a: 1 }),
    );
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }));
  });

  it("causeKeyOf одинаков для одного дефекта и различает разные", () => {
    const first = causeKeyOf([{ file: "src/a.ts", text: "нет проверки" }]);
    const second = causeKeyOf([{ file: "src/a.ts", text: "НЕТ ПРОВЕРКИ" }]);
    const other = causeKeyOf([{ file: "src/a.ts", text: "другое" }]);
    expect(first).toBe(second);
    expect(first).not.toBe(other);
  });

  it("parseAdvice понимает действия и алиасы, отвергает мусор", () => {
    expect(
      parseAdvice('```json\n{"action":"senior","reason":"спор"}\n```'),
    ).toEqual({ action: "senior", reason: "спор" });
    expect(
      parseAdvice('{"action":"escalate","reason":"риск","question":"?"}'),
    ).toMatchObject({ action: "senior", question: "?" });
    expect(parseAdvice("без json")).toBeNull();
    expect(parseAdvice('{"action":"ignore"}')).toBeNull();
  });

  it("extractQuestion ловит BLOCKED/question и строку ВОПРОС", () => {
    expect(
      extractQuestion(
        '```json\n{"status":"BLOCKED","question":"Какое имя?"}\n```',
      ),
    ).toBe("Какое имя?");
    expect(
      extractQuestion('```json\n{"status":"BLOCKED","summary":"нет доступа"}\n```'),
    ).toBe("нет доступа");
    expect(extractQuestion("ВОПРОС: нужен ли флаг?")).toBe("нужен ли флаг?");
    expect(extractQuestion('{"status":"DONE"}')).toBeNull();
    expect(isBlockedReport('{"status":"BLOCKED"}')).toBe(true);
  });

  it("routeAdvisory: штатный переход без модели, повтор и риск — эскалация", () => {
    expect(routeAdvisory({ kind: "planning", returns: 1 }).route).toBe("program");
    expect(routeAdvisory({ kind: "planning", returns: 2 }).route).toBe("economic");
    expect(routeAdvisory({ kind: "review", returns: 3 }).route).toBe("senior");
    expect(
      routeAdvisory({ kind: "part", returns: 2, sameCause: 2 }).route,
    ).toBe("senior");
    expect(
      routeAdvisory({ kind: "planning", returns: 1, contractAmbiguity: true }).route,
    ).toBe("senior");
    expect(
      routeAdvisory({ kind: "part", returns: 3, replanned: true }).route,
    ).toBe("economic");
  });

  it("classifyFailure отличает квоту, доступ и сеть", () => {
    expect(classifyFailure("429 quota exhausted")).toBe("quota");
    expect(classifyFailure("401 unauthorized")).toBe("auth");
    expect(classifyFailure("connection timed out")).toBe("network");
    expect(classifyFailure("что-то странное")).toBe("unknown");
  });
});
