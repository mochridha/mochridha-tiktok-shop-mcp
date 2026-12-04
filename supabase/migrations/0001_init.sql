-- TikTok Shop MCP schema. Tables are prefixed tts_ so this can share a Supabase
-- project with shopee-mcp. Accessed only server-side with the service role key,
-- so RLS is enabled with no policies.

create table if not exists tts_auth_requests (
  id uuid primary key default gen_random_uuid(),
  label text,
  created_at timestamptz not null default now(),
  consumed_at timestamptz
);

-- One token pair per authorized seller (open_id). Refreshed automatically.
create table if not exists tts_tokens (
  open_id text primary key,
  seller_name text,
  seller_base_region text,
  access_token text not null,
  access_expires_at bigint not null,  -- unix seconds
  refresh_token text not null,
  refresh_expires_at bigint not null, -- unix seconds
  updated_at timestamptz not null default now()
);

-- Shops the seller authorized, with the shop_cipher every shop-level call needs.
create table if not exists tts_shops (
  shop_id text primary key,
  open_id text not null references tts_tokens (open_id) on delete cascade,
  name text,
  region text,
  code text,
  cipher text not null,
  updated_at timestamptz not null default now()
);

-- MCP API keys (read-only). Only the SHA-256 hash is stored.
create table if not exists tts_api_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash text not null unique,
  key_prefix text not null,
  label text,
  open_id text not null,
  shop_ids text[] not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table if not exists tts_audit_log (
  id bigint generated always as identity primary key,
  api_key_id uuid references tts_api_keys (id) on delete set null,
  shop_id text,
  method text not null,
  path text not null,
  ok boolean not null,
  error text,
  duration_ms integer,
  created_at timestamptz not null default now()
);

create index if not exists tts_audit_log_key_created_idx on tts_audit_log (api_key_id, created_at desc);

alter table tts_auth_requests enable row level security;
alter table tts_tokens enable row level security;
alter table tts_shops enable row level security;
alter table tts_api_keys enable row level security;
alter table tts_audit_log enable row level security;
