-- Multi-platform live streaming (YouTube + Facebook + TikTok). Stream keys are stored encrypted (AES-256-GCM,
-- same ENCRYPTION_KEY_HEX as OAuth tokens) and are only ever read by the API with the service role.
create table if not exists public.live_sessions (
 id uuid primary key default gen_random_uuid(),
 workspace_id uuid not null references public.workspaces(id) on delete cascade,
 created_by uuid not null references auth.users(id),
 title text not null check (char_length(title) between 1 and 100),
 description text not null default '' check (char_length(description) <= 5000),
 privacy text not null default 'public' check (privacy in ('public','unlisted','private')),
 status text not null default 'ready' check (status in ('ready','live','ending','ended','failed')),
 ingest_key_ciphertext text not null,
 error text,
 created_at timestamptz not null default now(),
 started_at timestamptz,
 ended_at timestamptz
);
create table if not exists public.live_destinations (
 id uuid primary key default gen_random_uuid(),
 session_id uuid not null references public.live_sessions(id) on delete cascade,
 workspace_id uuid not null references public.workspaces(id) on delete cascade,
 provider text not null check (provider in ('youtube','facebook','tiktok')),
 account_id uuid references public.social_accounts(id) on delete set null,
 status text not null default 'pending' check (status in ('pending','ready','live','ended','failed')),
 rtmp_url_ciphertext text,
 external_id text,
 watch_url text check (watch_url is null or watch_url ~ '^https://'),
 error text,
 created_at timestamptz not null default now(),
 unique (session_id, provider)
);
create index if not exists live_sessions_workspace_idx on public.live_sessions(workspace_id, created_at desc);
create index if not exists live_destinations_session_idx on public.live_destinations(session_id);
-- At most one active session per workspace (also protects against double-clicks and races).
create unique index if not exists live_one_active_per_workspace on public.live_sessions(workspace_id) where status in ('ready','live','ending');

-- Deny-by-default: no client policies, so only the API (service role) can read the ciphertext columns.
alter table public.live_sessions enable row level security;
alter table public.live_destinations enable row level security;
