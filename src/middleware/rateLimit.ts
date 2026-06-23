import rateLimit from "express-rate-limit";

/**
 * Throttle for credential-checking endpoints (login, password re-confirm) to
 * blunt brute-force / credential-stuffing. Keyed by client IP — see the
 * `trust proxy` setting in app.ts so the real client IP (forwarded by the Next
 * proxy / reverse proxy) is used rather than the proxy's own address.
 *
 * 10 attempts per minute per IP is generous for humans, hostile to scripts.
 */
export const authLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  // Match the app's error shape ({ error, code }) so clients handle it uniformly.
  handler: (_req, res) =>
    res.status(429).json({
      error: "Too many attempts. Please wait a minute and try again.",
      code: "RATE_LIMITED",
    }),
});
