import { createHmac } from "node:crypto";
import { tiktokEnv } from "./env";
import { db } from "./supabase";

/** Refresh the access token when it has less than this many seconds left. */
const REFRESH_MARGIN_S = 60 * 60;

export class TikTokApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly data: unknown
  ) {
    super(message);
    this.name = "TikTokApiError";
  }
}

type Envelope<T> = { code: number; message: string; data?: T; request_id?: string };

export type TokenData = {
  access_token: string;
  access_token_expire_in: number; // unix seconds (absolute)
  refresh_token: string;
  refresh_token_expire_in: number; // unix seconds (absolute)
  open_id: string;
  seller_name?: string;
  seller_base_region?: string;
  granted_scopes?: string[];
};

export type ShopRow = { shop_id: string; open_id: string; name: string | null; region: string | null; code: string | null; cipher: string };

const nowS = () => Math.floor(Date.now() / 1000);

/**
 * TikTok Shop request signature (API version 202309+):
 * sorted query params (without sign / access_token) as key+value, prefixed with the
 * path, followed by the JSON body, wrapped in the app secret on both ends,
 * then HMAC-SHA256 with the app secret, hex.
 */
export function sign(path: string, query: Record<string, string>, body: string, appSecret: string): string {
  const params = Object.keys(query)
    .filter((k) => k !== "sign" && k !== "access_token")
    .sort()
    .map((k) => `${k}${query[k]}`)
    .join("");
  const base = `${appSecret}${path}${params}${body}${appSecret}`;
  return createHmac("sha256", appSecret).update(base).digest("hex");
}

async function parse<T>(res: Response): Promise<T> {
  const raw = await res.text();
  let json: Envelope<T>;
  try {
    json = JSON.parse(raw) as Envelope<T>;
  } catch {
    throw new TikTokApiError(`TikTok returned a non-JSON response (HTTP ${res.status})`, res.status, null, raw.slice(0, 500));
  }
  if (!res.ok || json.code !== 0) {
    throw new TikTokApiError(
      `TikTok API error ${json.code}: ${json.message} (request_id ${json.request_id ?? "-"})`,
      res.status,
      json.code ?? null,
      json
    );
  }
  return json.data as T;
}

// -----------------------------------------------------------------------------
// OAuth
// -----------------------------------------------------------------------------

export function authorizationUrl(state: string): string {
  const { authUrl, serviceId } = tiktokEnv();
  const url = new URL(authUrl);
  url.searchParams.set("service_id", serviceId);
  url.searchParams.set("state", state);
  return url.toString();
}

async function tokenCall(path: "/api/v2/token/get" | "/api/v2/token/refresh", params: Record<string, string>): Promise<TokenData> {
  const { appKey, appSecret, tokenHost } = tiktokEnv();
  const url = new URL(tokenHost + path);
  url.searchParams.set("app_key", appKey);
  url.searchParams.set("app_secret", appSecret);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return parse<TokenData>(await fetch(url, { method: "GET" }));
}

export function exchangeCode(code: string): Promise<TokenData> {
  return tokenCall("/api/v2/token/get", { auth_code: code, grant_type: "authorized_code" });
}

export async function storeToken(t: TokenData): Promise<void> {
  const { error } = await db()
    .from("tts_tokens")
    .upsert({
      open_id: t.open_id,
      seller_name: t.seller_name ?? null,
      seller_base_region: t.seller_base_region ?? null,
      access_token: t.access_token,
      access_expires_at: t.access_token_expire_in,
      refresh_token: t.refresh_token,
      refresh_expires_at: t.refresh_token_expire_in,
      updated_at: new Date().toISOString(),
    });
  if (error) throw new Error(`Failed to store TikTok token: ${error.message}`);
}

/** Returns a valid access token for the seller, refreshing it when close to expiry. */
export async function accessTokenFor(openId: string): Promise<string> {
  const { data, error } = await db()
    .from("tts_tokens")
    .select("open_id, access_token, access_expires_at, refresh_token, refresh_expires_at")
    .eq("open_id", openId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load TikTok token: ${error.message}`);
  if (!data) throw new Error("This seller is not authorized. Connect the shop again on the home page.");

  if (Number(data.access_expires_at) - nowS() > REFRESH_MARGIN_S) return data.access_token;

  if (Number(data.refresh_expires_at) <= nowS()) {
    throw new Error("The TikTok refresh token has expired. Connect the shop again on the home page.");
  }
  const fresh = await tokenCall("/api/v2/token/refresh", { refresh_token: data.refresh_token, grant_type: "refresh_token" });
  await storeToken({ ...fresh, open_id: fresh.open_id || openId });
  return fresh.access_token;
}

// -----------------------------------------------------------------------------
// Open API
// -----------------------------------------------------------------------------

export type ApiRequest = {
  method: "GET" | "POST";
  path: string; // e.g. /order/202309/orders/search
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  shopCipher?: string; // required for shop-level APIs
};

export async function callApi<T = unknown>(accessToken: string, req: ApiRequest): Promise<T> {
  const { appKey, appSecret, apiHost } = tiktokEnv();
  const query: Record<string, string> = { app_key: appKey, timestamp: String(nowS()) };
  if (req.shopCipher) query.shop_cipher = req.shopCipher;
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v !== undefined && v !== "") query[k] = String(v);
  }
  const body = req.method === "POST" ? JSON.stringify(req.body ?? {}) : "";
  query.sign = sign(req.path, query, body, appSecret);

  const url = new URL(apiHost + req.path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: req.method,
    headers: { "Content-Type": "application/json", "x-tts-access-token": accessToken },
    body: req.method === "POST" ? body : undefined,
  });
  return parse<T>(res);
}

/** Fetches the seller's authorized shops (with shop_cipher) and saves them. */
export async function syncShops(openId: string): Promise<ShopRow[]> {
  const token = await accessTokenFor(openId);
  const data = await callApi<{ shops?: { id: string; name: string; region: string; code: string; cipher: string }[] }>(token, {
    method: "GET",
    path: "/authorization/202309/shops",
  });
  const rows: ShopRow[] = (data.shops ?? []).map((s) => ({
    shop_id: String(s.id),
    open_id: openId,
    name: s.name ?? null,
    region: s.region ?? null,
    code: s.code ?? null,
    cipher: s.cipher,
  }));
  if (rows.length) {
    const { error } = await db()
      .from("tts_shops")
      .upsert(rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })));
    if (error) throw new Error(`Failed to store shops: ${error.message}`);
  }
  return rows;
}

/** Connection status for a seller: when the token was last stored and when it expires. */
export async function tokenStatus(openId: string): Promise<{ open_id: string; token_updated_at: string; access_expires_at: string } | null> {
  const { data } = await db()
    .from("tts_tokens")
    .select("open_id, updated_at, access_expires_at")
    .eq("open_id", openId)
    .maybeSingle();
  if (!data) return null;
  return {
    open_id: data.open_id,
    token_updated_at: new Date(data.updated_at).toISOString(),
    access_expires_at: new Date(Number(data.access_expires_at) * 1000).toISOString(),
  };
}

export async function loadShops(shopIds: string[]): Promise<ShopRow[]> {
  const { data, error } = await db()
    .from("tts_shops")
    .select("shop_id, open_id, name, region, code, cipher")
    .in("shop_id", shopIds);
  if (error) throw new Error(`Failed to load shops: ${error.message}`);
  return (data ?? []) as ShopRow[];
}
