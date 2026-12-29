const ROUTE_PARAM = "__origin_path";
const API_PATH = /^\/api\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "OPTIONS"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const REQUEST_HEADERS = [
  "accept", "accept-language", "content-type", "content-encoding", "if-match",
  "if-none-match", "if-modified-since", "if-unmodified-since",
];
const RESPONSE_HEADERS = [
  "allow", "content-type", "content-language", "content-disposition", "etag", "last-modified", "retry-after",
];
const RESPONSE_DEFAULTS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MAX_RESPONSE_BYTES = 4_500_000;

function backendConfig(env) {
  const origin = new URL(env.BACKEND_URL);
  const clientId = env.CF_ACCESS_CLIENT_ID?.trim();
  const clientSecret = env.CF_ACCESS_CLIENT_SECRET?.trim();
  const localHttp = origin.protocol === "http:" && LOOPBACK.has(origin.hostname) && !clientId && !clientSecret;
  if ((origin.protocol !== "https:" && !localHttp) || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash || Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error("Invalid backend configuration");
  }
  return { origin, clientId, clientSecret };
}

function apiLocation(requestUrl) {
  const { pathname, search } = new URL(requestUrl);
  const rawQuery = search.slice(1);
  // Vercel passes the captured path as a query parameter on the function URL.
  const routeParams = new URLSearchParams(rawQuery).getAll(ROUTE_PARAM);
  if (routeParams.length > 1) return null;

  const path = pathname === "/api/backend" ? `/api/${routeParams[0] ?? ""}` : pathname;
  if (!API_PATH.test(path)) return null;

  const query = routeParams.length
    ? rawQuery.split("&").filter((part) => !new URLSearchParams(part).has(ROUTE_PARAM)).join("&")
    : rawQuery;
  return query ? `${path}?${query}` : path;
}

function publicRedirect(location, target) {
  if (!URL.canParse(location, target)) return null;
  const redirect = new URL(location, target);
  if (redirect.origin !== target.origin || !API_PATH.test(redirect.pathname)) return null;
  return `${redirect.pathname}${redirect.search}`;
}

async function readBody(stream) {
  if (!stream) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("API response exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function errorResponse(method, status, detail, headers = {}) {
  return new Response(method === "HEAD" ? null : JSON.stringify({ detail }), {
    status,
    headers: { ...RESPONSE_DEFAULTS, "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function createBackendProxy({ env = process.env, timeoutMs = 25_000 } = {}) {
  return async function backendProxy(request) {
    const { method } = request;
    if (!METHODS.has(method)) {
      return errorResponse(method, 405, "Method not allowed.", { Allow: [...METHODS].join(", ") });
    }
    const location = apiLocation(request.url);
    if (!location) return errorResponse(method, 400, "Invalid API path.");

    let config;
    try {
      config = backendConfig(env);
    } catch {
      return errorResponse(method, 503, "API proxy is unavailable.");
    }

    const target = new URL(location, config.origin);
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      const headers = new Headers({ "Accept-Encoding": "identity" });
      for (const name of REQUEST_HEADERS) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      if (config.clientId) {
        headers.set("CF-Access-Client-Id", config.clientId);
        headers.set("CF-Access-Client-Secret", config.clientSecret);
      }
      const options = {
        method, headers, redirect: "manual", signal: AbortSignal.any([deadline, request.signal]),
      };
      if (request.body) {
        options.body = request.body;
        options.duplex = "half";
      }

      const upstream = await fetch(target, options);
      let redirect;
      if (REDIRECTS.has(upstream.status) && upstream.headers.has("location")) {
        redirect = publicRedirect(upstream.headers.get("location"), target);
        if (!redirect) {
          await upstream.body?.cancel();
          return errorResponse(method, 502, "The API returned an unsupported redirect.");
        }
      }

      // Complete the read before sending headers so body timeouts return a JSON 504 too.
      const body = await readBody(upstream.body);
      const responseHeaders = new Headers(RESPONSE_DEFAULTS);
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) responseHeaders.set(name, value);
      }
      if (redirect) responseHeaders.set("Location", redirect);
      return new Response(body, { status: upstream.status, headers: responseHeaders });
    } catch {
      if (deadline.aborted) return errorResponse(method, 504, "The API did not respond in time.");
      return errorResponse(method, 502, "Could not reach the API.");
    }
  };
}

export default { fetch: createBackendProxy() };
