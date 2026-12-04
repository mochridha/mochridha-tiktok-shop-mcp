/**
 * End-to-end tests of the route handlers. Supabase's REST API and the TikTok
 * Shop API are faked at the fetch level, so signing, token refresh, the MCP
 * transport and access control all run for real.
 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, it } from "node:test";

process.env.SUPABASE_URL = "https://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.TIKTOK_APP_KEY = "appkey";
process.env.TIKTOK_APP_SECRET = "secret";
process.env.TIKTOK_SERVICE_ID = "7715211542799451912";
process.env.APP_URL = "https://app.test";

const KEY = "tmcp_testkey";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const nowS = () => Math.floor(Date.now() / 1000);

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let ttsCalls: { path: string; method: string; query: URLSearchParams; body: string; token: string | null }[];

function reset() {
  tables = {
    tts_api_keys: [{ id: "k1", key_hash: sha(KEY), open_id: "seller1", shop_ids: ["111", "222"], label: null, revoked_at: null }],
    tts_tokens: [
      { open_id: "seller1", access_token: "at-1", access_expires_at: nowS() + 86400, refresh_token: "rt-1", refresh_expires_at: nowS() + 864000 },
    ],
    tts_shops: [
      { shop_id: "111", open_id: "seller1", name: "Humblezing", region: "ID", code: "IDLC1", cipher: "cipher-111" },
      { shop_id: "333", open_id: "other", name: "Other", region: "ID", code: "X", cipher: "cipher-333" },
    ],
    tts_audit_log: [],
    tts_auth_requests: [],
  };
  ttsCalls = [];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function filterRows(rows: Row[], query: URLSearchParams): Row[] {
  return rows.filter((row) =>
    [...query.entries()].every(([col, expr]) => {
      if (["select", "on_conflict", "columns"].includes(col)) return true;
      if (expr.startsWith("eq.")) return String(row[col]) === expr.slice(3);
      if (expr.startsWith("in.(")) {
        const vals = expr.slice(4, -1).split(",").map((v) => v.replace(/^"|"$/g, ""));
        return vals.includes(String(row[col]));
      }
      if (expr === "is.null") return row[col] == null;
      return true;
    })
  );
}

async function fakeSupabase(url: URL, init: RequestInit): Promise<Response> {
  const table = url.pathname.replace("/rest/v1/", "");
  const rows = (tables[table] ??= []);
  const method = init.method ?? "GET";
  const wantsObject = new Headers(init.headers).get("accept")?.includes("vnd.pgrst.object");
  if (method === "GET") {
    const found = filterRows(rows, url.searchParams);
    return wantsObject ? (found[0] ? json(found[0]) : json({}, 406)) : json(found);
  }
  const body = JSON.parse(String(init.body ?? "{}"));
  if (method === "POST") {
    const items = Array.isArray(body) ? body : [body];
    const pk = { tts_tokens: "open_id", tts_shops: "shop_id" }[table];
    for (const item of items) {
      if (table === "tts_auth_requests") Object.assign(item, { id: `req-${rows.length + 1}`, created_at: new Date().toISOString(), consumed_at: null });
      if (pk) {
        const i = rows.findIndex((r) => r[pk] === item[pk]);
        if (i >= 0) rows.splice(i, 1);
      }
      rows.push(item);
    }
    if (url.searchParams.has("select")) return wantsObject ? json(items[0], 201) : json(items, 201);
    return new Response(null, { status: 201 });
  }
  if (method === "PATCH") {
    const found = filterRows(rows, url.searchParams);
    found.forEach((r) => Object.assign(r, body));
    if (wantsObject) return found[0] ? json(found[0]) : json({}, 406);
    return json(found);
  }
  return new Response(null, { status: 204 });
}

function fakeTikTok(url: URL, init: RequestInit): Response {
  const body = String(init.body ?? "");
  ttsCalls.push({ path: url.pathname, method: init.method ?? "GET", query: url.searchParams, body, token: new Headers(init.headers).get("x-tts-access-token") });
  if (url.pathname === "/api/v2/token/get" || url.pathname === "/api/v2/token/refresh") {
    return json({
      code: 0,
      message: "success",
      data: {
        access_token: url.pathname.endsWith("refresh") ? "at-new" : "at-code",
        access_token_expire_in: nowS() + 7 * 86400,
        refresh_token: "rt-new",
        refresh_token_expire_in: nowS() + 30 * 86400,
        open_id: "seller1",
        seller_name: "Humblezing",
      },
    });
  }
  if (url.pathname === "/authorization/202309/shops") {
    return json({ code: 0, message: "Success", data: { shops: [{ id: "111", name: "Humblezing", region: "ID", code: "IDLC1", cipher: "cipher-111" }] } });
  }
  return json({ code: 0, message: "Success", data: { orders: [], next_page_token: "" }, request_id: "r" });
}

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.hostname === "supabase.test") return fakeSupabase(url, init);
  if (url.hostname === "open-api.tiktokglobalshop.com" || url.hostname === "auth.tiktok-shops.com") return fakeTikTok(url, init);
  throw new Error(`Unexpected fetch to ${url}`);
}) as typeof fetch;

const { POST } = await import("../src/app/api/mcp/route");
const authStart = await import("../src/app/api/auth/start/route");
const authCallback = await import("../src/app/api/auth/callback/route");
const { sign } = await import("../src/lib/tiktok");
const { toUnix, isReadRequest } = await import("../src/lib/mcp-server");

let rpcId = 0;
async function rpc(key: string | null, method: string, params: unknown = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await POST(new Request("https://app.test/api/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) }));
  return { status: res.status, body: (await res.json()) as any };
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc(KEY, "tools/call", { name, arguments: args });
  assert.ok(body.result, `tools/call ${name} failed: ${JSON.stringify(body)}`);
  return body.result as { isError?: boolean; content: { text: string }[] };
}

describe("signing and helpers", () => {
  it("signs per the TikTok Shop algorithm", () => {
    const query = { timestamp: "1700000000", app_key: "appkey", shop_cipher: "c", access_token: "x", sign: "y" };
    const body = '{"a":1}';
    const expected = createHmac("sha256", "secret")
      .update("secret/order/202309/orders/searchapp_keyappkeyshop_cipherctimestamp1700000000" + body + "secret")
      .digest("hex");
    assert.equal(sign("/order/202309/orders/search", query, body, "secret"), expected);
  });

  it("reads Jakarta dates and keeps the end day inclusive", () => {
    assert.equal(toUnix("2026-12-01"), Date.parse("2026-11-30T17:00:00Z") / 1000);
    assert.equal(toUnix("2026-12-01", true) - toUnix("2026-12-01"), 86400);
    assert.equal(toUnix("1700000000"), 1700000000);
  });

  it("only allows read requests", () => {
    assert.ok(isReadRequest("GET", "/order/202309/orders"));
    assert.ok(isReadRequest("POST", "/order/202309/orders/search"));
    assert.ok(!isReadRequest("POST", "/product/202309/products/123/inventory/update"));
  });
});

describe("/api/mcp", () => {
  beforeEach(reset);

  it("rejects requests without a valid key", async () => {
    assert.equal((await rpc(null, "tools/list")).status, 401);
    assert.equal((await rpc("tmcp_nope", "tools/list")).status, 401);
  });

  it("lists orders with a signed request, the shop cipher and an audit row", async () => {
    const result = await callTool("list_orders", { shop_id: "111", from: "2026-12-01", to: "2026-12-03", order_status: "COMPLETED" });
    assert.ok(!result.isError, result.content[0].text);
    const c = ttsCalls.at(-1)!;
    assert.equal(c.path, "/order/202309/orders/search");
    assert.equal(c.method, "POST");
    assert.equal(c.token, "at-1");
    assert.equal(c.query.get("shop_cipher"), "cipher-111");
    const body = JSON.parse(c.body);
    assert.equal(body.order_status, "COMPLETED");
    assert.equal(body.create_time_lt - body.create_time_ge, 3 * 86400);
    const q = Object.fromEntries(c.query.entries());
    assert.equal(q.sign, sign(c.path, q, c.body, "secret"));
    assert.equal(tables.tts_audit_log[0].ok, true);
    assert.equal(tables.tts_audit_log[0].path, "/order/202309/orders/search");
  });

  it("refreshes a token that is about to expire", async () => {
    tables.tts_tokens[0].access_expires_at = nowS() + 60;
    const result = await callTool("get_order_details", { shop_id: "111", order_ids: ["A1"] });
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(ttsCalls[0].path, "/api/v2/token/refresh");
    assert.equal(ttsCalls[1].token, "at-new");
    assert.equal(tables.tts_tokens[0].access_token, "at-new");
  });

  it("refuses shops outside the key and write endpoints", async () => {
    const other = await callTool("get_product", { shop_id: "333", product_id: "1" });
    assert.ok(other.isError);
    assert.match(other.content[0].text, /not authorized/);
    const write = await callTool("call_api", { shop_id: "111", method: "POST", path: "/product/202309/products/1/inventory/update" });
    assert.ok(write.isError);
    assert.match(write.content[0].text, /read-only/);
    assert.equal(ttsCalls.length, 0);
  });
});

describe("auth flow", () => {
  beforeEach(reset);

  it("redirects to TikTok and mints a key on callback", async () => {
    const form = new FormData();
    form.set("label", "Humblezing");
    const start = await authStart.POST(new Request("https://app.test/api/auth/start", { method: "POST", body: form }));
    assert.equal(start.status, 303);
    const loc = new URL(start.headers.get("location")!);
    assert.equal(loc.hostname, "services.tiktokshop.com");
    assert.equal(loc.searchParams.get("service_id"), "7715211542799451912");
    const state = loc.searchParams.get("state")!;

    const res = await authCallback.GET(new Request(`https://app.test/api/auth/callback?code=abc&state=${state}`));
    const html = await res.text();
    assert.equal(res.status, 200, html);
    assert.match(html, /tmcp_/);
    assert.equal(tables.tts_tokens.find((t) => t.open_id === "seller1")?.access_token, "at-code");
    const key = tables.tts_api_keys.at(-1)!;
    assert.deepEqual(key.shop_ids, ["111"]);

    const again = await authCallback.GET(new Request(`https://app.test/api/auth/callback?code=abc&state=${state}`));
    assert.equal(again.status, 400);
  });
});
