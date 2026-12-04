import { createApiKey } from "@/lib/api-keys";
import { appUrl } from "@/lib/env";
import { escapeHtml, htmlPage } from "@/lib/html";
import { db } from "@/lib/supabase";
import { exchangeCode, storeToken, syncShops } from "@/lib/tiktok";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const REQUEST_TTL_MS = 15 * 60 * 1000;

function errorPage(message: string, status = 400): Response {
  return htmlPage(
    "Authorization failed",
    `<h1>Authorization failed</h1><p class="error">${escapeHtml(message)}</p><p><a href="/">Start over</a></p>`,
    status
  );
}

/**
 * TikTok Shop redirects here after the seller authorizes the app. Set this URL
 * (<APP_URL>/api/auth/callback) as the Redirect URL of the app in Partner Center.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return errorPage("Missing code or state in the redirect from TikTok Shop.");

  const { data: pending, error } = await db()
    .from("tts_auth_requests")
    .update({ consumed_at: new Date().toISOString() })
    .eq("id", state)
    .is("consumed_at", null)
    .gt("created_at", new Date(Date.now() - REQUEST_TTL_MS).toISOString())
    .select("label")
    .maybeSingle();
  if (error || !pending) return errorPage("This authorization link has expired or was already used. Start again from the home page.");

  let openId: string;
  let shopIds: string[];
  let sellerName = "";
  let scopes: string[] = [];
  try {
    const token = await exchangeCode(code);
    await storeToken(token);
    openId = token.open_id;
    sellerName = token.seller_name ?? "";
    scopes = token.granted_scopes ?? [];
    shopIds = (await syncShops(openId)).map((s) => s.shop_id);
  } catch (err) {
    return errorPage(`Token exchange with TikTok Shop failed: ${err instanceof Error ? err.message : String(err)}`, 502);
  }
  if (shopIds.length === 0) return errorPage("TikTok Shop returned no authorized shops for this seller.");

  const key = await createApiKey({ openId, shopIds, label: pending.label });
  const base = appUrl(request);
  const mcpUrl = `${base}/api/mcp`;
  const claudeAiUrl = `${base}/api/mcp/${encodeURIComponent(key)}`;

  return htmlPage(
    "Your TikTok Shop MCP key",
    `<h1>Shop connected</h1>
<p>Seller <b>${escapeHtml(sellerName || openId)}</b> · shops <b>${escapeHtml(shopIds.join(", "))}</b> · read only</p>
<p>Granted scopes (${scopes.length}): <code>${escapeHtml(scopes.join(", ") || "none reported")}</code></p>
<p>Already connected in Claude? Nothing else to do: the existing connector now uses this new authorization.</p>
<h2>Your API key</h2>
<p class="warning">Copy it now — it is shown only once and cannot be recovered.</p>
<pre class="secret">${escapeHtml(key)}</pre>
<h2>Use it in Claude (custom connector)</h2>
<p>Settings → Connectors → Add custom connector, and paste this URL (it contains the key, keep it private):</p>
<pre>${escapeHtml(claudeAiUrl)}</pre>
<h2>Other clients</h2>
<p>MCP endpoint: <code>${escapeHtml(mcpUrl)}</code> with header <code>Authorization: Bearer ${escapeHtml(key)}</code></p>
<p>Revoke any time:</p>
<pre>${escapeHtml(`curl -X POST ${base}/api/keys/revoke -H "Authorization: Bearer ${key}"`)}</pre>
<p><a href="/">Connect another shop</a></p>`
  );
}
