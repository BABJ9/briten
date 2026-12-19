import crypto from "node:crypto";

const API = "https://api.flutterwave.com/v3";
const secret = () => {
  const value = process.env.FLW_SECRET_KEY;
  if (!value) throw new Error("FLW_SECRET_KEY is not configured");
  return value;
};
const baseUrl = () => {
  const value = process.env.APP_URL;
  if (!value) throw new Error("APP_URL is not configured");
  return value.replace(/\/+$/, "");
};
async function flw(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${secret()}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.status === "error") {
    throw new Error(`Flutterwave request failed (${response.status})`);
  }
  return body;
}

export async function createHostedCheckout({ txRef, amount, currency, customer, meta = {} }) {
  if (!txRef || !Number.isSafeInteger(amount) || amount <= 0) throw new TypeError("Invalid payment reference or amount");
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("Currency must be ISO-4217 uppercase");
  if (!customer?.email) throw new TypeError("Customer email is required");
  const result = await flw("/payments", {
    method: "POST",
    body: JSON.stringify({
      tx_ref: txRef,
      amount: (amount / 100).toFixed(2),
      currency,
      redirect_url: baseUrl() + "/api/payments/flutterwave/callback",
      customer,
      meta,
      customizations: { title: "Aurapay-bm", description: "Secure payment" }
    })
  });
  if (!result.data?.link) throw new Error("Flutterwave did not return a checkout URL");
  return { checkoutUrl: result.data.link, providerResponse: result };
}

export async function verifyTransaction(transactionId) {
  if (!/^\d+$/.test(String(transactionId))) throw new TypeError("Invalid Flutterwave transaction ID");
  const result = await flw("/transactions/" + encodeURIComponent(String(transactionId)) + "/verify", { method: "GET" });
  return result.data;
}

export function verifyWebhookSignature(headers) {
  const expected = process.env.FLW_SECRET_HASH || "";
  const received = (typeof headers?.get === "function" ? headers.get("verif-hash") : headers?.["verif-hash"] || headers?.["Verif-Hash"]) || "";
  if (!expected || !received) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function assertVerifiedPayment(tx, expected) {
  if (!tx || tx.status !== "successful") throw new Error("Payment is not successful");
  if (tx.tx_ref !== expected.txRef) throw new Error("Payment reference mismatch");
  if (tx.currency !== expected.currency) throw new Error("Payment currency mismatch");
  // Provider amount is expressed in major units; compare with the expected minor units.
  if (Math.round(Number(tx.amount) * 100) < expected.amountMinor) throw new Error("Payment amount is insufficient");
  return true;
}
