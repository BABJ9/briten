create table if not exists public.aurapay_bill_orders(id uuid primary key default gen_random_uuid(),user_id uuid not null references auth.users(id) on delete restrict,currency text not null,amount numeric(20,2) not null,reference text not null unique,category text not null,biller_code text not null,item_code text not null default '',customer_id text not null,status text not null default 'reserved' check(status in ('reserved','successful','pending','failed')),provider_reference text,provider_response jsonb not null default '{}'::jsonb,created_at timestamptz not null default now());
alter table public.aurapay_bill_orders enable row level security;
drop policy if exists "bill orders owner reads" on public.aurapay_bill_orders;
create policy "bill orders owner reads" on public.aurapay_bill_orders for select to authenticated using((select auth.uid())=user_id);
revoke insert,update,delete on public.aurapay_bill_orders from anon,authenticated;
grant select on public.aurapay_bill_orders to authenticated;
grant all on public.aurapay_bill_orders to service_role;
create or replace function public.aurapay_reserve_bill(p_user uuid,p_currency text,p_amount numeric,p_reference text,p_category text,p_biller_code text,p_item_code text,p_customer_id text) returns jsonb language plpgsql security definer set search_path=public as $$
declare w public.aurapay_wallet_balances%rowtype;
begin
 if p_amount<=0 then raise exception 'Invalid bill amount';end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(p_user,p_currency) on conflict(user_id,currency) do nothing;
 select * into w from public.aurapay_wallet_balances where user_id=p_user and currency=p_currency for update;
 if w.available<p_amount then raise exception 'Insufficient available balance';end if;
 update public.aurapay_wallet_balances set available=available-p_amount,pending=pending+p_amount,updated_at=now() where user_id=p_user and currency=p_currency returning * into w;
 insert into public.aurapay_bill_orders(user_id,currency,amount,reference,category,biller_code,item_code,customer_id) values(p_user,p_currency,p_amount,p_reference,p_category,p_biller_code,coalesce(p_item_code,''),p_customer_id);
 return jsonb_build_object('ok',true,'available',w.available,'pending',w.pending);
end $$;
create or replace function public.aurapay_settle_bill(p_reference text,p_provider_reference text,p_response jsonb) returns jsonb language plpgsql security definer set search_path=public as $$
declare b public.aurapay_bill_orders%rowtype;w public.aurapay_wallet_balances%rowtype;
begin
 select * into b from public.aurapay_bill_orders where reference=p_reference for update;if not found then raise exception 'Bill order not found';end if;
 if b.status='successful' then return jsonb_build_object('ok',true,'duplicate',true);end if;
 if b.status not in ('reserved','pending') then raise exception 'Bill order cannot be settled';end if;
 update public.aurapay_wallet_balances set pending=pending-b.amount,updated_at=now() where user_id=b.user_id and currency=b.currency returning * into w;
 update public.aurapay_bill_orders set status='successful',provider_reference=p_provider_reference,provider_response=coalesce(p_response,'{}'::jsonb) where id=b.id;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description,metadata) values(b.user_id,b.currency,'bill_'||b.reference,'bill_payment',b.amount,0,w.available,'Bill payment',jsonb_build_object('provider_reference',p_provider_reference));
 return jsonb_build_object('ok',true,'balance',w.available);
end $$;
create or replace function public.aurapay_release_bill(p_reference text,p_response jsonb) returns jsonb language plpgsql security definer set search_path=public as $$
declare b public.aurapay_bill_orders%rowtype;w public.aurapay_wallet_balances%rowtype;
begin
 select * into b from public.aurapay_bill_orders where reference=p_reference for update;if not found then raise exception 'Bill order not found';end if;
 if b.status='failed' then return jsonb_build_object('ok',true,'duplicate',true);end if;
 if b.status='successful' then raise exception 'Successful bill payment cannot be reversed here';end if;
 update public.aurapay_wallet_balances set available=available+b.amount,pending=pending-b.amount,updated_at=now() where user_id=b.user_id and currency=b.currency returning * into w;
 update public.aurapay_bill_orders set status='failed',provider_response=coalesce(p_response,'{}'::jsonb) where id=b.id;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(b.user_id,b.currency,'bill_release_'||b.reference,'reversal',b.amount,b.amount,w.available,'Bill payment failed; reserved funds released');
 return jsonb_build_object('ok',true,'balance',w.available);
end $$;
revoke all on function public.aurapay_reserve_bill(uuid,text,numeric,text,text,text,text,text) from public,anon,authenticated;
revoke all on function public.aurapay_settle_bill(text,text,jsonb) from public,anon,authenticated;
revoke all on function public.aurapay_release_bill(text,jsonb) from public,anon,authenticated;
grant execute on function public.aurapay_reserve_bill(uuid,text,numeric,text,text,text,text,text) to service_role;
grant execute on function public.aurapay_settle_bill(text,text,jsonb) to service_role;
grant execute on function public.aurapay_release_bill(text,jsonb) to service_role;