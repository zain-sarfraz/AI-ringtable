import { useCallback, useMemo } from "react";
import { useActiveRestaurant } from "@/hooks/useActiveRestaurant";
import {
  DEFAULT_CURRENCY,
  formatMoney,
  getCurrencySymbol,
  normalizeCurrencyCode,
} from "@/lib/currency";

export function useCurrency(overrideCurrency?: string | null) {
  const { activeRestaurant, restaurants, currency: contextCurrency } = useActiveRestaurant();

  const currency = useMemo(() => {
    const override = typeof overrideCurrency === "string" ? overrideCurrency.trim().toUpperCase() : "";
    if (override) return override;

    const own = typeof activeRestaurant?.currency === "string" ? activeRestaurant.currency.trim().toUpperCase() : "";
    if (own) return own;

    if (activeRestaurant?.parent_restaurant_id) {
      const parent = restaurants.find((r) => r.id === activeRestaurant.parent_restaurant_id);
      const parentCurr = typeof parent?.currency === "string" ? parent.currency.trim().toUpperCase() : "";
      if (parentCurr) return parentCurr;
    }

    return normalizeCurrencyCode(contextCurrency || DEFAULT_CURRENCY);
  }, [overrideCurrency, activeRestaurant, restaurants, contextCurrency]);

  const symbol = useMemo(() => getCurrencySymbol(currency), [currency]);

  const fmt = useCallback(
    (value: number | string | null | undefined) => formatMoney(value, currency),
    [currency],
  );

  return { currency, symbol, fmt };
}
