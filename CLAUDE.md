# TikTok Shop MCP

Read-only remote MCP server for the TikTok Shop Open API (202309+ endpoints).
Next.js App Router on Vercel, Supabase Postgres (tables prefixed `tts_`). Same layout as shopee-mcp.

## Commands
- `npm test`: end-to-end tests; Supabase and TikTok are faked at the fetch level
- `npm run typecheck`, `npm run build`

## Conventions
- Every TikTok call from a tool goes through `call` in `src/lib/mcp-server.ts` (shop check, token refresh, audit log).
- Requests are signed in `src/lib/tiktok.ts` (`sign`). Don't build URLs by hand elsewhere.
- Read-only: `isReadRequest` only allows GET and POST to /search, /query, /list, /get paths.
- Secrets are only read server-side via `src/lib/env.ts`; never prefix them with `NEXT_PUBLIC_`.
- Schema changes go in a new `supabase/migrations/NNNN_*.sql`, idempotent.
