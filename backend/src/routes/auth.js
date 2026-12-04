import bcrypt from "bcryptjs";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { signToken } from "../auth/tokens.js";
import { getKnex } from "../db.js";
import { optionalAuth, requireAuth } from "../middleware/auth.js";

const router = Router();

const MANAGEMENT_ROLES = new Set(["super_admin", "admin", "manager"]);

function requireManagement(req, res, next) {
  const roles = req.user?.roles || [];
  if (!roles.some((r) => MANAGEMENT_ROLES.has(r))) {
    return res.status(403).json({ error: "Management access required" });
  }
  next();
}

/**
 * Pick a primary restaurant for login context.
 * Same email may belong to multiple restaurants — do not delete other memberships.
 * Staff portal users prefer a staff membership so branch waiters land on their branch.
 */
async function resolvePrimaryRestaurantId(knex, userId, roleNames) {
  if ((roleNames || []).includes("super_admin")) return null;

  const memberships = await knex("restaurant_members").where({ user_id: userId }).select("*");
  if (!memberships.length) return null;
  if (memberships.length === 1) return memberships[0].restaurant_id;

  const byCreatedAsc = (a, b) => {
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
    return aTime - bTime;
  };

  // Prefer staff membership for staff-role accounts (branch waiters).
  if ((roleNames || []).includes("staff")) {
    const staffMemberships = memberships.filter((m) => m.member_role === "staff");
    if (staffMemberships.length === 1) return staffMemberships[0].restaurant_id;
    if (staffMemberships.length > 1) {
      staffMemberships.sort(byCreatedAsc);
      return staffMemberships[0].restaurant_id;
    }
  }

  const rank = (role) => {
    if (role === "owner") return 0;
    if (role === "admin") return 1;
    if (role === "manager") return 2;
    return 3;
  };

  memberships.sort((a, b) => {
    const byRole = rank(a.member_role) - rank(b.member_role);
    if (byRole !== 0) return byRole;
    return byCreatedAsc(a, b);
  });

  return memberships[0].restaurant_id;
}

/** Restaurant + parent HQ labels for staff/admin UI context. */
async function loadRestaurantContext(knex, restaurantId) {
  if (!restaurantId) return { restaurant: null, parent_restaurant: null };
  const restaurant = await knex("restaurants")
    .where({ id: restaurantId })
    .select("id", "name", "slug", "is_branch", "parent_restaurant_id")
    .first();
  if (!restaurant) return { restaurant: null, parent_restaurant: null };

  let parent_restaurant = null;
  if (restaurant.is_branch && restaurant.parent_restaurant_id) {
    parent_restaurant = await knex("restaurants")
      .where({ id: restaurant.parent_restaurant_id })
      .select("id", "name", "slug")
      .first();
  }
  return { restaurant, parent_restaurant };
}

/** True when this email is already a team member of the given restaurant. */
async function emailUsedInRestaurant(knex, email, restaurantId, excludeUserId = null) {
  const em = String(email || "").trim().toLowerCase();
  if (!em || !restaurantId) return null;

  let q = knex("restaurant_members as rm")
    .join("profiles as p", "p.id", "rm.user_id")
    .where("rm.restaurant_id", restaurantId)
    .whereRaw("lower(p.email) = lower(?)", [em])
    .select("rm.id as membership_id", "rm.user_id", "p.email");

  if (excludeUserId) {
    q = q.whereNot("rm.user_id", excludeUserId);
  }

  return q.first();
}

router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    console.log("Login attempt for:", email);
    if (!email || !password) {
      return res.status(400).json({ error: "email and password required" });
    }
    const knex = getKnex();
    const profile = await knex("profiles").whereRaw("lower(email) = lower(?)", [email]).first();
    console.log("Profile found:", !!profile);
    if (!profile?.password_hash) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const ok = await bcrypt.compare(password, profile.password_hash);
    console.log("Password match:", ok);
    if (!ok) return res.status(401).json({ error: "Invalid credentials" });

    const roles = await knex("user_roles").where({ user_id: profile.id }).select("role");
    const roleNames = roles.map((r) => r.role);
    const restaurantId = await resolvePrimaryRestaurantId(knex, profile.id, roleNames);
    const { restaurant, parent_restaurant } = await loadRestaurantContext(knex, restaurantId);

    const token = signToken({ sub: profile.id, email: profile.email });
    console.log("Login success for:", email);
    return res.json({
      token,
      user: { id: profile.id, email: profile.email },
      roles: roleNames,
      restaurant_id: restaurantId,
      restaurant,
      parent_restaurant,
    });
  } catch (e) {
    console.error("LOGIN ERROR:", e);
    return res.status(500).json({ error: e.message || "Login failed" });
  }
});

router.post("/register", async (req, res) => {
  try {
    const { email, password, full_name } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "email and password required" });
    }
    const knex = getKnex();
    const existing = await knex("profiles").whereRaw("lower(email) = lower(?)", [email]).first();
    if (existing) {
      return res.status(400).json({ error: "Email already registered" });
    }
    const hash = await bcrypt.hash(password, 10);
    const [row] = await knex("profiles")
      .insert({
        id: randomUUID(),
        email,
        full_name: full_name || email.split("@")[0],
        password_hash: hash,
      })
      .returning("*");
    await knex("user_roles").insert({ user_id: row.id, role: "admin" });
    const token = signToken({ sub: row.id, email: row.email });
    return res.json({ token, user: { id: row.id, email: row.email } });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message || "Registration failed" });
  }
});

/** Create a profiles row + driver role for a new delivery driver (staff only). */
router.post("/create-driver-user", optionalAuth, requireAuth, requireManagement, async (req, res) => {
  try {
    const { email, password, full_name } = req.body || {};
    const em = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!em || !password) {
      return res.status(400).json({ error: "email and password required" });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ error: "password must be at least 8 characters" });
    }
    const knex = getKnex();
    const existing = await knex("profiles").whereRaw("lower(email) = lower(?)", [em]).first();
    if (existing) {
      return res.status(400).json({ error: "Email already registered" });
    }
    const hash = await bcrypt.hash(String(password), 10);
    const [row] = await knex("profiles")
      .insert({
        id: randomUUID(),
        email: em,
        full_name: (typeof full_name === "string" && full_name.trim()) || em.split("@")[0],
        password_hash: hash,
      })
      .returning("*");
    await knex("user_roles").insert({ user_id: row.id, role: "driver" });
    return res.status(201).json({ user_id: row.id, email: row.email });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message || "Failed to create driver user" });
  }
});

/** Create / Invite a team member (Platform member for super_admin, or restaurant staff for restaurant admin) */
router.post("/create-team-member", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { email, password, full_name, role, restaurant_id } = req.body || {};
    const em = typeof email === "string" ? email.trim().toLowerCase() : "";
    const rid = restaurant_id;
    const isSuperAdmin =
      req.user?.roles?.includes("super_admin") ||
      req.user?.role === "super_admin";

    if (!em || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }

    const knex = getKnex();

    // 1. Case A: Super Admin creating a platform team member (no restaurant_id)
    if (!rid && isSuperAdmin) {
      let platformRole = (role || "admin").toLowerCase();
      if (platformRole !== "super_admin" && platformRole !== "admin") {
        platformRole = "admin";
      }

      let profile = await knex("profiles").whereRaw("lower(email) = lower(?)", [em]).first();
      if (profile) {
        return res.status(409).json({
          error: "Email already taken. Please use a different email.",
          code: "email_taken",
        });
      }

      const hash = await bcrypt.hash(String(password), 10);
      const [newProf] = await knex("profiles")
        .insert({
          id: randomUUID(),
          email: em,
          full_name: (typeof full_name === "string" && full_name.trim()) || em.split("@")[0],
          password_hash: hash,
          status: "available",
        })
        .returning("*");
      profile = newProf;

      await knex("user_roles").insert({ user_id: profile.id, role: platformRole });

      return res.status(201).json({
        success: true,
        user_id: profile.id,
        email: profile.email,
        role: platformRole,
      });
    }

    // 2. Case B: Restaurant Admin creating a restaurant staff member
    if (!rid) {
      return res.status(400).json({ error: "Restaurant ID is required for restaurant staff" });
    }

    let memberRole = (role || "manager").toLowerCase();
    const allowedMemberRoles = new Set(["admin", "manager", "kitchen", "chef", "cashier", "receptionist", "staff"]);
    if (memberRole === "owner" || !allowedMemberRoles.has(memberRole)) {
      memberRole = "manager";
    }
    // Managers can add team members, but cannot create admin or manager accounts
    if (isManagerOnly(req) && (memberRole === "admin" || memberRole === "manager")) {
      return res.status(403).json({ error: "Managers cannot create admin or manager accounts." });
    }
    // Only the main admin (restaurant owner) or super_admin can create Admin users
    if (memberRole === "admin" && !canAssignAdminRole(req, rid)) {
      return res.status(403).json({
        error: "Only the platform super admin can create users with the Admin role.",
      });
    }

    // Verify restaurant
    const rest = await knex("restaurants").where({ id: rid }).first();
    if (!rest) {
      return res.status(404).json({ error: "Restaurant not found" });
    }

    if (!isSuperAdmin) {
      const canCreate =
        req.user?.roles?.includes("admin") ||
        req.user?.role === "admin" ||
        req.user?.roles?.includes("manager") ||
        req.user?.role === "manager" ||
        req.user?.memberships?.some((m) =>
          ["admin", "owner", "manager"].includes(String(m.member_role || "").toLowerCase()),
        );
      if (!canCreate) {
        return res.status(403).json({ error: "Only restaurant admins or managers can add team members." });
      }
      const allowedRestaurants = req.user?.restaurantIds || [];
      if (!allowedRestaurants.includes(rid)) {
        return res.status(403).json({ error: "You can only add users to your own restaurant." });
      }
      const { resolveRestaurantPlan } = await import("../billing/planFeatures.js");
      const planInfo = await resolveRestaurantPlan(knex, rid);
      if (!planInfo.features.staff_management) {
        return res.status(403).json({
          error: "Staff management is not included in the Starter plan. Upgrade to Growth or Pilot.",
          code: "plan_feature_locked",
          plan: planInfo.plan || "starter",
        });
      }
    }

    // Email uniqueness is per-restaurant only (other restaurants may reuse the same email)
    const usedHere = await emailUsedInRestaurant(knex, em, rid);
    if (usedHere) {
      return res.status(409).json({
        error: "Email already taken in this restaurant. Please use a different email.",
        code: "email_taken",
      });
    }

    const hash = await bcrypt.hash(String(password), 10);
    let profile = await knex("profiles").whereRaw("lower(email) = lower(?)", [em]).first();

    if (profile) {
      const isPlatformAdmin = await knex("user_roles")
        .where({ user_id: profile.id, role: "super_admin" })
        .first();
      if (isPlatformAdmin) {
        return res.status(400).json({
          error: "Super Admin accounts cannot be added as restaurant staff.",
        });
      }

      // Reuse existing account for another restaurant — do not remove other memberships
      await knex("profiles").where({ id: profile.id }).update({
        password_hash: hash,
        full_name: (typeof full_name === "string" && full_name.trim()) || profile.full_name,
        updated_at: new Date(),
      });
    } else {
      const [newProf] = await knex("profiles")
        .insert({
          id: randomUUID(),
          email: em,
          full_name: (typeof full_name === "string" && full_name.trim()) || em.split("@")[0],
          password_hash: hash,
          status: "available",
        })
        .returning("*");
      profile = newProf;
    }

    const anyRole = await knex("user_roles").where({ user_id: profile.id }).first();
    if (!anyRole) {
      await knex("user_roles").insert({ user_id: profile.id, role: memberRole });
    }

    await knex("restaurant_members").insert({
      id: randomUUID(),
      user_id: profile.id,
      restaurant_id: rid,
      member_role: memberRole,
    });

    return res.status(201).json({
      success: true,
      user_id: profile.id,
      email: profile.email,
      restaurant_id: rid,
      member_role: memberRole,
    });
  } catch (e) {
    console.error("create-team-member error:", e);
    return res.status(500).json({ error: e.message || "Failed to create team member" });
  }
});

/** Delete team member membership or platform user */
router.delete("/delete-team-member/:id", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const knex = getKnex();
    const isSuperAdmin =
      req.user?.roles?.includes("super_admin") ||
      req.user?.role === "super_admin";

    const isRestaurantAdmin =
      isSuperAdmin ||
      req.user?.roles?.includes("admin") ||
      req.user?.role === "admin" ||
      req.user?.roles?.includes("manager") ||
      req.user?.role === "manager" ||
      req.user?.memberships?.some((m) =>
        ["admin", "owner", "manager"].includes(String(m.member_role || "").toLowerCase()),
      );

    // Strictly enforce: roles/members can ONLY be deleted by restaurant admin/manager or super admin
    if (!isRestaurantAdmin) {
      return res.status(403).json({ error: "Only restaurant admins or managers can delete team members and roles" });
    }

    // 1. Try deleting from restaurant_members
    const targetMember = await knex("restaurant_members").where({ id }).first();
    if (targetMember) {
      if (!isSuperAdmin) {
        const canManage =
          req.user?.restaurantIds?.includes(targetMember.restaurant_id) ||
          req.user?.ownedParentIds?.includes(targetMember.restaurant_id);
        if (!canManage) {
          return res.status(403).json({ error: "You are not authorized to delete members from this restaurant" });
        }
      }

      // Owner cannot delete themselves, and the restaurant owner membership is protected
      if (targetMember.user_id === req.user?.id) {
        return res.status(400).json({ error: "You cannot delete your own account" });
      }
      if (String(targetMember.member_role || "").toLowerCase() === "owner") {
        return res.status(400).json({ error: "Restaurant owner cannot be removed" });
      }
      if (isManagerOnly(req)) {
        const targetRole = String(targetMember.member_role || "").toLowerCase();
        if (targetRole === "admin" || targetRole === "manager" || targetRole === "owner") {
          return res.status(403).json({ error: "Managers cannot remove admin or manager accounts." });
        }
      }
      if (
        isManagerOnly(req) &&
        ["admin", "manager"].includes(String(targetMember.member_role || "").toLowerCase())
      ) {
        return res.status(403).json({ error: "Managers cannot remove admin or manager accounts" });
      }

      await knex("restaurant_members").where({ id }).del();
      // If no other memberships exist for this user, also remove their user_roles
      const otherMemberships = await knex("restaurant_members").where({ user_id: targetMember.user_id }).first();
      if (!otherMemberships) {
        await knex("user_roles").where({ user_id: targetMember.user_id }).del();
      }
      return res.json({ success: true });
    }

    // 2. If not a restaurant_members row and requester is super_admin, check if it's a user profile id
    if (isSuperAdmin) {
      // Protect super admin themselves from accidental self-delete
      if (id === req.user.id) {
        return res.status(400).json({ error: "Cannot delete your own super admin account" });
      }
      await knex("restaurant_members").where({ user_id: id }).del();
      await knex("user_roles").where({ user_id: id }).del();
      await knex("profiles").where({ id }).del();
      return res.json({ success: true });
    }

    return res.status(404).json({ error: "Member not found" });
  } catch (e) {
    console.error("delete-team-member error:", e);
    return res.status(500).json({ error: e.message || "Failed to delete team member" });
  }
});

const EDITABLE_MEMBER_ROLES = new Set(["admin", "manager", "kitchen", "chef", "cashier", "receptionist", "staff"]);

function canManageTeam(req) {
  const isSuperAdmin =
    req.user?.roles?.includes("super_admin") ||
    req.user?.role === "super_admin";
  const isRestaurantAdmin =
    isSuperAdmin ||
    req.user?.roles?.includes("admin") ||
    req.user?.role === "admin" ||
    req.user?.roles?.includes("manager") ||
    req.user?.role === "manager" ||
    req.user?.memberships?.some((m) =>
      ["admin", "owner", "manager"].includes(String(m.member_role || "").toLowerCase()),
    );
  return { isSuperAdmin, isRestaurantAdmin };
}

function isManagerOnly(req) {
  const roles = req.user?.roles || [];
  if (roles.includes("super_admin") || roles.includes("admin") || req.user?.role === "admin") {
    return false;
  }
  const hasManagerMembership = req.user?.memberships?.some(
    (m) => String(m.member_role || "").toLowerCase() === "manager",
  );
  return roles.includes("manager") || req.user?.role === "manager" || !!hasManagerMembership;
}

/** Only platform super_admin may assign the Admin role (restaurant admins/owners cannot). */
function canAssignAdminRole(req, _restaurantId) {
  return (
    req.user?.roles?.includes("super_admin") ||
    req.user?.role === "super_admin"
  );
}

/** Update a team member's name, email, password, and role. */
router.put("/update-team-member", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { id, full_name, email, password, member_role } = req.body || {};
    if (!id) return res.status(400).json({ error: "id is required" });

    const em = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!em) return res.status(400).json({ error: "Email is required" });
    if (password && String(password).length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }

    const { isSuperAdmin, isRestaurantAdmin } = canManageTeam(req);
    if (!isRestaurantAdmin) {
      return res.status(403).json({ error: "Only restaurant admins can edit team members" });
    }

    const knex = getKnex();
    const membership = await knex("restaurant_members").where({ id }).first();
    const userId = membership?.user_id || (isSuperAdmin ? id : null);
    if (!userId) return res.status(404).json({ error: "Member not found" });

    if (membership && !isSuperAdmin) {
      const canManage =
        req.user?.restaurantIds?.includes(membership.restaurant_id) ||
        req.user?.ownedParentIds?.includes(membership.restaurant_id);
      if (!canManage) {
        return res.status(403).json({ error: "You are not authorized to edit members for this restaurant" });
      }
    }

    // Only block if another member of THIS restaurant already has the email
    if (membership?.restaurant_id) {
      const usedHere = await emailUsedInRestaurant(knex, em, membership.restaurant_id, userId);
      if (usedHere) {
        return res.status(409).json({
          error: "Email already taken in this restaurant. Please use a different email.",
          code: "email_taken",
        });
      }
    }

    const currentProfile = await knex("profiles").where({ id: userId }).first();
    if (!currentProfile) return res.status(404).json({ error: "Member not found" });

    const currentEmail = String(currentProfile.email || "").trim().toLowerCase();
    const emailChanged = currentEmail !== em;

    // Keep current email as-is when unchanged (avoids false conflicts from legacy duplicate rows).
    // Only when changing email, ensure no other profile already owns it.
    if (emailChanged) {
      const globalOwner = await knex("profiles")
        .whereRaw("lower(email) = lower(?)", [em])
        .whereNot({ id: userId })
        .first();
      if (globalOwner) {
        return res.status(409).json({
          error: "Email already taken. Please use a different email.",
          code: "email_taken",
        });
      }
    }

    const profileUpdates = {
      full_name: typeof full_name === "string" && full_name.trim() ? full_name.trim() : null,
      updated_at: new Date(),
    };
    if (emailChanged) {
      profileUpdates.email = em;
    }
    if (password) {
      profileUpdates.password_hash = await bcrypt.hash(String(password), 10);
    }
    await knex("profiles").where({ id: userId }).update(profileUpdates);

    const currentRole = String(membership?.member_role || "").toLowerCase();
    const nextRole = typeof member_role === "string" ? member_role.toLowerCase() : "";
    if (membership && currentRole !== "owner" && nextRole && nextRole !== currentRole) {
      if (!EDITABLE_MEMBER_ROLES.has(nextRole)) {
        return res.status(400).json({ error: "Choose Admin, Manager, Kitchen Staff, Receptionist, or Staff." });
      }
      if (isManagerOnly(req)) {
        if (userId === req.user?.id) {
          return res.status(403).json({ error: "Managers cannot change their own role." });
        }
        if (
          nextRole === "admin" ||
          nextRole === "manager" ||
          nextRole === "owner" ||
          currentRole === "admin" ||
          currentRole === "manager" ||
          currentRole === "owner"
        ) {
          return res.status(403).json({
            error: "Managers cannot create or modify admin/manager accounts.",
          });
        }
      }
      if (nextRole === "admin" && !canAssignAdminRole(req, membership.restaurant_id)) {
        return res.status(403).json({
          error: "Only the platform super admin can assign the Admin role.",
        });
      }
      await knex("restaurant_members").where({ id: membership.id }).update({ member_role: nextRole });
      await knex("user_roles").where({ user_id: userId }).del();
      await knex("user_roles").insert({ user_id: userId, role: nextRole });
    }

    return res.json({ success: true });
  } catch (e) {
    console.error("update-team-member error:", e);
    return res.status(500).json({ error: e.message || "Failed to update team member" });
  }
});

/** Update team member role */
router.put("/update-team-member-role", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { id, member_role } = req.body || {};
    if (!id || !member_role) {
      return res.status(400).json({ error: "id and member_role are required" });
    }

    const isSuperAdmin =
      req.user?.roles?.includes("super_admin") ||
      req.user?.role === "super_admin";

    const { isRestaurantAdmin } = canManageTeam(req);

    // Only restaurant admin/manager or super admin can update team member roles
    if (!isRestaurantAdmin) {
      return res.status(403).json({ error: "Only restaurant admins or managers can update team member roles" });
    }

    let roleToSet = member_role.toLowerCase();
    const allowedMemberRoles = new Set(["admin", "manager", "kitchen", "chef", "cashier", "receptionist", "staff"]);
    if (roleToSet === "owner" || !allowedMemberRoles.has(roleToSet)) {
      return res.status(400).json({
        error: "Choose Admin, Manager, Kitchen Staff, Receptionist, or Staff.",
      });
    }
    const knex = getKnex();
    const targetMember = await knex("restaurant_members").where({ id }).first();
    if (!targetMember) {
      return res.status(404).json({ error: "Member not found" });
    }

    if (isManagerOnly(req)) {
      if (targetMember.user_id === req.user?.id) {
        return res.status(403).json({ error: "Managers cannot change their own role." });
      }
      const targetRole = String(targetMember.member_role || "").toLowerCase();
      if (targetRole === "admin" || targetRole === "manager" || targetRole === "owner") {
        return res.status(403).json({ error: "Managers cannot modify admin or manager roles." });
      }
      if (roleToSet === "admin" || roleToSet === "manager" || roleToSet === "owner") {
        return res.status(403).json({ error: "Managers cannot assign admin or manager roles." });
      }
    }

    if (!isSuperAdmin) {
      const canManage =
        req.user?.restaurantIds?.includes(targetMember.restaurant_id) ||
        req.user?.ownedParentIds?.includes(targetMember.restaurant_id);
      if (!canManage) {
        return res.status(403).json({ error: "You are not authorized to update roles for this restaurant" });
      }
    }

    if (
      roleToSet === "admin" &&
      !canAssignAdminRole(req, targetMember.restaurant_id)
    ) {
      return res.status(403).json({
        error: "Only the platform super admin can assign the Admin role.",
      });
    }

    await knex("restaurant_members").where({ id }).update({ member_role: roleToSet });
    // Also sync user_roles table with the new role!
    await knex("user_roles").where({ user_id: targetMember.user_id }).del();
    await knex("user_roles").insert({ user_id: targetMember.user_id, role: roleToSet });

    return res.json({ success: true });
  } catch (e) {
    console.error("update-team-member-role error:", e);
    return res.status(500).json({ error: e.message || "Failed to update team member role" });
  }
});

router.get("/me", optionalAuth, requireAuth, async (req, res) => {
  try {
    const knex = getKnex();
    const profile = await knex("profiles").where({ id: req.user.id }).first();
    const roles = await knex("user_roles").where({ user_id: req.user.id }).select("role");
    const roleNames = roles.map((r) => r.role);
    const restaurantId = await resolvePrimaryRestaurantId(knex, req.user.id, roleNames);
    const { restaurant, parent_restaurant } = await loadRestaurantContext(knex, restaurantId);
    return res.json({
      user: { id: req.user.id, email: profile?.email },
      profile,
      roles: roleNames,
      restaurant_id: restaurantId,
      restaurant,
      parent_restaurant,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

/** Authenticated user updates their own profile fields. */
router.post("/update-profile", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { full_name, phone } = req.body || {};
    const knex = getKnex();
    const profile = await knex("profiles").where({ id: req.user.id }).first();
    if (!profile) {
      return res.status(404).json({ error: "Profile not found" });
    }

    // Ensure phone column exists (older DBs only had phone_extension).
    let hasPhone = await knex.schema.hasColumn("profiles", "phone").catch(() => false);
    if (!hasPhone) {
      try {
        await knex.schema.alterTable("profiles", (t) => {
          t.text("phone");
        });
        hasPhone = true;
      } catch (alterErr) {
        console.warn("update-profile: could not add profiles.phone:", alterErr?.message || alterErr);
      }
    }

    const updates = { updated_at: knex.fn.now() };
    if (typeof full_name === "string" && full_name.trim()) {
      updates.full_name = full_name.trim();
    }
    if (hasPhone && typeof phone === "string") {
      updates.phone = phone.trim();
    }
    if (Object.keys(updates).length === 1) {
      return res.status(400).json({ error: "Nothing to update" });
    }

    await knex("profiles").where({ id: req.user.id }).update(updates);
    const next = await knex("profiles").where({ id: req.user.id }).first();
    return res.json({
      success: true,
      profile: {
        ...next,
        // Always echo submitted phone so clients persist even if column lag.
        phone: hasPhone ? (next?.phone ?? (typeof phone === "string" ? phone.trim() : "")) : (typeof phone === "string" ? phone.trim() : ""),
        full_name: next?.full_name ?? (typeof full_name === "string" ? full_name.trim() : profile.full_name),
      },
    });
  } catch (e) {
    console.error("update-profile error:", e);
    return res.status(500).json({ error: e.message || "Failed to update profile" });
  }
});

/** Authenticated user changes their own password (current + new). */
router.post("/change-password", optionalAuth, requireAuth, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    const current = typeof current_password === "string" ? current_password : "";
    const next = typeof new_password === "string" ? new_password : "";

    if (!current || !next) {
      return res.status(400).json({ error: "current_password and new_password are required" });
    }
    if (next.length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }
    if (current === next) {
      return res.status(400).json({ error: "New password must be different from the current password" });
    }

    const knex = getKnex();
    const profile = await knex("profiles").where({ id: req.user.id }).first();
    if (!profile?.password_hash) {
      return res.status(400).json({ error: "Password login is not set up for this account" });
    }

    const ok = await bcrypt.compare(current, profile.password_hash);
    if (!ok) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    const hash = await bcrypt.hash(next, 10);
    await knex("profiles").where({ id: req.user.id }).update({
      password_hash: hash,
      updated_at: knex.fn.now(),
    });

    return res.json({ success: true });
  } catch (e) {
    console.error("change-password error:", e);
    return res.status(500).json({ error: e.message || "Failed to change password" });
  }
});

/** Demo forgot-password: every account uses OTP 123456 (no email send). */
const DEMO_RESET_OTP = String(process.env.DEMO_RESET_OTP || "123456").trim();
/** email → requestedAt ms */
const pendingPasswordResets = new Map();
const RESET_WINDOW_MS = 30 * 60 * 1000;

router.post("/forgot-password", async (req, res) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!email) {
      return res.status(400).json({ error: "email is required" });
    }

    const knex = getKnex();
    const profile = await knex("profiles").whereRaw("lower(email) = lower(?)", [email]).first();

    // Always respond the same way to avoid account enumeration; only mark pending when found.
    if (profile) {
      pendingPasswordResets.set(email, Date.now());
    }

    return res.json({
      success: true,
      message: "If an account exists for that email, you can continue with the demo OTP.",
      // Demo mode: always expose OTP for local/testing convenience
      demo_otp: DEMO_RESET_OTP,
    });
  } catch (e) {
    console.error("forgot-password error:", e);
    return res.status(500).json({ error: e.message || "Failed to start password reset" });
  }
});

router.post("/reset-password", async (req, res) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const otp = typeof req.body?.otp === "string" ? req.body.otp.trim() : String(req.body?.otp || "").trim();
    const newPassword = typeof req.body?.new_password === "string" ? req.body.new_password : "";

    if (!email || !otp || !newPassword) {
      return res.status(400).json({ error: "email, otp, and new_password are required" });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }
    if (otp !== DEMO_RESET_OTP) {
      return res.status(401).json({ error: "Invalid OTP" });
    }

    const requestedAt = pendingPasswordResets.get(email);
    if (!requestedAt || Date.now() - requestedAt > RESET_WINDOW_MS) {
      return res.status(400).json({
        error: "Reset not started or expired. Request a new OTP first.",
      });
    }

    const knex = getKnex();
    const profile = await knex("profiles").whereRaw("lower(email) = lower(?)", [email]).first();
    if (!profile) {
      return res.status(404).json({ error: "Account not found" });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await knex("profiles").where({ id: profile.id }).update({
      password_hash: hash,
      updated_at: knex.fn.now(),
    });
    pendingPasswordResets.delete(email);

    return res.json({ success: true, message: "Password updated. You can sign in with the new password." });
  } catch (e) {
    console.error("reset-password error:", e);
    return res.status(500).json({ error: e.message || "Failed to reset password" });
  }
});

export default router;
