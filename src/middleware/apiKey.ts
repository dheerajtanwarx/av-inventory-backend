import type { Request, Response, NextFunction } from "express";
import { env } from "../lib/env.js";
import { unauthorized } from "../lib/errors.js";

/**
 * Auth for the storefront (website) integration. The website is a server, not a
 * logged-in user, so it authenticates with a shared API key sent as `x-api-key`
 * (configure STOREFRONT_API_KEY). Uses a constant-time-ish compare.
 */
export function requireApiKey(req: Request, _res: Response, next: NextFunction) {
  const provided = req.header("x-api-key") ?? "";
  if (!env.storefrontApiKey) throw unauthorized("Storefront API key is not configured on the server");
  if (provided.length !== env.storefrontApiKey.length || provided !== env.storefrontApiKey) {
    throw unauthorized("Invalid API key");
  }
  next();
}
