/** Domain error with an HTTP status — caught by the error middleware. */
export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (msg: string, code?: string) => new AppError(400, msg, code);
export const unauthorized = (msg = "Unauthorized") => new AppError(401, msg);
export const forbidden = (msg = "Forbidden") => new AppError(403, msg);
export const notFound = (msg = "Not found") => new AppError(404, msg);
export const conflict = (msg: string, code?: string) => new AppError(409, msg, code);

/** Raised when a sale/transfer would push available stock below zero. */
export const insufficientStock = (msg = "Insufficient stock") =>
  new AppError(409, msg, "INSUFFICIENT_STOCK");
