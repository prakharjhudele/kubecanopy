// Small HTTP/Status helpers shared by the fetch bridge (kube reads, writes,
// /api/* routes). Errors are Kubernetes Status-shaped objects so Freelens'
// KubeJsonApi/JsonApi turn them into its usual notifications.

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function jsonResponse(status: number, body: unknown): Response {
  // 204/205/304 responses must not carry a body.
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** JSON response whose body is already JSON text (avoids stringify + parse on the bridge). */
export function jsonTextResponse(status: number, text: string): Response {
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : text, {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** Parses a JSON body that may arrive as raw text from a Tauri command. */
export function parseJsonText(body: unknown): unknown {
  if (typeof body !== "string") return body;
  if (!body.trim()) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export function textResponse(status: number, text: string): Response {
  return new Response(status === 204 ? null : text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export function statusFailure(status: number, message: string, reason = "BridgeError"): Response {
  return jsonResponse(status, {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Failure",
    message,
    reason,
    code: status,
  });
}

const REASON_FOR_STATUS: Record<number, string> = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
  405: "MethodNotAllowed",
  409: "Conflict",
  410: "Gone",
  422: "Invalid",
  429: "TooManyRequests",
  500: "InternalError",
  501: "NotImplemented",
  502: "BadGateway",
  503: "ServiceUnavailable",
  504: "Timeout",
};

export function reasonForStatus(status: number): string {
  return REASON_FOR_STATUS[status] ?? (status >= 500 ? "InternalError" : "BridgeError");
}

/**
 * Best-effort HTTP status for an error string coming back from a srelens
 * capability. Capability errors wrap kube errors as text, so keyword mapping
 * is the most reliable signal available across the invoke boundary.
 */
export function statusForCapabilityError(message: string, fallback = 500): number {
  const text = message.toLowerCase();
  const explicit = /\b(400|401|403|404|405|409|410|422|429|500|501|502|503|504)\b/.exec(text);
  if (explicit) return Number(explicit[1]);
  // "helm not found on PATH" is a missing local tool, not a Kubernetes 404.
  if (text.includes("not found on path") || text.includes("no such file")) return fallback;
  if (text.includes("not found") || text.includes("notfound")) return 404;
  if (text.includes("forbidden")) return 403;
  if (text.includes("unauthorized") || text.includes("unauthenticated")) return 401;
  if (text.includes("already exists")) return 409;
  if (text.includes("conflict")) return 409;
  if (text.includes("timed out") || text.includes("timeout")) return 504;
  if (text.includes("invalid") || text.includes("missing field") || text.includes("required")) return 422;
  if (text.includes("not supported") || text.includes("unsupported")) return 400;
  return fallback;
}

export function capabilityErrorResponse(error: unknown, fallbackMessage?: string): Response {
  const raw = errorText(error);
  const message = fallbackMessage ? fallbackMessage + ": " + raw : raw;
  const status = statusForCapabilityError(message);
  return statusFailure(status, message, reasonForStatus(status));
}
