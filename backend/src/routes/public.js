import { Router } from "express";
import { getKnex } from "../db.js";
import { geocodeAddress, isValidLatLng, parseCoordinate } from "../lib/geocoding.js";
import {
  DELIVERY_UNAVAILABLE_MESSAGE,
  findDeliveryBranch,
  isTableReservationLine,
  resolveDeliveryAssignment,
} from "../lib/phoneOrderService.js";
import {
  findOrCreateTableSession,
  loadSessionBill,
  isPlaceholderPhone,
  normalizePhone,
  normalizeTableNumber,
  findOpenSessionsForTable,
  resolveRestaurantFamilyIds,
} from "../lib/tableSessions.js";
import { canonicalOrderNumber, nextOrderNumber } from "../lib/orderNumbers.js";
import { withAbsoluteMedia } from "../lib/mediaUrl.js";
import { notifyNewOrderLater, orderTrackUrl } from "../lib/orderAlerts.js";
import { sendTeamMail, buildLeadNotifyHtml } from "../lib/sendTeamMail.js";
import { filterAvailableDeals } from "../lib/dealAvailability.js";

const router = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isValidUUID(str) {
  return typeof str === "string" && UUID_REGEX.test(str);
}

/** Default storefront: first active restaurant (same idea as the old public anon menu). */
router.get("/storefront", async (req, res) => {
  try {
    const knex = getKnex();
    const queryRid = req.query.restaurant_id || req.query.branch_id;
    const querySlug = (req.query.slug || req.query.restaurant_slug || "").trim();
    const queryBranch = (req.query.branch || req.query.branch_id || "").trim();
    let r = null;

    if (querySlug) {
      r = await knex("restaurants")
        .whereRaw("LOWER(slug) = ?", [querySlug.toLowerCase()])
        .andWhere({ is_active: true })
        .first();
    }
    if (!r && queryRid) {
      r = await knex("restaurants").where({ id: String(queryRid), is_active: true }).first();
    }
    if (!r) {
      r = await knex("restaurants").where({ is_active: true, is_branch: false }).orderBy("created_at", "asc").first();
    }
    if (!r) {
      r = await knex("restaurants").where({ is_active: true }).orderBy("created_at", "asc").first();
    }
    if (!r) {
      return res.status(404).json({ error: "No active restaurant" });
    }

    // If queryBranch is specified and is not "main", try to resolve branch
    if (queryBranch && queryBranch.toLowerCase() !== "main") {
      let b = null;
      if (isValidUUID(queryBranch)) {
        b = await knex("restaurants").where({ id: queryBranch, is_active: true }).first();
      }
      if (!b) {
        b = await knex("restaurants")
          .where({ parent_restaurant_id: r.id, is_active: true })
          .andWhere(function () {
            this.whereRaw("LOWER(slug) = ?", [queryBranch.toLowerCase()])
              .orWhereRaw("LOWER(name) = ?", [queryBranch.toLowerCase()]);
          })
          .first();
      }
      if (b) {
        r = b;
      }
    }

    // Global default: allow single ElevenLabs agent to power chat/voice across restaurants.
    // Restaurant row can still override by setting restaurants.elevenlabs_agent_id.
    if (!r.elevenlabs_agent_id && process.env.ELEVENLABS_AGENT_ID) {
      r.elevenlabs_agent_id = process.env.ELEVENLABS_AGENT_ID;
    }
    const rid = r.id;
    const parentId = r.parent_restaurant_id || r.id;
    // For branches, menu categories, items, deals, and addons are managed centrally by the parent restaurant
    const menuSourceId = r.is_branch && r.parent_restaurant_id ? r.parent_restaurant_id : rid;

    // Optional table lookup if table param is provided (parent or any branch)
    let table = null;
    const queryTableId = req.query.table_id;
    const queryTableNum = req.query.table;
    const familyIds = await resolveRestaurantFamilyIds(knex, rid);
    if (queryTableId && isValidUUID(queryTableId)) {
      table = await knex("restaurant_tables").where({ id: queryTableId }).first();
    }
    if (!table && queryTableNum) {
      const norm = normalizeTableNumber(queryTableNum);
      const candidates = await knex("restaurant_tables").whereIn("restaurant_id", familyIds.length ? familyIds : [rid]);
      table = candidates.find((t) => normalizeTableNumber(t.table_number) === norm) || null;
    }

    const [settings, categories, items, deals, hours, variants, addons, itemAddons, branches] = await Promise.all([
      knex("restaurant_settings").where({ restaurant_id: rid }).first(),
      knex("menu_categories").where({ restaurant_id: menuSourceId }).andWhere({ is_active: true }).orderBy("sort_order", "asc"),
      knex("menu_items").where({ restaurant_id: menuSourceId }).orderBy("sort_order", "asc"),
      knex("deals").where({ restaurant_id: menuSourceId }).andWhere({ is_active: true }),
      knex("restaurant_hours").where({ restaurant_id: rid }).orderBy("open_time", "asc"),
      knex("menu_item_variants").where({ is_active: true }).orderBy("sort_order", "asc"),
      knex("menu_addons").where({ restaurant_id: menuSourceId, is_active: true }).orderBy("sort_order", "asc"),
      knex("menu_item_addons").select("menu_item_id", "menu_addon_id"),
      knex("restaurants")
        .where({ parent_restaurant_id: parentId, is_active: true })
        .select("id", "name", "address", "phone", "service_radius_km", "latitude", "longitude", "is_accepting_orders"),
    ]);
    return res.json({
      restaurant: withAbsoluteMedia(r, ["logo_url", "cover_image_url"]),
      settings: settings || null,
      categories,
      items: (items || []).map((it) => withAbsoluteMedia(it, ["image_url"])),
      deals: filterAvailableDeals(deals || [], new Date(), {
        currency: settings?.currency || r?.currency,
      }).map((d) => withAbsoluteMedia(d, ["image_url"])),
      hours: hours || [],
      variants: variants || [],
      addons: addons || [],
      itemAddons: itemAddons || [],
      branches: branches || [],
      table: table || null,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
});

/**
 * GET /api/public/delivery/check?restaurant_id=&lat=&lng=
 * Optional: &address= (geocoded when lat/lng missing)
 * Lightweight pre-checkout coverage check for the customer UI.
 */
router.get("/delivery/check", async (req, res) => {
  try {
    const knex = getKnex();
    const restaurantId = String(req.query.restaurant_id || req.query.branch_id || "").trim();
    if (!restaurantId || !isValidUUID(restaurantId)) {
      return res.status(400).json({ error: "restaurant_id is required", available: false });
    }

    // Never coerce null/undefined/""/NaN → 0
    let lat = parseCoordinate(req.query.lat ?? req.query.latitude);
    let lng = parseCoordinate(req.query.lng ?? req.query.longitude);
    const address = String(req.query.address || "").trim();

    if ((lat == null || lng == null || !isValidLatLng(lat, lng)) && address) {
      const geo = await geocodeAddress(address);
      if (geo) {
        lat = geo.latitude;
        lng = geo.longitude;
      }
    }

    if (lat == null || lng == null || !isValidLatLng(lat, lng)) {
      return res.status(400).json({
        available: false,
        error:
          "We could not determine your location. Please allow location access or enter a full address / drop a pin on the map.",
        code: "missing_delivery_coords",
      });
    }

    const result = await findDeliveryBranch(knex, lat, lng, { restaurantId });
    if (!result.ok) {
      const status = result.status || (result.code === "out_of_range" ? 422 : 400);
      if (status === 422) {
        return res.status(200).json({
          available: false,
          message: result.error || DELIVERY_UNAVAILABLE_MESSAGE,
          code: result.code,
          lat,
          lng,
        });
      }
      return res.status(status).json({
        available: false,
        error: result.error,
        code: result.code,
      });
    }

    return res.json({
      available: true,
      branchId: result.branch.id,
      branchName: result.branch.name || null,
      distance: Number(result.distance.toFixed(1)),
      lat,
      lng,
    });
  } catch (e) {
    console.error("[delivery/check]", e);
    return res.status(500).json({ available: false, error: e.message || "Delivery check failed" });
  }
});

/** POST /api/public/tables/check-in
 *  Scanned by guest on arrival: marks confirmed reservation for today on this table as 'seated'
 */
router.post("/tables/check-in", async (req, res) => {
  try {
    const knex = getKnex();
    const { restaurant_id, branch_id, slug, table_id, table_number, customer_name, customer_phone } = req.body || {};

    let r = null;
    if (branch_id && isValidUUID(branch_id)) {
      r = await knex("restaurants").where({ id: branch_id, is_active: true }).first();
    }
    if (!r && restaurant_id && isValidUUID(restaurant_id)) {
      r = await knex("restaurants").where({ id: restaurant_id, is_active: true }).first();
    }
    if (!r && slug) {
      r = await knex("restaurants").whereRaw("LOWER(slug) = ?", [String(slug).trim().toLowerCase()]).andWhere({ is_active: true }).first();
    }
    if (!r) {
      r = await knex("restaurants").where({ is_active: true }).orderBy("created_at", "asc").first();
    }
    if (!r) {
      return res.status(404).json({ error: "Restaurant not found" });
    }

    let table = null;
    if (table_id && isValidUUID(table_id)) {
      table = await knex("restaurant_tables").where({ id: table_id }).first();
    }
    if (!table && table_number) {
      const familyIds = await resolveRestaurantFamilyIds(knex, r.id);
      const norm = normalizeTableNumber(table_number);
      const candidates = await knex("restaurant_tables").whereIn("restaurant_id", familyIds.length ? familyIds : [r.id]);
      table = candidates.find((t) => normalizeTableNumber(t.table_number) === norm) || null;
    }

    const todayStr = new Date().toISOString().split("T")[0];

    // Find any today's reservation on this table
    let q = knex("table_reservations")
      .where({ restaurant_id: r.id, reservation_date: todayStr })
      .whereIn("status", ["pending", "confirmed"]);

    if (table) {
      q = q.where("table_id", table.id);
    }
    if (customer_phone) {
      q = q.where("customer_phone", "like", `%${String(customer_phone).slice(-6)}%`);
    }

    const reservation = await q.orderBy("start_time", "asc").first();

    if (reservation) {
      const [updated] = await knex("table_reservations")
        .where({ id: reservation.id })
        .update({ status: "seated", updated_at: new Date() })
        .returning("*");

      return res.json({
        success: true,
        seated: true,
        message: `Welcome ${updated.customer_name}! Your reservation has been checked in as Seated.`,
        reservation: updated,
        table: table || null,
      });
    }

    const displayTable = table
      ? (() => {
          const raw = String(table.table_number || "").trim();
          const stripped = raw.replace(/^table[\s._-]*/i, "").trim() || raw;
          return `Table ${stripped}`;
        })()
      : null;

    return res.json({
      success: true,
      seated: false,
      message: displayTable ? `Welcome! You are at ${displayTable}.` : "Welcome to the restaurant!",
      table: table || null,
    });
  } catch (e) {
    console.error("Table check-in error:", e);
    return res.status(500).json({ error: e.message });
  }
});

router.get("/track/:code", async (req, res) => {
  try {
    const code = (req.params.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ error: "Missing code" });
    const knex = getKnex();
    const canonical = canonicalOrderNumber(code);
    let order = await knex("orders").whereRaw("UPPER(tracking_code) = ?", [code]).first();
    if (!order) {
      order = await knex("orders").whereRaw("UPPER(order_number) = ?", [code]).first();
    }
    if (!order && canonical && canonical !== code) {
      order = await knex("orders").where({ order_number: canonical }).orderBy("created_at", "desc").first();
    }
    if (!order) return res.status(404).json({ error: "Order not found" });
    const [items, history, settings, restRow] = await Promise.all([
      knex("order_items").where({ order_id: order.id }),
      knex("order_status_history").where({ order_id: order.id }).orderBy("created_at", "asc"),
      knex("restaurant_settings")
        .where({ restaurant_id: order.restaurant_id })
        .select("name", "logo_url", "phone")
        .first(),
      knex("restaurants")
        .where({ id: order.restaurant_id })
        .select("id", "slug", "name", "phone", "logo_url", "is_branch", "parent_restaurant_id")
        .first(),
    ]);

    let menuPath = null;
    if (restRow) {
      let slug = restRow.slug;
      let branch = "main";
      if (restRow.is_branch && restRow.parent_restaurant_id) {
        const parent = await knex("restaurants").where({ id: restRow.parent_restaurant_id }).select("slug").first();
        slug = parent?.slug || slug;
        branch = restRow.slug || restRow.id;
      }
      if (slug && (order.table_id || order.table_number)) {
        const q = new URLSearchParams();
        if (order.table_number) q.set("table", String(order.table_number));
        if (order.table_id) q.set("table_id", String(order.table_id));
        if (order.customer_name) q.set("name", String(order.customer_name));
        if (order.customer_phone) q.set("phone", String(order.customer_phone));
        if (order.customer_email) q.set("email", String(order.customer_email));
        menuPath = `/${slug}/${branch}/menu?${q.toString()}`;
      }
    }

    // Dine-in: one open table session = one guest page + one combined invoice.
    // Scoped to this table_session_id only (never old historical table orders).
    let tableSession = null;
    const isDineInTrack = order.fulfillment_type === "dine_in" || Boolean(order.table_id || order.table_number);

    if (isDineInTrack && order.table_session_id) {
      tableSession = await loadSessionBill(knex, order.table_session_id);
    }

    const trackSettings = withAbsoluteMedia(
      {
        name: settings?.name || restRow?.name || null,
        phone: settings?.phone || restRow?.phone || null,
        logo_url: settings?.logo_url || restRow?.logo_url || null,
      },
      ["logo_url"],
    );

    return res.json({
      order,
      items,
      history,
      settings: trackSettings,
      table_session: tableSession,
      menu_path: menuPath,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

/** GET /api/public/table-session — QR guest looks up open table bill (by table; phone optional) */
router.get("/table-session", async (req, res) => {
  try {
    const knex = getKnex();
    const restaurantId = req.query.restaurant_id ? String(req.query.restaurant_id) : "";
    const tableId = req.query.table_id && isValidUUID(String(req.query.table_id)) ? String(req.query.table_id) : null;
    const tableNumber = req.query.table_number ? String(req.query.table_number).trim() : null;
    const phone = req.query.phone ? String(req.query.phone).trim() : "";
    if (!restaurantId || (!tableId && !tableNumber)) {
      return res.status(400).json({ error: "restaurant and table are required" });
    }
    const familyIds = await resolveRestaurantFamilyIds(knex, restaurantId);
    const openSessions = await findOpenSessionsForTable(knex, {
      restaurantId,
      restaurantIds: familyIds,
      tableId,
      tableNumber,
    });
    let session = null;
    if (!isPlaceholderPhone(phone)) {
      const phoneNorm = normalizePhone(phone);
      session = openSessions.find((s) => s.customer_phone_normalized === phoneNorm) || null;
    }
    if (!session) {
      session =
        openSessions.find((s) => !s.customer_phone_normalized) ||
        openSessions[0] ||
        null;
    }
    if (!session) return res.json({ session: null, orders: [], totals: null });
    const bill = await loadSessionBill(knex, session.id);
    return res.json(bill);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

router.post("/orders", async (req, res) => {
  const knex = getKnex();
  const trx = await knex.transaction();
  try {
    const {
      restaurant_id,
      branch_id,
      customer_name,
      customer_phone,
      customer_email,
      delivery_address,
      notes,
      subtotal,
      tax_amount,
      delivery_fee,
      total_amount,
      lines,
      fulfillment_type = "delivery",
      delivery_latitude,
      delivery_longitude,
      table_id,
      table_number,
      reservation_id,
    } = req.body || {};

    const isPickup = String(fulfillment_type).toLowerCase() === "pickup";
    const isDineIn = String(fulfillment_type).toLowerCase() === "dine_in";

    let effectiveAddress = delivery_address;
    const formatTableLabel = (num) => {
      const raw = String(num || "").trim();
      if (!raw) return "Table";
      const stripped = raw.replace(/^table[\s._-]*/i, "").trim() || raw;
      return `Table ${stripped}`;
    };

    if (isDineIn && !effectiveAddress) {
      effectiveAddress = table_number ? `Dine-in (${formatTableLabel(table_number)})` : "Dine-in";
    } else if (isPickup && !effectiveAddress) {
      effectiveAddress = "Pickup";
    }

    const dineInGuestName =
      (customer_name && String(customer_name).trim()) ||
      (table_number ? formatTableLabel(table_number) : "Dine-in Guest");
    const effectiveCustomerName = isDineIn ? dineInGuestName : customer_name;

    if (!restaurant_id || !effectiveCustomerName || !effectiveAddress) {
      await trx.rollback();
      return res.status(400).json({ error: "Missing required fields" });
    }
    // Dine-in QR orders do not require guest name/phone/email
    if (!isDineIn && isPlaceholderPhone(customer_phone)) {
      await trx.rollback();
      return res.status(400).json({ error: "Missing required fields" });
    }
    if (isDineIn && !table_id && !table_number) {
      await trx.rollback();
      return res.status(400).json({ error: "Table is required for dine-in orders" });
    }

    // Enforce restaurant minimum order for delivery / pickup (not dine-in)
    if (!isDineIn) {
      const settingsRestaurantId = branch_id || restaurant_id;
      let restSettings = await trx("restaurant_settings")
        .where({ restaurant_id: settingsRestaurantId })
        .first()
        .catch(() => null);
      if (!restSettings || Number(restSettings.min_order_amount || 0) <= 0) {
        const restRow = await trx("restaurants")
          .where({ id: settingsRestaurantId })
          .select("parent_restaurant_id")
          .first()
          .catch(() => null);
        const parentId = restRow?.parent_restaurant_id || (branch_id ? restaurant_id : null);
        if (parentId) {
          const parentSettings = await trx("restaurant_settings")
            .where({ restaurant_id: parentId })
            .first()
            .catch(() => null);
          if (parentSettings && Number(parentSettings.min_order_amount || 0) > 0) {
            restSettings = parentSettings;
          }
        }
      }
      const minOrder = Number(restSettings?.min_order_amount || 0);
      const linesSubtotal = Array.isArray(lines)
        ? lines.reduce((sum, l) => sum + (Number(l.line_total) || Number(l.unit_price || 0) * Math.max(1, Number(l.quantity) || 1)), 0)
        : 0;
      const orderSubtotal = linesSubtotal > 0 ? linesSubtotal : Number(subtotal) || 0;
      if (minOrder > 0 && orderSubtotal < minOrder) {
        const currency = String(restSettings?.currency || "PKR").toUpperCase();
        await trx.rollback();
        return res.status(400).json({
          error: `Minimum order is ${minOrder} ${currency}. Add more items to place your order.`,
          code: "below_minimum_order",
          min_order_amount: minOrder,
          currency,
          subtotal: orderSubtotal,
        });
      }
    }

    let targetRestaurantId = branch_id || restaurant_id;
    let autoAssigned = isDineIn || isPickup;
    let assignedBranchDistanceKm = null;
    let branchAssignedAt = null;
    let assignmentStatus = "assigned";
    let transferredFromRestaurantId = null;
    let isTransferred = false;

    // Never coerce null/undefined/""/NaN → 0 (Number(null) === 0 is a classic footgun)
    const bodyHasCoordField =
      Object.prototype.hasOwnProperty.call(req.body || {}, "delivery_latitude") ||
      Object.prototype.hasOwnProperty.call(req.body || {}, "delivery_longitude");
    let lat = parseCoordinate(delivery_latitude);
    let lng = parseCoordinate(delivery_longitude);

    // Delivery: backend distance check + assign / reassign to an eligible branch (one-shot)
    if (!isPickup && !isDineIn) {
      // Explicit but invalid coords (null/""/"NaN"/out of range) → 400, do not geocode over them
      if (
        bodyHasCoordField &&
        (lat == null || lng == null || !isValidLatLng(lat, lng))
      ) {
        await trx.rollback();
        return res.status(400).json({
          error:
            "We could not determine your location. Please enter a full delivery address or drop a pin on the map.",
          code: "missing_delivery_coords",
        });
      }

      if ((lat == null || lng == null) && delivery_address) {
        const geo = await geocodeAddress(delivery_address);
        if (geo) {
          lat = geo.latitude;
          lng = geo.longitude;
        }
      }

      if (lat == null || lng == null || !isValidLatLng(lat, lng)) {
        await trx.rollback();
        return res.status(400).json({
          error:
            "We could not determine your location. Please enter a full delivery address or drop a pin on the map.",
          code: "missing_delivery_coords",
        });
      }

      const preferredBranchId =
        branch_id && isValidUUID(String(branch_id)) ? String(branch_id) : null;
      const assignment = await resolveDeliveryAssignment(trx, {
        restaurantId: restaurant_id,
        preferredBranchId,
        deliveryLat: lat,
        deliveryLng: lng,
      });

      if (!assignment.ok) {
        await trx.rollback();
        const status = assignment.code === "out_of_range" || assignment.code === "no_eligible_branches"
          ? 422
          : 400;
        return res.status(status).json({
          error: assignment.error || DELIVERY_UNAVAILABLE_MESSAGE,
          code: assignment.code || "out_of_range",
        });
      }

      targetRestaurantId = assignment.restaurantId;
      assignedBranchDistanceKm = Number(Number(assignment.distanceKm).toFixed(2));
      branchAssignedAt = new Date();
      autoAssigned = Boolean(assignment.autoAssigned || assignment.reassigned);
      assignmentStatus = assignment.reassigned ? "auto_reassigned" : "assigned";
      if (assignment.reassigned && assignment.fromRestaurantId) {
        transferredFromRestaurantId = assignment.fromRestaurantId;
        isTransferred = true;
      }
    }

    // Validate if any ordered item is out of stock / out of order
    if (Array.isArray(lines) && lines.length) {
      const itemIds = lines.map((l) => l.menu_item_id).filter((id) => id && isValidUUID(id));
      if (itemIds.length) {
        const dbItems = await trx("menu_items").whereIn("id", itemIds);
        for (const it of dbItems) {
          if (isTableReservationLine(it.name)) {
            await trx.rollback();
            return res.status(400).json({
              error: "Table reservation is not a menu item. Book a table from reservations instead of placing an order.",
            });
          }
          if (it.is_available === false || (it.track_inventory && Number(it.stock_quantity || 0) <= 0)) {
            await trx.rollback();
            return res.status(400).json({
              error: `Item "${it.name}" is currently out of order / out of stock and cannot be ordered.`,
            });
          }
        }
      }
    }

    const effectiveFulfillmentType = isDineIn ? "dine_in" : isPickup ? "pickup" : "delivery";
    const effectiveDeliveryFee = isDineIn || isPickup ? 0 : (delivery_fee || 0);

    const trackingCode = "TRK-" + Math.random().toString(36).substring(2, 8).toUpperCase() + Math.random().toString(36).substring(2, 6).toUpperCase();

    const finalPhone = isDineIn
      ? (isPlaceholderPhone(customer_phone) ? "" : String(customer_phone || "").trim())
      : String(customer_phone || "").trim();

    let tableSession = null;
    if (isDineIn) {
      tableSession = await findOrCreateTableSession(trx, {
        restaurantId: targetRestaurantId,
        tableId: table_id && isValidUUID(table_id) ? table_id : null,
        tableNumber: table_number,
        customerName: effectiveCustomerName,
        customerPhone: finalPhone,
        source: "qr",
      });
      if (tableSession?.restaurant_id) {
        targetRestaurantId = tableSession.restaurant_id;
      }
    }

    const orderNumber = await nextOrderNumber(trx, targetRestaurantId);

    const [order] = await trx("orders")
      .insert({
        restaurant_id: targetRestaurantId,
        order_number: orderNumber,
        tracking_code: trackingCode,
        customer_name: String(effectiveCustomerName).trim(),
        customer_phone: finalPhone,
        customer_email: isDineIn ? null : (customer_email ? String(customer_email).trim() : null),
        delivery_address: effectiveAddress,
        delivery_notes: notes || null,
        fulfillment_type: effectiveFulfillmentType,
        table_id: tableSession?.table_id || (table_id && isValidUUID(table_id) ? table_id : null),
        table_number: tableSession?.table_number || (table_number ? String(table_number).trim() : null),
        table_session_id: tableSession?.id || null,
        reservation_id: reservation_id && isValidUUID(reservation_id) ? reservation_id : null,
        notes: notes || null,
        source: isDineIn ? "dine_in_qr" : "web",
        status: "pending",
        payment_method: "cash",
        payment_status: "pending",
        subtotal: Number(subtotal) || 0,
        tax_amount: Number(tax_amount) || 0,
        delivery_fee: Number(effectiveDeliveryFee) || 0,
        total_amount: Number(total_amount) || 0,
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
      })
      .returning("*");

    if (Array.isArray(lines) && lines.length) {
      await trx("order_items").insert(
        lines.map((l) => ({
          order_id: order.id,
          menu_item_id: l.menu_item_id && isValidUUID(l.menu_item_id) ? l.menu_item_id : null,
          item_name: l.item_name || "Item",
          quantity: Number(l.quantity) || 1,
          unit_price: Number(l.unit_price) || 0,
          line_total: Number(l.line_total) || 0,
          notes: l.deal_id ? `Deal: ${l.item_name}` : null,
        })),
      );
    }

    // If linked to reservation, update reservation status to seated
    if (reservation_id && isValidUUID(reservation_id)) {
      await trx("table_reservations")
        .where({ id: reservation_id })
        .update({ status: "seated", updated_at: new Date() });
    }

    await trx.commit();
    notifyNewOrderLater(getKnex(), order);
    return res.json({ order, session: tableSession, track_url: orderTrackUrl(order) });
  } catch (e) {
    await trx.rollback();
    console.error(e);
    return res.status(500).json({ error: e.message || "Order failed" });
  }
});

/**
 * POST /api/public/leads
 * Landing-page Missed-Call Audit + Book Demo forms (no auth).
 * Saves into `leads` so Super Admin can see them under Leads.
 */
router.post("/leads", async (req, res) => {
  try {
    const knex = getKnex();
    const body = req.body || {};
    const type = String(body.type || "audit").toLowerCase() === "demo" ? "demo" : "audit";

    const restaurant = String(body.restaurant || body.company || "").trim();
    const fullName = String(body.name || body.full_name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phoneRaw = String(body.phone || body.phone_number || "").trim();
    const phoneDigits = phoneRaw.replace(/\D/g, "");
    const locations = String(body.locations || body.loc || "").trim();
    const city = String(body.city || "").trim();
    const pos = String(body.pos || "").trim();
    const fix = Array.isArray(body.fix) ? body.fix.map(String) : body.fix ? [String(body.fix)] : [];
    const bestTime = String(body.time || body.best_time || "").trim();
    const extraNotes = String(body.notes || "").trim();

    // Cal.com bookings may send a placeholder phone; still accept email + restaurant
    const isCalBooking = fix.includes("cal-booking") || /cal\.com/i.test(bestTime) || /Cal\.com/i.test(extraNotes);
    if ((!phoneDigits || phoneDigits.length < 7) && !isCalBooking) {
      return res.status(400).json({ error: "A valid phone number is required." });
    }
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "A valid work email is required." });
    }
    if (!restaurant) {
      return res.status(400).json({ error: "Restaurant name is required." });
    }

    const source = type === "demo" ? (isCalBooking ? "landing_demo_cal" : "landing_demo") : "landing_audit";
    const notesLines = [
      type === "demo" ? "Book demo request" : "Missed-call audit request",
      restaurant ? `Restaurant: ${restaurant}` : null,
      locations ? `Locations: ${locations}` : null,
      city ? `City/ZIP: ${city}` : null,
      pos ? `POS: ${pos}` : null,
      fix.length ? `Fix first: ${fix.join(", ")}` : null,
      bestTime ? `Best time: ${bestTime}` : null,
      extraNotes || null,
    ].filter(Boolean);

    const cols = await knex("leads").columnInfo();
    const payload = {
      phone_number: phoneRaw || phoneDigits || `cal-${Date.now()}`,
      email,
      full_name: fullName || restaurant,
      source,
      status: "new",
    };
    if (cols.company) payload.company = restaurant;
    if (cols.notes) payload.notes = notesLines.join("\n");
    if (cols.updated_at) payload.updated_at = new Date();
    if (cols.created_at) payload.created_at = new Date();

    // Upsert by phone or email so repeat submissions refresh the lead
    const existing = await knex("leads")
      .where(function matchLead() {
        this.where({ phone_number: payload.phone_number }).orWhere({ email });
      })
      .first();

    let lead;
    if (existing) {
      const updatePayload = { ...payload };
      delete updatePayload.created_at;
      const [updated] = await knex("leads")
        .where({ id: existing.id })
        .update(updatePayload)
        .returning("*");
      lead = updated || { ...existing, ...updatePayload };
    } else {
      const [created] = await knex("leads").insert(payload).returning("*");
      lead = created;
    }

    // Notify team inbox (join@ringtable.io webmail) — does not block lead save
    const textBody = notesLines
      .concat([`Email: ${email}`, `Phone: ${payload.phone_number}`, `Name: ${payload.full_name}`])
      .join("\n");
    try {
      await sendTeamMail({
        subject: type === "demo" ? `Demo request: ${restaurant}` : `Missed-call audit: ${restaurant}`,
        text: textBody,
        html: buildLeadNotifyHtml({
          type,
          restaurant,
          fullName: payload.full_name,
          email,
          phone: payload.phone_number,
          notesLines,
        }),
      });
    } catch (mailErr) {
      console.warn("Lead notify email failed:", mailErr.message);
      console.log(`[lead/${source}] ${restaurant} | ${email} | ${payload.phone_number}`);
    }

    return res.status(201).json({
      success: true,
      id: lead?.id,
      message:
        type === "demo"
          ? "Thanks! We'll be in touch within 24 hours about your demo."
          : "Thanks! We'll send your free Missed-Call Audit within 48 hours.",
    });
  } catch (e) {
    console.error("Public lead submit error:", e);
    return res.status(500).json({ error: e.message || "Could not submit. Please try again." });
  }
});

export default router;
