// Официальный тариф DeepSeek V4.1 Flash (deepseek-flash, версия 1214).
// Источник: https://api-docs.deepseek.com/quick_start/pricing/
// Off-peak ровно в два раза дешевле peak. Peak: 01:00–04:00 и 06:00–10:00 UTC
// по будням (Пн–Пт), кроме праздников КНР. Праздники можно добавлять в
// CN_HOLIDAYS в виде YYYY-MM-DD; если день не указан, считаем его пиковым —
// это завышает оценку, но не занижает бюджет.

export type DeepseekTier = "peak" | "off-peak";

export type DeepseekPrices = {
  cacheHit: number;
  cacheMiss: number;
  output: number;
};

export type DeepseekPriceInfo = {
  model: string;
  alias: string;
  version: string;
  tier: DeepseekTier;
  multiplier: number;
  prices: DeepseekPrices;
  unit: string;
  peakHoursUtc: string[];
  peakDaysUtc: string;
  offPeak: string;
  checkedAt: number;
};

export type DeepseekTokens = {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
};

export const DEEPSEEK_FLASH_PRICES: Record<DeepseekTier, DeepseekPrices> = {
  peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
  "off-peak": { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
};

/** Праздники КНР (YYYY-MM-DD, UTC-дата). Пусто — такие дни считаются peak. */
export const CN_HOLIDAYS: Set<string> = new Set();

function utcDateKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

export function isDeepseekPeak(
  at: Date | number = Date.now(),
  holidays: ReadonlySet<string> = CN_HOLIDAYS,
): boolean {
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) return true;
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  if (holidays.has(utcDateKey(date))) return false;
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return (minutes >= 60 && minutes < 240) || (minutes >= 360 && minutes < 600);
}

export function deepseekFlashPrice(
  at: Date | number = Date.now(),
  holidays: ReadonlySet<string> = CN_HOLIDAYS,
): DeepseekPriceInfo {
  const checkedAt = at instanceof Date ? at.getTime() : at;
  const tier: DeepseekTier = isDeepseekPeak(checkedAt, holidays) ? "peak" : "off-peak";
  const prices = { ...DEEPSEEK_FLASH_PRICES[tier] };
  return {
    model: "deepseek-flash",
    alias: "deepseek/deepseek-flash",
    version: "DeepSeek-V4.1-Flash-1214",
    tier,
    multiplier: tier === "peak" ? 1 : 0.5,
    prices,
    unit: "USD за 1M токенов",
    peakHoursUtc: ["01:00–04:00", "06:00–10:00"],
    peakDaysUtc: "Пн–Пт, кроме праздников КНР",
    offPeak: "всё остальное время, выходные и праздники КНР целиком",
    checkedAt,
  };
}

/** Стоимость запроса по официальному тарифу на момент at (USD). */
export function estimateDeepseekFlashCost(
  tokens: DeepseekTokens,
  at: Date | number = Date.now(),
  holidays: ReadonlySet<string> = CN_HOLIDAYS,
): number {
  const { prices } = deepseekFlashPrice(at, holidays);
  const uncached =
    Math.max(0, Number(tokens.input) || 0) +
    Math.max(0, Number(tokens.cacheWrite) || 0);
  const cached = Math.max(0, Number(tokens.cacheRead) || 0);
  const output = Math.max(0, Number(tokens.output) || 0);
  return (
    (uncached * prices.cacheMiss + cached * prices.cacheHit + output * prices.output) /
    1_000_000
  );
}

/**
 * Консервативная оценка одного вызова до отправки: весь вход без кеша плюс
 * резерв выхода. Для проверки бюджета перед вызовом.
 */
export function estimateDeepseekFlashCall(
  inputTokens: number,
  maxOutputTokens: number,
  at: Date | number = Date.now(),
  holidays: ReadonlySet<string> = CN_HOLIDAYS,
): number {
  return estimateDeepseekFlashCost(
    {
      input: Math.max(0, Number(inputTokens) || 0),
      output: Math.max(0, Number(maxOutputTokens) || 0),
    },
    at,
    holidays,
  );
}
