import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { createBackendProxy } from "../api/backend.js";

const browserFetch = fetch;

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function listenProxy(t, settings) {
  const proxy = createBackendProxy(settings);
  return listen(t, async (req, res) => {
    const options = { method: req.method, headers: req.headers };
    if (req.method !== "GET" && req.method !== "HEAD") {
      options.body = Readable.toWeb(req);
      options.duplex = "half";
    }
    const response = await proxy(new Request(`http://localhost${req.url}`, options));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
}

test("rewritten API requests preserve the query, method, body, status and content type", async (t) => {
  const calls = [];
  const backend = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    if (req.method === "HEAD") return res.writeHead(200).end();
    if (req.method === "OPTIONS") return res.writeHead(204, { Allow: "GET, POST, PATCH" }).end();
    res.writeHead(req.method === "PATCH" ? 422 : 200, {
      "Content-Type": "application/json", "Set-Cookie": "backend_session=private",
      "Cache-Control": "public, max-age=3600", "Retry-After": "10",
    }).end('{"detail":"Backend response"}');
  });
  const { url } = await listenProxy(t, { env: { BACKEND_URL: backend.url } });
  const headers = {
    Accept: "application/json", "Content-Type": "application/json", "If-None-Match": '"world"',
    Authorization: "Bearer browser-only", Cookie: "frontend_session=private", "CF-Access-Client-Id": "fake",
    "CF-Access-Client-Secret": "fake", "X-Forwarded-Host": "elsewhere.invalid",
  };
  const query = "filter=a%20b&filter=a+b&empty=&encoded=%252f";
  const get = await fetch(`${url}/api/backend?${query}&__origin_path=world`, { headers });
  assert.equal(get.status, 200);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].path, `/api/world?${query}`);
  assert.equal(calls[0].headers.accept, "application/json");
  assert.equal(calls[0].headers["if-none-match"], '"world"');
  for (const name of ["authorization", "cookie", "cf-access-client-id", "cf-access-client-secret", "x-forwarded-host"]) {
    assert.equal(calls[0].headers[name], undefined);
  }
  assert.equal(get.headers.get("content-type"), "application/json");
  assert.equal(get.headers.get("set-cookie"), null);
  assert.equal(get.headers.get("cache-control"), "no-store");
  assert.equal(get.headers.get("retry-after"), "10");

  const post = await fetch(`${url}/api/backend?__origin_path=world%2Freset&seed=23`, { method: "POST" });
  assert.equal(post.status, 200);
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].path, "/api/world/reset?seed=23");
  assert.equal(calls[1].body.length, 0);

  const body = '{ "energy": 87 }\n';
  const patch = await fetch(`${url}/api/backend?__origin_path=agents%2Fagent-01%2Fstate`, { method: "PATCH", headers, body });
  assert.equal(calls[2].path, "/api/agents/agent-01/state");
  assert.equal(calls[2].method, "PATCH");
  assert.equal(calls[2].body.toString(), body);
  assert.equal(calls[2].headers["content-type"], "application/json");
  assert.equal(patch.status, 422);
  assert.deepEqual(await patch.json(), { detail: "Backend response" });

  const head = await fetch(`${url}/api/health`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(calls[3].path, "/api/health");
  const options = await fetch(`${url}/api/world`, { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("allow"), "GET, POST, PATCH");
});

test("blocks non-API paths, unsafe rewrite parameters, and unsupported methods before contacting the backend", async (t) => {
  let calls = 0;
  const backend = await listen(t, (_, res) => { calls++; res.end(); });
  const { url } = await listenProxy(t, { env: { BACKEND_URL: backend.url } });
  for (const path of [
    "/docs", "/api/backend", "/api/backend?__origin_path=..%2Fdocs",
    "/api/backend?__origin_path=%252e%252e%252Fdocs", "/api/backend?__origin_path=%5Cdocs",
    "/api/backend?__origin_path=https%3A%2F%2Fexample.invalid", "/api/backend?__origin_path=%2F%2Fexample.invalid",
    "/api/backend?__origin_path=health&__origin_path=world", "/api/world%2fstate",
  ]) {
    const result = await fetch(`${url}${path}`);
    assert.equal(result.status, 400, path);
    assert.deepEqual(await result.json(), { detail: "Invalid API path." });
  }
  const result = await fetch(`${url}/api/world`, { method: "DELETE" });
  assert.equal(result.status, 405);
  assert.equal(result.headers.get("allow"), "GET, HEAD, POST, PATCH, OPTIONS");
  assert.equal(calls, 0);
});

test("uses only configured Cloudflare credentials and fails closed on incomplete configuration", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async (target, options) => {
    assert.equal(target.href, "https://backend.example.invalid/api/health");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.get("cf-access-client-id"), "server-id");
    assert.equal(options.headers.get("cf-access-client-secret"), "server-secret");
    return new Response(null, { status: 204 });
  });
  const env = {
    BACKEND_URL: "https://backend.example.invalid",
    CF_ACCESS_CLIENT_ID: "server-id",
    CF_ACCESS_CLIENT_SECRET: "server-secret",
  };
  const { url } = await listenProxy(t, { env });
  const result = await browserFetch(`${url}/api/health`, { headers: { "CF-Access-Client-Secret": "client-secret" } });
  assert.equal(result.status, 204);
  assert.equal(result.headers.get("cf-access-client-secret"), null);

  for (const invalid of [
    { ...env, CF_ACCESS_CLIENT_SECRET: "" }, { ...env, BACKEND_URL: "http://127.0.0.1:9000" },
    { BACKEND_URL: "http://outside.example.invalid" }, { BACKEND_URL: "https://user@backend.example.invalid" },
    { BACKEND_URL: "https://backend.example.invalid/api" }, {},
  ]) {
    const proxy = await listenProxy(t, { env: invalid });
    const response = await browserFetch(`${proxy.url}/api/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { detail: "API proxy is unavailable." });
  }
  assert.equal(upstream.mock.callCount(), 1);
});

test("rewrites same-backend API redirects and blocks external redirects", async (t) => {
  const backend = await listen(t, (req, res) => {
    const location = req.url === "/api/world/" ? `http://${req.headers.host}/api/world?step=2` : "https://login.example.invalid/";
    res.writeHead(307, { Location: location }).end();
  });
  const { url } = await listenProxy(t, { env: { BACKEND_URL: backend.url } });
  const same = await fetch(`${url}/api/backend?__origin_path=world%2F`, { redirect: "manual" });
  assert.equal(same.status, 307);
  assert.equal(same.headers.get("location"), "/api/world?step=2");
  const outside = await fetch(`${url}/api/backend?__origin_path=health`, { redirect: "manual" });
  assert.equal(outside.status, 502);
  assert.equal(outside.headers.get("location"), null);
});

test("returns JSON errors for connection failures and responses that stall mid-body", async (t) => {
  const backend = await listen(t, (_, res) => res.writeHead(200, { "Content-Type": "application/json" }).write("{"));
  const { url } = await listenProxy(t, { env: { BACKEND_URL: backend.url }, timeoutMs: 200 });
  const timeout = await fetch(`${url}/api/backend?__origin_path=health`);
  assert.equal(timeout.status, 504);
  assert.deepEqual(await timeout.json(), { detail: "The API did not respond in time." });
  backend.server.close();
  backend.server.closeAllConnections();
  const unavailable = await fetch(`${url}/api/backend?__origin_path=health`);
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { detail: "Could not reach the API." });
});
