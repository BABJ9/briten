# Aurapay-bm
Aurapay-bm is a Node.js wallet application using Supabase Auth/Postgres and Flutterwave for payment collection and Nigerian bill payments.

## Included features
- Existing Supabase user accounts and sessions
- Multi-currency wallet balances
- Flutterwave hosted checkout with server-side verification and signed webhooks
- Idempotent wallet crediting for verified deposits
- Atomic Aurapay-to-Aurapay transfers by recipient email
- Withdrawal requests with balance reservation and a KYC status gate
- Flutterwave bill category, biller and item discovery; wallet reservation and bill settlement/reconciliation
- Owner-scoped RLS on customer-visible financial records

## Render environment
Set the following variables on the Render service. Never expose secret keys in the browser or repository.

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_SECRET_KEY` (server-only)
- `FLW_SECRET_KEY` (server-only)
- `FLW_SECRET_HASH` (must match the webhook secret hash in Flutterwave)
- `APP_URL=https://aurapay-bm.onrender.com`
- `DEFAULT_CURRENCY=NGN`
- `SUPPORTED_CURRENCIES=NGN,GHS,USD,GBP,EUR`
- `FLW_ENVIRONMENT=test` when using test credentials.

Configure Flutterwave webhook URL as `https://aurapay-bm.onrender.com/api/webhooks/flutterwave` and enable retries. The webhook signature is checked and deposit transactions are verified with Flutterwave before wallet crediting.

## Run
Node.js 22+, `npm install`, `npm start`. The start script runs syntax checks first.

## Production requirements and limitations
- Payment methods, currencies, collection and settlement corridors depend on merchant country, account approval and Flutterwave configuration.
- Flutterwave bill payments are currently for Nigerian billers. Flutterwave requires merchant KYC, a funded source balance and server IP allowlisting for bill-payment API access.
- Withdrawals are submitted as `pending_review` and reserve wallet funds. This build does not automatically execute bank payouts; an authorized operations process must review and complete them.
- Do not market Aurapay as a bank or independently hold customer funds without required CBN authorization or a licensed sponsor/settlement partner. Complete AML/KYC, sanctions, fraud, support and reconciliation controls before public production use.
