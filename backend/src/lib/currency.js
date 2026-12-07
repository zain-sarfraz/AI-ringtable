export const DEFAULT_CURRENCY = "PKR";

export const SUPPORTED_CURRENCIES = [
  { code: "PKR", name: "Pakistani Rupee", symbol: "Rs" },
  { code: "USD", name: "US Dollar", symbol: "$" },
  { code: "EUR", name: "Euro", symbol: "€" },
  { code: "GBP", name: "British Pound", symbol: "£" },
  { code: "AED", name: "UAE Dirham", symbol: "AED" },
  { code: "SAR", name: "Saudi Riyal", symbol: "SAR" },
  { code: "INR", name: "Indian Rupee", symbol: "₹" },
];

const SUPPORTED_CODES = new Set(SUPPORTED_CURRENCIES.map((c) => c.code));

export function normalizeCurrencyCode(currencyCode) {
  const cleaned = typeof currencyCode === "string" ? currencyCode.trim().toUpperCase() : "";
  return cleaned || DEFAULT_CURRENCY;
}

export function isSupportedCurrency(code) {
  if (!code || typeof code !== "string") return false;
  return SUPPORTED_CODES.has(code.trim().toUpperCase());
}

/**
 * Resolve restaurant display/checkout currency:
 * restaurant_settings.currency → restaurants.currency → parent (for branches) → PKR
 */
export async function resolveRestaurantCurrency(knex, restaurantId) {
  if (!restaurantId) return DEFAULT_CURRENCY;

  const settings = await knex("restaurant_settings")
    .where({ restaurant_id: restaurantId })
    .select("currency")
    .first()
    .catch(() => null);

  const restaurant = await knex("restaurants")
    .where({ id: restaurantId })
    .select("currency", "parent_restaurant_id")
    .first()
    .catch(() => null);

  const own = String(settings?.currency || restaurant?.currency || "")
    .trim()
    .toUpperCase();
  if (own) return own;

  if (restaurant?.parent_restaurant_id) {
    const parentSettings = await knex("restaurant_settings")
      .where({ restaurant_id: restaurant.parent_restaurant_id })
      .select("currency")
      .first()
      .catch(() => null);
    const parent = await knex("restaurants")
      .where({ id: restaurant.parent_restaurant_id })
      .select("currency")
      .first()
      .catch(() => null);
    const parentCode = String(parentSettings?.currency || parent?.currency || "")
      .trim()
      .toUpperCase();
    if (parentCode) return parentCode;
  }

  return DEFAULT_CURRENCY;
}
