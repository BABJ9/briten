create table if not exists public.aurapay_developer_api_keys (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id) on delete cascade,
 name text not null check(length(name) between 1 and 80),
 key_prefix text not null,
 key_hash text not null unique,
 scopes text[] not null default array['wallet:read','transactions:read']::text[],
 created_at timestamptz not null default now(),
 last_used_at timestamptz,
 expires_at timestamptz,
 revoked_at timestamptz
);
create index if not exists aurapay_developer_api_keys_user_created_idx on public.aurapay_developer_api_keys(user_id,created_at desc);
alter table public.aurapay_developer_api_keys enable row level security;
revoke all on public.aurapay_developer_api_keys from anon,authenticated;
grant all on public.aurapay_developer_api_keys to service_role;

alter table public.aurapay_kyc_checks add column if not exists full_name text;
alter table public.aurapay_kyc_checks add column if not exists phone text;
alter table public.aurapay_kyc_checks add column if not exists date_of_birth date;
alter table public.aurapay_kyc_checks add column if not exists residential_address text;
alter table public.aurapay_kyc_checks add column if not exists id_type text;
alter table public.aurapay_kyc_checks add column if not exists id_last4 text;
alter table public.aurapay_kyc_checks add column if not exists document_path text;
alter table public.aurapay_kyc_checks add column if not exists submitted_at timestamptz;
alter table public.aurapay_kyc_checks add column if not exists review_note text;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('aurapay-kyc','aurapay-kyc',false,10485760,array['image/jpeg','image/png','application/pdf'])
on conflict(id) do update set public=false,file_size_limit=10485760,allowed_mime_types=array['image/jpeg','image/png','application/pdf'];

drop policy if exists "Aurapay KYC documents owner upload" on storage.objects;
create policy "Aurapay KYC documents owner upload" on storage.objects for insert to authenticated
with check(bucket_id='aurapay-kyc' and (storage.foldername(name))[1]=(select auth.uid())::text);
drop policy if exists "Aurapay KYC documents owner read" on storage.objects;
create policy "Aurapay KYC documents owner read" on storage.objects for select to authenticated
using(bucket_id='aurapay-kyc' and (storage.foldername(name))[1]=(select auth.uid())::text);
drop policy if exists "Aurapay KYC documents owner update" on storage.objects;
create policy "Aurapay KYC documents owner update" on storage.objects for update to authenticated
using(bucket_id='aurapay-kyc' and (storage.foldername(name))[1]=(select auth.uid())::text)
with check(bucket_id='aurapay-kyc' and (storage.foldername(name))[1]=(select auth.uid())::text);
