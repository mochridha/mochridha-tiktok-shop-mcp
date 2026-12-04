import { createHash, randomBytes } from "node:crypto";
import { db } from "./supabase";

const KEY_PREFIX = "tmcp_";

export type ApiKeyContext = {
  id: string;
  openId: string;
  shopIds: string[];
  label: string | null;
};

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Creates a read-only key for the given shops. The plaintext key is returned once and never stored. */
export async function createApiKey(input: { openId: string; shopIds: string[]; label: string | null }): Promise<string> {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  const { error } = await db()
    .from("tts_api_keys")
    .insert({
      key_hash: hashKey(key),
      key_prefix: key.slice(0, KEY_PREFIX.length + 6),
      label: input.label,
      open_id: input.openId,
      shop_ids: input.shopIds,
    });
  if (error) throw new Error(`Failed to create API key: ${error.message}`);
  return key;
}

/** Extracts the key from `Authorization: Bearer …`, `X-API-Key` or `?key=` (claude.ai connectors can't send headers). */
export function keyFromRequest(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const header = request.headers.get("x-api-key")?.trim();
  if (header) return header;
  return new URL(request.url).searchParams.get("key")?.trim() || null;
}

export async function verifyApiKey(key: string | null): Promise<ApiKeyContext | null> {
  if (!key?.startsWith(KEY_PREFIX)) return null;
  const { data, error } = await db()
    .from("tts_api_keys")
    .select("id, open_id, shop_ids, label, revoked_at")
    .eq("key_hash", hashKey(key))
    .maybeSingle();
  if (error || !data || data.revoked_at) return null;

  await db()
    .from("tts_api_keys")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", data.id)
    .then(undefined, () => undefined);

  return {
    id: data.id,
    openId: data.open_id,
    shopIds: (data.shop_ids as unknown[]).map(String),
    label: data.label,
  };
}

export async function revokeApiKey(key: string): Promise<boolean> {
  const { data, error } = await db()
    .from("tts_api_keys")
    .update({ revoked_at: new Date().toISOString() })
    .eq("key_hash", hashKey(key))
    .is("revoked_at", null)
    .select("id");
  if (error) throw new Error(`Failed to revoke API key: ${error.message}`);
  return (data?.length ?? 0) > 0;
}
