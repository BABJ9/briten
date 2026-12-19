import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createHostedCheckout, verifyTransaction, verifyWebhookSignature, assertVerifiedPayment } from "./fintech/flutterwave.js";

const ROOT=path.dirname(fileURLToPath(import.meta.url)), PUBLIC=path.join(ROOT,"public"), PORT=Number(process.env.PORT||3000);
const SUPABASE_URL=(process.env.SUPABASE_URL||"").replace(/\/+$/,"");
const SUPABASE_PUBLISHABLE_KEY=process.env.SUPABASE_PUBLISHABLE_KEY||"";
const SUPABASE_SECRET_KEY=process.env.SUPABASE_SECRET_KEY||"";
const CURRENCIES=(process.env.SUPPORTED_CURRENCIES||"NGN,GHS,USD,GBP,EUR").split(",").map(x=>x.trim().toUpperCase()).filter(x=>/^[A-Z]{3}$/.test(x));
const APP_URL=(process.env.APP_URL||"https://aurapay-bm.onrender.com").replace(/\/+$/,"");
class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
function send(res,status,data){res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"strict-origin-when-cross-origin"});res.end(JSON.stringify(data));}
async function body(req,limit=1e6){let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>limit)throw new HttpError(413,"Request is too large.");chunks.push(c);}try{return chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};}catch{throw new HttpError(400,"Invalid JSON body.");}}
function env(...keys){const m=keys.filter(k=>!process.env[k]);if(m.length)throw new HttpError(503,"Service configuration is incomplete: "+m.join(", "));}
async function userFrom(req){const token=(String(req.headers.authorization||"").match(/^Bearer\s+(.+)$/i)||[])[1];if(!token)throw new HttpError(401,"Please sign in.");env("SUPABASE_URL","SUPABASE_PUBLISHABLE_KEY");const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:"Bearer "+token},signal:AbortSignal.timeout(12000)});const u=await r.json().catch(()=>({}));if(!r.ok||!u.id)throw new HttpError(401,"Your session has expired. Sign in again.");return u;}
async function db(pathname,options={}){env("SUPABASE_URL","SUPABASE_SECRET_KEY");const r=await fetch(SUPABASE_URL+"/rest/v1/"+pathname,{...options,headers:{apikey:SUPABASE_SECRET_KEY,Authorization:"Bearer "+SUPABASE_SECRET_KEY,"Content-Type":"application/json",...(options.headers||{})},signal:AbortSignal.timeout(15000)});const raw=await r.text();let data;try{data=raw?JSON.parse(raw):null;}catch{data=raw;}if(!r.ok)throw new HttpError(502,"Database operation failed ("+r.status+").");return data;}
async function rpc(name,args){return db("rpc/"+name,{method:"POST",body:JSON.stringify(args)});}
function ref(prefix){return prefix+"_"+Date.now().toString(36)+"_"+crypto.randomBytes(7).toString("hex");}
function amount(v){const n=Number(v);if(!Number.isFinite(n)||n<=0||n>100000000||Math.round(n*100)!==n*100)throw new HttpError(400,"Enter a valid amount with up to 2 decimal places.");return n;}
function currency(v){const c=String(v||"NGN").toUpperCase();if(!CURRENCIES.includes(c))throw new HttpError(400,"That currency is not enabled.");return c;}
async function api(req,res,url){
 if(url.pathname==="/api/health"&&req.method==="GET")return send(res,200,{ok:true,app:"Aurapay-bm",status:"ready",configured:{supabase:Boolean(SUPABASE_URL&&SUPABASE_PUBLISHABLE_KEY&&SUPABASE_SECRET_KEY),flutterwave:Boolean(process.env.FLW_SECRET_KEY&&process.env.FLW_SECRET_HASH),currencies:CURRENCIES}});
 if(url.pathname==="/api/webhooks/flutterwave"&&req.method==="POST"){if(!verifyWebhookSignature(req.headers))throw new HttpError(401,"Invalid webhook signature.");const payload=await body(req);const txId=payload.data?.id;if(txId){const tx=await verifyTransaction(String(txId));const txRef=tx.tx_ref;const rows=await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef)+"&select=reference,amount,currency,status");const d=rows?.[0];if(d&&d.status==="pending"){assertVerifiedPayment(tx,{txRef,amountMinor:Math.round(Number(d.amount)*100),currency:d.currency});await rpc("aurapay_credit_deposit",{p_reference:txRef,p_provider_transaction_id:String(txId)});}}return send(res,200,{received:true});}
 const user=await userFrom(req);
 if(url.pathname==="/api/me"&&req.method==="GET"){
  const id=encodeURIComponent(user.id);
  const [wallets,ledger,deposits,withdrawals,transfers,profile,kyc]=await Promise.all([
   db("aurapay_wallet_balances?user_id=eq."+id+"&select=currency,available,pending,updated_at&order=currency"),
   db("aurapay_financial_ledger?user_id=eq."+id+"&select=reference,currency,entry_type,amount,available_delta,balance_after,description,created_at&order=created_at.desc&limit=30"),
   db("aurapay_deposit_intents?user_id=eq."+id+"&select=reference,currency,amount,status,created_at&order=created_at.desc&limit=10"),
   db("aurapay_withdrawal_requests?user_id=eq."+id+"&select=reference,currency,amount,status,created_at&order=created_at.desc&limit=10"),
   db("aurapay_internal_transfers?or=(sender_user_id.eq."+id+",recipient_user_id.eq."+id+")&select=reference,currency,amount,note,created_at,sender_user_id,recipient_user_id&order=created_at.desc&limit=10"),
   db("aurapay_profiles?user_id=eq."+id+"&select=display_name").then(x=>x?.[0]||null),
   db("aurapay_kyc_checks?user_id=eq."+id+"&select=status").then(x=>x?.[0]||{status:"pending"})
  ]);
  return send(res,200,{user:{id:user.id,email:user.email,name:profile?.display_name||user.user_metadata?.full_name||""},wallets,ledger,deposits,withdrawals,transfers,kyc});
 }
 if(url.pathname==="/api/deposits"&&req.method==="POST"){
  const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);if(amt<(cur==="NGN"?100:1))throw new HttpError(400,"Deposit amount is below the minimum.");const txRef=ref("APD");
  const intent={user_id:user.id,currency:cur,amount:amt,reference:txRef,status:"pending"};
  await db("aurapay_deposit_intents",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify(intent)});
  try{const checkout=await createHostedCheckout({txRef,amount:Math.round(amt*100),currency:cur,customer:{email:user.email,name:String(b.name||user.user_metadata?.full_name||"Aurapay customer").slice(0,100)},meta:{user_id:user.id,product:"wallet_funding"}});await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({checkout_url:checkout.checkoutUrl})});return send(res,201,{checkoutUrl:checkout.checkoutUrl,reference:txRef});}
  catch(e){await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef),{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"failed"})}).catch(()=>{});throw e;}
 }
 if(url.pathname==="/api/payments/flutterwave/callback"&&req.method==="GET"){
  const txId=url.searchParams.get("transaction_id"),txRef=url.searchParams.get("tx_ref");if(!txId||!txRef)throw new HttpError(400,"Payment reference is missing.");const rows=await db("aurapay_deposit_intents?reference=eq."+encodeURIComponent(txRef)+"&user_id=eq."+encodeURIComponent(user.id)+"&select=reference,amount,currency,status");const d=rows?.[0];if(!d)throw new HttpError(404,"Deposit not found.");if(d.status==="pending"){const tx=await verifyTransaction(txId);assertVerifiedPayment(tx,{txRef,amountMinor:Math.round(Number(d.amount)*100),currency:d.currency});await rpc("aurapay_credit_deposit",{p_reference:txRef,p_provider_transaction_id:txId});}res.writeHead(302,{Location:"/?payment=verified"});return res.end();
 }
 if(url.pathname==="/api/transfers/internal"&&req.method==="POST"){const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);const result=await rpc("aurapay_internal_transfer",{p_sender:user.id,p_recipient_email:String(b.recipientEmail||"").trim(),p_currency:cur,p_amount:amt,p_reference:ref("APT"),p_note:String(b.note||"").slice(0,140)});return send(res,201,result);}
 if(url.pathname==="/api/withdrawals"&&req.method==="POST"){const b=await body(req);const cur=currency(b.currency);const amt=amount(b.amount);if(cur!=="NGN")throw new HttpError(400,"Bank withdrawals are currently enabled for NGN only.");const bank=String(b.bankCode||"").trim(),acct=String(b.accountNumber||"").replace(/\D/g,""),name=String(b.accountName||"").trim();if(!bank||!/^\d{10}$/.test(acct)||!name)throw new HttpError(400,"Enter a valid bank, 10-digit account number and account name.");const result=await rpc("aurapay_request_withdrawal",{p_user:user.id,p_currency:cur,p_amount:amt,p_bank_code:bank,p_account_number:acct,p_account_name:name,p_reference:ref("APW")});return send(res,201,result);}
 if(url.pathname==="/api/banks"&&req.method==="GET"){env("FLW_SECRET_KEY");const r=await fetch("https://api.flutterwave.com/v3/banks/NG",{headers:{Authorization:"Bearer "+process.env.FLW_SECRET_KEY},signal:AbortSignal.timeout(15000)});const d=await r.json().catch(()=>({}));if(!r.ok||d.status==="error")throw new HttpError(502,"Bank directory is temporarily unavailable.");return send(res,200,{banks:d.data||[]});}
 throw new HttpError(404,"API route not found.");
}
const mime={".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",".js":"text/javascript; charset=utf-8",".svg":"image/svg+xml",".png":"image/png",".jpg":"image/jpeg",".webp":"image/webp"};
async function staticFile(req,res,url){if(url.pathname==="/config.js"){res.writeHead(200,{"Content-Type":"text/javascript; charset=utf-8","Cache-Control":"no-store"});return res.end("window.AURAPAY_CONFIG="+JSON.stringify({supabaseUrl:SUPABASE_URL,supabasePublishableKey:SUPABASE_PUBLISHABLE_KEY,currencies:CURRENCIES})+";");}let rel=url.pathname==="/"?"index.html":url.pathname==="/login"?"login.html":decodeURIComponent(url.pathname).replace(/^\/+/, "");if(rel.includes("..")||rel.startsWith("api/"))return send(res,404,{error:"Not found"});const file=path.join(PUBLIC,rel);try{const data=await fs.readFile(file);res.writeHead(200,{"Content-Type":mime[path.extname(file)]||"application/octet-stream","Cache-Control":rel.endsWith(".html")?"no-store":"public,max-age=300","X-Frame-Options":"DENY","X-Content-Type-Options":"nosniff"});res.end(data);}catch{return send(res,404,{error:"Not found"});}}
http.createServer(async(req,res)=>{const url=new URL(req.url||"/","http://"+(req.headers.host||"localhost"));try{if(url.pathname.startsWith("/api/"))await api(req,res,url);else if(req.method==="GET"||req.method==="HEAD")await staticFile(req,res,url);else send(res,405,{error:"Method not allowed"});}catch(e){const s=Number(e.status||500);if(s>=500)console.error("Aurapay error:",e.message);if(!res.headersSent)send(res,s,{error:e instanceof HttpError?e.message:"The request could not be completed. Please retry."});else res.end();}}).listen(PORT,"0.0.0.0",()=>console.log("Aurapay-bm listening on "+PORT));
