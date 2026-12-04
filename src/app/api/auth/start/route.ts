import { tiktokConfigured } from "@/lib/env";
import { db } from "@/lib/supabase";
import { authorizationUrl } from "@/lib/tiktok";

export const runtime = "nodejs";

/** Form POST from the home page: remember the label, then send the seller to TikTok Shop. */
export async function POST(request: Request): Promise<Response> {
  if (!tiktokConfigured()) return new Response("TikTok app credentials are not configured on this server", { status: 500 });
  const form = await request.formData();
  const label = String(form.get("label") ?? "").trim().slice(0, 100) || null;

  const { data, error } = await db().from("tts_auth_requests").insert({ label }).select("id").single();
  if (error) return new Response(`Could not start authorization: ${error.message}`, { status: 500 });

  // TikTok redirects to the Redirect URL set in Partner Center with ?code=…&state=<this id>.
  return Response.redirect(authorizationUrl(data.id), 303);
}
