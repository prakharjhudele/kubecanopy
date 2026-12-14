// Browser shim for node:url (Freelens terminal-api builds its WebSocket URL
// with the legacy url.format(object) API).

const BrowserURL = globalThis.URL;
const BrowserURLSearchParams = globalThis.URLSearchParams;
export { BrowserURL as URL, BrowserURLSearchParams as URLSearchParams };

export function parse(input: string) {
  try {
    const parsed = new BrowserURL(input);
    return {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      host: parsed.host,
      pathname: parsed.pathname,
      search: parsed.search,
      query: parsed.search.replace(/^\?/, ""),
      hash: parsed.hash,
      href: parsed.href,
    };
  } catch {
    return { pathname: input, href: input };
  }
}

export function format(input: any): string {
  if (typeof input === "string") return input;
  if (input instanceof BrowserURL) return input.toString();
  if (!input || typeof input !== "object") return "";

  const protocol = String(input.protocol ?? "").replace(/:$/, "");
  const slashes = input.slashes ?? Boolean(input.hostname || input.host);
  const hostname = input.hostname ?? (input.host ? String(input.host).replace(/:\d+$/, "") : "");
  const port = input.port ? ":" + input.port : "";
  const pathname = input.pathname ?? "";
  let query = "";
  if (input.query && typeof input.query === "object") {
    const params = new BrowserURLSearchParams();
    for (const [key, value] of Object.entries(input.query)) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const serialized = params.toString();
    if (serialized) query = "?" + serialized;
  } else if (typeof input.search === "string" && input.search) {
    query = input.search.startsWith("?") ? input.search : "?" + input.search;
  }
  const hash = input.hash ? (String(input.hash).startsWith("#") ? input.hash : "#" + input.hash) : "";

  return protocol + ":" + (slashes ? "//" : "") + hostname + port + (pathname.startsWith("/") || !hostname ? pathname : "/" + pathname) + query + hash;
}

export function resolve(from: string, to: string): string {
  return new BrowserURL(to, from).toString();
}

export function pathToFileURL(filePath: string) {
  const normalized = filePath.replace(/\\/g, "/");
  return new BrowserURL("file://" + (normalized.startsWith("/") ? "" : "/") + encodeURI(normalized));
}

export function fileURLToPath(input: string | URL): string {
  const parsed = typeof input === "string" ? new BrowserURL(input) : input;
  return decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, "$1");
}

const url = { URL: BrowserURL, URLSearchParams: BrowserURLSearchParams, parse, format, resolve, pathToFileURL, fileURLToPath };
export default url;
