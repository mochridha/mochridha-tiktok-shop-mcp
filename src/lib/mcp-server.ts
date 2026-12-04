import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ApiKeyContext } from "./api-keys";
import { db } from "./supabase";
import { summarizeByDay, summarizeOrders, type RawOrder } from "./summary";
import { accessTokenFor, callApi, loadShops, tokenStatus, TikTokApiError, type ApiRequest, type ShopRow } from "./tiktok";

const MAX_RESULT_CHARS = 600_000;
const DAY = 86_400;
const TZ_OFFSET = "+07:00"; // dates without a time are read as Asia/Jakarta

class ToolError extends Error {}

function text(value: unknown, compact = false): CallToolResult {
  let body = typeof value === "string" ? value : JSON.stringify(value, null, compact ? 0 : 2);
  if (body.length > MAX_RESULT_CHARS) {
    body =
      body.slice(0, MAX_RESULT_CHARS) +
      `\n\n[truncated ${body.length - MAX_RESULT_CHARS} characters — narrow the request, e.g. smaller page_size]`;
  }
  return { content: [{ type: "text", text: body }] };
}

function errorResult(err: unknown): CallToolResult {
  const message =
    err instanceof TikTokApiError
      ? `${err.message}\n${JSON.stringify(err.data)}`
      : err instanceof Error
        ? err.message
        : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

function safe<A>(fn: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (err) {
      return errorResult(err);
    }
  };
}

/**
 * Accepts unix seconds, YYYY-MM-DD (read in Asia/Jakarta) or any ISO timestamp.
 * For an end bound given as a bare date, the whole day is included.
 */
export function toUnix(value: string, endOfDay = false): number {
  const v = value.trim();
  if (/^\d{9,11}$/.test(v)) return Number(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const start = Math.floor(Date.parse(`${v}T00:00:00${TZ_OFFSET}`) / 1000);
    return endOfDay ? start + DAY : start;
  }
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new ToolError(`Cannot read the date "${value}". Use YYYY-MM-DD or unix seconds.`);
  return Math.floor(ms / 1000);
}

const READ_POST_SUFFIXES = ["/search", "/query", "/list", "/get"];

/** Read-only guard for the generic tool: GETs, plus POSTs whose path is a search/query. */
export function isReadRequest(method: "GET" | "POST", path: string): boolean {
  if (method === "GET") return true;
  return READ_POST_SUFFIXES.some((s) => path.endsWith(s));
}

export function createMcpServer(ctx: ApiKeyContext): McpServer {
  const server = new McpServer(
    { name: "tiktok-shop-mcp", version: "0.1.0" },
    {
      instructions: [
        "Read-only tools for a TikTok Shop seller, backed by the TikTok Shop Open API (versions 202309+).",
        `This key covers ${ctx.shopIds.length} shop(s); see list_shops.`,
        "Prefer the task-specific tools. For anything else use call_api with a documented read endpoint.",
        "Dates can be YYYY-MM-DD (Asia/Jakarta) or unix seconds. Amounts are strings in the shop currency.",
        "List tools return next_page_token; pass it back as page_token to get the next page.",
      ].join("\n"),
    }
  );

  const shopIdArg = z
    .string()
    .optional()
    .describe("Shop to act on. May be omitted when the key has exactly one shop (see list_shops).");
  const ro = { readOnlyHint: true } as const;

  async function resolveShop(shopId: string | undefined): Promise<ShopRow> {
    let id = shopId;
    if (id === undefined) {
      if (ctx.shopIds.length !== 1) throw new ToolError(`shop_id is required; this key has shops ${ctx.shopIds.join(", ")}.`);
      id = ctx.shopIds[0];
    }
    if (!ctx.shopIds.includes(id)) throw new ToolError(`Shop ${id} is not authorized for this key.`);
    const [shop] = await loadShops([id]);
    if (!shop) throw new ToolError(`Shop ${id} has no stored shop_cipher. Connect the shop again.`);
    return shop;
  }

  /** Every TikTok call goes through here: shop check, token refresh and audit log. */
  async function call(shopId: string | undefined, req: Omit<ApiRequest, "shopCipher">, shopScoped = true): Promise<unknown> {
    if (!isReadRequest(req.method, req.path)) {
      throw new ToolError("This connector is read-only: only GET and search/query POST endpoints are allowed.");
    }
    const shop = shopScoped ? await resolveShop(shopId) : null;
    const started = Date.now();
    let ok = false;
    let errorMessage: string | null = null;
    try {
      const token = await accessTokenFor(ctx.openId);
      const result = await callApi(token, { ...req, shopCipher: shop?.cipher });
      ok = true;
      return result;
    } catch (err) {
      errorMessage = err instanceof TikTokApiError ? `${err.message} ${JSON.stringify(err.data)}` : String(err);
      throw err;
    } finally {
      await db()
        .from("tts_audit_log")
        .insert({
          api_key_id: ctx.id,
          shop_id: shop?.shop_id ?? null,
          method: req.method,
          path: req.path,
          ok,
          error: errorMessage?.slice(0, 1000) ?? null,
          duration_ms: Date.now() - started,
        })
        .then(undefined, () => undefined);
    }
  }

  const page = {
    page_size: z.number().int().min(1).max(100).default(50),
    page_token: z.string().optional().describe("next_page_token from the previous page"),
  };

  server.registerTool(
    "list_shops",
    { title: "List shops", description: "Shops this key can access (id, name, region, code).", annotations: ro },
    safe(async () => {
      const shops = await loadShops(ctx.shopIds);
      const connection = await tokenStatus(ctx.openId);
      return text({ shops: shops.map(({ cipher: _c, open_id: _o, ...s }) => s), connection });
    })
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Search orders created (or updated) in a date range. Returns full order objects incl. line items, payment and status. Max 100 per page.",
      inputSchema: {
        shop_id: shopIdArg,
        from: z.string().describe("Start, e.g. 2026-12-01 or unix seconds"),
        to: z.string().describe("End (a bare date includes that whole day)"),
        time_field: z.enum(["create_time", "update_time"]).default("create_time"),
        order_status: z
          .enum(["UNPAID", "ON_HOLD", "AWAITING_SHIPMENT", "PARTIALLY_SHIPPING", "AWAITING_COLLECTION", "IN_TRANSIT", "DELIVERED", "COMPLETED", "CANCELLED"])
          .optional(),
        view: z.enum(["full", "summary", "daily"]).optional().describe("summary = same output as sales_summary (all pages, aggregated); daily = per-day breakdown for re-aggregating any range"),
        top_n: z.coerce.number().int().min(1).max(200).optional().describe("With view=summary: how many top products and SKUs to return"),
        ...page,
      },
      annotations: ro,
    },
    safe(async ({ shop_id, from, to, time_field, order_status, view, top_n, page_size, page_token }) => {
      if (view === "summary" || view === "daily") return text(await salesSummary(shop_id, from, to, top_n, view === "daily"), view === "summary");
      const prefix = time_field === "update_time" ? "update_time" : "create_time";
      return text(
        await call(shop_id, {
          method: "POST",
          path: "/order/202309/orders/search",
          query: { page_size, page_token, sort_field: time_field, sort_order: "DESC" },
          body: { [`${prefix}_ge`]: toUnix(from), [`${prefix}_lt`]: toUnix(to, true), ...(order_status ? { order_status } : {}) },
        })
      );
    })
  );

  async function salesSummary(shop_id: string | undefined, from: string, to: string, topN?: number, byDay = false) {
    const orders: RawOrder[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    let totalCount: number | null = null;
    do {
      const res = (await call(shop_id, {
        method: "POST",
        path: "/order/202309/orders/search",
        query: { page_size: 100, page_token: pageToken, sort_field: "create_time", sort_order: "ASC" },
        body: { create_time_ge: toUnix(from), create_time_lt: toUnix(to, true) },
      })) as { orders?: RawOrder[]; next_page_token?: string; total_count?: number };
      orders.push(...(res.orders ?? []));
      totalCount = res.total_count ?? totalCount;
      pageToken = res.next_page_token || undefined;
      pages++;
    } while (pageToken && pages < 50);
    return {
      range: { from, to, from_unix: toUnix(from), to_unix_exclusive: toUnix(to, true) },
      pulled_at: new Date().toISOString(),
      orders_fetched: orders.length,
      total_count: totalCount,
      truncated: Boolean(pageToken),
      ...(byDay ? summarizeByDay(orders) : summarizeOrders(orders, topN ? { products: topN, skus: topN } : undefined)),
    };
  }

  server.registerTool(
    "sales_summary",
    {
      title: "Sales summary",
      description:
        "Pulls every order created in a date range (all pages, up to 5,000 orders) and returns a compact report: totals, per day (WIB), per hour, status, payment method, province, courier, cancel reasons, top products and top SKUs. Use this instead of paging list_orders for reporting.",
      inputSchema: {
        shop_id: shopIdArg,
        from: z.string().describe("Start, e.g. 2026-12-01"),
        to: z.string().describe("End (a bare date includes that whole day)"),
        top_n: z.coerce.number().int().min(1).max(200).optional().describe("How many top products and SKUs to return (default 60 / 80)"),
        by_day: z.boolean().optional().describe("Return a per-day breakdown (products, SKUs, payment, province, hours, cancel reasons per WIB day) instead of one aggregate"),
      },
      annotations: ro,
    },
    safe(async ({ shop_id, from, to, top_n, by_day }) => text(await salesSummary(shop_id, from, to, top_n, by_day), !by_day))
  );

  server.registerTool(
    "get_order_details",
    {
      title: "Get order details",
      description: "Full details for up to 50 orders by id.",
      inputSchema: { shop_id: shopIdArg, order_ids: z.array(z.string()).min(1).max(50) },
      annotations: ro,
    },
    safe(async ({ shop_id, order_ids }) =>
      text(await call(shop_id, { method: "GET", path: "/order/202309/orders", query: { ids: order_ids.join(",") } }))
    )
  );

  server.registerTool(
    "list_products",
    {
      title: "List products",
      description: "Search the shop's products with their SKUs, prices and stock summary.",
      inputSchema: {
        shop_id: shopIdArg,
        status: z
          .enum(["ALL", "DRAFT", "PENDING", "FAILED", "ACTIVATE", "SELLER_DEACTIVATED", "PLATFORM_DEACTIVATED", "FREEZE", "DELETED"])
          .default("ACTIVATE"),
        seller_skus: z.array(z.string()).optional().describe("Filter by seller SKU codes, e.g. HBZ-AL-03-M"),
        ...page,
      },
      annotations: ro,
    },
    safe(async ({ shop_id, status, seller_skus, page_size, page_token }) =>
      text(
        await call(shop_id, {
          method: "POST",
          path: "/product/202309/products/search",
          query: { page_size, page_token },
          body: { status, ...(seller_skus?.length ? { seller_skus } : {}) },
        })
      )
    )
  );

  server.registerTool(
    "get_product",
    {
      title: "Get product",
      description: "Full product detail: SKUs, sales attributes (size/colour), prices, stock per warehouse.",
      inputSchema: { shop_id: shopIdArg, product_id: z.string() },
      annotations: ro,
    },
    safe(async ({ shop_id, product_id }) =>
      text(await call(shop_id, { method: "GET", path: `/product/202309/products/${encodeURIComponent(product_id)}` }))
    )
  );

  server.registerTool(
    "get_inventory",
    {
      title: "Get inventory",
      description: "Stock per SKU and warehouse for the given products or SKUs.",
      inputSchema: {
        shop_id: shopIdArg,
        product_ids: z.array(z.string()).max(100).optional(),
        sku_ids: z.array(z.string()).max(100).optional(),
      },
      annotations: ro,
    },
    safe(async ({ shop_id, product_ids, sku_ids }) => {
      if (!product_ids?.length && !sku_ids?.length) throw new ToolError("Give product_ids or sku_ids.");
      return text(
        await call(shop_id, {
          method: "POST",
          path: "/product/202309/inventory/search",
          body: product_ids?.length ? { product_ids } : { sku_ids },
        })
      );
    })
  );

  server.registerTool(
    "list_returns",
    {
      title: "List returns",
      description: "Return and refund requests created in a date range.",
      inputSchema: { shop_id: shopIdArg, from: z.string(), to: z.string(), ...page },
      annotations: ro,
    },
    safe(async ({ shop_id, from, to, page_size, page_token }) =>
      text(
        await call(shop_id, {
          method: "POST",
          path: "/return_refund/202309/returns/search",
          query: { page_size, page_token },
          body: { create_time_ge: toUnix(from), create_time_lt: toUnix(to, true) },
        })
      )
    )
  );

  server.registerTool(
    "list_statements",
    {
      title: "List settlement statements",
      description: "Payout statements (revenue, fees, settlement amount) in a date range.",
      inputSchema: { shop_id: shopIdArg, from: z.string(), to: z.string(), ...page },
      annotations: ro,
    },
    safe(async ({ shop_id, from, to, page_size, page_token }) =>
      text(
        await call(shop_id, {
          method: "GET",
          path: "/finance/202309/statements",
          query: {
            statement_time_ge: toUnix(from),
            statement_time_lt: toUnix(to, true),
            page_size,
            page_token,
            sort_field: "statement_time",
          },
        })
      )
    )
  );

  server.registerTool(
    "call_api",
    {
      title: "Call a read endpoint",
      description:
        "Call any read endpoint of the TikTok Shop Open API by path (see partner.tiktokshop.com/docv2). Allowed: GET, or POST to paths ending in /search, /query, /list or /get. shop_cipher, app_key, timestamp and sign are added automatically.",
      inputSchema: {
        shop_id: shopIdArg,
        method: z.enum(["GET", "POST"]),
        path: z
          .string()
          .regex(/^\/[a-z_]+\/\d{6}\/[A-Za-z0-9_/{}.-]+$/, "Path like /finance/202309/statements")
          .describe("e.g. /finance/202309/statements or /promotion/202309/activities/search"),
        query: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
        body: z.record(z.string(), z.unknown()).optional(),
        shop_scoped: z.boolean().default(true).describe("false only for seller-level paths like /authorization/202309/shops"),
      },
      annotations: ro,
    },
    safe(async ({ shop_id, method, path, query, body, shop_scoped }) =>
      text(await call(shop_id, { method, path, query, body }, shop_scoped))
    )
  );

  return server;
}
