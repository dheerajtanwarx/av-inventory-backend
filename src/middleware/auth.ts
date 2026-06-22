import type { Request, Response, NextFunction } from "express";
import { Role } from "@prisma/client";
import { verifyToken, type JwtPayload } from "../lib/auth.js";
import { unauthorized, forbidden } from "../lib/errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

/** Requires a valid Bearer token; attaches req.user. */
export function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) throw unauthorized("Missing bearer token");
  try {
    req.user = verifyToken(header.slice(7));
    next();
  } catch {
    throw unauthorized("Invalid or expired token");
  }
}

/** Restricts a route to specific roles. Use after authenticate. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) throw unauthorized();
    if (!roles.includes(req.user.role)) throw forbidden("Insufficient role");
    next();
  };
}

/** Convenience: owner-only routes (cost price, margins, reports, adjustments). */
export const ownerOnly = requireRole(Role.OWNER);

/** True when the current request may see cost price & margin. */
export function canSeeCost(req: Request): boolean {
  return req.user?.role === Role.OWNER;
}
