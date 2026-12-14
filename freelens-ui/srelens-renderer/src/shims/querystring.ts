// Browser shim for node:querystring (Freelens' JsonApi serializes query
// parameters with querystring.stringify; arrays repeat the key).

export function stringify(obj: Record<string, unknown> | undefined | null, sep = "&", eq = "=", options?: { encodeURIComponent?: (s: string) => string }): string {
  if (!obj || typeof obj !== "object") return "";
  const encode = options?.encodeURIComponent ?? encodeURIComponent;
  const parts: string[] = [];

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item === undefined) continue;
      parts.push(encode(key) + eq + encode(String(item)));
    }
  }

  return parts.join(sep);
}

export function parse(input: string, sep = "&", eq = "="): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!input) return out;
  for (const part of input.split(sep)) {
    if (!part) continue;
    const at = part.indexOf(eq);
    const key = decodeURIComponent((at >= 0 ? part.slice(0, at) : part).replace(/\+/g, " "));
    const value = decodeURIComponent((at >= 0 ? part.slice(at + eq.length) : "").replace(/\+/g, " "));
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

export const escape = encodeURIComponent;
export const unescape = decodeURIComponent;

const querystring = { stringify, parse, escape, unescape };
export default querystring;
