import { branchArea, matchBranchChoice } from "./branchLocation.js";
import { normalizeE164 } from "./voiceWebhookUtils.js";
import {
  geocodeAddress,
  haversineDistanceKm,
  isValidLatLng,
  clampDeliveryRadiusKm,
} from "./geocoding.js";
import { nextOrderNumber } from "./orderNumbers.js";
import { notifyNewOrderLater } from "./orderAlerts.js";
import {
  createReservation,
  findAvailableTable,
  parseReservationDate,
  parseReservationTime,
} from "./tableReservationService.js";
import { cleanUrduText } from "./devanagariTransliterator.js";

/**
 * Voice / phone orders are cash-only. Map COD aliases to cash; never store card or other methods.
 * @returns {"cash"}
 */
export function normalizeVoicePaymentMethod(value) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!raw || raw === "cash" || raw === "cod" || raw === "cash_on_delivery" || raw === "cash_only") {
    return "cash";
  }
  // Unsupported (card, online, etc.) → store the backend cash value only.
  return "cash";
}

/** Menu lines and spoken item names that are a table booking, not food. */
export function isTableReservationLine(name) {
  return /table\s*reserv|reserv\w*\s+(a\s+)?table|book\w*\s+(a\s+)?table/i.test(String(name || ""));
}

function reservationDetailsFromText(text) {
  const raw = String(text || "");
  const guests = raw.match(/(\d+)\s*guests?/i);
  const dateMatch = raw.match(/(\d{4}-\d{2}-\d{2})/);
  const timeMatch = raw.match(/\bat\s+([0-2]?\d[:.][0-5]\d(?:\s*[ap]\.?m\.?)?)/i);
  const clock = timeMatch ? timeMatch[1] : raw.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/)?.[0];
  return {
    partySize: guests ? Math.max(1, parseInt(guests[1], 10) || 1) : 2,
    reservationDate: parseReservationDate(dateMatch ? dateMatch[1] : "today"),
    startTime: parseReservationTime(clock || ""),
  };
}

/**
 * Turn a "Table Reservation for N guests on DATE at TIME" line into a real reservation.
 * Does not create a priced order.
 */
async function bookReservationInsteadOfOrder(knex, {
  restaurantId,
  customer_name,
  customer_phone,
  customer_email,
  call_id,
  source,
  lines,
}) {
  const combined = lines.map((l) => l.name).join(" ");
  const details = reservationDetailsFromText(combined);
  if (!details.startTime) {
    return { reservation: null, reservationError: "missing_time" };
  }

  if (call_id) {
    const existing = await knex("table_reservations").where({ call_id }).orderBy("created_at", "desc").first();
    if (existing) {
      const table = existing.table_id
        ? await knex("restaurant_tables").where({ id: existing.table_id }).select("table_number").first()
        : null;
      return {
        reservation: { ...existing, table_number: table?.table_number || null },
        reservationError: null,
      };
    }
  }

  const phone = normalizeE164(customer_phone) || (customer_phone ? String(customer_phone) : null);
  if (phone) {
    const since = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const recent = await knex("table_reservations")
      .where({
        restaurant_id: restaurantId,
        reservation_date: details.reservationDate,
        customer_phone: phone,
      })
      .whereIn("status", ["pending", "confirmed", "seated"])
      .andWhere("created_at", ">=", since)
      .orderBy("created_at", "desc")
      .first();
    if (recent) {
      const table = recent.table_id
        ? await knex("restaurant_tables").where({ id: recent.table_id }).select("table_number").first()
        : null;
      return {
        reservation: { ...recent, table_number: table?.table_number || null },
        reservationError: null,
      };
    }
  }

  const availableTable = await findAvailableTable(knex, {
    restaurantId,
    partySize: details.partySize,
    reservationDate: details.reservationDate,
    startTime: details.startTime,
    slotDurationHours: 1,
  });
  if (!availableTable) {
    return { reservation: null, reservationError: "unavailable" };
  }

  const row = await createReservation(knex, {
    restaurantId,
    tableId: availableTable.id,
    customerName: customer_name,
    customerPhone: phone,
    customerEmail: customer_email || null,
    partySize: details.partySize,
    reservationDate: details.reservationDate,
    startTime: details.startTime,
    slotDurationHours: 1,
    status: "confirmed",
    notes: combined,
    source: source || "phone",
    callId: call_id || null,
    aiExtractedData: { from: "place_order_reservation_line", text: combined },
  });

  return {
    reservation: { ...row, table_number: availableTable.table_number },
    reservationError: null,
  };
}

export const DELIVERY_UNAVAILABLE_MESSAGE =
  "Delivery is not available at your location.";

function isDeliveryEligibleLocation(loc) {
  if (!loc) return false;
  if (loc.is_active === false) return false;
  if (loc.is_accepting_orders === false) return false;
  if (loc.allows_delivery === false) return false;
  // TODO: also respect restaurant_hours / restaurant_settings.is_open when enforcing
  // "currently open" for delivery assignment (day-of-week slots already exist).
  if (loc.latitude == null || loc.longitude == null || loc.latitude === "" || loc.longitude === "") {
    console.warn(
      `[delivery] excluding branch ${loc.id || "?"} (${loc.name || "unnamed"}): missing latitude/longitude`,
    );
    return false;
  }
  const lat = Number(loc.latitude);
  const lng = Number(loc.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    console.warn(
      `[delivery] excluding branch ${loc.id || "?"} (${loc.name || "unnamed"}): invalid latitude/longitude`,
    );
    return false;
  }
  return true;
}

/**
 * Resolve HQ root for a restaurant or branch id.
 * @param {import("knex").Knex} knex
 * @param {string} restaurantId
 */
export async function resolveDeliveryFamilyRootId(knex, restaurantId) {
  if (!restaurantId) return null;
  const row = await knex("restaurants").where({ id: restaurantId }).first();
  if (!row) return null;
  return row.parent_restaurant_id || row.id;
}

/**
 * Load active delivery-capable locations in the restaurant family (HQ + branches).
 * @param {import("knex").Knex} knex
 * @param {string} familyRootId
 */
export async function listDeliveryCandidates(knex, familyRootId) {
  if (!familyRootId) return [];
  const parent = await knex("restaurants").where({ id: familyRootId }).first();
  const branches = await knex("restaurants")
    .where({ parent_restaurant_id: familyRootId })
    .whereNotNull("latitude")
    .whereNotNull("longitude");

  const candidates = [];
  if (isDeliveryEligibleLocation(parent)) candidates.push(parent);
  for (const b of branches) {
    if (isDeliveryEligibleLocation(b)) candidates.push(b);
  }
  return candidates;
}

/**
 * Distance + in-radius check for one location.
 * Boundary inclusive: distance == radius is eligible.
 * @returns {{ distance: number; inRadius: boolean; radius: number } | null}
 */
export function measureDeliveryCoverage(loc, deliveryLat, deliveryLng) {
  if (!isDeliveryEligibleLocation(loc)) return null;
  const distance = haversineDistanceKm(
    deliveryLat,
    deliveryLng,
    Number(loc.latitude),
    Number(loc.longitude),
  );
  if (!Number.isFinite(distance)) return null;
  const radius = clampDeliveryRadiusKm(loc.service_radius_km, 5);
  return { distance, inRadius: distance <= radius, radius };
}

/**
 * Pick nearest in-range location from a candidate list.
 * Simple JS loop is fine for ≤ ~50 branches; swap for a geo index query if that grows.
 * Equal distance: prefer lower current_load when provided, else first match (deterministic).
 * @param {any[]} candidates
 * @param {number} deliveryLat
 * @param {number} deliveryLng
 * @returns {{ branch: any; distance: number } | null}
 */
export function pickNearestInRadius(candidates, deliveryLat, deliveryLng) {
  let nearest = null;
  let minDistance = Infinity;
  let minLoad = Infinity;
  for (const loc of candidates || []) {
    const measured = measureDeliveryCoverage(loc, deliveryLat, deliveryLng);
    if (!measured?.inRadius) continue;
    const load = Number.isFinite(Number(loc.current_load)) ? Number(loc.current_load) : Infinity;
    const closer = measured.distance < minDistance;
    const sameDistanceLowerLoad =
      measured.distance === minDistance && load < minLoad;
    if (closer || sameDistanceLowerLoad) {
      minDistance = measured.distance;
      minLoad = load;
      nearest = loc;
    }
  }
  return nearest ? { branch: nearest, distance: minDistance } : null;
}

/**
 * Attach active-order load counts for equal-distance tie-breaks.
 * @param {import("knex").Knex} knex
 * @param {any[]} candidates
 */
async function attachCurrentLoads(knex, candidates) {
  if (!candidates?.length) return candidates;
  const ids = candidates.map((c) => c.id).filter(Boolean);
  if (!ids.length) return candidates;
  try {
    const rows = await knex("orders")
      .whereIn("restaurant_id", ids)
      .whereNotIn("status", ["delivered", "completed", "cancelled"])
      .groupBy("restaurant_id")
      .select("restaurant_id", knex.raw("count(*)::int as current_load"));
    const map = new Map(rows.map((r) => [r.restaurant_id, Number(r.current_load || 0)]));
    for (const c of candidates) {
      c.current_load = map.has(c.id) ? map.get(c.id) : 0;
    }
  } catch (e) {
    console.warn("[delivery] failed to load branch order counts for tie-break:", e.message);
  }
  return candidates;
}

/**
 * Find the nearest active branch/location within service radius.
 * @param {import("knex").Knex} knex
 * @param {string} parentRestaurantId
 * @param {number} deliveryLat
 * @param {number} deliveryLng
 * @returns {Promise<{ branch: any; distance: number } | null>}
 */
export async function findNearestBranch(knex, parentRestaurantId, deliveryLat, deliveryLng) {
  if (!parentRestaurantId || !Number.isFinite(deliveryLat) || !Number.isFinite(deliveryLng)) {
    return null;
  }
  if (!isValidLatLng(deliveryLat, deliveryLng)) {
    return null;
  }
  const rootId = await resolveDeliveryFamilyRootId(knex, parentRestaurantId);
  const candidates = await attachCurrentLoads(knex, await listDeliveryCandidates(knex, rootId));
  return pickNearestInRadius(candidates, deliveryLat, deliveryLng);
}

/**
 * Public delivery-assignment helper: nearest eligible branch covering the customer.
 * @param {import("knex").Knex} knex
 * @param {number} customerLat
 * @param {number} customerLng
 * @param {{ restaurantId: string }} opts  multi-tenant family root / restaurant id
 * @returns {Promise<
 *   | { ok: true; branch: any; distance: number }
 *   | { ok: false; error: string; code: string; status?: number }
 * >}
 */
export async function findDeliveryBranch(knex, customerLat, customerLng, opts = {}) {
  const lat = Number(customerLat);
  const lng = Number(customerLng);
  if (!isValidLatLng(lat, lng)) {
    return {
      ok: false,
      error: "Invalid coordinates. Latitude must be -90..90 and longitude -180..180.",
      code: "invalid_coords",
      status: 400,
    };
  }
  const restaurantId = opts.restaurantId;
  if (!restaurantId) {
    return {
      ok: false,
      error: "restaurant_id is required",
      code: "missing_restaurant",
      status: 400,
    };
  }
  const nearest = await findNearestBranch(knex, restaurantId, lat, lng);
  if (!nearest) {
    return {
      ok: false,
      error: DELIVERY_UNAVAILABLE_MESSAGE,
      code: "out_of_range",
      status: 422,
    };
  }
  return {
    ok: true,
    branch: nearest.branch,
    distance: Number(nearest.distance.toFixed(2)),
  };
}

/**
 * Resolve final delivery branch for an order (one-shot, no reassignment loops).
 * 1) If preferred branch covers the customer → keep it
 * 2) Else assign nearest eligible family location in radius
 * 3) Else return unavailable
 *
 * @param {import("knex").Knex} knex
 * @param {{
 *   restaurantId: string,
 *   preferredBranchId?: string | null,
 *   deliveryLat: number,
 *   deliveryLng: number,
 * }} args
 */
export async function resolveDeliveryAssignment(knex, {
  restaurantId,
  preferredBranchId = null,
  deliveryLat,
  deliveryLng,
}) {
  if (!restaurantId || !Number.isFinite(deliveryLat) || !Number.isFinite(deliveryLng)) {
    return {
      ok: false,
      error: DELIVERY_UNAVAILABLE_MESSAGE,
      code: "missing_coords",
    };
  }

  const rootId = await resolveDeliveryFamilyRootId(knex, restaurantId);
  if (!rootId) {
    return { ok: false, error: DELIVERY_UNAVAILABLE_MESSAGE, code: "restaurant_not_found" };
  }

  const candidates = await attachCurrentLoads(knex, await listDeliveryCandidates(knex, rootId));
  if (!candidates.length) {
    return { ok: false, error: DELIVERY_UNAVAILABLE_MESSAGE, code: "no_eligible_branches" };
  }

  if (!isValidLatLng(deliveryLat, deliveryLng)) {
    return {
      ok: false,
      error: "Invalid coordinates. Latitude must be -90..90 and longitude -180..180.",
      code: "invalid_coords",
    };
  }

  const preferredId = preferredBranchId || null;
  if (preferredId) {
    const preferred = candidates.find((c) => c.id === preferredId) || null;
    const measured = preferred
      ? measureDeliveryCoverage(preferred, deliveryLat, deliveryLng)
      : null;
    if (preferred && measured?.inRadius) {
      return {
        ok: true,
        restaurantId: preferred.id,
        distanceKm: Number(measured.distance.toFixed(2)),
        autoAssigned: false,
        reassigned: false,
        fromRestaurantId: null,
        branchName: preferred.name,
      };
    }
  }

  const nearest = pickNearestInRadius(candidates, deliveryLat, deliveryLng);
  if (!nearest) {
    return { ok: false, error: DELIVERY_UNAVAILABLE_MESSAGE, code: "out_of_range" };
  }

  const reassigned = Boolean(preferredId && preferredId !== nearest.branch.id);
  return {
    ok: true,
    restaurantId: nearest.branch.id,
    distanceKm: Number(nearest.distance.toFixed(2)),
    autoAssigned: true,
    reassigned,
    fromRestaurantId: reassigned ? preferredId : null,
    branchName: nearest.branch.name,
  };
}

/**
 * Normalize common speech-to-text phonetic mistakes in item names.
 * In Hindi/Urdu, "Beef" sounds like "20", "बीस", "bees".
 */
export function normalizeSpokenItemName(rawName) {
  let s = String(rawName || "").trim();
  s = s.replace(/\b(the\s+)?og\s*(20|twenty|बीस|bees)\b/gi, "The OG Beef");
  s = s.replace(/\boklahoma\s*(20|twenty|बीस|bees)\b/gi, "Oklahoma Beef");
  s = s.replace(/\b(20|twenty|बीस|bees)\s+burger\b/gi, "Beef Burger");
  return s;
}

/**
 * Parse free-text item lists from AI extractors into { name, quantity, notes? }[].
 * Examples: "2 Burgers, 1 Coke" | "Burger x2 and Fries"
 * @param {unknown} raw
 * @returns {{ name: string; quantity: number; notes?: string | null }[]}
 */
export function parseOrderItemsText(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((it) => {
        if (!it) return null;
        if (typeof it === "string") return parseOrderItemsText(it)[0] || null;
        let name = String(it.name || it.item_name || it.item || "").trim();
        if (!name) return null;
        let quantity = Math.max(1, Number(it.quantity ?? it.qty ?? 1) || 1);

        // Safeguard: if quantity is 20 and item is a beef burger, "20" was the word "Beef" from "OG 20"
        if (quantity === 20 && (/\b(og|beef|oklahoma|burger)\b/i.test(name) || /\b(20|बीस)\b/.test(name))) {
          quantity = 1;
        }
        name = normalizeSpokenItemName(name);

        return {
          name,
          quantity,
          notes: it.notes != null ? String(it.notes) : null,
        };
      })
      .filter(Boolean);
  }

  if (raw == null) return [];
  let itemStr = String(raw).trim();
  if (!itemStr) return [];

  // STT Hindi/Urdu phonetic confusion: caller said "Beef burger" or "OG Beef", transcribed as "20 burger" or "20 The OG Beef"
  if (/^20\s+(the\s+)?og\b/i.test(itemStr) || /^20\s+burger\b/i.test(itemStr) || /^20\s+oklahoma\b/i.test(itemStr) || /^(बीस|20)\s+बर्गर/i.test(itemStr)) {
    itemStr = itemStr.replace(/^20\s+/i, "1 ");
    itemStr = itemStr.replace(/^(बीस|20)\s+/i, "1 ");
  }
  itemStr = normalizeSpokenItemName(itemStr);

  // Prefer explicit separators over "and"
  const parts = itemStr
    .split(/,|;|\band\b/i)
    .map((p) => p.trim())
    .filter(Boolean);

  return parts
    .map((part) => {
      const match =
        part.match(/^(\d+)\s*[xX×]?\s+(.+)$/) ||
        part.match(/^(.+?)\s+[xX×]\s*(\d+)$/) ||
        part.match(/^(.+?)\s*\((\d+)\)$/);
      if (match) {
        const a = match[1];
        const b = match[2];
        const qtyA = parseInt(a, 10);
        if (!Number.isNaN(qtyA) && String(qtyA) === a.trim()) {
          let name = b.trim();
          let qty = Math.max(1, qtyA);
          if (qty === 20 && (/\b(og|beef|oklahoma|burger)\b/i.test(name) || /\b(20|बीस)\b/.test(name))) {
            qty = 1;
          }
          return { name: normalizeSpokenItemName(name), quantity: qty, notes: null };
        }
        const qtyB = parseInt(b, 10);
        let name = a.trim();
        let qty = Math.max(1, qtyB || 1);
        if (qty === 20 && (/\b(og|beef|oklahoma|burger)\b/i.test(name) || /\b(20|बीस)\b/.test(name))) {
          qty = 1;
        }
        return { name: normalizeSpokenItemName(name), quantity: qty, notes: null };
      }
      return { name: normalizeSpokenItemName(part), quantity: 1, notes: null };
    })
    .filter((it) => it.name);
}

/**
 * Match items to menu and compute line totals, factoring in flavors, sizes, and add-ons.
 */
export function matchMenuLines(menu, items, variants = [], addons = [], itemAddons = [], deals = []) {
  const lines = [];
  const unmatched = [];
  const outOfStock = [];

  const variantByItem = new Map();
  for (const v of variants || []) {
    if (v.is_active === false) continue;
    if (!variantByItem.has(v.menu_item_id)) variantByItem.set(v.menu_item_id, []);
    variantByItem.get(v.menu_item_id).push(v);
  }

  const addonById = new Map((addons || []).map((a) => [a.id, a]));
  const addonsByItem = new Map();
  for (const link of itemAddons || []) {
    if (!addonsByItem.has(link.menu_item_id)) addonsByItem.set(link.menu_item_id, []);
    const ad = addonById.get(link.menu_addon_id);
    if (ad && ad.is_active !== false) addonsByItem.get(link.menu_item_id).push(ad);
  }

  for (const it of items) {
    const qty = Math.max(1, Number(it.quantity ?? 1) || 1);
    const rawName = String(it.name || "").trim();
    const needle = rawName.toLowerCase();
    const notesStr = String(it.notes || "").toLowerCase();
    const combined = `${needle} ${notesStr}`.trim();

    // 1. Direct or substring match in menu_items
    let m = menu.find((x) => x.name.toLowerCase() === needle);
    if (!m) {
      m = menu.find(
        (x) => x.name.toLowerCase().includes(needle) || needle.includes(x.name.toLowerCase()),
      );
    }
    if (!m) {
      const normalized = normalizeSpokenItemName(needle).toLowerCase();
      if (normalized !== needle) {
        m = menu.find((x) => x.name.toLowerCase() === normalized || x.name.toLowerCase().includes(normalized));
      }
    }

    // 2. If not matched in menu_items, check if needle matches a flavor or variant (e.g. "Chicken Fajita", "Malai Boti")
    if (!m) {
      for (const v of variants || []) {
        if (v.is_active === false) continue;
        const vName = (v.name || "").toLowerCase().trim();
        if (vName && vName.length >= 3 && (needle.includes(vName) || vName.includes(needle))) {
          m = menu.find((x) => x.id === v.menu_item_id);
          if (m) break;
        }
      }
    }

    // 3. If matched with a menu_item:
    if (m) {
      const isUnavailable =
        m.is_available === false ||
        (m.track_inventory && Number(m.stock_quantity || 0) <= 0);

      if (isUnavailable) {
        outOfStock.push(m.name);
      }

      let price = Number(m.price || 0);
      const itemVars = variantByItem.get(m.id) || [];
      const itemAds = addonsByItem.get(m.id) || [];

      // Check for size match in needle or notes
      const sizes = itemVars.filter((v) => v.variant_type === "size");
      let matchedSize = null;
      for (const s of sizes) {
        const sName = (s.name || "").toLowerCase().trim();
        const sMeas = (s.measurement || "").toLowerCase().replace(/["\s]/g, "");
        if (
          (sName && (combined.includes(sName) || sName.includes(needle))) ||
          (sMeas && combined.replace(/["\s]/g, "").includes(sMeas))
        ) {
          matchedSize = s;
          price = Number(s.price || 0);
          break;
        }
      }

      // If item has sizes but no specific size was matched and base price is 0, pick the first size price
      if (sizes.length > 0 && !matchedSize && price <= 0) {
        price = Number(sizes[0].price || 0);
      }

      // Check for add-ons in needle or notes
      for (const ad of itemAds) {
        const adName = (ad.name || "").toLowerCase().trim();
        if (adName && adName.length >= 3 && combined.includes(adName)) {
          if (needle !== adName) {
            price += Number(ad.price || 0);
          }
        }
      }

      // Determine size and flavor for clean item details (badges in UI)
      let sizeText = matchedSize ? matchedSize.name : null;
      if (!sizeText) {
        const sm = combined.match(/\b(small|medium|large|regular|xl|extra\s+large|\d+[\s-]*(inch|cm|slice|slices|pcs))\b/i);
        if (sm) {
          sizeText = sm[1].charAt(0).toUpperCase() + sm[1].slice(1).toLowerCase();
        }
      }

      // Check for flavors / non-size variants
      const flavors = itemVars.filter((v) => v.variant_type !== "size");
      let flavorText = null;
      for (const f of flavors) {
        const fName = (f.name || "").toLowerCase().trim();
        if (fName && fName.length >= 2 && combined.includes(fName)) {
          flavorText = f.name;
          break;
        }
      }

      // If no DB variant matched, check leftover words in rawName (e.g. "Classic Pizza Small Cheese Lovers" -> "Cheese Lovers")
      if (!flavorText && rawName) {
        let leftover = rawName;
        // Strip base item name
        leftover = leftover.replace(new RegExp(m.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "");
        // Strip size
        if (sizeText) {
          leftover = leftover.replace(new RegExp(`\\b${sizeText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"), "");
        }
        // Strip punctuation
        leftover = leftover.replace(/[\(\)\[\]\-_,;+]/g, " ").replace(/\s+/g, " ").trim();
        if (leftover && leftover.length >= 2 && !/^(pizza|burger|deal|drink|fries|cold\s*drink)$/i.test(leftover)) {
          flavorText = leftover
            .split(/\s+/)
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
            .join(" ");
        }
      }

      const noteDetails = [];
      if (sizeText) noteDetails.push(`Size: ${sizeText}`);
      if (flavorText) noteDetails.push(`Flavor: ${flavorText}`);

      let extraNotes = String(it.notes || "").trim();
      if (extraNotes && !/^(none|null|undefined)$/i.test(extraNotes)) {
        if (sizeText) extraNotes = extraNotes.replace(new RegExp(`\\b${sizeText}\\b`, "gi"), "").trim();
        if (flavorText) extraNotes = extraNotes.replace(new RegExp(`\\b${flavorText}\\b`, "gi"), "").trim();
        extraNotes = extraNotes.replace(/^[,;\s]+|[,;\s]+$/g, "").trim();
        if (extraNotes) noteDetails.push(extraNotes);
      }

      lines.push({
        menu_item_id: m.id,
        item_name: m.name,
        quantity: qty,
        unit_price: Number(price.toFixed(2)),
        line_total: Number((price * qty).toFixed(2)),
        notes: noteDetails.length > 0 ? noteDetails.join(", ") : null,
        matched: true,
        is_available: !isUnavailable,
      });
      continue;
    }

    // 4. Check if this is a standalone add-on (e.g. "Extra Cheese", "Creamy Garlic Dip")
    const matchedAddon = (addons || []).find((a) => {
      if (a.is_active === false) return false;
      const aName = (a.name || "").toLowerCase().trim();
      return aName && (aName === needle || needle.includes(aName) || aName.includes(needle));
    });

    if (matchedAddon) {
      const addonPrice = Number(matchedAddon.price || 0);
      lines.push({
        menu_item_id: null,
        item_name: rawName || matchedAddon.name,
        quantity: qty,
        unit_price: Number(addonPrice.toFixed(2)),
        line_total: Number((addonPrice * qty).toFixed(2)),
        notes: it.notes ?? null,
        matched: true,
        is_available: true,
      });
      continue;
    }

    // 5. Check if this is an active Deal (e.g. "Zinger Crave Deal", "Family Pizza Feast")
    const matchedDeal = (deals || []).find((d) => {
      if (d.is_active === false) return false;
      const dName = (d.name || "").toLowerCase().trim();
      return dName && (dName === needle || needle.includes(dName) || dName.includes(needle));
    });

    if (matchedDeal) {
      const dealPrice = Number(matchedDeal.price || 0);
      lines.push({
        menu_item_id: null,
        deal_id: matchedDeal.id,
        item_name: rawName || matchedDeal.name,
        quantity: qty,
        unit_price: Number(dealPrice.toFixed(2)),
        line_total: Number((dealPrice * qty).toFixed(2)),
        notes: it.notes ?? null,
        matched: true,
        is_available: true,
      });
      continue;
    }

    // 6. Unmatched item
    const fallbackUnitPrice = Number(it.unit_price || it.price || 0);
    unmatched.push(rawName);
    lines.push({
      menu_item_id: null,
      item_name: rawName,
      quantity: qty,
      unit_price: fallbackUnitPrice,
      line_total: Number((fallbackUnitPrice * qty).toFixed(2)),
      notes: it.notes ?? null,
      matched: false,
      is_available: true,
    });
  }
  return { lines, unmatched, outOfStock };
}

/**
 * Validate and compute coupon discount for a restaurant.
 * @returns {Promise<{ code: string | null; amount: number; discount_id?: string; error?: string }>}
 */
export async function applyCoupon(knex, { restaurantId, code, subtotal }) {
  const raw = String(code || "").trim();
  if (!raw) return { code: null, amount: 0 };

  const discount = await knex("discounts")
    .where({ restaurant_id: restaurantId })
    .andWhere((qb) => {
      qb.whereRaw("lower(code) = ?", [raw.toLowerCase()]);
    })
    .first();

  if (!discount || discount.is_active === false) {
    return { code: raw, amount: 0, error: "coupon_not_found_or_inactive" };
  }
  const expiresAt = discount.valid_to || discount.ends_at || discount.expires_at;
  if (expiresAt && new Date(expiresAt) < new Date()) {
    return { code: raw, amount: 0, error: "coupon_expired" };
  }
  const startsAt = discount.valid_from || discount.starts_at;
  if (startsAt && new Date(startsAt) > new Date()) {
    return { code: raw, amount: 0, error: "coupon_not_started" };
  }
  if (discount.max_uses != null && Number(discount.used_count || 0) >= Number(discount.max_uses)) {
    return { code: raw, amount: 0, error: "coupon_max_uses" };
  }
  const minOrder = Number(discount.min_order_amount || 0);
  if (subtotal < minOrder) {
    return { code: raw, amount: 0, error: "below_min_order" };
  }

  const type = String(discount.discount_type || "percentage").toLowerCase();
  const value = Number(discount.value ?? discount.discount_value ?? 0);
  let amount = 0;
  if (type === "fixed") amount = value;
  else amount = (subtotal * value) / 100;

  amount = Math.max(0, Math.min(subtotal, Number(amount.toFixed(2))));
  return { code: discount.code, amount, discount_id: discount.id };
}

function pickNamedBranch(branches, branchName) {
  return matchBranchChoice(branches, branchName);
}

/**
 * Pure voice branch decision (testable). No DB.
 * @returns {{
 *   ok: true,
 *   chosenBranch: object | null,
 *   skipAsk: boolean,
 * } | {
 *   ok: false,
 *   availableAreas: string[],
 *   requestedBranch: string | null,
 *   shouldAskCaller: boolean,
 * }}
 */
export function resolveVoiceBranchSelection({
  branches = [],
  fulfillment_type = "delivery",
  branch_name = null,
  area = null,
  branch = null,
  branch_area = null,
  delivery_notes = null,
} = {}) {
  const isPickup = String(fulfillment_type || "delivery").toLowerCase() === "pickup";
  let rawBranch = String(branch_name || "").trim();
  if (/^branch\s*\d+$/i.test(rawBranch) || /^(main\s*)?branch$/i.test(rawBranch)) {
    rawBranch = "";
  }
  const branchRequested =
    !!rawBranch &&
    !["none", "null", "n/a", "na", "any", "no", "no preference"].includes(rawBranch.toLowerCase());

  const list = (branches || []).filter((b) => b && b.is_active !== false && b.is_accepting_orders !== false);

  // No configured accepting branches → never ask area; order stays on parent restaurant.
  if (!list.length) {
    return { ok: true, chosenBranch: null, skipAsk: true };
  }

  // Single-location restaurant (exactly 1 branch) → always default to the only branch without asking.
  if (list.length === 1) {
    return { ok: true, chosenBranch: list[0], skipAsk: true };
  }

  const spokenCandidates = [rawBranch, area, branch, branch_area, delivery_notes]
    .map((v) => String(v || "").trim())
    .filter(
      (v) =>
        v &&
        !/^branch\s*\d+$/i.test(v) &&
        !/^(main\s*)?branch$/i.test(v) &&
        !/^(none|null)$/i.test(v),
    );

  let chosenBranch = null;
  for (const spoken of spokenCandidates) {
    chosenBranch = pickNamedBranch(list, spoken);
    if (chosenBranch) break;
  }

  if (!chosenBranch && list.length === 1 && (isPickup || !branchRequested)) {
    chosenBranch = list[0];
  }

  if (chosenBranch) {
    return { ok: true, chosenBranch, skipAsk: false };
  }

  if (isPickup || branchRequested) {
    const areas = [...new Set(list.map((b) => branchArea(b)).filter(Boolean))];
    return {
      ok: false,
      availableAreas: areas,
      requestedBranch: rawBranch || spokenCandidates[0] || null,
      // Empty area labels → do not invent towns; caller must not be asked.
      shouldAskCaller: areas.length > 0,
    };
  }

  // Delivery with multiple branches and no spoken match → geo / parent fallback (caller not asked).
  return { ok: true, chosenBranch: null, skipAsk: true };
}

/**
 * Create a phone/AI order with menu matching + optional coupon.
 * @param {import("knex").Knex} knex
 * @param {object} input
 */
export async function createPhoneOrder(knex, input) {
  const {
    restaurantId,
    customer_name,
    customer_phone,
    customer_email,
    delivery_address,
    delivery_notes,
    items,
    coupon_code,
    payment_method,
    fulfillment_type,
    call_id,
    source = "phone",
    ai_extracted_data,
    delivery_latitude,
    delivery_longitude,
    branch_name,
  } = input;

  if (!restaurantId) throw new Error("restaurantId is required");
  if (!customer_name) throw new Error("customer_name is required");

  const parsedItems = parseOrderItemsText(items);
  if (!parsedItems.length) throw new Error("No order items to place");

  const reservationLines = parsedItems.filter((it) => isTableReservationLine(it.name));
  const foodItems = parsedItems.filter((it) => !isTableReservationLine(it.name));
  let bookedReservation = null;
  let reservationError = null;
  if (reservationLines.length) {
    const booked = await bookReservationInsteadOfOrder(knex, {
      restaurantId,
      customer_name,
      customer_phone,
      customer_email,
      call_id,
      source,
      lines: reservationLines,
    });
    bookedReservation = booked.reservation;
    reservationError = booked.reservationError;
  }

  const emptyTotals = { subtotal: 0, tax: 0, deliveryFee: 0, discount: 0, total: 0 };
  if (!foodItems.length) {
    return {
      order: null,
      reservation: bookedReservation,
      reservationError,
      unmatched: [],
      coupon: { code: null, amount: 0 },
      targetRestaurantId: restaurantId,
      assignmentStatus: "assigned",
      totals: emptyTotals,
    };
  }

  const isPickup = String(fulfillment_type || "delivery").toLowerCase() === "pickup";

  // Geocode address if needed
  let lat = Number.isFinite(Number(delivery_latitude)) ? Number(delivery_latitude) : null;
  let lng = Number.isFinite(Number(delivery_longitude)) ? Number(delivery_longitude) : null;
  if (!isPickup && (lat == null || lng == null) && delivery_address) {
    const geo = await geocodeAddress(delivery_address);
    if (geo) {
      lat = geo.latitude;
      lng = geo.longitude;
    }
  }

  // Branch tree: ONLY this restaurant's own children.
  // Never walk up parent_restaurant_id — a wrongly tagged standalone (e.g. Pizza Go with
  // is_branch + another brand's parent) used to inherit Johar Town / Iqbal Town and force
  // area questions on pickup. Real multi-branch HQs list children under their own id.
  const restaurantRow = await knex("restaurants")
    .where({ id: restaurantId })
    .select("id", "name", "parent_restaurant_id", "is_branch")
    .first();
  const parentRestaurantId = restaurantId;
  // Same filter as voice ## Branch ordering: only active + accepting children.
  // Non-accepting leftovers must NOT force Johar/Iqbal (or any area) questions.
  const branches = await knex("restaurants")
    .where({
      parent_restaurant_id: restaurantId,
      is_branch: true,
      is_active: true,
      is_accepting_orders: true,
    })
    .select(
      "id",
      "name",
      "address",
      "city",
      "area",
      "latitude",
      "longitude",
      "service_radius_km",
      "is_accepting_orders",
    );

  let targetRestaurantId = restaurantId;
  let autoAssigned = false;
  let assignedBranchDistanceKm = null;
  let branchAssignedAt = null;
  let assignmentStatus = "assigned";
  let assignedBranchName = null;

  const branchDecision = resolveVoiceBranchSelection({
    branches,
    fulfillment_type,
    branch_name,
    area: input.area,
    branch: input.branch,
    branch_area: input.branch_area,
    delivery_notes,
  });

  console.log(
    `🏪 Branch resolve: restaurant=${restaurantId} ` +
      `decision=${branchDecision.ok ? "ok" : "ask"} ` +
      `matched=${branchDecision.chosenBranch?.name || "NONE"} ` +
      `ownChildren=${branches.map((b) => b.name).join(" | ") || "(none)"}` +
      (restaurantRow?.is_branch && restaurantRow?.parent_restaurant_id
        ? ` (row is_branch under ${restaurantRow.parent_restaurant_id} — ignored for tree)`
        : ""),
  );

  if (!branchDecision.ok) {
    const err = new Error(
      `Could not match branch "${branchDecision.requestedBranch || "(missing)"}".` +
        (branchDecision.shouldAskCaller
          ? ` Ask the caller which area: ${branchDecision.availableAreas.join(" or ")}.`
          : " No area list — use branch_name none."),
    );
    err.isBranchError = true;
    err.availableAreas = branchDecision.availableAreas || [];
    err.requestedBranch = branchDecision.requestedBranch || null;
    err.shouldAskCaller = Boolean(branchDecision.shouldAskCaller);
    throw err;
  }

  const chosenBranch = branchDecision.chosenBranch;
  let transferredFromRestaurantId = null;
  let isTransferred = false;

  if (!isPickup && lat != null && lng != null) {
    // Delivery with coordinates: validate preferred branch radius, else nearest eligible (one-shot)
    const assignment = await resolveDeliveryAssignment(knex, {
      restaurantId: parentRestaurantId,
      preferredBranchId: chosenBranch?.id || (restaurantRow?.is_branch ? restaurantId : null),
      deliveryLat: lat,
      deliveryLng: lng,
    });
    if (!assignment.ok) {
      const err = new Error(assignment.error || DELIVERY_UNAVAILABLE_MESSAGE);
      err.isDeliveryError = true;
      err.code = assignment.code || "out_of_range";
      throw err;
    }
    targetRestaurantId = assignment.restaurantId;
    assignedBranchName = assignment.branchName;
    assignedBranchDistanceKm = assignment.distanceKm;
    branchAssignedAt = new Date();
    autoAssigned = Boolean(assignment.autoAssigned || assignment.reassigned);
    assignmentStatus = assignment.reassigned ? "auto_reassigned" : "assigned";
    if (assignment.reassigned && assignment.fromRestaurantId) {
      transferredFromRestaurantId = assignment.fromRestaurantId;
      isTransferred = true;
    }
  } else if (chosenBranch) {
    targetRestaurantId = chosenBranch.id;
    assignedBranchName = chosenBranch.name;
    branchAssignedAt = new Date();
    autoAssigned = true;
    assignmentStatus = "assigned";
  } else if (!isPickup && !restaurantRow?.is_branch) {
    targetRestaurantId = parentRestaurantId;
    assignmentStatus = "needs_review";
    autoAssigned = false;
  } else if (restaurantRow?.is_branch) {
    // Tool resolved to a branch with no siblings listed — keep order on that branch.
    targetRestaurantId = restaurantId;
    assignedBranchName = restaurantRow.name;
    assignmentStatus = "assigned";
  }

  let menu = await knex("menu_items")
    .where({ restaurant_id: targetRestaurantId })
    .select("id", "name", "price", "is_available", "track_inventory", "stock_quantity");

  let effectiveMenuRestId = targetRestaurantId;
  const targetRest = await knex("restaurants").where({ id: targetRestaurantId }).first();
  if (!menu.length) {
    if (targetRest?.is_branch && targetRest.parent_restaurant_id) {
      effectiveMenuRestId = targetRest.parent_restaurant_id;
      menu = await knex("menu_items")
        .where({ restaurant_id: targetRest.parent_restaurant_id })
        .select("id", "name", "price", "is_available", "track_inventory", "stock_quantity");
    }
  }

  const menuItemIds = menu.map((m) => m.id);
  const [variants, addons, itemAddons, deals] = await Promise.all([
    menuItemIds.length
      ? knex("menu_item_variants").whereIn("menu_item_id", menuItemIds).andWhere({ is_active: true })
      : [],
    knex("menu_addons").where({ restaurant_id: effectiveMenuRestId, is_active: true }),
    menuItemIds.length
      ? knex("menu_item_addons").whereIn("menu_item_id", menuItemIds)
      : [],
    knex("deals").where({ restaurant_id: effectiveMenuRestId, is_active: true }),
  ]);

  let settings = await knex("restaurant_settings").where({ restaurant_id: targetRestaurantId }).first();
  // Inherit parent minimum order / tax / fees when branch settings are missing or min is unset
  if ((!settings || Number(settings.min_order_amount || 0) <= 0) && targetRest?.parent_restaurant_id) {
    const parentSettings = await knex("restaurant_settings")
      .where({ restaurant_id: targetRest.parent_restaurant_id })
      .first();
    if (parentSettings) {
      settings = settings
        ? {
            ...parentSettings,
            ...settings,
            min_order_amount:
              Number(settings.min_order_amount || 0) > 0
                ? settings.min_order_amount
                : parentSettings.min_order_amount,
          }
        : parentSettings;
    }
  }
  const { filterAvailableDeals } = await import("./dealAvailability.js");
  const activeDeals = filterAvailableDeals(deals, new Date(), {
    currency: settings?.currency || targetRest?.currency,
  });

  const { lines, unmatched, outOfStock } = matchMenuLines(menu, foodItems, variants, addons, itemAddons, activeDeals);

  if (outOfStock.length > 0) {
    const err = new Error(`Item "${outOfStock.join(", ")}" is currently out of order / out of stock.`);
    err.outOfStock = outOfStock;
    err.isOutOfStock = true;
    throw err;
  }

  // Menu/price mismatch validation
  if (unmatched.length > 0 && assignmentStatus === "assigned") {
    assignmentStatus = "needs_review";
  }

  const subtotal = lines.reduce((s, l) => s + l.line_total, 0);

  const minOrder = Number(settings?.min_order_amount || 0);
  if (minOrder > 0 && subtotal < minOrder) {
    const currency = String(settings?.currency || targetRest?.currency || "PKR").toUpperCase();
    const err = new Error(
      `Minimum order is ${minOrder} ${currency}. Current subtotal is ${subtotal}.`,
    );
    err.isBelowMinOrder = true;
    err.minOrderAmount = minOrder;
    err.subtotal = subtotal;
    err.currency = currency;
    throw err;
  }

  const coupon = await applyCoupon(knex, {
    restaurantId: targetRestaurantId,
    code: coupon_code,
    subtotal,
  });

  const taxRate = Number(settings?.tax_rate ?? 0) / 100;
  const deliveryFee = isPickup ? 0 : Number(settings?.delivery_fee ?? 0);
  const taxableBase = Math.max(0, subtotal - coupon.amount);
  const tax = Number((taxableBase * taxRate).toFixed(2));
  const total = Number((taxableBase + tax + deliveryFee).toFixed(2));

  const trackingCode = Math.random().toString(36).substr(2, 10).toUpperCase();

  const phone = normalizeE164(customer_phone) || String(customer_phone || "0000000000");
  const rawAddress = isPickup
    ? delivery_address || "Pickup"
    : delivery_address || "Address not provided";
  const address = cleanUrduText(rawAddress);
  const cleanName = cleanUrduText(String(customer_name).trim());
  const cleanNotes = delivery_notes ? cleanUrduText(delivery_notes) : null;

  const result = await knex.transaction(async (trx) => {
    const orderNumber = await nextOrderNumber(trx, targetRestaurantId);
    const [order] = await trx("orders")
      .insert({
        restaurant_id: targetRestaurantId,
        order_number: orderNumber,
        tracking_code: trackingCode,
        customer_name: cleanName,
        customer_phone: phone,
        customer_email: customer_email ? String(customer_email).trim() : null,
        delivery_address: address,
        delivery_notes: cleanNotes,
        fulfillment_type: isPickup ? "pickup" : "delivery",
        source,
        status: "pending",
        payment_method: normalizeVoicePaymentMethod(payment_method),
        payment_status: "pending",
        subtotal,
        tax_amount: tax,
        delivery_fee: deliveryFee,
        discount_amount: coupon.amount,
        discount_code: coupon.code,
        total_amount: total,
        call_id: call_id || null,
        auto_assigned: autoAssigned,
        delivery_latitude: lat,
        delivery_longitude: lng,
        assigned_branch_distance_km: assignedBranchDistanceKm,
        branch_assigned_at: branchAssignedAt,
        assignment_status: assignmentStatus,
        ...(isTransferred
          ? {
              is_transferred: true,
              transferred_from_restaurant_id: transferredFromRestaurantId,
            }
          : {}),
        ai_extracted_data: {
          unmatched,
          coupon_error: coupon.error || null,
          target_branch_id: targetRestaurantId !== restaurantId ? targetRestaurantId : null,
          parent_restaurant_id: targetRestaurantId !== restaurantId ? restaurantId : null,
          requested_branch: branch_name || null,
          assigned_branch_name: assignedBranchName,
          ...(ai_extracted_data && typeof ai_extracted_data === "object" ? ai_extracted_data : {}),
        },
      })
      .returning("*");

    if (lines.length) {
      await trx("order_items").insert(
        lines.map((l) => ({
          order_id: order.id,
          menu_item_id: l.menu_item_id,
          item_name: l.item_name,
          quantity: l.quantity,
          unit_price: l.unit_price,
          line_total: l.line_total,
          notes: l.notes,
        })),
      );
    }

    if (coupon.discount_id && coupon.amount > 0) {
      await trx("discounts")
        .where({ id: coupon.discount_id })
        .update({ used_count: trx.raw("coalesce(used_count, 0) + 1") });
    }

    return order;
  });

  notifyNewOrderLater(knex, result);

  return {
    order: result,
    reservation: bookedReservation,
    reservationError,
    unmatched,
    coupon,
    targetRestaurantId,
    assignedBranchName,
    assignmentStatus,
    totals: { subtotal, tax, deliveryFee, discount: coupon.amount, total },
  };
}
