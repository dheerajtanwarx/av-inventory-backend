import { Router } from "express";
import { z } from "zod";
import { Role } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashPassword, verifyPassword } from "../lib/auth.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound, forbidden } from "../lib/errors.js";

/**
 * Users & roles administration — part of the Owner-only Settings surface. The
 * whole router is gated behind ownerOnly, EXCEPT the self-profile endpoints,
 * which any authenticated user may use to edit their own name / password.
 */
export const usersRouter = Router();
usersRouter.use(authenticate);

const publicUser = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
} as const;

// ---------------------------------------------------------------------------
//  Self profile (any authenticated user, owner or staff)
// ---------------------------------------------------------------------------

const profileSchema = z.object({ name: z.string().trim().min(1).max(120) });

/** PATCH /api/users/me — edit my own display name. */
usersRouter.patch("/me", async (req, res) => {
  const { name } = profileSchema.parse(req.body);
  const user = await prisma.user.update({
    where: { id: req.user!.sub },
    data: { name },
    select: publicUser,
  });
  await audit({ actorId: req.user!.sub, action: "USER_PROFILE_UPDATE", entity: "User", entityId: user.id, metadata: { name } });
  res.json({ user });
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8, "Password must be at least 8 characters").max(200),
});

/** POST /api/users/me/password — change my own password (verifies current). */
usersRouter.post("/me/password", async (req, res) => {
  const { currentPassword, newPassword } = passwordSchema.parse(req.body);
  const me = await prisma.user.findUnique({ where: { id: req.user!.sub } });
  if (!me) throw notFound("User not found");
  if (!(await verifyPassword(currentPassword, me.passwordHash))) throw badRequest("Current password is incorrect");

  await prisma.user.update({ where: { id: me.id }, data: { passwordHash: await hashPassword(newPassword) } });
  await audit({ actorId: me.id, action: "USER_PASSWORD_CHANGE", entity: "User", entityId: me.id });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
//  User administration (Owner only)
// ---------------------------------------------------------------------------

usersRouter.use(ownerOnly);

/** GET /api/users — list all users with their roles. */
usersRouter.get("/", async (_req, res) => {
  const users = await prisma.user.findMany({ orderBy: [{ isActive: "desc" }, { createdAt: "asc" }], select: publicUser });
  res.json({ users });
});

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8, "Password must be at least 8 characters").max(200),
  role: z.nativeEnum(Role).default(Role.STAFF),
});

/** POST /api/users — add a staff or owner user. */
usersRouter.post("/", async (req, res) => {
  const input = createSchema.parse(req.body);
  if (await prisma.user.findUnique({ where: { email: input.email } })) {
    throw badRequest("A user with that email already exists");
  }
  const user = await prisma.user.create({
    data: { name: input.name, email: input.email, role: input.role, passwordHash: await hashPassword(input.password) },
    select: publicUser,
  });
  await audit({ actorId: req.user!.sub, action: "USER_CREATE", entity: "User", entityId: user.id, metadata: { email: user.email, role: user.role } });
  res.status(201).json({ user });
});

/** Count active owners — used to prevent removing/demoting the last one. */
async function activeOwnerCount(): Promise<number> {
  return prisma.user.count({ where: { role: Role.OWNER, isActive: true } });
}

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    role: z.nativeEnum(Role).optional(),
    isActive: z.boolean().optional(),
    password: z.string().min(8).max(200).optional(),
  })
  .refine((d) => Object.keys(d).length > 0, "Nothing to update");

/** PATCH /api/users/:id — edit a user (name, role, active state, reset password). */
usersRouter.patch("/:id", async (req, res) => {
  const id = req.params.id ?? "";
  const input = updateSchema.parse(req.body);
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User not found");

  const isSelf = id === req.user!.sub;
  // Guard against locking the business out of owner access.
  const demoting = input.role === Role.STAFF && target.role === Role.OWNER;
  const deactivating = input.isActive === false && target.isActive;
  if ((demoting || deactivating) && target.role === Role.OWNER && (await activeOwnerCount()) <= 1) {
    throw forbidden("Cannot demote or deactivate the last active owner");
  }
  if (isSelf && (input.role === Role.STAFF || input.isActive === false)) {
    throw forbidden("You cannot demote or deactivate your own account");
  }

  const user = await prisma.user.update({
    where: { id },
    data: {
      name: input.name,
      role: input.role,
      isActive: input.isActive,
      passwordHash: input.password ? await hashPassword(input.password) : undefined,
    },
    select: publicUser,
  });
  await audit({
    actorId: req.user!.sub,
    action: "USER_UPDATE",
    entity: "User",
    entityId: id,
    metadata: { name: input.name, role: input.role, isActive: input.isActive, passwordReset: Boolean(input.password) },
  });
  res.json({ user });
});

/**
 * DELETE /api/users/:id — remove a staff user. Implemented as a soft
 * deactivation (isActive=false) because orders, payments, ledger and audit rows
 * reference users; a hard delete would orphan that history.
 */
usersRouter.delete("/:id", async (req, res) => {
  const id = req.params.id ?? "";
  if (id === req.user!.sub) throw forbidden("You cannot remove your own account");
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User not found");
  if (target.role === Role.OWNER && (await activeOwnerCount()) <= 1) {
    throw forbidden("Cannot remove the last active owner");
  }

  await prisma.user.update({ where: { id }, data: { isActive: false } });
  await audit({ actorId: req.user!.sub, action: "USER_DEACTIVATE", entity: "User", entityId: id, metadata: { email: target.email } });
  res.json({ ok: true });
});
