// Standard error shape for the whole suite:
// { "error": { "code": <snake_case>, "message": <string> } }

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (msg) => new HttpError(400, "validation_error", msg);
export const unauthorized = (msg = "authentication required") =>
  new HttpError(401, "unauthorized", msg);
export const notFound = (code, msg) => new HttpError(404, code, msg);

export function errorResponse(err) {
  if (err instanceof HttpError) {
    return jsonResponse(err.status, {
      error: { code: err.code, message: err.message },
    });
  }
  console.error(err);
  return jsonResponse(500, {
    error: { code: "internal_error", message: "internal error" },
  });
}

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
