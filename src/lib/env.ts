function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function supabaseEnv() {
  return { url: required("SUPABASE_URL"), serviceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY") };
}

export function tiktokEnv() {
  return {
    appKey: required("TIKTOK_APP_KEY"),
    appSecret: required("TIKTOK_APP_SECRET"),
    serviceId: required("TIKTOK_SERVICE_ID"),
    authUrl: process.env.TIKTOK_AUTH_URL ?? "https://services.tiktokshop.com/open/authorize",
    tokenHost: (process.env.TIKTOK_TOKEN_HOST ?? "https://auth.tiktok-shops.com").replace(/\/$/, ""),
    apiHost: (process.env.TIKTOK_API_HOST ?? "https://open-api.tiktokglobalshop.com").replace(/\/$/, ""),
  };
}

export function tiktokConfigured(): boolean {
  return Boolean(process.env.TIKTOK_APP_KEY && process.env.TIKTOK_APP_SECRET && process.env.TIKTOK_SERVICE_ID);
}

/** Public base URL of this deployment (used to show the MCP endpoint). */
export function appUrl(request: Request): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return new URL(request.url).origin;
}
