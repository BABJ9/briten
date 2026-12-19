# Aurapay-bm fintech rebuild

This branch adds the database foundation for a Flutterwave-first, multi-currency fintech rebuild. It is intentionally additive and does not replace the current Render production service or existing Supabase authentication.

## Existing infrastructure discovered
- Render service: `aurapay-bm` at `https://aurapay-bm.onrender.com`
- Render service ID: `srv-dbmbhlec6qcc738hnacg`
- Connected repository: `BABJ9/briten`, branch `main`
- Current repository app identifies itself as Trade-Me; the production URL is Aurapay-bm. This rebuild is isolated on `aurapay-fintech-rebuild` until reviewed.
- Supabase project: `nopjflcndafxuvvxpmqg`; it was paused and has been requested to resume. Do not apply schema until it reports ACTIVE_HEALTHY and existing tables/migrations have been inspected.

## Architecture
- Render Node.js web service: authenticated application API, provider adapters, admin API, webhook ingress, health/readiness checks.
- Supabase Auth: keep existing users and login; validate bearer tokens server-side.
- Supabase Postgres: customer wallet records, multi-currency double-entry ledger, payment intents, idempotent provider-event inbox, FX quote snapshots and private audit records.
- Flutterwave: hosted checkout, transaction verification, webhook notifications, and supported payout/virtual-account rails after merchant enablement.
- Cloudflare: WAF, rate limiting and bot controls in front of public endpoints.
- Sentry: backend exception and performance monitoring.
- Queue/worker: asynchronous webhook processing, reconciliation, payouts and notification delivery.

## Financial invariants
1. Store money as integer minor units plus ISO-4217 currency; never use floating point for balances.
2. Every posted ledger transaction must balance debits and credits per currency.
3. A payment callback never credits a wallet by itself. Verify transaction server-to-server and compare tx_ref, amount, currency, status and expected customer/order before posting.
4. Verify Flutterwave webhook signature using the configured secret hash with constant-time comparison. Persist each event under a unique provider/event key before processing.
5. Idempotency keys and unique provider references prevent duplicate credits and payouts.
6. FX conversions use a saved quote, explicit source/destination amounts, fees, rate and expiry; never silently convert a balance.
7. Payouts remain pending until provider confirmation; reconcile provider statements and internal ledger daily.
8. Admin adjustments require privileged roles, step-up authentication, dual approval above configured thresholds and immutable audit records.

## Flutterwave scope
Use hosted checkout and server-side transaction verification first. Enable transfers, virtual accounts, direct debits, and non-NGN/GHS corridors only after the Flutterwave merchant account has the relevant capabilities enabled. Flutterwave's virtual-account documentation currently lists NGN and GHS, not every global currency. Multi-currency wallet accounting is separate from provider collection availability.

## Regulatory boundary
Do not represent Aurapay-bm as a licensed bank or independently hold customer funds unless the company has the required CBN authorization. The operating model must use a licensed sponsor/settlement partner or the relevant Aurapay licence before enabling stored-value wallets and customer payouts.

## Environment variables (Render)
Required:
- `APP_URL`
- `NODE_ENV=production`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_SECRET_KEY` (server only; never expose to browser)
- `FLW_PUBLIC_KEY`
- `FLW_SECRET_KEY` (server only)
- `FLW_SECRET_HASH` (webhook signature secret)
- `FLW_ENVIRONMENT=test` initially; change to live only after certification and end-to-end testing
- `DEFAULT_CURRENCY=NGN`
- `SUPPORTED_CURRENCIES=NGN,GHS,USD,GBP,EUR` (product allowlist only; actual provider support must be checked per corridor)
- `SENTRY_DSN` (optional until configured)
- `CLOUDFLARE_TURNSTILE_SECRET_KEY` (optional if Turnstile is enabled)

Do not put secrets in source control or variables prefixed with `NEXT_PUBLIC_`, `VITE_` or other browser-exposed prefixes. Existing Cloudflare AI variables should not be deleted until the product/UI migration is complete.

## API surface planned
- `GET /api/health`
- `GET /api/fintech/wallets`
- `POST /api/fintech/payments/checkout`
- `GET /api/fintech/payments/:txRef`
- `POST /api/webhooks/flutterwave`
- `POST /api/fintech/transfers`
- `GET /api/fintech/transactions`
- `GET /api/fintech/fx/quote?from=...&to=...&amount=...`
- `POST /api/fintech/fx/convert`
- `GET /api/admin/reconciliation`

These routes must be wired to the ledger and tested before production traffic is enabled.
