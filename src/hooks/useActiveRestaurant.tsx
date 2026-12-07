import React, { createContext, useContext, useEffect, useState, useCallback, useMemo } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { setDefaultCurrency } from "@/lib/restaurant";
import { DEFAULT_CURRENCY } from "@/lib/currency";
import { getApiBase } from "@/lib/apiBase";
import { getToken } from "@/lib/authStorage";

export interface RestaurantInfo {
  id: string;
  name: string;
  slug?: string;
  currency?: string | null;
  is_active?: boolean;
  parent_restaurant_id?: string | null;
  is_branch?: boolean;
  address?: string | null;
  service_radius_km?: number | null;
  is_accepting_orders?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  subscription_plan?: string | null;
  subscription_status?: string | null;
}

interface ActiveRestaurantContextType {
  restaurantId: string | null;
  activeRestaurant: RestaurantInfo | null;
  restaurants: RestaurantInfo[];
  currency: string;
  setRestaurantId: (id: string | null) => void;
  loading: boolean;
  isSuperAdmin: boolean;
  refreshRestaurants: () => Promise<void>;
}

const ActiveRestaurantContext = createContext<ActiveRestaurantContextType>({
  restaurantId: null,
  activeRestaurant: null,
  restaurants: [],
  currency: DEFAULT_CURRENCY,
  setRestaurantId: () => {},
  loading: true,
  isSuperAdmin: false,
  refreshRestaurants: async () => {},
});

function cleanCurr(val: unknown): string {
  return typeof val === "string" ? val.trim().toUpperCase() : "";
}

async function enrichRestaurantsWithSettings(list: RestaurantInfo[]): Promise<RestaurantInfo[]> {
  if (!list.length) return list;
  const ids = list.map((r) => r.id);
  const { data: settingsRows } = await supabase
    .from("restaurant_settings")
    .select("restaurant_id, currency")
    .in("restaurant_id", ids);

  const settingsByRid = new Map<string, string>();
  for (const row of (settingsRows as { restaurant_id?: string; currency?: string | null }[] | null) ?? []) {
    const c = cleanCurr(row.currency);
    if (row.restaurant_id && c) settingsByRid.set(row.restaurant_id, c);
  }

  const byId = new Map<string, RestaurantInfo>(list.map((r) => [r.id, r]));

  return list.map((r) => {
    const direct = settingsByRid.get(r.id) || cleanCurr(r.currency);
    if (direct) return { ...r, currency: direct };
    if (r.parent_restaurant_id) {
      const parent = byId.get(r.parent_restaurant_id);
      const parentCurr = (parent && (settingsByRid.get(parent.id) || cleanCurr(parent.currency))) || "";
      if (parentCurr) return { ...r, currency: parentCurr };
    }
    return r;
  });
}

export function ActiveRestaurantProvider({ children }: { children: React.ReactNode }) {
  const { user, role } = useAuth();
  const isSuperAdmin = role === "super_admin";

  const [restaurantId, setRestaurantIdState] = useState<string | null>(null);
  const [restaurants, setRestaurants] = useState<RestaurantInfo[]>([]);
  const [branchParentCurrency, setBranchParentCurrency] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchRestaurantsList = useCallback(async () => {
    try {
      const { data } = await supabase
        .from("restaurants")
        .select("id, name, slug, currency, is_active, parent_restaurant_id, is_branch, address, service_radius_km, is_accepting_orders, latitude, longitude, subscription_plan, subscription_status")
        .order("name", { ascending: true });
      if (data) {
        const enriched = await enrichRestaurantsWithSettings(data as RestaurantInfo[]);
        setRestaurants(enriched);
      }
    } catch (err) {
      console.error("Failed to fetch restaurants list:", err);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      setLoading(true);
      try {
        if (!user?.id) {
          if (!cancelled) {
            setRestaurantIdState(null);
            setRestaurants([]);
          }
          return;
        }

        const restaurantSelect =
          "id, name, slug, currency, is_active, parent_restaurant_id, is_branch, address, service_radius_km, is_accepting_orders, latitude, longitude, subscription_plan, subscription_status";

        // 1. Super Admin: Platform-wide control.
        if (role === "super_admin") {
          const { data: allRests } = await supabase
            .from("restaurants")
            .select(restaurantSelect)
            .order("name", { ascending: true });

          const rawList = (allRests as RestaurantInfo[]) || [];
          const restsList = await enrichRestaurantsWithSettings(rawList);
          if (!cancelled) setRestaurants(restsList);

          const storedRid = localStorage.getItem("active_restaurant_id");
          if (storedRid && storedRid !== "all" && restsList.some((r) => r.id === storedRid)) {
            if (!cancelled) setRestaurantIdState(storedRid);
          } else if (!cancelled) {
            setRestaurantIdState(null);
          }
          return;
        }

        // 2. Regular Restaurant Admin / Member — ONLY their membership restaurant(s)
        const { data: memberRows } = await supabase
          .from("restaurant_members")
          .select("restaurant_id, member_role, created_at")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false });

        const rows = (memberRows as { restaurant_id: string; member_role?: string }[] | null) ?? [];
        const memberIds = [...new Set(rows.map((m) => m.restaurant_id).filter(Boolean))];
        const ownerFirst =
          rows.find((m) => m.member_role === "owner")?.restaurant_id ||
          rows.find((m) => m.member_role === "admin")?.restaurant_id ||
          memberIds[0];

        if (memberIds.length > 0) {
          const { data: mine } = await supabase
            .from("restaurants")
            .select(restaurantSelect)
            .in("id", memberIds)
            .order("name", { ascending: true });

          const enrichedMine = await enrichRestaurantsWithSettings((mine as RestaurantInfo[]) || []);
          if (!cancelled) setRestaurants(enrichedMine);

          const storedRid = localStorage.getItem("active_restaurant_id");
          if (storedRid && memberIds.includes(storedRid)) {
            if (!cancelled) setRestaurantIdState(storedRid);
          } else {
            if (!cancelled) setRestaurantIdState(ownerFirst);
            try {
              if (ownerFirst) localStorage.setItem("active_restaurant_id", ownerFirst);
              else localStorage.removeItem("active_restaurant_id");
            } catch {
              /* ignore */
            }
          }
          return;
        }

        if (!cancelled) setRestaurants([]);

        // 3. Driver Role
        if (role === "driver") {
          const { data: driverRow } = await supabase
            .from("drivers")
            .select("id")
            .eq("user_id", user.id)
            .maybeSingle();

          const driverPk = (driverRow as { id?: string } | null)?.id;
          if (driverPk) {
            const { data: drRows } = await supabase
              .from("driver_restaurants")
              .select("restaurant_id")
              .eq("driver_id", driverPk)
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();

            const rid = (drRows as { restaurant_id?: string } | null)?.restaurant_id;
            if (rid && !cancelled) {
              setRestaurantIdState(rid);
              return;
            }
          }
        }

        if (!cancelled) setRestaurantIdState(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id, role]);

  const setRestaurantId = useCallback(
    (id: string | null) => {
      if (id && id !== "all") {
        localStorage.setItem("active_restaurant_id", id);
        setRestaurantIdState(id);
      } else {
        localStorage.setItem("active_restaurant_id", "all");
        setRestaurantIdState(null);
      }
    },
    []
  );

  const activeRestaurant = useMemo(() => {
    if (!restaurantId) return null;
    return restaurants.find((r) => r.id === restaurantId) || null;
  }, [restaurantId, restaurants]);

  // If viewing a branch whose own currency is unset and parent isn't in `restaurants` (branch-only user), fetch parent currency
  useEffect(() => {
    let cancelled = false;
    setBranchParentCurrency(null);
    if (!activeRestaurant?.is_branch || !activeRestaurant.parent_restaurant_id) return;
    if (cleanCurr(activeRestaurant.currency)) return;
    const parentInList = restaurants.find((r) => r.id === activeRestaurant.parent_restaurant_id);
    if (cleanCurr(parentInList?.currency)) return;

    (async () => {
      try {
        const token = getToken();
        const res = await fetch(`${getApiBase()}/api/branches/${encodeURIComponent(activeRestaurant.id)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok || cancelled) return;
        const json = await res.json().catch(() => ({}));
        const c = cleanCurr(json?.settings?.currency || json?.branch?.currency || json?.parent_currency);
        if (c && !cancelled) setBranchParentCurrency(c);
      } catch {
        /* ignore */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeRestaurant, restaurants]);

  const currency = useMemo(() => {
    const own = cleanCurr(activeRestaurant?.currency);
    if (own) return own;
    if (activeRestaurant?.parent_restaurant_id) {
      const parent = restaurants.find((r) => r.id === activeRestaurant.parent_restaurant_id);
      const parentCurr = cleanCurr(parent?.currency);
      if (parentCurr) return parentCurr;
      if (branchParentCurrency) return branchParentCurrency;
    }
    return DEFAULT_CURRENCY;
  }, [activeRestaurant, restaurants, branchParentCurrency]);

  useEffect(() => {
    setDefaultCurrency(currency);
  }, [currency]);

  return (
    <ActiveRestaurantContext.Provider
      value={{
        restaurantId,
        activeRestaurant,
        restaurants,
        currency,
        setRestaurantId,
        loading,
        isSuperAdmin,
        refreshRestaurants: fetchRestaurantsList,
      }}
    >
      {children}
    </ActiveRestaurantContext.Provider>
  );
}

export function useActiveRestaurant() {
  return useContext(ActiveRestaurantContext);
}

