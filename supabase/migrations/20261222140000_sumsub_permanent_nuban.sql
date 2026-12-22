alter table public.aurapay_kyc_checks
  add column if not exists sumsub_external_user_id text,
  add column if not exists sumsub_applicant_id text,
  add column if not exists sumsub_review_status text,
  add column if not exists sumsub_review_result jsonb not null default '{}'::jsonb;

alter table public.aurapay_accounts
  add column if not exists account_type text not null default 'permanent';

alter table public.aurapay_accounts
  drop constraint if exists aurapay_accounts_account_type_check;
alter table public.aurapay_accounts
  add constraint aurapay_accounts_account_type_check
  check (account_type = 'permanent');

create unique index if not exists aurapay_one_ngn_permanent_account_per_user
  on public.aurapay_accounts(user_id)
  where asset = 'NGN' and account_number is not null and account_type = 'permanent';

create unique index if not exists aurapay_accounts_provider_account_id_unique
  on public.aurapay_accounts(provider, provider_account_id)
  where provider_account_id is not null;

create unique index if not exists aurapay_accounts_user_asset_unique
  on public.aurapay_accounts(user_id,asset);

create or replace function public.aurapay_credit_virtual_account_deposit(
  p_user_id uuid,
  p_reference text,
  p_amount numeric,
  p_currency text,
  p_provider_transaction_id text,
  p_originator_name text default null,
  p_originator_bank text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare inserted_id uuid;
begin
  if p_currency <> 'NGN' or p_amount <= 0 or p_provider_transaction_id is null or length(p_provider_transaction_id) < 1 then
    raise exception 'Invalid virtual account deposit details';
  end if;

  insert into public.aurapay_deposit_intents(user_id,currency,amount,reference,status,provider_transaction_id,verified_at)
  values(p_user_id,'NGN',p_amount,p_reference,'pending',p_provider_transaction_id,now())
  on conflict(provider_transaction_id) do nothing
  returning id into inserted_id;

  if inserted_id is null then
    return jsonb_build_object('ok',true,'duplicate',true);
  end if;

  return public.aurapay_credit_deposit(p_reference,p_provider_transaction_id);
end;
$$;

revoke all on function public.aurapay_credit_virtual_account_deposit(uuid,text,numeric,text,text,text,text) from public, anon, authenticated;
grant execute on function public.aurapay_credit_virtual_account_deposit(uuid,text,numeric,text,text,text,text) to service_role;
