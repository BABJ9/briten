# Aurapay-bm
Aurapay-bm is a Node.js wallet and payments application using Supabase Auth/Postgres and Flutterwave.

## Features
- Existing Supabase accounts and email authentication
- NGN, GHS, USD, GBP and EUR wallet balances (collection and settlement availability depends on Flutterwave account configuration)
- Flutterwave hosted deposits, server-side verification and signed webhooks
- Atomic Aurapay-to-Aurapay wallet transfers
- Nigerian bank payouts through Flutterwave Transfers API, with KYC gating, idempotency, wallet reservation and status reconciliation
- Nigerian bill categories, billers and package lookup; wallet reservation and settlement/reconciliation
- Owner-scoped RLS and server-only privileged database operations

## Render environment
Set these variables on the Render service. Never expose secret keys in the browser or repository.

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_SECRET_KEY` (server-only)
- `FLW_SECRET_KEY` (server-only)
- `FLW_SECRET_HASH` (must match the webhook secret hash in Flutterwave)
- `APP_URL=https://aurapay-bm.onrender.com`
- `DEFAULT_CURRENCY=NGN`
- `SUPPORTED_CURRENCIES=NGN,GHS,USD,GBP,EUR`
- `FLW_ENVIRONMENT=test` when using test credentials.

Configure Flutterwave webhook URL as `https://aurapay-bm.onrender.com/api/webhooks/flutterwave` and enable retries. The webhook signature is checked; deposits, bills and payouts are reconciled against Flutterwave before final ledger settlement.

## Run
Node.js 22+, `npm install`, `npm start`. Startup runs syntax checks first.

## Provider and regulatory prerequisites
- Flutterwave transfers require Transfers via API enabled, sufficient provider source balance and server IP allowlisting.
- Flutterwave bill payments currently support Nigerian billers and require merchant KYC, a funded source balance and server IP allowlisting.
- NGN bank payouts are blocked until the customer KYC record is verified by an authorized operations process.
- Flutterwave methods and currencies depend on merchant country, approval and enabled settlement corridors; a multi-currency wallet does not imply every payout corridor is active.
- Do not market Aurapay as a bank or independently hold customer funds without the required CBN authorization or a licensed sponsor/settlement partner. Complete AML/KYC, sanctions, fraud, customer support and reconciliation controls before public production use.
