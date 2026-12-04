import { tiktokConfigured } from "@/lib/env";

export const dynamic = "force-dynamic";

export default function Home() {
  const ready = tiktokConfigured();
  return (
    <>
      <h1>TikTok Shop MCP</h1>
      <p className="lead">
        Let Claude read your TikTok Shop: orders, products, stock, returns and settlements. Read only.
      </p>
      <form method="post" action="/api/auth/start" className="card">
        <fieldset>
          <legend>Label (optional)</legend>
          <input type="text" name="label" maxLength={100} placeholder="e.g. Humblezing ID" />
        </fieldset>
        <button type="submit" disabled={!ready}>
          Connect with TikTok Shop
        </button>
        <p className="muted">
          {ready
            ? "You will sign in as the seller and authorize the app. Afterwards you get an API key for the MCP endpoint /api/mcp."
            : "Set TIKTOK_APP_KEY, TIKTOK_APP_SECRET and TIKTOK_SERVICE_ID on the server first."}
        </p>
      </form>
    </>
  );
}
