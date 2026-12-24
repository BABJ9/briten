import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { verifyTransaction, verifyWebhookSignature, assertVerifiedPayment } from "./fintech/flutterwave.js";

const ROOT=path.dirname(fileURLToPath(import.meta.url)), PUBLIC=path.join(ROOT,"public"), PORT=Number(process.env.PORT||3000);
const SUPABASE_URL=(process.env.SUPABASE_URL||"").replace(/\/+$/,"");
const SUPABASE_PUBLISHABLE_KEY=process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY||"";
const SUPABASE_SECRET_KEY=process.env.SUPABASE_SECRET_KEY||"";
const CURRENCIES=(process.env.SUPPORTED_CURRENCIES||"NGN,GHS,USD,GBP,EUR").split(",").map(x=>x.trim().toUpperCase()).filter(x=>/^[A-Z]{3}$/.test(x));
const APP_URL=(process.env.APP_URL||"https://aurapay-bm.onrender.com").replace(/\/+$/,"");
async function createPermanentNuban(userId,identity){const existing=await db("aurapay_accounts?user_id=eq."+encodeURIComponent(userId)+"&asset=eq.NGN&account_type=eq.permanent&select=id,account_number,account_name,bank_name,provider_account_id");if(existing?.[0]?.account_number)return existing[0];const idType=String(identity.idType||"").toUpperCase(),idNumber=String(identity.idNumber||"").replace(/\D/g,"");if(!["NIN","BVN"].includes(idType)||idNumber.length!==11)throw new HttpError(400,"Enter a valid 11-digit NIN or BVN.");if(!userId)throw new HttpError(401,"Please sign in again.");const email=String(identity.email||"").trim(),first=String(identity.firstName||"").trim(),last=String(identity.lastName||"").trim(),phone=String(identity.phone||"").replace(/\s+/g,"");if(!email||!first||!last)throw new HttpError(400,"Enter your first and last name as they appear on your identity record.");const txRef=ref("APNUB"),payload={email,currency:"NGN",is_permanent:true,tx_ref:txRef,firstname:first,lastname:last,narration:"Aurapay customer account"};payload[idType==="NIN"?"nin":"bvn"]=idNumber;if(phone)payload.phonenumber=phone;env("FLW_SECRET_KEY");let response,result;try{response=await fetch("https://api.flutterwave.com/v3/virtual-account-numbers",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});result=await response.json().catch(()=>({}));}catch{throw new HttpError(502,"Identity verification is taking longer than expected. Please retry shortly.");}const data=result.data||{};if(!response.ok||result.status!=="success"||!data.account_number)throw new HttpError(422,"Your NIN/BVN could not be verified for a permanent account. Check the details and try again.");const row={user_id:userId,provider:"primary_payments",asset:"NGN",account_type:"permanent",provider_account_id:txRef,account_number:String(data.account_number),account_name:String(data.account_name||(first+" "+last)),bank_name:String(data.bank_name||""),metadata:{currency:"NGN",account_type:"permanent",provider_reference:String(data.flw_ref||""),tx_ref:txRef,identity_type:idType,identity_last4:idNumber.slice(-4),created_at:data.created_at||new Date().toISOString()}};const saved=await db("aurapay_accounts?on_conflict=user_id,asset",{method:"POST",headers:{Prefer:"resolution=merge-duplicates,return=representation"},body:JSON.stringify(row)});return saved?.[0]||row;}

class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
function send(res,status,data){res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"strict-origin-when-cross-origin"});res.end(JSON.stringify(data));}
async function body(req,limit=1e6){let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>limit)throw new HttpError(413,"Request is too large.");chunks.push(c);}try{return chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};}catch{throw new HttpError(400,"Invalid JSON body.");}}
function env(...keys){const m=keys.filter(k=>!process.env[k]);if(m.length)throw new HttpError(503,"Service configuration is incomplete: "+m.join(", "));}
async function userFrom(req){const token=(String(req.headers.authorization||"").match(/^Bearer\s+(.+)$/i)||[])[1];if(!token)throw new HttpError(401,"Please sign in.");env("SUPABASE_URL","SUPABASE_PUBLISHABLE_KEY");const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:"Bearer "+token},signal:AbortSignal.timeout(12000)});const u=await r.json().catch(()=>({}));if(!r.ok||!u.id)throw new HttpError(401,"Your session has expired. Sign in again.");return u;}
const apiKeyWindows=new Map();
async function developerKeyFrom(req,scope){
 const token=(String(req.headers.authorization||"").match(/^Bearer\s+(.+)$/i)||[])[1]||"";
 if(!token.startsWith("ap_live_"))throw new HttpError(401,"A valid Aurapay developer API key is required.");
 const digest=crypto.createHash("sha256").update(token).digest("hex");
 const rows=await db("aurapay_developer_api_keys?key_hash=eq."+digest+"&revoked_at=is.null&select=id,user_id,scopes,expires_at");
 const key=rows?.[0];if(!key)throw new HttpError(401,"The developer API key is invalid or revoked.");
 if(key.expires_at&&new Date(key.expires_at)<=new Date())throw new HttpError(401,"The developer API key has expired.");
 if(!Array.isArray(key.scopes)||!key.scopes.includes(scope))throw new HttpError(403,"This API key does not have the required permission.");
 const now=Date.now(),window=apiKeyWindows.get(key.id)||{start:now,count:0};if(now-window.start>60000){window.start=now;window.count=0;}window.count++;apiKeyWindows.set(key.id,window);if(window.count>60)throw new HttpError(429,"API rate limit exceeded. Try again in one minute.");
 if(window.count===1)db("aurapay_developer_api_keys?id=eq."+key.id,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({last_used_at:new Date().toISOString()})}).catch(()=>{});
 return key;
}

async function db(pathname,options={}){env("SUPABASE_URL","SUPABASE_SECRET_KEY");const r=await fetch(SUPABASE_URL+"/rest/v1/"+pathname,{...options,headers:{apikey:SUPABASE_SECRET_KEY,Authorization:"Bearer "+SUPABASE_SECRET_KEY,"Content-Type":"application/json",...(options.headers||{})},signal:AbortSignal.timeout(15000)});const raw=await r.text();let data;try{data=raw?JSON.parse(raw):null;}catch{data=raw;}if(!r.ok)throw new HttpError(502,"Database operation failed ("+r.status+").");return data;}
async function rpc(name,args){return db("rpc/"+name,{method:"POST",body:JSON.stringify(args)});}
function ref(prefix){return prefix+"_"+Date.now().toString(36)+"_"+crypto.randomBytes(7).toString("hex");}
function amount(v){const n=Number(v);if(!Number.isFinite(n)||n<=0||n>100000000||Math.abs(Math.round(n*100)-n*100)>1e-7)throw new HttpError(400,"Enter a valid amount with up to 2 decimal places.");return n;}
function currency(v){const c=String(v||"NGN").toUpperCase();if(!CURRENCIES.includes(c))throw new HttpError(400,"That currency is not enabled.");return c;} 
async function reconcileBill(reference,providerTxRef=""){
 const orders=await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference)+"&select=reference,user_id,currency,amount,customer_id,status,provider_reference,provider_response");
 const order=orders?.[0];if(!order)return "not_found";if(order.status==="successful"||order.status==="failed")return order.status;
 if(String(order.provider_reference||"").startsWith("CK:")){
  const requestId=String(order.provider_reference).slice(3);
  try{const result=await clubKonnectGet("APIQueryV1.asp",{RequestID:requestId});const status=String(result.status||result.orderstatus||"").toUpperCase();
   if(status==="ORDER_COMPLETED"||String(result.statuscode)==="200"){await rpc("aurapay_settle_bill",{p_reference:reference,p_provider_reference:String(result.orderid||requestId),p_response:result});return "successful";}
   if(["ORDER_FAILED","ORDER_CANCELLED","ORDER_REVERSED"].includes(status)||String(result.statuscode)==="300"){await rpc("aurapay_release_bill",{p_reference:reference,p_response:result});return "failed";}
  }catch{}
  return "pending";
 }
 const txRef=providerTxRef||order.provider_reference||"";
 if(txRef){const sr=await fetch("https://api.flutterwave.com/v3/bills/"+encodeURIComponent(txRef)+"?verbose=1",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const sd=await sr.json().catch(()=>({}));if(!sr.ok||sd.status!=="success"||sd.data?.tx_ref!==txRef)return "pending";}
 const hr=await fetch("https://api.flutterwave.com/v3/bills/history?reference="+encodeURIComponent(reference)+"&country=NG",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});
 const hd=await hr.json().catch(()=>({}));if(!hr.ok||hd.status!=="success")return "pending";
 const match=(hd.data||[]).find(x=>x.customer_reference===reference||(!reference&&x.tx_ref===txRef));if(!match)return "pending";
 const status=String(match.status||"").toLowerCase();
 if(status==="successful"&&String(match.currency||"NGN")==="NGN"&&Math.abs(Number(match.amount)-Number(order.amount))<0.01&&(!txRef||match.tx_ref===txRef)){await rpc("aurapay_settle_bill",{p_reference:reference,p_provider_reference:String(match.tx_ref||txRef),p_response:match});return "successful";}
 if(status==="failed"||status==="reversed"){await rpc("aurapay_release_bill",{p_reference:reference,p_response:match});return status;}
 return "pending";
}

async function requireVerifiedKyc(userId){const rows=await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(userId)+"&select=status,verified_at");if(rows?.[0]?.status!=="verified"||!rows?.[0]?.verified_at)throw new HttpError(403,"Complete identity verification before using wallet and payment features.");}
async function clubKonnectGet(endpoint,params={}){
 env("CLUBKONNECT_USERID","CLUBKONNECT_API_KEY");
 const u=new URL("https://www.nellobytesystems.com/"+endpoint);
 for(const [k,v] of Object.entries({UserID:process.env.CLUBKONNECT_USERID,APIKey:process.env.CLUBKONNECT_API_KEY,...params}))if(v!==undefined&&v!==null&&String(v)!=="")u.searchParams.set(k,String(v));
 let r,d;try{r=await fetch(u,{headers:{Accept:"application/json"},signal:AbortSignal.timeout(18000)});d=await r.json().catch(()=>({}));}catch{throw new HttpError(502,"Bill provider is temporarily unreachable.");}
 if(!r.ok||String(d.status||"").toUpperCase()==="ERROR"||String(d.statuscode||"").toUpperCase()==="INVALID_CREDENTIALS")throw new HttpError(502,"The selected service is temporarily unavailable. Please try again later.");
 return d;
}
async function nowpayments(pathname,options={}){env("NOWPAYMENTS_API_KEY");let r,d;try{r=await fetch("https://api.nowpayments.io"+pathname,{...options,headers:{"x-api-key":process.env.NOWPAYMENTS_API_KEY,"Content-Type":"application/json",...(options.headers||{})},signal:AbortSignal.timeout(20000)});d=await r.json().catch(()=>({}));}catch{throw new HttpError(502,"NOWPayments is temporarily unreachable.");}if(!r.ok)throw new HttpError(r.status===400?400:502,d.message||d.error||"NOWPayments request could not be completed.");return d;}
function sortedJson(value){if(Array.isArray(value))return value.map(sortedJson);if(value&&typeof value==="object")return Object.keys(value).sort().reduce((o,k)=>(o[k]=sortedJson(value[k]),o),{});return value;}
function verifyNowpaymentsIpn(payload,signature){if(!process.env.NOWPAYMENTS_IPN_SECRET||!signature)return false;const expected=crypto.createHmac("sha512",process.env.NOWPAYMENTS_IPN_SECRET).update(JSON.stringify(sortedJson(payload))).digest("hex");try{return crypto.timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(String(signature),"hex"));}catch{return false;}}
function cleanProviderName(v){return String(v||"").normalize("NFKD").replace(/[^a-z0-9]/gi,"").toLowerCase();}

async function api(req,res,url){
 if(url.pathname==="/api/health"&&req.method==="GET")return send(res,200,{ok:true,app:"Aurapay-bm",status:"ready",configured:{supabase:Boolean(SUPABASE_URL&&SUPABASE_PUBLISHABLE_KEY&&SUPABASE_SECRET_KEY),identity:Boolean(process.env.FLW_SECRET_KEY),payments:Boolean(process.env.FLW_SECRET_KEY&&process.env.FLW_SECRET_HASH),currencies:CURRENCIES}});

 if(url.pathname==="/api/kyc/flutterwave/callback"&&req.method==="GET"){
  const reference=String(url.searchParams.get("reference")||url.searchParams.get("ref")||"");
  const callbackUserId=String(url.searchParams.get("user_id")||"");
  const checks=callbackUserId?await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(callbackUserId)+"&provider=eq.flutterwave_bvn_consent&select=user_id,full_name,phone,id_type,status,provider_reference"):reference?await db("aurapay_kyc_checks?provider_reference=eq."+encodeURIComponent(reference)+"&select=user_id,full_name,phone,id_type,status,provider_reference"):[];
  const check=checks?.[0];const consentReference=reference||String(check?.provider_reference||"");if(!check||!consentReference||check.status==="verified"){res.writeHead(302,{Location:APP_URL+"/kyc?identity="+(check?"verified":"pending")});return res.end();}
  try{
   env("FLW_SECRET_KEY");
   const vr=await fetch("https://api.flutterwave.com/v3/bvn/verifications/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,Accept:"application/json"},signal:AbortSignal.timeout(18000)});
   const vd=await vr.json().catch(()=>({})),record=vd.data||{},bvn=record.bvn_data||record;
   const idNumber=String(bvn.bvn||"").replace(/\D/g,"");
   const [given,surname]=String(check.full_name||"").trim().split(/\s+/,2);
   const firstMatches=[record.first_name,bvn.firstName,bvn.first_name].some(x=>cleanProviderName(given)===cleanProviderName(x));
   const lastMatches=[record.last_name,bvn.surname,bvn.lastName,bvn.last_name].some(x=>cleanProviderName(surname)===cleanProviderName(x));
   if(!vr.ok||vd.status!=="success"||String(record.status||"").toUpperCase()!=="COMPLETED"||idNumber.length!==11||!firstMatches||!lastMatches)throw new Error("BVN consent or name matching could not be confirmed.");
   const authUserResponse=await fetch(SUPABASE_URL+"/auth/v1/admin/users/"+encodeURIComponent(check.user_id),{headers:{apikey:SUPABASE_SECRET_KEY,Authorization:"Bearer "+SUPABASE_SECRET_KEY},signal:AbortSignal.timeout(12000)});
   const authUser=await authUserResponse.json().catch(()=>({}));
   const account=await createPermanentNuban(check.user_id,{idType:"BVN",idNumber,email:authUser.email||"",firstName:given,lastName:surname,phone:check.phone||""});
   const now=new Date().toISOString();
   await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(check.user_id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"verified",provider:"flutterwave_bvn_consent",verified_at:now,review_note:null,updated_at:now})});
   res.writeHead(302,{Location:APP_URL+"/kyc?identity=verified"});return res.end();
  }catch(e){await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(check.user_id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",review_note:"BVN consent or matching could not be confirmed. Please retry.",updated_at:new Date().toISOString()})}).catch(()=>{});res.writeHead(302,{Location:APP_URL+"/kyc?identity=pending"});return res.end();}
 }

 if(url.pathname==="/api/webhooks/nowpayments"&&req.method==="POST"){
  const payload=await body(req),signature=String(req.headers["x-nowpayments-sig"]||"");
  if(!verifyNowpaymentsIpn(payload,signature))throw new HttpError(401,"Invalid NOWPayments notification signature.");
  const paymentId=String(payload.payment_id||payload.id||""),orderId=String(payload.order_id||"");
  if(paymentId||orderId){
   const filters=paymentId?"provider_payment_id=eq."+encodeURIComponent(paymentId):"order_id=eq."+encodeURIComponent(orderId);
   const rows=await db("aurapay_nowpayments_orders?"+filters+"&select=id,reference,user_id,order_id,provider_payment_id,status,price_amount,price_currency");
   const order=rows?.[0];
   if(order&&(!orderId||order.order_id===orderId)&&(!payload.price_amount||Math.abs(Number(payload.price_amount)-Number(order.price_amount))<0.0000001)&&(!payload.price_currency||String(payload.price_currency).toLowerCase()===String(order.price_currency).toLowerCase())){
    await db("aurapay_nowpayments_orders?id=eq."+order.id,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:String(payload.payment_status||payload.payout_status||"updated").toLowerCase(),provider_payload:payload,updated_at:new Date().toISOString()})});
   }
  }
  return send(res,200,{received:true});
 }
 if(url.pathname==="/api/webhooks/flutterwave"&&req.method==="POST"){if(!verifyWebhookSignature(req.headers))throw new HttpError(401,"Invalid webhook signature.");const payload=await body(req);const txId=payload.data?.id;if(txId&&payload.event==="charge.completed"){const tx=await verifyTransaction(String(txId));if(tx.status==="successful"&&tx.currency==="NGN"){const accountRows=await db("aurapay_accounts?provider=eq.primary_payments&provider_account_id=eq."+encodeURIComponent(String(tx.tx_ref||""))+"&asset=eq.NGN&select=user_id,account_number");const account=accountRows?.[0];if(account){assertVerifiedPayment(tx,{txRef:String(tx.tx_ref),amountMinor:1,currency:"NGN"});const depositRef="VAD_"+String(txId);await rpc("aurapay_credit_virtual_account_deposit",{p_user_id:account.user_id,p_reference:depositRef,p_amount:Number(tx.amount),p_currency:"NGN",p_provider_transaction_id:String(txId),p_originator_name:String(payload.meta_data?.originatorname||""),p_originator_bank:String(payload.meta_data?.bankname||"")});}}}const transferPayload=payload.data||payload.transfer||{};if((payload.event==="transfer.completed"||payload["event.type"]==="Transfer")&&transferPayload.id&&transferPayload.reference){const found=await db("aurapay_transfers?reference=eq."+encodeURIComponent(String(transferPayload.reference))+"&select=reference,status,provider_transfer_id,amount_ngn,recipient_account_number,recipient_bank_code");const order=found?.[0];if(order&&order.status==="processing"){const vr=await fetch("https://api.flutterwave.com/v3/transfers/"+encodeURIComponent(String(transferPayload.id)),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const vd=await vr.json().catch(()=>({}));const t=vd.data;if(vr.ok&&t&&t.reference===order.reference&&t.currency==="NGN"&&String(t.account_number)===order.recipient_account_number&&String(t.bank_code)===order.recipient_bank_code&&Number(t.amount)>=Number(order.amount_ngn)&&["SUCCESSFUL","SUCCESS","FAILED","REVERSED"].includes(String(t.status).toUpperCase())){await rpc("aurapay_settle_bank_transfer_v2",{p_reference:order.reference,p_status:String(t.status).toUpperCase(),p_provider_reference:String(t.reference),p_note:t.complete_message||"payment provider webhook verified"});}}}const crossRef=String(transferPayload.reference||"");if(crossRef){const fxRows=await db("aurapay_crossborder_transfers?reference=eq."+encodeURIComponent(crossRef)+"&select=reference,status,transfer_id");const fx=fxRows?.[0];if(fx&&fx.status==="processing"&&transferPayload.id){const vr=await fetch("https://api.flutterwave.com/v3/transfers/"+encodeURIComponent(String(transferPayload.id)),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const vd=await vr.json().catch(()=>({}));const t=vd.data;if(vr.ok&&t&&t.reference===crossRef){await rpc("aurapay_settle_crossborder_transfer",{p_reference:crossRef,p_status:String(t.status||"PROCESSING"),p_transfer_id:String(t.id||""),p_response:t});}}}const billTx=String(payload.data?.tx_ref||"");if(billTx){const billRows=await db("aurapay_bill_orders?provider_reference=eq."+encodeURIComponent(billTx)+"&select=reference,status");const bill=billRows?.[0];if(bill&&bill.status==="pending")await reconcileBill(bill.reference,billTx);}return send(res,200,{received:true});}

 if(url.pathname.startsWith("/api/v1/")&&["GET","POST"].includes(req.method)){
  const route=url.pathname;const customerParts=route.split("/");const customerRoute=route.startsWith("/api/v1/customers/")&&route.endsWith("/wallets")&&customerParts.length===6;const isCreateCustomerWallet=req.method==="POST"&&customerRoute;const isCustomerWalletList=req.method==="GET"&&customerRoute;const isDeveloperTransfer=req.method==="POST"&&route==="/api/v1/transfers";const isCardList=req.method==="GET"&&route==="/api/v1/cards";const isCardCreate=req.method==="POST"&&route==="/api/v1/cards";const cardParts=route.split("/");const isCardTransactions=req.method==="GET"&&cardParts.length===6&&cardParts[1]==="api"&&cardParts[2]==="v1"&&cardParts[3]==="cards"&&/^[0-9a-f-]{36}$/i.test(cardParts[4])&&cardParts[5]==="transactions";const isCryptoList=req.method==="GET"&&route==="/api/v1/crypto/payments";const isCryptoCreate=req.method==="POST"&&route==="/api/v1/crypto/payments";const cardAction=cardParts.length===6&&cardParts[1]==="api"&&cardParts[2]==="v1"&&cardParts[3]==="cards"&&/^[0-9a-f-]{36}$/i.test(cardParts[4])&&["freeze","unfreeze","limits"].includes(cardParts[5])?[route,cardParts[4],cardParts[5]]:null;const scope=route==="/api/v1/transactions"?"transactions:read":isDeveloperTransfer?"transactions:write":isCreateCustomerWallet?"wallet:create":isCardCreate?"cards:write":isCardList||isCardTransactions?"cards:read":isCryptoCreate?"crypto:write":isCryptoList?"crypto:read":cardAction?"cards:write":"wallet:read";const key=await developerKeyFrom(req,scope);const id=encodeURIComponent(key.user_id);
  if(isCardTransactions){const cardId=cardParts[4],rows=await db("aurapay_developer_cards?id=eq."+cardId+"&developer_user_id=eq."+id+"&select=provider_card_id");const card=rows?.[0];if(!card)throw new HttpError(404,"Card not found.");env("CARD_ISSUER_API_URL","CARD_ISSUER_API_KEY");const endpoint=process.env.CARD_ISSUER_API_URL.replace(/\/+$/,"")+"/cards/"+encodeURIComponent(card.provider_card_id)+"/transactions";let response,data;try{response=await fetch(endpoint,{headers:{Authorization:"Bearer "+process.env.CARD_ISSUER_API_KEY},signal:AbortSignal.timeout(15000)});data=await response.json().catch(()=>({}));}catch{throw new HttpError(502,"The card issuer is temporarily unreachable.");}if(!response.ok)throw new HttpError(502,"Card transaction history is unavailable.");return send(res,200,{data:data.data||data});}
  if(isCardList){const cards=await db("aurapay_developer_cards?developer_user_id=eq."+id+"&select=id,customer_id,provider,provider_card_id,card_type,status,last4,currency,created_at&order=created_at.desc");return send(res,200,{data:cards});}
  if(isCardCreate){
   const b=await body(req),customerId=String(b.customerId||"").trim(),cur=String(b.currency||"USD").toUpperCase();
   if(!/^[A-Za-z0-9._:@-]{1,100}$/.test(customerId)||!["USD","NGN","EUR","GBP"].includes(cur))throw new HttpError(400,"Provide a valid customerId and supported card currency.");
   env("CARD_ISSUER_API_URL","CARD_ISSUER_API_KEY");
   const issuerUrl=process.env.CARD_ISSUER_API_URL.replace(/\/+$/,"")+"/cards";
   let response,data;try{response=await fetch(issuerUrl,{method:"POST",headers:{Authorization:"Bearer "+process.env.CARD_ISSUER_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({customer_id:customerId,currency:cur,type:"virtual",reference:String(b.reference||ref("APCARD"))}),signal:AbortSignal.timeout(20000)});data=await response.json().catch(()=>({}));}catch{throw new HttpError(502,"The card issuer is temporarily unreachable.");}
   if(!response.ok||!(data.id||data.card_id||data.data?.id||data.data?.card_id))throw new HttpError(502,"The card issuer did not confirm virtual-card creation.");
   const cardData=data.data||data,providerCardId=String(cardData.id||cardData.card_id),saved=await db("aurapay_developer_cards",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({developer_user_id:key.user_id,customer_id:customerId,provider:"configured_issuer",provider_card_id:providerCardId,card_type:"virtual",status:String(cardData.status||"active").toLowerCase(),last4:String(cardData.last4||cardData.last_four||"").slice(-4),currency:cur,metadata:{issuer_status:String(cardData.status||"active").toLowerCase(),brand:String(cardData.brand||"").slice(0,30)}})});
   return send(res,201,{card:saved?.[0]||null,cardDetails:{id:providerCardId,status:String(cardData.status||"active").toLowerCase(),last4:String(cardData.last4||cardData.last_four||"").slice(-4),brand:String(cardData.brand||"").slice(0,30),currency:cur}});
  }
  if(isCryptoList){const orders=await db("aurapay_nowpayments_orders?user_id=eq."+id+"&payment_type=in.(payment,invoice)&select=reference,payment_type,provider_payment_id,order_id,status,price_amount,price_currency,pay_currency,pay_address,pay_amount,invoice_url,created_at&order=created_at.desc&limit=50");return send(res,200,{data:orders});}
  if(isCryptoCreate){env("NOWPAYMENTS_API_KEY");const b=await body(req),priceAmount=amount(b.amount),priceCurrency=String(b.priceCurrency||"usd").toLowerCase(),payCurrency=String(b.payCurrency||"").toLowerCase();if(!/^[a-z0-9]{2,20}$/.test(priceCurrency)||!/^[a-z0-9]{2,20}$/.test(payCurrency))throw new HttpError(400,"Provide valid priceCurrency and payCurrency.");const reference=ref("APNP"),orderId=String(b.orderId||reference).slice(0,100);const payload={price_amount:priceAmount,price_currency:priceCurrency,pay_currency:payCurrency,ipn_callback_url:APP_URL+"/api/webhooks/nowpayments",order_id:orderId,order_description:String(b.description||"Developer API crypto payment").slice(0,255)};const result=await nowpayments("/v1/payment",{method:"POST",body:JSON.stringify(payload)});if(!result.payment_id||!result.pay_address)throw new HttpError(502,"NOWPayments did not return a payment address.");await db("aurapay_nowpayments_orders",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({user_id:key.user_id,reference,payment_type:"payment",provider_payment_id:String(result.payment_id),order_id:orderId,status:String(result.payment_status||"waiting"),price_amount:priceAmount,price_currency:priceCurrency,pay_currency:String(result.pay_currency||payCurrency),pay_address:String(result.pay_address),pay_amount:Number(result.pay_amount||0),checkout_url:String(result.pay_address),provider_payload:result})});return send(res,201,{reference,paymentId:String(result.payment_id),status:result.payment_status,payAddress:result.pay_address,payAmount:result.pay_amount,payCurrency:result.pay_currency,orderId});}
  if(cardAction){
   env("CARD_ISSUER_API_URL","CARD_ISSUER_API_KEY");
   const cardId=cardAction[1],action=cardAction[2].toLowerCase(),rows=await db("aurapay_developer_cards?id=eq."+cardId+"&developer_user_id=eq."+id+"&select=id,provider_card_id,status");
   const card=rows?.[0];if(!card)throw new HttpError(404,"Card not found.");
   const issuerUrl=process.env.CARD_ISSUER_API_URL.replace(/\/+$/,"")+"/cards/"+encodeURIComponent(card.provider_card_id)+"/"+action;
   const requestBody=action==="limits"?await body(req):{};
   if(action==="limits"&&(!requestBody.limits||typeof requestBody.limits!=="object"||Array.isArray(requestBody.limits)))throw new HttpError(400,"Provide a limits object.");
   let response,data;try{response=await fetch(issuerUrl,{method:"POST",headers:{Authorization:"Bearer "+process.env.CARD_ISSUER_API_KEY,"Content-Type":"application/json"},body:JSON.stringify(action==="limits"?requestBody:{}),signal:AbortSignal.timeout(15000)});data=await response.json().catch(()=>({}));}catch{throw new HttpError(502,"The card issuer is temporarily unreachable.");}
   if(!response.ok)throw new HttpError(502,"The issuer could not "+action+" this card.");
   const status=action==="freeze"?"frozen":action==="unfreeze"?"active":card.status;await db("aurapay_developer_cards?id=eq."+cardId,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status,updated_at:new Date().toISOString(),metadata:{last_action:action,last_action_at:new Date().toISOString()}})});
   return send(res,200,{ok:true,status,data:action==="limits"?(data.data||data):undefined});
  }
  const customerMatch=customerRoute?customerParts:null;
  if(customerMatch&&(isCreateCustomerWallet||isCustomerWalletList)){
   const customerId=decodeURIComponent(customerMatch[4]);if(!/^[a-zA-Z0-9._:@-]{1,100}$/.test(customerId))throw new HttpError(400,"customer_id must be 1–100 letters, numbers or . _ : @ - characters.");
   if(isCreateCustomerWallet){const b=await body(req);const cur=String(b.currency||"NGN").toUpperCase();if(!["NGN","USD","GBP","EUR","GHS"].includes(cur))throw new HttpError(400,"Unsupported wallet currency.");const existing=await db("aurapay_api_customer_wallets?developer_user_id=eq."+id+"&customer_id=eq."+encodeURIComponent(customerId)+"&currency=eq."+cur+"&select=id,developer_user_id,customer_id,currency,available,pending,status,created_at");if(existing?.[0])return send(res,200,{wallet:existing[0],created:false});const created=await db("aurapay_api_customer_wallets",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({developer_user_id:key.user_id,customer_id:customerId,currency:cur,metadata:{created_via:"developer_api"}})});return send(res,201,{wallet:created?.[0]||null,created:true});}
   const wallets=await db("aurapay_api_customer_wallets?developer_user_id=eq."+id+"&customer_id=eq."+encodeURIComponent(customerId)+"&select=id,customer_id,currency,available,pending,status,created_at&order=currency");return send(res,200,{data:wallets});
  }
  if(isDeveloperTransfer){const b=await body(req);const from=String(b.fromCustomerId||""),to=String(b.toCustomerId||""),cur=String(b.currency||"NGN").toUpperCase(),amt=amount(b.amount),reference=String(b.reference||ref("APDEV"));if(!/^[A-Za-z0-9._:@-]{1,100}$/.test(from)||!/^[A-Za-z0-9._:@-]{1,100}$/.test(to)||!["NGN","USD","GBP","EUR","GHS"].includes(cur))throw new HttpError(400,"Enter valid customer IDs and a supported currency.");const result=await rpc("aurapay_api_customer_transfer",{p_developer_user_id:key.user_id,p_from_customer_id:from,p_to_customer_id:to,p_currency:cur,p_amount:amt,p_reference:reference});return send(res,200,result);}
  if(route==="/api/v1/me"){const profile=await db("aurapay_profiles?user_id=eq."+id+"&select=display_name");return send(res,200,{id:key.user_id,name:profile?.[0]?.display_name||null});}
  if(route==="/api/v1/wallets"){const wallets=await db("aurapay_wallet_balances?user_id=eq."+id+"&select=currency,available,pending,updated_at&order=currency");return send(res,200,{data:wallets});}
  if(route==="/api/v1/transactions"){const transactions=await db("aurapay_financial_ledger?user_id=eq."+id+"&select=reference,currency,entry_type,amount,available_delta,description,created_at&order=created_at.desc&limit=100");return send(res,200,{data:transactions});}
  throw new HttpError(404,"Developer API endpoint not found.");
 }
 if(url.pathname==="/api/clubkonnect/callback"&&req.method==="GET"){
  const requestId=String(url.searchParams.get("requestid")||"");
  if(requestId){const rows=await db("aurapay_bill_orders?provider_reference=eq."+encodeURIComponent("CK:"+requestId)+"&select=reference,status");if(rows?.[0]?.status==="pending")await reconcileBill(rows[0].reference);}
  return send(res,200,{received:true});
 }

 const user=await userFrom(req);

 if(url.pathname==="/api/nowpayments/status"&&req.method==="GET"){return send(res,200,await nowpayments("/v1/status"));}
 if(url.pathname==="/api/nowpayments/invoice-payments"&&req.method==="POST"){
  const b=await body(req),iid=String(b.invoiceId||"").trim(),payCurrency=String(b.payCurrency||"").toLowerCase();
  if(!iid||! /^[a-z0-9]{2,20}$/.test(payCurrency))throw new HttpError(400,"Provide a valid invoiceId and payCurrency.");
  const invoices=await db("aurapay_nowpayments_orders?user_id=eq."+encodeURIComponent(user.id)+"&provider_payment_id=eq."+encodeURIComponent(iid)+"&payment_type=eq.invoice&select=reference,order_id,price_amount,price_currency");
  const invoice=invoices?.[0];if(!invoice)throw new HttpError(404,"Aurapay invoice not found.");
  const payload={iid,pay_currency:payCurrency,purchase_id:String(b.purchaseId||invoice.order_id).slice(0,100),order_description:String(b.description||"Aurapay invoice payment").slice(0,255)};
  if(b.customerEmail)payload.customer_email=String(b.customerEmail).slice(0,254);
  if(b.payoutAddress)payload.payout_address=String(b.payoutAddress).slice(0,255);
  if(b.payoutCurrency)payload.payout_currency=String(b.payoutCurrency).toLowerCase();
  if(b.payoutExtraId)payload.payout_extra_id=String(b.payoutExtraId).slice(0,100);
  return send(res,201,await nowpayments("/v1/invoice-payment",{method:"POST",body:JSON.stringify(payload)}));
 }
 const nowPayEstimateParts=url.pathname.split("/");const nowPayEstimate=nowPayEstimateParts.length===6&&nowPayEstimateParts[1]==="api"&&nowPayEstimateParts[2]==="nowpayments"&&nowPayEstimateParts[3]==="payments"&&/^[0-9]+$/.test(nowPayEstimateParts[4])&&nowPayEstimateParts[5]==="update-estimate"?[url.pathname,nowPayEstimateParts[4]]:null;
 if(nowPayEstimate&&req.method==="POST"){
  const rows=await db("aurapay_nowpayments_orders?user_id=eq."+encodeURIComponent(user.id)+"&provider_payment_id=eq."+encodeURIComponent(nowPayEstimate[1])+"&select=id,provider_payment_id");if(!rows?.[0])throw new HttpError(404,"Payment not found.");
  return send(res,200,await nowpayments("/v1/payment/"+encodeURIComponent(nowPayEstimate[1])+"/update-merchant-estimate",{method:"POST",body:"{}"}));
 }
 if(url.pathname==="/api/nowpayments/currencies"&&req.method==="GET"){const d=await nowpayments("/v1/currencies");return send(res,200,d);}
 if(url.pathname==="/api/nowpayments/minimum"&&req.method==="GET"){const from=String(url.searchParams.get("from")||"btc").toLowerCase(),to=String(url.searchParams.get("to")||"usd").toLowerCase();if(!/^[a-z0-9]{2,20}$/.test(from)||!/^[a-z0-9]{2,20}$/.test(to))throw new HttpError(400,"Choose valid payment currencies.");return send(res,200,await nowpayments("/v1/min-amount?currency_from="+encodeURIComponent(from)+"&currency_to="+encodeURIComponent(to)));}
 if(url.pathname==="/api/nowpayments/estimate"&&req.method==="GET"){const amountValue=amount(url.searchParams.get("amount")),from=String(url.searchParams.get("from")||"usd").toLowerCase(),to=String(url.searchParams.get("to")||"btc").toLowerCase();return send(res,200,await nowpayments("/v1/estimate?amount="+encodeURIComponent(amountValue)+"&currency_from="+encodeURIComponent(from)+"&currency_to="+encodeURIComponent(to)));}
 if(url.pathname==="/api/nowpayments/payments"&&req.method==="POST"){
  const b=await body(req),priceAmount=amount(b.amount),priceCurrency=String(b.priceCurrency||"usd").toLowerCase(),payCurrency=String(b.payCurrency||"").toLowerCase(),reference=ref("APNP"),orderId=String(b.orderId||reference).slice(0,100);
  if(!/^[a-z0-9]{2,20}$/.test(priceCurrency)||!(/^[a-z0-9]{2,20}$/.test(payCurrency)))throw new HttpError(400,"Choose a valid price currency and crypto payment currency.");
  const payload={price_amount:priceAmount,price_currency:priceCurrency,pay_currency:payCurrency,ipn_callback_url:APP_URL+"/api/webhooks/nowpayments",order_id:orderId,order_description:String(b.description||"Aurapay crypto payment").slice(0,255)};
  const d=await nowpayments("/v1/payment",{method:"POST",body:JSON.stringify(payload)});
  if(!d.payment_id||!d.pay_address)throw new HttpError(502,"NOWPayments did not return a payment address.");
  const saved=await db("aurapay_nowpayments_orders",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({user_id:user.id,reference,payment_type:"payment",provider_payment_id:String(d.payment_id),order_id:orderId,status:String(d.payment_status||"waiting"),price_amount:priceAmount,price_currency:priceCurrency,pay_currency:String(d.pay_currency||payCurrency),pay_address:String(d.pay_address),pay_amount:Number(d.pay_amount||0),checkout_url:String(d.pay_address),provider_payload:d})});
  return send(res,201,{reference,paymentId:String(d.payment_id),status:d.payment_status,payAddress:d.pay_address,payAmount:d.pay_amount,payCurrency:d.pay_currency,priceAmount,priceCurrency,orderId,expiresAt:d.expiration_estimate_date||null,record:saved?.[0]||null});
 }
 if(url.pathname==="/api/nowpayments/invoices"&&req.method==="POST"){
  const b=await body(req),priceAmount=amount(b.amount),priceCurrency=String(b.priceCurrency||"usd").toLowerCase(),reference=ref("APNI"),orderId=String(b.orderId||reference).slice(0,100);
  if(!/^[a-z0-9]{2,20}$/.test(priceCurrency))throw new HttpError(400,"Choose a valid invoice currency.");
  const payload={price_amount:priceAmount,price_currency:priceCurrency,order_id:orderId,order_description:String(b.description||"Aurapay invoice").slice(0,255),ipn_callback_url:APP_URL+"/api/webhooks/nowpayments",success_url:APP_URL+"/dashboard",cancel_url:APP_URL+"/dashboard"};
  const d=await nowpayments("/v1/invoice",{method:"POST",body:JSON.stringify(payload)});
  const invoiceUrl=d.invoice_url||d.url;if(!invoiceUrl)throw new HttpError(502,"NOWPayments did not return an invoice/payment link.");
  const saved=await db("aurapay_nowpayments_orders",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({user_id:user.id,reference,payment_type:"invoice",provider_payment_id:String(d.id||d.invoice_id||""),order_id:orderId,status:"created",price_amount:priceAmount,price_currency:priceCurrency,invoice_url:String(invoiceUrl),checkout_url:String(invoiceUrl),provider_payload:d})});
  return send(res,201,{reference,invoiceUrl,orderId,record:saved?.[0]||null});
 }
 if(url.pathname==="/api/nowpayments/orders"&&req.method==="GET"){const rows=await db("aurapay_nowpayments_orders?user_id=eq."+encodeURIComponent(user.id)+"&select=reference,payment_type,provider_payment_id,order_id,status,price_amount,price_currency,pay_currency,pay_address,pay_amount,invoice_url,created_at&order=created_at.desc&limit=50");return send(res,200,{orders:rows});}
 const nowPayParts=url.pathname.split("/");const nowPayStatus=nowPayParts.length===5&&nowPayParts[1]==="api"&&nowPayParts[2]==="nowpayments"&&nowPayParts[3]==="payments"?[url.pathname,nowPayParts[4]]:null;
 if(nowPayStatus&&req.method==="GET"){const rows=await db("aurapay_nowpayments_orders?provider_payment_id=eq."+encodeURIComponent(nowPayStatus[1])+"&user_id=eq."+encodeURIComponent(user.id)+"&select=id,reference,order_id,provider_payment_id,status,price_amount,price_currency");const order=rows?.[0];if(!order)throw new HttpError(404,"Payment not found.");const d=await nowpayments("/v1/payment/"+encodeURIComponent(nowPayStatus[1]));if(String(d.order_id)!==order.order_id||Math.abs(Number(d.price_amount)-Number(order.price_amount))>0.0000001||String(d.price_currency).toLowerCase()!==order.price_currency)throw new HttpError(502,"NOWPayments payment details did not match this Aurapay order.");const status=String(d.payment_status||"waiting").toLowerCase();await db("aurapay_nowpayments_orders?id=eq."+order.id,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status,provider_payload:d,updated_at:new Date().toISOString()})});return send(res,200,{reference:order.reference,paymentId:order.provider_payment_id,status,payment:d});}
 if(url.pathname==="/api/nowpayments/payouts"&&req.method==="POST"){env("NOWPAYMENTS_PAYOUT_JWT");const b=await body(req);if(!Array.isArray(b.withdrawals)||!b.withdrawals.length||b.withdrawals.length>100)throw new HttpError(400,"Provide between 1 and 100 payout instructions.");const payload={ipn_callback_url:APP_URL+"/api/webhooks/nowpayments",withdrawals:b.withdrawals};return send(res,202,await nowpayments("/v1/payout",{method:"POST",headers:{Authorization:"Bearer "+process.env.NOWPAYMENTS_PAYOUT_JWT},body:JSON.stringify(payload)}));}


 if(url.pathname==="/api/crypto/market"&&req.method==="GET"){
  const ids="bitcoin,ethereum,tether,binancecoin,solana";
  const marketUrl="https://api.coingecko.com/api/v3/simple/price?ids="+ids+"&vs_currencies=usd,ngn&include_24hr_change=true";
  let marketResponse,marketData;
  try{marketResponse=await fetch(marketUrl,{headers:{Accept:"application/json"},signal:AbortSignal.timeout(12000)});marketData=await marketResponse.json().catch(()=>({}));}
  catch{throw new HttpError(503,"Crypto market prices are temporarily unavailable.");}
  if(!marketResponse.ok)throw new HttpError(503,"Crypto market prices are temporarily unavailable.");
  const names={bitcoin:["Bitcoin","BTC"],ethereum:["Ethereum","ETH"],tether:["Tether","USDT"],binancecoin:["BNB","BNB"],solana:["Solana","SOL"]};
  const assets=Object.entries(names).map(([id,[name,symbol]])=>({id,name,symbol,usd:Number(marketData[id]?.usd||0),ngn:Number(marketData[id]?.ngn||0),change24h:Number(marketData[id]?.usd_24h_change||0)})).filter(x=>x.usd>0&&x.ngn>0);
  return send(res,200,{assets,updatedAt:new Date().toISOString()});
 }

 if(url.pathname==="/api/transfers/rates"&&req.method==="GET"){
  await requireVerifiedKyc(user.id);
  const source="NGN";
  const destination=currency(url.searchParams.get("destinationCurrency")||"USD");
  const amt=Number(url.searchParams.get("amount"));
  if(destination==="NGN")throw new HttpError(400,"Choose a foreign payout currency.");
  if(!Number.isInteger(amt)||amt<1||amt>10000000)throw new HttpError(400,"Enter a whole-number destination amount.");
  env("FLW_SECRET_KEY");
  const q=new URL("https://api.flutterwave.com/v3/transfers/rates");
  q.searchParams.set("amount",String(amt));q.searchParams.set("source_currency",source);q.searchParams.set("destination_currency",destination);
  const r=await fetch(q,{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});
  const d=await r.json().catch(()=>({}));
  if(!r.ok||d.status!=="success"||!d.data?.source?.amount)throw new HttpError(502,"A live international exchange quote is unavailable right now.");
  const sourceAmount=Math.ceil(Number(d.data.source.amount)*100)/100,platformFee=Number((sourceAmount*0.05).toFixed(2));return send(res,200,{sourceCurrency:source,destinationCurrency:destination,destinationAmount:d.data.destination.amount,sourceAmount,platformFee,totalDebit:Number((sourceAmount+platformFee).toFixed(2)),rate:d.data.rate,quoteUpdatedAt:new Date().toISOString()});
 }
 if(url.pathname==="/api/transfers/cross-border"&&req.method==="POST"){
  await requireVerifiedKyc(user.id);
  env("FLW_SECRET_KEY");
  const b=await body(req),source="NGN",destination=currency(b.destinationCurrency);
  if(destination==="NGN")throw new HttpError(400,"Choose a foreign payout currency.");
  const destinationAmount=Number(b.amount),bank=String(b.bankCode||"").trim(),acct=String(b.accountNumber||"").trim(),name=String(b.beneficiaryName||"").trim(),key=String(b.idempotencyKey||"").trim();
  if(!Number.isInteger(destinationAmount)||destinationAmount<1||destinationAmount>10000000)throw new HttpError(400,"Destination amount must be a whole number.");
  if(!bank||!acct||acct.length<5||acct.length>34||name.length<3||key.length<12)throw new HttpError(400,"Enter valid beneficiary bank details and a unique request key.");
  const country=String(b.beneficiaryCountry||"").toUpperCase();
  const first=String(b.firstName||"").trim(),last=String(b.lastName||"").trim(),email=String(b.email||"").trim(),mobile=String(b.mobile||"").trim();
  if(!country||!first||!last||!email||!mobile)throw new HttpError(400,"Beneficiary country, first name, last name, email and mobile number are required.");
  const rateUrl=new URL("https://api.flutterwave.com/v3/transfers/rates");
  rateUrl.searchParams.set("amount",String(destinationAmount));rateUrl.searchParams.set("source_currency",source);rateUrl.searchParams.set("destination_currency",destination);
  const rr=await fetch(rateUrl,{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)}),rd=await rr.json().catch(()=>({}));
  if(!rr.ok||rd.status!=="success"||!rd.data?.source?.amount||!rd.data?.rate)throw new HttpError(502,"A live international exchange quote is unavailable right now.");
  const sourceAmount=Math.ceil(Number(rd.data.source.amount)*100)/100,platformFee=Number((sourceAmount*0.05).toFixed(2)),totalDebit=Number((sourceAmount+platformFee).toFixed(2)),rate=Number(rd.data.rate);
  const reference=ref("APFX");
  const reserved=await rpc("aurapay_reserve_crossborder_transfer",{p_user_id:user.id,p_reference:reference,p_idempotency_key:key,p_source_currency:source,p_destination_currency:destination,p_source_amount:sourceAmount,p_destination_amount:destinationAmount,p_fx_rate:rate,p_beneficiary_name:name,p_account_number:acct,p_bank_code:bank,p_fee_amount:platformFee});
  if(reserved?.duplicate)return send(res,200,{ok:true,duplicate:true,reference:reserved.reference,status:reserved.status,sourceCurrency:"NGN",sourceAmount:reserved.base_amount,platformFee:reserved.fee,totalDebit:reserved.total_debit,destinationCurrency:destination,destinationAmount,rate,message:"This international payout request was already submitted."});
  const kycRows=await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id)+"&select=full_name,phone,residential_address");
  const kyc=kycRows?.[0]||{};
  const meta=[{sender:String(kyc.full_name||user.user_metadata?.full_name||"Aurapay customer"),sender_country:"NG",sender_address:String(kyc.residential_address||"Nigeria"),first_name:first,last_name:last,email,mobile_number:mobile,beneficiary_mobile_number:mobile,beneficiary_country:country,recipient_address:String(b.recipientAddress||"").slice(0,180),beneficiary_state:String(b.beneficiaryState||"").slice(0,100),beneficiary_occupation:String(b.beneficiaryOccupation||"").slice(0,100),transfer_purpose:String(b.transferPurpose||"Personal transfer").slice(0,100)}];
  let provider;
  try{
   const pr=await fetch("https://api.flutterwave.com/v3/transfers",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({account_bank:bank,account_number:acct,beneficiary_name:name,amount:destinationAmount,currency:destination,debit_currency:source,reference,narration:String(b.note||"Aurapay cross-border payout").slice(0,140),callback_url:APP_URL+"/api/webhooks/flutterwave",meta}),signal:AbortSignal.timeout(20000)});
   provider=await pr.json().catch(()=>({}));
   if(!pr.ok||provider.status==="error"){await rpc("aurapay_settle_crossborder_transfer",{p_reference:reference,p_status:"FAILED",p_response:provider});throw new HttpError(502,"The international payout could not be accepted. Reserved funds have been returned.");}
  }catch(e){if(e instanceof HttpError)throw e;return send(res,202,{ok:true,reference,status:"processing",message:"The payout provider timed out. Funds remain reserved while Aurapay checks the transfer; do not submit again."});}
  const t=provider.data||{};
  await rpc("aurapay_settle_crossborder_transfer",{p_reference:reference,p_status:String(t.status||"PROCESSING"),p_transfer_id:String(t.id||""),p_response:provider});
  const status=String(t.status||"").toUpperCase();
  if(status==="SUCCESS"||status==="SUCCESSFUL")await rpc("aurapay_settle_crossborder_transfer",{p_reference:reference,p_status:status,p_transfer_id:String(t.id||""),p_response:provider});
  else if(status==="FAILED"||status==="REVERSED")await rpc("aurapay_settle_crossborder_transfer",{p_reference:reference,p_status:status,p_transfer_id:String(t.id||""),p_response:provider});
  return send(res,202,{ok:true,reference,status:status==="SUCCESS"||status==="SUCCESSFUL"?"successful":status==="FAILED"||status==="REVERSED"?"failed":"processing",sourceCurrency:source,sourceAmount,platformFee,totalDebit,destinationCurrency:destination,destinationAmount,rate,message:"Cross-border payout submitted. The 5% platform fee is included in the total debit."});
 }

 if(url.pathname==="/api/clubkonnect/catalog"&&req.method==="GET"){
  const type=String(url.searchParams.get("type")||"").toLowerCase();
  const map={airtime:"APIAirtimeNetworkV2.asp",data:"APIDatabundleNetworkV1.asp",cable:"APICableTVTypeV2.asp",electricity:"APIElectricityDiscosV1.asp"};
  if(!map[type])throw new HttpError(400,"Choose airtime, data, cable or electricity.");
  const data=await clubKonnectGet(map[type]);
  if(type==="data"){const plans=await clubKonnectGet("APIDatabundlePlansV3.asp");return send(res,200,{provider:"clubkonnect",type,networks:data,plans});}
  return send(res,200,{provider:"clubkonnect",type,data});
 }
 if(url.pathname==="/api/clubkonnect/cable-packages"&&req.method==="GET"){
  const data=await clubKonnectGet("APICableTVPackagesV2.asp");
  return send(res,200,{provider:"clubkonnect",data});
 }
 if(url.pathname==="/api/clubkonnect/verify"&&req.method==="POST"){
  const b=await body(req),type=String(b.type||"").toLowerCase();
  let endpoint,params;
  if(type==="cable"){endpoint="APIVerifyCableTVV1.asp";params={CableTV:String(b.provider||""),SmartCardNo:String(b.customerId||"")};}
  else if(type==="electricity"){endpoint="APIVerifyElectricityV1.asp";params={ElectricCompany:String(b.provider||""),MeterNo:String(b.customerId||""),MeterType:String(b.meterType||"01")};}
  else throw new HttpError(400,"Only cable and electricity account validation are supported.");
  if(!params[ type==="cable"?"CableTV":"ElectricCompany"]||!params.SmartCardNo&&!params.MeterNo)throw new HttpError(400,"Enter the service and customer number.");
  const result=await clubKonnectGet(endpoint,params),name=String(result.customer_name||"");
  if(!name||/^INVALID_/i.test(name))throw new HttpError(400,"The provider could not verify this customer or meter number.");
  return send(res,200,{valid:true,customerName:name,data:result});
 }
 if(url.pathname==="/api/clubkonnect/purchase"&&req.method==="POST"){
  await requireVerifiedKyc(user.id);
  const b=await body(req),type=String(b.type||"").toLowerCase(),provider=String(b.provider||""),customer=String(b.customerId||"").trim(),phone=String(b.phone||"").trim(),amt=type==="airtime"||type==="electricity"?amount(b.amount):0;
  if(!["airtime","data","cable","electricity"].includes(type))throw new HttpError(400,"Choose a supported ClubKonnect service.");
  if(!customer||!provider)throw new HttpError(400,"Select a provider and enter the customer number.");
  if((type==="airtime"||type==="data")&&!/^0\d{10}$/.test(customer))throw new HttpError(400,"Enter a valid 11-digit Nigerian mobile number.");
  if(type==="airtime"&&(amt<50||amt>200000))throw new HttpError(400,"Airtime amount must be between ₦50 and ₦200,000.");
  let dataPlanAmount=0;
  if(type==="data"){
   const planCode=String(b.package||"").trim();if(!planCode)throw new HttpError(400,"Choose a data bundle plan.");
   const plans=await clubKonnectGet("APIDatabundlePlansV3.asp");
   const walk=(v)=>{if(!v||typeof v!=="object")return [];if(Array.isArray(v))return v.flatMap(walk);return [v,...Object.values(v).flatMap(walk)];};
   const plan=walk(plans).find(x=>String(x.product_code??x.ProductCode??x.PRODUCT_CODE??x.code??x.DataPlan??x.dataplan??"")===planCode);
   const rawPrice=plan&&(plan.amount??plan.price??plan.selling_price??plan.sellingPrice??plan.Amount??plan.cost??plan.PRODUCT_AMOUNT??plan.PRODUCT_PRICE??plan.PRICE);
   dataPlanAmount=Number(String(rawPrice??"").replace(/[^0-9.]/g,""));
   if(!Number.isFinite(dataPlanAmount)||dataPlanAmount<=0)throw new HttpError(422,"The provider did not return a valid price for this data plan. Refresh plans and try again.");
  }
  if(type==="electricity"&&(!amt||!b.meterType))throw new HttpError(400,"Select meter type and enter a valid amount.");
  if(type==="cable"&&(!b.package||!phone))throw new HttpError(400,"Select a cable package and enter a contact phone number.");
  const purchaseAmount=type==="cable"?amount(b.amount):type==="data"?dataPlanAmount:amt;
  const requestId=ref("CK").replace(/[^A-Za-z0-9]/g,"").slice(0,32),reference=ref("APCK");
  const billReserve=await rpc("aurapay_reserve_bill",{p_user:user.id,p_currency:"NGN",p_amount:purchaseAmount,p_reference:reference,p_category:type,p_biller_code:provider,p_item_code:String(b.package||b.meterType||""),p_customer_id:customer});
  let endpoint,params;
  if(type==="airtime"){endpoint="APIAirtimeV1.asp";params={MobileNetwork:provider,Amount:amt,MobileNumber:customer,RequestID:requestId,CallBackURL:APP_URL+"/api/clubkonnect/callback"};}
  if(type==="data"){endpoint="APIDatabundleV1.asp";params={MobileNetwork:provider,DataPlan:String(b.package),MobileNumber:customer,RequestID:requestId,CallBackURL:APP_URL+"/api/clubkonnect/callback"};}
  if(type==="cable"){endpoint="APICableTVV1.asp";params={CableTV:provider,Package:String(b.package),SmartCardNo:customer,PhoneNo:phone,RequestID:requestId,CallBackURL:APP_URL+"/api/clubkonnect/callback"};}
  if(type==="electricity"){endpoint="APIElectricityV1.asp";params={ElectricCompany:provider,MeterType:String(b.meterType),MeterNo:customer,Amount:amt,PhoneNo:phone,RequestID:requestId,CallBackURL:APP_URL+"/api/clubkonnect/callback"};}
  let result;
  try{result=await clubKonnectGet(endpoint,params);}catch(e){await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",provider_reference:"CK:"+requestId,provider_response:{provider:"clubkonnect",request_id:requestId,uncertain:true}})}).catch(()=>{});return send(res,202,{ok:true,reference,status:"pending",amount:purchaseAmount,fee:billReserve.fee,totalDebit:billReserve.total_debit,message:"Your purchase is still being confirmed. Your funds remain reserved."});}
  const st=String(result.status||"").toUpperCase();
  if(!["100","200"].includes(String(result.statuscode||""))&&!["ORDER_RECEIVED","ORDER_COMPLETED","ORDER_PROCESSING"].includes(st)){
   await rpc("aurapay_release_bill",{p_reference:reference,p_response:result});
   throw new HttpError(502,"The selected service could not process this purchase. Any reserved funds have been released.");
  }
  await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",provider_reference:"CK:"+requestId,provider_response:{provider:"clubkonnect",request_id:requestId,order_id:String(result.orderid||""),response:result}})});
  return send(res,202,{ok:true,reference,status:"pending",amount:purchaseAmount,fee:billReserve.fee,totalDebit:billReserve.total_debit,message:"Your purchase was accepted and is awaiting confirmation."});
 }

 if(url.pathname==="/api/developer/keys"&&req.method==="GET"){const keys=await db("aurapay_developer_api_keys?user_id=eq."+encodeURIComponent(user.id)+"&select=id,name,key_prefix,scopes,created_at,last_used_at,expires_at,revoked_at&order=created_at.desc");return send(res,200,{keys});}
 if(url.pathname==="/api/developer/keys"&&req.method==="POST"){const b=await body(req);const name=String(b.name||"").trim().slice(0,80);if(name.length<2)throw new HttpError(400,"Give this API key a name.");const allowed=["wallet:read","wallet:create","transactions:read","transactions:write","cards:read","cards:write","crypto:read","crypto:write"];const scopes=Array.isArray(b.scopes)?[...new Set(b.scopes.filter(x=>allowed.includes(x)))]:allowed;if(!scopes.length)throw new HttpError(400,"Select at least one API permission.");const secret="ap_live_"+crypto.randomBytes(32).toString("base64url");const hash=crypto.createHash("sha256").update(secret).digest("hex");const expiresAt=new Date(Date.now()+365*86400000).toISOString();const created=await db("aurapay_developer_api_keys",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({user_id:user.id,name,key_prefix:secret.slice(0,18),key_hash:hash,scopes,expires_at:expiresAt})});return send(res,201,{key:secret,record:created?.[0]||null,message:"Copy this key now. It will not be shown again."});}
 const revokeKey=url.pathname.match(/^\/api\/developer\/keys\/([0-9a-f-]{36})$/i);if(revokeKey&&req.method==="DELETE"){const rows=await db("aurapay_developer_api_keys?id=eq."+revokeKey[1]+"&user_id=eq."+encodeURIComponent(user.id)+"&select=id");if(!rows?.length)throw new HttpError(404,"API key not found.");await db("aurapay_developer_api_keys?id=eq."+revokeKey[1]+"&user_id=eq."+encodeURIComponent(user.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({revoked_at:new Date().toISOString()})});return send(res,200,{ok:true});}

 if(url.pathname==="/api/kyc/submit"&&req.method==="POST"){
  env("FLW_SECRET_KEY");
  const current=await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id)+"&select=status,verified_at");
  if(current?.[0]?.status==="verified"&&current?.[0]?.verified_at){
   const accounts=await db("aurapay_accounts?user_id=eq."+encodeURIComponent(user.id)+"&asset=eq.NGN&account_type=eq.permanent&select=account_number,account_name,bank_name");
   return send(res,200,{ok:true,alreadyVerified:true,kyc:current[0],nuban:accounts?.[0]||null});
  }
  const b=await body(req),idType=String(b.idType||"").toUpperCase(),idNumber=String(b.idNumber||"").replace(/\D/g,""),firstName=String(b.firstName||"").trim(),lastName=String(b.lastName||"").trim(),phone=String(b.phone||"").trim();
  if(!b.consent)throw new HttpError(400,"Please confirm consent before checking your NIN or BVN.");
  if(!["NIN","BVN"].includes(idType)||idNumber.length!==11)throw new HttpError(400,"Enter a valid 11-digit NIN or BVN.");
  if(firstName.length<2||lastName.length<2)throw new HttpError(400,"Enter your first and last name as shown on your identity record.");
  const now=new Date().toISOString();
  await db("aurapay_kyc_checks?on_conflict=user_id",{method:"POST",headers:{Prefer:"resolution=merge-duplicates,return=minimal"},body:JSON.stringify({user_id:user.id,status:"pending",provider:idType==="BVN"?"flutterwave_bvn_consent":"flutterwave_nin_account",provider_reference:null,full_name:firstName+" "+lastName,phone,id_type:idType.toLowerCase(),id_last4:idNumber.slice(-4),submitted_at:now,verified_at:null,review_note:null,updated_at:now})});
  if(idType==="BVN"){
   const response=await fetch("https://api.flutterwave.com/v3/bvn/verifications",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({bvn:idNumber,firstname:firstName,lastname:lastName,redirect_url:APP_URL+"/api/kyc/flutterwave/callback?user_id="+encodeURIComponent(user.id)}),signal:AbortSignal.timeout(18000)});
   const result=await response.json().catch(()=>({}));
   if(!response.ok||result.status!=="success"||!result.data?.reference)throw new HttpError(422,"BVN consent could not be started. Please retry.");
   await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({provider_reference:String(result.data.reference),updated_at:new Date().toISOString()})});
   if(!result.data.url){
    const vr=await fetch("https://api.flutterwave.com/v3/bvn/verifications/"+encodeURIComponent(String(result.data.reference)),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,Accept:"application/json"},signal:AbortSignal.timeout(18000)});
    const vd=await vr.json().catch(()=>({})),record=vd.data||{},bvn=record.bvn_data||record,id=String(bvn.bvn||"").replace(/\\D/g,"");
    const firstMatches=[record.first_name,bvn.firstName,bvn.first_name].some(x=>cleanProviderName(firstName)===cleanProviderName(x));
    const lastMatches=[record.last_name,bvn.surname,bvn.lastName,bvn.last_name].some(x=>cleanProviderName(lastName)===cleanProviderName(x));
    if(!vr.ok||vd.status!=="success"||String(record.status||"").toUpperCase()!=="COMPLETED"||id.length!==11||!firstMatches||!lastMatches)throw new HttpError(422,"Flutterwave found an existing consent request but could not confirm the BVN details. Please retry or contact support.");
    const nuban=await createPermanentNuban(user.id,{idType:"BVN",idNumber:id,email:user.email,firstName,lastName,phone});const verifiedAt=new Date().toISOString();
    await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"verified",provider:"flutterwave_bvn_consent",verified_at:verifiedAt,review_note:null,updated_at:verifiedAt})});
    return send(res,200,{ok:true,kyc:{status:"verified",verified_at:verifiedAt,id_type:"bvn",id_last4:id.slice(-4)},nuban});
   }
   return send(res,200,{ok:true,status:"pending",consentUrl:result.data.url,reference:result.data.reference,message:"Continue to the secure consent page to approve BVN verification."});
  }
  const existing=await db("aurapay_accounts?user_id=eq."+encodeURIComponent(user.id)+"&asset=eq.NGN&account_type=eq.permanent&select=account_number,account_name,bank_name");
  if(existing?.[0]?.account_number)throw new HttpError(409,"A permanent account already exists. Contact support to reconcile the earlier account before repeating identity verification.");
  try{
   const nuban=await createPermanentNuban(user.id,{idType,idNumber,email:user.email,firstName,lastName,phone});
   const verifiedAt=new Date().toISOString();
   await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"verified",provider:"flutterwave_nin_account",provider_reference:String(nuban.provider_account_id||""),verified_at:verifiedAt,review_note:null,updated_at:verifiedAt})});
   return send(res,200,{ok:true,kyc:{status:"verified",verified_at:verifiedAt,id_type:"nin",id_last4:idNumber.slice(-4)},nuban});
  }catch(error){
   await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",review_note:"Flutterwave could not issue the permanent account. Please check the details and retry.",updated_at:new Date().toISOString()})}).catch(()=>{});
   throw error;
  }
 }
 if(url.pathname==="/api/kyc/status"&&req.method==="GET"){const rows=await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id)+"&select=status,verified_at,review_note,id_type,id_last4,submitted_at,provider");const accounts=await db("aurapay_accounts?user_id=eq."+encodeURIComponent(user.id)+"&asset=eq.NGN&account_type=eq.permanent&select=account_number,account_name,bank_name");return send(res,200,{kyc:rows?.[0]||{status:"pending"},nuban:accounts?.[0]||null});}if(url.pathname==="/api/me"&&req.method==="GET"){
  const id=encodeURIComponent(user.id);
  await db("aurapay_wallet_balances?on_conflict=user_id,currency",{method:"POST",headers:{Prefer:"resolution=ignore-duplicates,return=minimal"},body:JSON.stringify(CURRENCIES.map(currency=>({user_id:user.id,currency})))});
  const [wallets,ledger,deposits,withdrawals,transfers,bankTransfers,billOrders,profile,kyc,accounts]=await Promise.all([
   db("aurapay_wallet_balances?user_id=eq."+id+"&select=currency,available,pending,updated_at&order=currency"),
   db("aurapay_financial_ledger?user_id=eq."+id+"&select=reference,currency,entry_type,amount,available_delta,balance_after,description,created_at&order=created_at.desc&limit=30"),
   db("aurapay_deposit_intents?user_id=eq."+id+"&select=reference,currency,amount,status,provider_transaction_id,created_at&currency=eq.NGN&provider_transaction_id=not.is.null&order=created_at.desc&limit=10"),
   db("aurapay_withdrawal_requests?user_id=eq."+id+"&select=reference,currency,amount,status,created_at&order=created_at.desc&limit=10"),
   db("aurapay_internal_transfers?or=(sender_user_id.eq."+id+",recipient_user_id.eq."+id+")&select=reference,currency,amount,note,created_at,sender_user_id,recipient_user_id&order=created_at.desc&limit=10"),
   db("aurapay_transfers?user_id=eq."+id+"&select=reference,amount_ngn,fee_amount,status,recipient_name,created_at&order=created_at.desc&limit=10"),
   db("aurapay_bill_orders?user_id=eq."+id+"&select=reference,amount,fee_amount,currency,category,status,created_at&order=created_at.desc&limit=10"),
   db("aurapay_profiles?user_id=eq."+id+"&select=display_name").then(x=>x?.[0]||null),
   db("aurapay_kyc_checks?user_id=eq."+id+"&select=status,verified_at,full_name,phone,date_of_birth,residential_address,id_type,id_last4,document_path,submitted_at,review_note").then(x=>x?.[0]||{status:"pending",verified_at:null}),
   db("aurapay_accounts?user_id=eq."+id+"&asset=eq.NGN&account_type=eq.permanent&select=account_number,account_name,bank_name,asset,account_type").then(x=>x?.[0]||null)
  ]);
  const displayLedger=[...ledger.filter(x=>!String(x.reference||"").startsWith("bank_reserve_")),...bankTransfers.filter(t=>!["failed","reversed"].includes(String(t.status).toLowerCase())).map(t=>({reference:t.reference,currency:"NGN",entry_type:"withdrawal_request",amount:Number(t.amount_ngn)+Number(t.fee_amount||0),available_delta:-(Number(t.amount_ngn)+Number(t.fee_amount||0)),description:"Bank payout to "+t.recipient_name,created_at:t.created_at,status:t.status})),...billOrders.filter(t=>t.status!=="successful").map(t=>({reference:t.reference,currency:t.currency,entry_type:"bill_payment",amount:Number(t.amount)+Number(t.fee_amount||0),available_delta:0,description:"Bill payment · "+t.category,created_at:t.created_at,status:t.status})),...deposits.filter(t=>t.status!=="successful").map(t=>({reference:t.reference,currency:t.currency,entry_type:"deposit",amount:t.amount,available_delta:Number(t.amount),description:"Wallet funding",created_at:t.created_at,status:t.status}))].sort((a,b)=>new Date(b.created_at)-new Date(a.created_at)).slice(0,40);
  return send(res,200,{user:{id:user.id,email:user.email,name:profile?.display_name||user.user_metadata?.full_name||""},wallets,ledger:displayLedger,deposits,withdrawals,transfers,bankTransfers,billOrders,kyc,nuban:accounts});
 }
 if(url.pathname==="/api/deposits"&&req.method==="POST")throw new HttpError(410,"Add money only by transferring to your permanent Aurapay NGN account.");
 if(url.pathname==="/api/deposits"&&req.method==="POST"){
  await requireVerifiedKyc(user.id);
  const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);if(amt<(cur==="NGN"?100:1))throw new HttpError(400,"Deposit amount is below the minimum.");const txRef=ref("APD");
  const intent={user_id:user.id,currency:cur,amount:amt,reference:txRef,status:"pending"};
  await db("aurapay_deposit_intents",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify(intent)});
  try{const checkout=await createHostedCheckout({txRef,amount:Math.round(amt*100),currency:cur,customer:{email:user.email,name:String(b.name||user.user_metadata?.full_name||"Aurapay customer").slice(0,100)},meta:{user_id:user.id,product:"wallet_funding"}});await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({checkout_url:checkout.checkoutUrl})});return send(res,201,{checkoutUrl:checkout.checkoutUrl,reference:txRef});}
  catch(e){await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"failed"})}).catch(()=>{});throw e;}
 }
 if(url.pathname==="/api/payments/flutterwave/callback"&&req.method==="GET")throw new HttpError(410,"This funding route is no longer available. Use your permanent Aurapay NGN account.");
 if(url.pathname==="/api/payments/flutterwave/callback"&&req.method==="GET"){
  const txId=url.searchParams.get("transaction_id"),txRef=url.searchParams.get("tx_ref");if(!txId||!txRef)throw new HttpError(400,"Payment reference is missing.");const rows=await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef)+"&user_id=eq."+encodeURIComponent(user.id)+"&select=reference,amount,currency,status");const d=rows?.[0];if(!d)throw new HttpError(404,"Deposit not found.");if(d.status==="pending"){const tx=await verifyTransaction(txId);if(tx.status==="successful"){assertVerifiedPayment(tx,{txRef,amountMinor:Math.round(Number(d.amount)*100),currency:d.currency});await rpc("aurapay_credit_deposit",{p_reference:txRef,p_provider_transaction_id:txId});}else if(["failed","cancelled"].includes(String(tx.status||"").toLowerCase())){await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"failed"})});res.writeHead(302,{Location:"/?payment=failed"});return res.end();}else{res.writeHead(302,{Location:"/?payment=pending"});return res.end();}}res.writeHead(302,{Location:"/?payment=verified"});return res.end();
 }
 if(url.pathname==="/api/transfers/internal"&&req.method==="POST"){await requireVerifiedKyc(user.id);const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);const result=await rpc("aurapay_internal_transfer",{p_sender:user.id,p_recipient_email:String(b.recipientEmail||"").trim(),p_currency:cur,p_amount:amt,p_reference:ref("APT"),p_note:String(b.note||"").slice(0,140)});return send(res,201,result);}
 if(url.pathname==="/api/withdrawals"&&req.method==="POST"){
  const kyc=await db("aurapay_kyc_checks?user_id=eq."+encodeURIComponent(user.id)+"&select=status,verified_at");
  if(kyc?.[0]?.status!=="verified"||!kyc?.[0]?.verified_at)throw new HttpError(403,"Complete identity verification before requesting a bank payout.");
  const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);if(cur!=="NGN")throw new HttpError(400,"Nigerian bank payouts are currently enabled for NGN only.");if(!Number.isInteger(amt)||amt>1000000)throw new HttpError(400,"NGN bank payouts must be whole naira amounts up to ₦1,000,000 per transfer.");
  const bank=String(b.bankCode||"").trim(),acct=String(b.accountNumber||"").replace(/\D/g,""),name=String(b.accountName||"").trim(),key=String(b.idempotencyKey||"").trim();
  if(!bank||!/^\d{10}$/.test(acct)||name.length<2||key.length<12)throw new HttpError(400,"Verify the bank account and enter a valid amount.");
  env("FLW_SECRET_KEY");const reference=ref("APW");
  const reserved=await rpc("aurapay_reserve_bank_transfer_v2",{p_user_id:user.id,p_reference:reference,p_idempotency_key:key,p_account_number:acct,p_bank_code:bank,p_recipient_name:name,p_amount:amt,p_narration:String(b.note||"Aurapay wallet withdrawal").slice(0,140)});
  if(reserved?.duplicate)return send(res,200,{ok:true,duplicate:true,reference:reserved.reference,status:reserved.status,fee:reserved.fee,totalDebit:reserved.total_debit,message:"This withdrawal request was already submitted."});
  let provider;
  try{const pr=await fetch("https://api.flutterwave.com/v3/transfers",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({account_bank:bank,account_number:acct,beneficiary_name:name,amount:amt,currency:"NGN",reference,narration:String(b.note||"Aurapay wallet withdrawal").slice(0,140),callback_url:APP_URL+"/api/webhooks/flutterwave"}),signal:AbortSignal.timeout(20000)});provider=await pr.json().catch(()=>({}));if(!pr.ok||provider.status==="error"){if(pr.status>=500)return send(res,202,{ok:true,reference,status:"processing",amount:amt,fee:reserved.fee,totalDebit:reserved.total_debit,message:"Your payout is still being confirmed. Your funds remain reserved."});await rpc("aurapay_settle_bank_transfer_v2",{p_reference:reference,p_status:"FAILED",p_provider_reference:null,p_note:provider.message||"payment provider rejected the payout"});throw new HttpError(502,"The bank payout could not be accepted. Reserved funds have been released.");}}
  catch(e){if(e instanceof HttpError)throw e;return send(res,202,{ok:true,reference,status:"processing",amount:amt,fee:reserved.fee,totalDebit:reserved.total_debit,message:"Your payout is still being confirmed. Your funds remain reserved; do not submit again."});}
  const t=provider.data||{};await rpc("aurapay_record_transfer_provider",{p_reference:reference,p_provider_id:String(t.id||""),p_provider_reference:String(t.reference||reference)});
  const status=String(t.status||"").toUpperCase();
  if(status==="SUCCESSFUL"||status==="SUCCESS"){await rpc("aurapay_settle_bank_transfer_v2",{p_reference:reference,p_status:status,p_provider_reference:String(t.reference||reference),p_note:t.complete_message||"payment provider confirmed payout"});return send(res,201,{ok:true,reference,status:"successful",amount:amt,fee:reserved.fee,totalDebit:reserved.total_debit,message:"Bank payout completed."});}
  if(status==="FAILED"||status==="REVERSED"){await rpc("aurapay_settle_bank_transfer_v2",{p_reference:reference,p_status:status,p_provider_reference:String(t.reference||reference),p_note:t.complete_message||"payment provider payout failed"});throw new HttpError(502,t.complete_message||"The bank payout failed. Funds have been returned to your wallet.");}
  return send(res,202,{ok:true,reference,status:"processing",amount:amt,fee:reserved.fee,totalDebit:reserved.total_debit,message:"Bank payout submitted and awaiting confirmation."});
 }
 if(url.pathname==="/api/banks/resolve"&&req.method==="POST"){const b=await body(req);const bank=String(b.bankCode||"").trim(),acct=String(b.accountNumber||"").replace(/\D/g,"");if(!bank||!/^\d{10}$/.test(acct))throw new HttpError(400,"Enter a valid bank and 10-digit account number.");env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/accounts/resolve",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({account_number:acct,account_bank:bank}),signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error"||!d.data?.account_name)throw new HttpError(400,"Could not verify this bank account. Check the details and try again.");return send(res,200,{accountName:d.data.account_name,accountNumber:d.data.account_number||acct,bankCode:bank});}
 if(url.pathname==="/api/transfers/status"&&req.method==="GET"){const reference=String(url.searchParams.get("reference")||"");if(!reference)throw new HttpError(400,"Transfer reference is required.");const rows=await db("aurapay_transfers?reference=eq."+encodeURIComponent(reference)+"&user_id=eq."+encodeURIComponent(user.id)+"&select=reference,status,provider_transfer_id,amount_ngn,recipient_account_number,recipient_bank_code");const t=rows?.[0];if(!t)throw new HttpError(404,"Transfer not found.");let status=t.status;if(status==="processing"){let transferId=t.provider_transfer_id;if(!transferId){const list=await fetch("https://api.flutterwave.com/v3/transfers?reference="+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const ld=await list.json().catch(()=>({}));const found=Array.isArray(ld.data)?ld.data[0]:ld.data;if(found?.id&&found.reference===reference&&found.currency==="NGN"&&String(found.account_number)===t.recipient_account_number&&String(found.bank_code)===t.recipient_bank_code&&Number(found.amount)>=Number(t.amount_ngn)){transferId=String(found.id);await rpc("aurapay_record_transfer_provider",{p_reference:reference,p_provider_id:transferId,p_provider_reference:String(found.reference||reference)});}}if(transferId){const r=await fetch("https://api.flutterwave.com/v3/transfers/"+encodeURIComponent(transferId),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const d=await r.json().catch(()=>({}));if(r.ok&&d.data?.status&&d.data.reference===reference&&d.data.currency==="NGN"&&String(d.data.account_number)===t.recipient_account_number&&String(d.data.bank_code)===t.recipient_bank_code&&Number(d.data.amount)>=Number(t.amount_ngn)){const ps=String(d.data.status).toUpperCase();if(["SUCCESSFUL","SUCCESS","FAILED","REVERSED"].includes(ps)){const settled=await rpc("aurapay_settle_bank_transfer_v2",{p_reference:reference,p_status:ps,p_provider_reference:String(d.data.reference||reference),p_note:d.data.complete_message||"Provider status check"});status=settled.status||status;}}}}return send(res,200,{reference,status});}
 if(url.pathname==="/api/bills/status"&&req.method==="GET"){const ownRef=String(url.searchParams.get("reference")||"");if(!ownRef)throw new HttpError(400,"Bill reference is required.");const rows=await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(ownRef)+"&user_id=eq."+encodeURIComponent(user.id)+"&select=reference,status,provider_reference");const order=rows?.[0];if(!order)throw new HttpError(404,"Bill order not found.");const status=await reconcileBill(ownRef,order.provider_reference||"");return send(res,200,{reference:ownRef,status});}
 if(url.pathname==="/api/bills/categories"&&req.method==="GET"){env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/top-bill-categories?country=NG",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error")throw new HttpError(502,"Bill categories are temporarily unavailable.");return send(res,200,{categories:d.data||[]});}
 if(url.pathname==="/api/bills/billers"&&req.method==="GET"){const category=String(url.searchParams.get("category")||"").trim();if(!category)throw new HttpError(400,"Choose a bill category.");env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/bills/"+encodeURIComponent(category)+"/billers?country=NG",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error")throw new HttpError(502,"Billers are temporarily unavailable.");return send(res,200,{billers:d.data||[]});}
 if(url.pathname==="/api/bills/items"&&req.method==="GET"){const biller=String(url.searchParams.get("billerCode")||"").trim();if(!biller)throw new HttpError(400,"Choose a biller.");env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/billers/"+encodeURIComponent(biller)+"/items",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error")throw new HttpError(502,"Bill packages are temporarily unavailable.");return send(res,200,{items:d.data||[]});}
 if(url.pathname==="/api/bills/validate"&&req.method==="POST"){const b=await body(req);const item=String(b.itemCode||"").trim(),customer=String(b.customerId||"").trim(),category=String(b.category||"").toUpperCase();if(!item||!customer)throw new HttpError(400,"Choose a package and enter the customer number.");if(["AIRTIME","MOBILEDATA"].includes(category))return send(res,200,{valid:true,name:"Customer details accepted"});env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/bill-items/"+encodeURIComponent(item)+"/validate?customer="+encodeURIComponent(customer),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status!=="success"||d.data?.response_code!=="00")throw new HttpError(400,d.data?.response_message||d.message||"The biller could not verify this customer number.");return send(res,200,{valid:true,name:d.data.name||"",customer:d.data.customer||customer,fee:d.data.fee||0,minimum:d.data.minimum||0,maximum:d.data.maximum||0});}
 if(url.pathname==="/api/bills"&&req.method==="POST"){await requireVerifiedKyc(user.id);const b=await body(req);const cur=currency(b.currency||"NGN");if(cur!=="NGN")throw new HttpError(400,"payment provider bill payment is currently configured for NGN.");const amt=amount(b.amount);const biller=String(b.billerCode||"").trim();const item=String(b.itemCode||"").trim();const customer=String(b.customerId||"").trim();const category=String(b.category||"utility").slice(0,80);if(!biller||!item||!customer)throw new HttpError(400,"Choose a biller and package, then enter the customer or meter number.");env("FLW_SECRET_KEY");const itemResp=await fetch("https://api.flutterwave.com/v3/billers/"+encodeURIComponent(biller)+"/items",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const itemData=await itemResp.json().catch(()=>({}));const itemInfo=(itemData.data||[]).find(x=>x.item_code===item);if(!itemResp.ok||!itemInfo)throw new HttpError(400,"The selected bill package is no longer available.");if(Number(itemInfo.amount)>0&&Math.abs(Number(itemInfo.amount)-amt)>0.001)throw new HttpError(400,"The amount must match the selected package price of NGN "+Number(itemInfo.amount).toLocaleString("en-NG")+".");if(!["AIRTIME","MOBILEDATA"].includes(category)){const vr=await fetch("https://api.flutterwave.com/v3/bill-items/"+encodeURIComponent(item)+"/validate?customer="+encodeURIComponent(customer),{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(12000)});const vd=await vr.json().catch(()=>({}));if(!vr.ok||vd.status!=="success"||vd.data?.response_code!=="00")throw new HttpError(400,"The customer or meter details could not be verified. Check them and try again.");}
 const reference=ref("APB");await rpc("aurapay_reserve_bill",{p_user:user.id,p_currency:cur,p_amount:amt,p_reference:reference,p_category:category,p_biller_code:biller,p_item_code:item,p_customer_id:customer});
 let pr,result;try{pr=await fetch("https://api.flutterwave.com/v3/billers/"+encodeURIComponent(biller)+"/items/"+encodeURIComponent(item)+"/payment",{method:"POST",headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({country:"NG",customer_id:customer,amount:amt,reference,callback_url:APP_URL+"/api/webhooks/flutterwave"}),signal:AbortSignal.timeout(20000)});}catch(e){await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",provider_response:{timeout:true}})}).catch(()=>{});return send(res,202,{ok:true,status:"pending",reference,message:"The biller response timed out. Your funds remain reserved while Aurapay checks the provider status. Do not submit again."});}
 result=await pr.json().catch(()=>({}));if(!pr.ok){if(pr.status>=500){await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",provider_response:result})});return send(res,202,{ok:true,status:"pending",reference,message:"The biller is still confirming the request. Your funds remain reserved."});}await rpc("aurapay_release_bill",{p_reference:reference,p_response:result});throw new HttpError(502,"The selected service rejected the payment. Reserved funds have been released.");}
 if(result.status==="error"){await rpc("aurapay_release_bill",{p_reference:reference,p_response:result});throw new HttpError(502,result.message||"The biller rejected the payment. Reserved funds have been released.");}
 const txRef=String(result.data?.tx_ref||"");await db("aurapay_bill_orders?reference=eq."+encodeURIComponent(reference),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"pending",provider_reference:txRef,provider_response:result})});
 return send(res,202,{ok:true,status:"pending",reference,message:"Bill payment submitted. Your funds remain reserved until payment provider confirms the result."});}
 if(url.pathname==="/api/banks"&&req.method==="GET"){env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/banks/NG",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error")throw new HttpError(502,"Bank directory is temporarily unavailable.");return send(res,200,{banks:d.data||[]});}
 throw new HttpError(404,"API route not found.");
}
const mime={".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",".js":"text/javascript; charset=utf-8",".svg":"image/svg+xml",".png":"image/png",".jpg":"image/jpeg",".webp":"image/webp"};
async function staticFile(req,res,url){if(url.pathname==="/config.js"){res.writeHead(200,{"Content-Type":"text/javascript; charset=utf-8","Cache-Control":"no-store"});return res.end("window.AURAPAY_CONFIG="+JSON.stringify({supabaseUrl:SUPABASE_URL,supabasePublishableKey:SUPABASE_PUBLISHABLE_KEY,currencies:CURRENCIES})+";");}let rel=url.pathname==="/travel"?"travel.html":url.pathname==="/dashboard"||["/payouts","/bill-payments","/kyc","/developers","/api-docs","/crypto"].includes(url.pathname)?"index.html":url.pathname==="/"?"landing.html":["/login","/signin","/signup"].includes(url.pathname)?"login.html":decodeURIComponent(url.pathname.slice(1));if(rel.includes("..")||rel.startsWith("api/"))return send(res,404,{error:"Not found"});const file=path.join(PUBLIC,rel);try{const data=await fs.readFile(file);res.writeHead(200,{"Content-Type":mime[path.extname(file)]||"application/octet-stream","Cache-Control":rel.endsWith(".html")?"no-store":"public,max-age=300","X-Frame-Options":"DENY","X-Content-Type-Options":"nosniff"});res.end(data);}catch{return send(res,404,{error:"Not found"});}}
http.createServer(async(req,res)=>{const url=new URL(req.url||"/","http://"+(req.headers.host||"localhost"));try{if(url.pathname.startsWith("/api/"))await api(req,res,url);else if(req.method==="GET"||req.method==="HEAD")await staticFile(req,res,url);else send(res,405,{error:"Method not allowed"});}catch(e){const s=Number(e.status||500);if(s>=500)console.error("Aurapay error:",e.message);if(!res.headersSent)send(res,s,{error:e instanceof HttpError?e.message:"The request could not be completed. Please retry."});else res.end();}}).listen(PORT,"0.0.0.0",()=>console.log("Aurapay-bm listening on "+PORT));
