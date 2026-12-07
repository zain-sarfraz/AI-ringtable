export const DEFAULT_CURRENCY = "PKR" as const;

export const SUPPORTED_CURRENCIES = [
  { code: "PKR", name: "Pakistani Rupee", symbol: "Rs", locale: "en-PK" },
  { code: "USD", name: "US Dollar", symbol: "$", locale: "en-US" },
  { code: "EUR", name: "Euro", symbol: "€", locale: "en-IE" },
  { code: "GBP", name: "British Pound", symbol: "£", locale: "en-GB" },
  { code: "AED", name: "UAE Dirham", symbol: "AED", locale: "en-AE" },
  { code: "SAR", name: "Saudi Riyal", symbol: "SAR", locale: "en-SA" },
  { code: "INR", name: "Indian Rupee", symbol: "₹", locale: "en-IN" },
] as const;

export type SupportedCurrencyCode = (typeof SUPPORTED_CURRENCIES)[number]["code"];

const CURRENCY_META_BY_CODE = new Map<string, (typeof SUPPORTED_CURRENCIES)[number]>(
  SUPPORTED_CURRENCIES.map((c) => [c.code, c]),
);

export function isSupportedCurrency(code: string | null | undefined): code is SupportedCurrencyCode {
  if (!code || typeof code !== "string") return false;
  return CURRENCY_META_BY_CODE.has(code.trim().toUpperCase());
}

export function normalizeCurrencyCode(currencyCode?: string | null): string {
  const cleaned = typeof currencyCode === "string" ? currencyCode.trim().toUpperCase() : "";
  return cleaned || DEFAULT_CURRENCY;
}

function toSafeNumber(value: number | string | null | undefined): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const parsed = parseFloat(value.replace(/,/g, "").trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function getCurrencySymbol(currencyCode?: string | null): string {
  const code = normalizeCurrencyCode(currencyCode);
  const meta = CURRENCY_META_BY_CODE.get(code);
  if (meta) return meta.symbol;

  try {
    const parts = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
    }).formatToParts(0);
    const symbolPart = parts.find((p) => p.type === "currency");
    return symbolPart?.value || code;
  } catch {
    return code;
  }
}

export function formatMoney(
  value: number | string | null | undefined,
  currencyCode?: string | null,
): string {
  const code = normalizeCurrencyCode(currencyCode);
  const raw = toSafeNumber(value);
  const normalized = Object.is(raw, -0) ? 0 : raw;
  const meta = CURRENCY_META_BY_CODE.get(code);

  try {
    if (code === "PKR") {
      const rounded = Math.round(normalized * 100) / 100;
      const isWhole = Math.abs(rounded - Math.round(rounded)) < 1e-9;
      return new Intl.NumberFormat("en-PK", {
        style: "currency",
        currency: "PKR",
        minimumFractionDigits: 0,
        maximumFractionDigits: isWhole ? 0 : 2,
      }).format(isWhole ? Math.round(rounded) : rounded);
    }

    const locale = meta?.locale || "en-US";
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(normalized);
  } catch {
    return `${code} ${normalized.toFixed(2)}`;
  }
}

export function formatCompactMoney(
  value: number | string | null | undefined,
  currencyCode?: string | null,
  decimals = 0,
): string {
  const code = normalizeCurrencyCode(currencyCode);
  const symbol = getCurrencySymbol(code);
  const num = toSafeNumber(value);
  const space = symbol.length > 1 ? " " : "";
  if (Math.abs(num) >= 1000) {
    return `${symbol}${space}${(num / 1000).toFixed(decimals)}k`;
  }
  return `${symbol}${space}${Math.round(num)}`;
}
