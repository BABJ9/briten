-- Aurapay-bm fintech foundation (additive; does not alter existing auth users or tables)
-- Apply only after reviewing the existing database schema and taking a backup.

create schema if not exists private;

create table if not exists public.aurapay_wallets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'pending' check (status in ('pending','active','frozen','closed')),
  provider_customer_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(user_id, currency)
);

create table if not exists private.aurapay_ledger_accounts (
  id uuid primary key default gen_random_uuid(),
  wallet_id uuid references public.aurapay_wallets(id) on delete restrict,
  code text not null unique,
  account_type text not null check (account_type in ('customer_liability','provider_clearing','platform_revenue','fee_revenue','suspense')),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now()
);

create table if not exists private.aurapay_ledger_transactions (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  kind text not null check (kind in ('deposit','withdrawal','transfer','fee','refund','fx_conversion','adjustment')),
  status text not null default 'pending' check (status in ('pending','posted','reversed','failed')),
  idempotency_key text unique,
  provider text,
  provider_reference text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  posted_at timestamptz
);

create table if not exists private.aurapay_ledger_entries (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references private.aurapay_ledger_transactions(id) on delete restrict,
  account_id uuid not null references private.aurapay_ledger_accounts(id) on delete restrict,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  direction text not null check (direction in ('debit','credit')),
  amount_minor bigint not null check (amount_minor > 0),
  created_at timestamptz not null default now()
);

create index if not exists aurapay_ledger_entries_tx_idx on private.aurapay_ledger_entries(transaction_id);
create index if not exists aurapay_ledger_accounts_wallet_idx on private.aurapay_ledger_accounts(wallet_id);

create table if not exists public.aurapay_payment_intents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  wallet_id uuid not null references public.aurapay_wallets(id) on delete restrict,
  provider text not null default 'flutterwave' check (provider = 'flutterwave'),
  tx_ref text not null unique,
  provider_transaction_id text unique,
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'pending' check (status in ('pending','successful','failed','expired','reversed')),
  checkout_url text,
  expires_at timestamptz,
  verified_at timestamptz,
  ledger_transaction_id uuid references private.aurapay_ledger_transactions(id) on delete restrict,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists aurapay_payment_intents_user_idx on public.aurapay_payment_intents(user_id, created_at desc);

create table if not exists private.aurapay_provider_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_key text not null,
  event_type text not null,
  payload jsonb not null,
  processing_status text not null default 'received' check (processing_status in ('received','processing','processed','failed','ignored')),
  attempts integer not null default 0,
  last_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique(provider, event_key)
);

create table if not exists public.aurapay_fx_quotes (
  id uuid primary key default gen_random_uuid(),
  base_currency char(3) not null,
  quote_currency char(3) not null,
  rate numeric(24,12) not null check (rate > 0),
  source text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  check (base_currency <> quote_currency)
);

create table if not exists private.aurapay_audit_logs (
  id bigint generated always as identity primary key,
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_type text not null check (actor_type in ('customer','admin','system','provider')),
  action text not null,
  resource_type text not null,
  resource_id text,
  request_id text,
  ip_hash text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.aurapay_wallets enable row level security;
alter table public.aurapay_payment_intents enable row level security;
alter table public.aurapay_fx_quotes enable row level security;

drop policy if exists "wallet owner reads own wallets" on public.aurapay_wallets;
create policy "wallet owner reads own wallets" on public.aurapay_wallets
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "payment owner reads own intents" on public.aurapay_payment_intents;
create policy "payment owner reads own intents" on public.aurapay_payment_intents
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "authenticated reads current fx quotes" on public.aurapay_fx_quotes;
create policy "authenticated reads current fx quotes" on public.aurapay_fx_quotes
  for select to authenticated using (expires_at > now());

-- No client INSERT/UPDATE/DELETE policies are intentionally created.
-- Financial writes must be performed by trusted server-side code after provider verification.
revoke all on schema private from public, anon, authenticated;
revoke all on all tables in schema private from public, anon, authenticated;
grant usage on schema private to service_role;
grant all on all tables in schema private to service_role;
grant select on public.aurapay_wallets, public.aurapay_payment_intents, public.aurapay_fx_quotes to authenticated;
