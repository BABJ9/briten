alter table public.aurapay_deposit_intents drop constraint if exists aurapay_deposit_intents_amount_check;
alter table public.aurapay_deposit_intents add constraint aurapay_deposit_intents_amount_check check(amount>=1);
create or replace function public.aurapay_request_withdrawal(p_user uuid,p_currency text,p_amount numeric,p_bank_code text,p_account_number text,p_account_name text,p_reference text) returns jsonb language plpgsql security definer set search_path=public as $$
declare w public.aurapay_wallet_balances%rowtype;
begin
 if p_amount<=0 then raise exception 'Invalid amount';end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(p_user,p_currency) on conflict(user_id,currency) do nothing;
 select * into w from public.aurapay_wallet_balances where user_id=p_user and currency=p_currency for update;
 if w.available<p_amount then raise exception 'Insufficient available balance';end if;
 update public.aurapay_wallet_balances set available=available-p_amount,pending=pending+p_amount,updated_at=now() where user_id=p_user and currency=p_currency returning * into w;
 insert into public.aurapay_withdrawal_requests(user_id,currency,amount,bank_code,account_number,account_name,reference) values(p_user,p_currency,p_amount,p_bank_code,p_account_number,p_account_name,p_reference);
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(p_user,p_currency,'wd_'||p_reference,'withdrawal_request',p_amount,-p_amount,w.available,'Withdrawal request submitted for review');
 return jsonb_build_object('ok',true,'balance',w.available,'pending',w.pending,'status','pending_review');
end $$;
revoke all on function public.aurapay_request_withdrawal(uuid,text,numeric,text,text,text,text) from public,anon,authenticated;
grant execute on function public.aurapay_request_withdrawal(uuid,text,numeric,text,text,text,text) to service_role;