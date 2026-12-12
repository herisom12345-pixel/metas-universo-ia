-- Esquema minimo da integracao Instagram Insights.
-- IF NOT EXISTS preserva as tabelas e os dados ja existentes em producao.
create table if not exists public.instagram_connections (
 id uuid primary key default gen_random_uuid(), instagram_user_id text not null unique,
 username text, access_token text not null, token_expires_at timestamptz,
 scopes text[] not null default '{}', connected_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create table if not exists public.instagram_oauth_states (
 state text primary key, expires_at timestamptz not null, created_at timestamptz not null default now()
);
create table if not exists public.instagram_insights_daily (
 id bigint generated always as identity primary key, instagram_user_id text not null,
 metric_date date not null, followers_count bigint, follows bigint, unfollows bigint,
 views bigint, reach bigint, profile_views bigint, raw jsonb not null default '{}'::jsonb,
 synced_at timestamptz not null default now(),
 constraint instagram_insights_daily_instagram_user_id_metric_date_key unique (instagram_user_id, metric_date)
);
create index if not exists instagram_insights_daily_date_idx on public.instagram_insights_daily (metric_date desc);
alter table public.instagram_connections enable row level security;
alter table public.instagram_oauth_states enable row level security;
alter table public.instagram_insights_daily enable row level security;
-- Sem politicas publicas: tokens e Insights sao acessados pela Edge Function com service role.
