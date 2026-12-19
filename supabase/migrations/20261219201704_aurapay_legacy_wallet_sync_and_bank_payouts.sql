-- Keep the existing NGN wallet/ledger and the new multi-currency layer in sync.
insert into public.aurapay_wallet_balances(user_id,currency,available,pending)
select user_id,'NGN',available_ngn,pending_ngn from public.aurapay_wallets
on conflict(user_id,currency) do nothing;

create or replace function public.aurapay_credit_deposit(p_reference text,p_provider_transaction_id text) returns jsonb language plpgsql security definer set search_path=public as $$
declare d public.aurapay_deposit_intents%rowtype;w public.aurapay_wallet_balances%rowtype;legacy public.aurapay_wallets%rowtype;legacy_entry uuid;
begin
 select * into d from public.aurapay_deposit_intents where reference=p_reference for update;
 if not found then raise exception 'Deposit reference not found';end if;
 if d.status='successful' then return jsonb_build_object('ok',true,'duplicate',true);end if;
 if d.status<>'pending' then raise exception 'Deposit is not pending';end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(d.user_id,d.currency) on conflict(user_id,currency) do nothing;
 update public.aurapay_wallet_balances set available=available+d.amount,updated_at=now() where user_id=d.user_id and currency=d.currency returning * into w;
 if d.currency='NGN' then
  insert into public.aurapay_wallets(user_id) values(d.user_id) on conflict(user_id) do nothing;
  select * into legacy from public.aurapay_wallets where user_id=d.user_id for update;
  insert into public.aurapay_wallet_ledger(user_id,reference,entry_type,available_delta,pending_delta,available_after,pending_after,note)
  values(d.user_id,'funding:'||d.reference,'funding_credit',d.amount,0,legacy.available_ngn+d.amount,legacy.pending_ngn,'Verified Flutterwave wallet funding')
  on conflict(reference) do nothing returning id into legacy_entry;
  if legacy_entry is null then raise exception 'Duplicate legacy funding reference';end if;
  update public.aurapay_wallets set available_ngn=available_ngn+d.amount,updated_at=now() where user_id=d.user_id returning * into legacy;
  update public.aurapay_wallet_ledger set available_after=legacy.available_ngn,pending_after=legacy.pending_ngn where id=legacy_entry;
 end if;
 update public.aurapay_deposit_intents set status='successful',provider_transaction_id=p_provider_transaction_id,verified_at=now() where id=d.id;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description,metadata)
 values(d.user_id,d.currency,'dep_'||d.reference,'deposit',d.amount,d.amount,w.available,'Flutterwave wallet deposit',jsonb_build_object('provider_transaction_id',p_provider_transaction_id));
 return jsonb_build_object('ok',true,'balance',w.available);
end $$;

create or replace function public.aurapay_internal_transfer(p_sender uuid,p_recipient_email text,p_currency text,p_amount numeric,p_reference text,p_note text default '') returns jsonb language plpgsql security definer set search_path=public,auth as $$
declare rid uuid;sender public.aurapay_wallet_balances%rowtype;recipient public.aurapay_wallet_balances%rowtype;ls public.aurapay_wallets%rowtype;lr public.aurapay_wallets%rowtype;
begin
 if p_amount<=0 or p_amount>100000000 then raise exception 'Invalid transfer amount';end if;
 select id into rid from auth.users where lower(email)=lower(trim(p_recipient_email)) limit 1;
 if rid is null then raise exception 'Recipient account not found';end if;
 if rid=p_sender then raise exception 'You cannot transfer to yourself';end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(p_sender,p_currency),(rid,p_currency) on conflict(user_id,currency) do nothing;
 select * into sender from public.aurapay_wallet_balances where user_id=p_sender and currency=p_currency for update;
 if sender.available<p_amount then raise exception 'Insufficient available balance';end if;
 update public.aurapay_wallet_balances set available=available-p_amount,updated_at=now() where user_id=p_sender and currency=p_currency returning * into sender;
 update public.aurapay_wallet_balances set available=available+p_amount,updated_at=now() where user_id=rid and currency=p_currency returning * into recipient;
 if p_currency='NGN' then
  insert into public.aurapay_wallets(user_id) values(p_sender),(rid) on conflict(user_id) do nothing;
  perform 1 from public.aurapay_wallets where user_id in (p_sender,rid) order by user_id for update;
  select * into ls from public.aurapay_wallets where user_id=p_sender;
  select * into lr from public.aurapay_wallets where user_id=rid;
  if ls.available_ngn<p_amount then raise exception 'Legacy NGN wallet balance is out of sync';end if;
  update public.aurapay_wallets set available_ngn=available_ngn-p_amount,updated_at=now() where user_id=p_sender returning * into ls;
  update public.aurapay_wallets set available_ngn=available_ngn+p_amount,updated_at=now() where user_id=rid returning * into lr;
  insert into public.aurapay_wallet_ledger(user_id,reference,entry_type,available_delta,pending_delta,available_after,pending_after,transfer_reference,note)
  values(p_sender,'int_out:'||p_reference,'adjustment',-p_amount,0,ls.available_ngn,ls.pending_ngn,p_reference,'Aurapay internal transfer sent'),
  (rid,'int_in:'||p_reference,'adjustment',p_amount,0,lr.available_ngn,lr.pending_ngn,p_reference,'Aurapay internal transfer received');
 end if;
 insert into public.aurapay_internal_transfers(sender_user_id,recipient_user_id,currency,amount,reference,note) values(p_sender,rid,p_currency,p_amount,p_reference,coalesce(p_note,''));
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description)
 values(p_sender,p_currency,'out_'||p_reference,'internal_transfer_out',p_amount,-p_amount,sender.available,'Transfer to '||p_recipient_email),(rid,p_currency,'in_'||p_reference,'internal_transfer_in',p_amount,p_amount,recipient.available,'Transfer received');
 return jsonb_build_object('ok',true,'balance',sender.available,'reference',p_reference);
end $$;

create or replace function public.aurapay_reserve_bill(p_user uuid,p_currency text,p_amount numeric,p_reference text,p_category text,p_biller_code text,p_item_code text,p_customer_id text) returns jsonb language plpgsql security definer set search_path=public as $$
declare w public.aurapay_wallet_balances%rowtype;legacy public.aurapay_wallets%rowtype;
begin
 if p_amount<=0 then raise exception 'Invalid bill amount';end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(p_user,p_currency) on conflict(user_id,currency) do nothing;
 select * into w from public.aurapay_wallet_balances where user_id=p_user and currency=p_currency for update;
 if w.available<p_amount then raise exception 'Insufficient available balance';end if;
 update public.aurapay_wallet_balances set available=available-p_amount,pending=pending+p_amount,updated_at=now() where user_id=p_user and currency=p_currency returning * into w;
 if p_currency='NGN' then
  insert into public.aurapay_wallets(user_id) values(p_user) on conflict(user_id) do nothing;
  select * into legacy from public.aurapay_wallets where user_id=p_user for update;
  if legacy.available_ngn<p_amount then raise exception 'Legacy NGN wallet balance is out of sync';end if;
  update public.aurapay_wallets set available_ngn=available_ngn-p_amount,pending_ngn=pending_ngn+p_amount,updated_at=now() where user_id=p_user returning * into legacy;
  insert into public.aurapay_wallet_ledger(user_id,reference,entry_type,available_delta,pending_delta,available_after,pending_after,note)
  values(p_user,'bill_reserve:'||p_reference,'bill_reserve',-p_amount,p_amount,legacy.available_ngn,legacy.pending_ngn,'Bill payment funds reserved');
 end if;
 insert into public.aurapay_bill_orders(user_id,currency,amount,reference,category,biller_code,item_code,customer_id) values(p_user,p_currency,p_amount,p_reference,p_category,p_biller_code,coalesce(p_item_code,''),p_customer_id);
 return jsonb_build_object('ok',true,'available',w.available,'pending',w.pending);
end $$;

create or replace function public.aurapay_settle_bill(p_reference text,p_provider_reference text,p_response jsonb) returns jsonb language plpgsql security definer set search_path=public as $$
declare b public.aurapay_bill_orders%rowtype;w public.aurapay_wallet_balances%rowtype;legacy public.aurapay_wallets%rowtype;
begin
 select * into b from public.aurapay_bill_orders where reference=p_reference for update;if not found then raise exception 'Bill order not found';end if;
 if b.status='successful' then return jsonb_build_object('ok',true,'duplicate',true);end if;
 if b.status not in ('reserved','pending') then raise exception 'Bill order cannot be settled';end if;
 update public.aurapay_wallet_balances set pending=pending-b.amount,updated_at=now() where user_id=b.user_id and currency=b.currency returning * into w;
 if b.currency='NGN' then
  update public.aurapay_wallets set pending_ngn=greatest(0,pending_ngn-b.amount),updated_at=now() where user_id=b.user_id returning * into legacy;
  insert into public.aurapay_wallet_ledger(user_id,reference,entry_type,available_delta,pending_delta,available_after,pending_after,note)
  values(b.user_id,'bill_settle:'||b.reference,'bill_settle',0,-b.amount,legacy.available_ngn,legacy.pending_ngn,'Flutterwave bill payment confirmed');
 end if;
 update public.aurapay_bill_orders set status='successful',provider_reference=p_provider_reference,provider_response=coalesce(p_response,'{}'::jsonb) where id=b.id;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description,metadata)
 values(b.user_id,b.currency,'bill_'||b.reference,'bill_payment',b.amount,0,w.available,'Bill payment',jsonb_build_object('provider_reference',p_provider_reference));
 return jsonb_build_object('ok',true,'balance',w.available);
end $$;

create or replace function public.aurapay_release_bill(p_reference text,p_response jsonb) returns jsonb language plpgsql security definer set search_path=public as $$
declare b public.aurapay_bill_orders%rowtype;w public.aurapay_wallet_balances%rowtype;legacy public.aurapay_wallets%rowtype;
begin
 select * into b from public.aurapay_bill_orders where reference=p_reference for update;if not found then raise exception 'Bill order not found';end if;
 if b.status='failed' then return jsonb_build_object('ok',true,'duplicate',true);end if;
 if b.status='successful' then raise exception 'Successful bill payment cannot be reversed here';end if;
 update public.aurapay_wallet_balances set available=available+b.amount,pending=pending-b.amount,updated_at=now() where user_id=b.user_id and currency=b.currency returning * into w;
 if b.currency='NGN' then
  update public.aurapay_wallets set available_ngn=available_ngn+b.amount,pending_ngn=greatest(0,pending_ngn-b.amount),updated_at=now() where user_id=b.user_id returning * into legacy;
  insert into public.aurapay_wallet_ledger(user_id,reference,entry_type,available_delta,pending_delta,available_after,pending_after,note)
  values(b.user_id,'bill_release:'||b.reference,'bill_release',b.amount,-b.amount,legacy.available_ngn,legacy.pending_ngn,'Failed bill payment funds released');
 end if;
 update public.aurapay_bill_orders set status='failed',provider_response=coalesce(p_response,'{}'::jsonb) where id=b.id;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(b.user_id,b.currency,'bill_release_'||b.reference,'reversal',b.amount,b.amount,w.available,'Bill payment failed; reserved funds released');
 return jsonb_build_object('ok',true,'balance',w.available);
end $$;

create or replace function public.aurapay_reserve_bank_transfer_v2(p_user_id uuid,p_reference text,p_idempotency_key text,p_account_number text,p_bank_code text,p_recipient_name text,p_amount numeric,p_narration text) returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;w public.aurapay_wallet_balances%rowtype;
begin
 r:=public.aurapay_reserve_transfer(p_user_id,p_reference,p_idempotency_key,p_account_number,p_bank_code,p_recipient_name,p_amount,p_narration);
 if coalesce((r->>'duplicate')::boolean,false) then return r;end if;
 insert into public.aurapay_wallet_balances(user_id,currency) values(p_user_id,'NGN') on conflict(user_id,currency) do nothing;
 update public.aurapay_wallet_balances set available=available-p_amount,pending=pending+p_amount,updated_at=now() where user_id=p_user_id and currency='NGN' and available>=p_amount returning * into w;
 if not found then raise exception 'NGN wallet mirror is out of sync';end if;
 insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(p_user_id,'NGN','bank_reserve_'||p_reference,'withdrawal_request',p_amount,-p_amount,w.available,'Bank payout reserved');
 return r;
end $$;

create or replace function public.aurapay_settle_bank_transfer_v2(p_reference text,p_status text,p_provider_reference text default null,p_note text default null) returns jsonb language plpgsql security definer set search_path=public as $$
declare r jsonb;t public.aurapay_transfers%rowtype;w public.aurapay_wallet_balances%rowtype;success_flag boolean;
begin
 select * into t from public.aurapay_transfers where reference=p_reference for update;if not found then return jsonb_build_object('updated',false,'not_found',true);end if;
 r:=public.aurapay_settle_transfer(p_reference,p_status,p_provider_reference,p_note);
 if not coalesce((r->>'updated')::boolean,false) then return r;end if;
 success_flag:=upper(coalesce(p_status,'')) in ('SUCCESS','SUCCESSFUL');
 if success_flag then
  update public.aurapay_wallet_balances set pending=greatest(0,pending-t.amount_ngn),updated_at=now() where user_id=t.user_id and currency='NGN' returning * into w;
  insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(t.user_id,'NGN','bank_settle_'||p_reference,'adjustment',t.amount_ngn,0,w.available,'Flutterwave bank transfer completed');
 else
  update public.aurapay_wallet_balances set available=available+t.amount_ngn,pending=greatest(0,pending-t.amount_ngn),updated_at=now() where user_id=t.user_id and currency='NGN' returning * into w;
  insert into public.aurapay_financial_ledger(user_id,currency,reference,entry_type,amount,available_delta,balance_after,description) values(t.user_id,'NGN','bank_release_'||p_reference,'reversal',t.amount_ngn,t.amount_ngn,w.available,'Failed bank transfer funds released');
 end if;
 return r;
end $$;

revoke all on function public.aurapay_reserve_bank_transfer_v2(uuid,text,text,text,text,text,numeric,text) from public,anon,authenticated;
revoke all on function public.aurapay_settle_bank_transfer_v2(text,text,text,text) from public,anon,authenticated;
grant execute on function public.aurapay_reserve_bank_transfer_v2(uuid,text,text,text,text,text,numeric,text) to service_role;
grant execute on function public.aurapay_settle_bank_transfer_v2(text,text,text,text) to service_role;