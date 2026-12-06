# Live campaign counter

Opening balance: ILS 15,754; goal: ILS 200,000. Owner confirmed on 2026-12-06
that this covers all institution donations and all new ILS transactions should
count (including successful monthly charges and other payment links).
Cutover: 2026-12-06T12:14:49.000Z (14:14:49 Israel). The initial balance is not
an import of the complete historic Nedarim total. Earlier rows are snapshotted
with an opening amount; only later changes to those rows affect the balance.

## Runtime
- D1 binding DONATIONS_DB; schema is bootstrapped idempotently. No donor names,
  contact information, card fragments, raw responses or raw webhook bodies are saved.
- Required secrets: NEDARIM_API_PASSWORD (Manage3|GetHistoryJson only),
  NEDARIM_WEBHOOK_SECRET (UTF-8 HMAC key).
- GET /api/donations returns aggregate totals and fixed diagnostic codes only.
- POST /api/donations/nedarim requires v1 HMAC-SHA256 over timestamp + '.' + raw
  bytes, maximum 5-minute skew, 64 KiB body maximum, matching MosadNumber 7019349.
- Webhook payload amounts are never counted: signed notifications trigger an
  authenticated history reconciliation. Nedarim's test payload cannot inflate totals.
- Five-minute cron completes missed events; DB lease/rate gate allows at most
  18 new history requests/hour across webhook, initialization and cron.
  Full 2000-row pages continue under the provider's continuation quota, up to
  5 pages per invocation; cursor persists if a larger import needs another run.
- A daily full audit detects cancellations (existing Amount changed to zero).
  New negative refund records reduce totals through normal incremental sync.
- USD and bank standing orders are outside this ILS/credit-history feed.
- Installment Amount is the entire approved transaction, per provider's schema;
  recurring orders count each actual debit, not creation or future promises.
- Browser refresh: every 30 seconds while visible. Usually reflects provider
  history within five minutes; not instant. Cancellation audit can take 24h.
- Static HTML has owner-confirmed fallback; failed refresh preserves last value.
  healthy=false signals a failed or >20-minute-old sync, without publishing secrets.

## Activation
1. Deploy code and confirm GET /api/donations reaches mode=automatic, healthy=true.
2. In Nedarim, activate the exact HMAC key saved to Cloudflare. This affects every
   institution callback; preserve any other existing webhook configuration.
3. Set ONLY the Transaction webhook to
   https://lanetzachachim.com/api/donations/nedarim (do not overwrite another
   integration without resolving it). Leave Keva-creation and Siruv unchanged.
4. Send signed test; expect 200 and no fabricated contribution. Check a real
   confirmed donation later against the public total; no test charge is required.

If authentication/shape fails, inspect syncStatus, never print the API key or
provider body. Do not reset state/baseline to fix an error. Schema and checkpoints
must survive redeployment. Regular ledger UPSERT never overwrites opening_amount.

## Verification
node --test tests/*.test.mjs
npm run build
Tests use SQLite transactions and WebCrypto. They cover HMAC tampering/replay,
Israeli timestamps, integer money, pagination, refunds/cancellations, baseline,
rate gates, malformed provider data, USD/pending exclusion and signed test events.
