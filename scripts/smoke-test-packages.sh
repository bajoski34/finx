#!/usr/bin/env bash
# Packs the built libraries, installs them into an empty project and imports them with
# both require() and import, the way someone installing from npm would.
# Run after `nx run-many -t build`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

npm pack "$ROOT/dist/packages/core-domain" "$ROOT/dist/packages/adapter" "$ROOT/dist/packages/ledger" "$ROOT/dist/packages/pricing" "$ROOT/dist/packages/webhooks" "$ROOT/dist/packages/idempotency" "$ROOT/dist/packages/orchestration" "$ROOT/dist/packages/reconciliation" --pack-destination "$WORK" --loglevel=warn >/dev/null
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund ./finxjs-core-domain-*.tgz ./finxjs-adapters-*.tgz ./finxjs-ledger-*.tgz ./finxjs-pricing-*.tgz ./finxjs-webhooks-*.tgz ./finxjs-idempotency-*.tgz ./finxjs-orchestration-*.tgz ./finxjs-reconciliation-*.tgz >/dev/null

node -e "
const f = require('@finxjs/adapters');
const keys = f.listAdapters().map((m) => m.key);
for (const k of ['sandbox', 'flutterwave', 'bridge', 'nuvion', 'sokin', 'jeeves']) {
  if (!keys.includes(k)) throw new Error('missing adapter ' + k);
}
if (f.minorToDecimalString(150050, 'NGN') !== '1500.50') throw new Error('money helper broken');
console.log('require ok:', keys.join(', '));
"

printf "import { createAdapter } from '@finxjs/adapters';\nconsole.log('import ok:', createAdapter('sandbox').key);\n" > check.mjs
node -e "
const { Ledger, MemoryLedgerStore } = require('@finxjs/ledger');
(async () => {
  const l = new Ledger(new MemoryLedgerStore());
  await l.openAccounts([{ id: 'a', currency: 'NGN', type: 'asset' }, { id: 'w', currency: 'NGN', type: 'liability' }]);
  await l.record({ id: 'e', legs: [{ debit: 'a', credit: 'w', amount: 100 }] });
  if ((await l.balance('w')).posted !== 100n) throw new Error('ledger broken');
  console.log('ledger ok');
})();
"
node -e "
const { Pricing } = require('@finxjs/pricing');
const p = new Pricing({ plans: [{ id: 'p', version: 1, rules: [{ name: 'f', fee: { type: 'percent', bps: 150, plus: 10000 } }] }], defaultPlanId: 'p' });
if (p.quote({ kind: 'payout', amount: 10000000, currency: 'NGN' }).senderFees !== 160000n) throw new Error('pricing broken');
console.log('pricing ok');
"
node -e "
const { WebhookInbox, MemoryInboxStore } = require('@finxjs/webhooks');
const { createAdapter } = require('@finxjs/adapters');
(async () => {
  const inbox = new WebhookInbox({ adapters: { sandbox: createAdapter('sandbox') }, store: new MemoryInboxStore() });
  let seen = 0;
  inbox.on('*', () => { seen++; });
  const d = { provider: 'sandbox', rawBody: '{\"type\":\"ping\"}', headers: {} };
  if ((await inbox.receive(d)).status !== 'accepted' || (await inbox.receive(d)).status !== 'duplicate') throw new Error('webhooks broken');
  await inbox.process();
  if (seen !== 1) throw new Error('webhooks handler broken');
  console.log('webhooks ok');
})();
"
node -e "
const { IdempotencyService } = require('@finxjs/idempotency');
(async () => {
  const s = new IdempotencyService();
  const k = s.generateKey('POST', '/payouts', '{}', 'org', 'k1');
  if ((await s.checkIdempotency(k)) !== null) throw new Error('idempotency broken');
  await s.storeResponse(k, { statusCode: 201, headers: {}, body: { ok: true }, createdAt: '' });
  if ((await s.checkIdempotency(k)).statusCode !== 201) throw new Error('idempotency replay broken');
  console.log('idempotency ok');
})();
"
node -e "
const { PayoutRouter } = require('@finxjs/orchestration');
const { createAdapter } = require('@finxjs/adapters');
(async () => {
  const r = new PayoutRouter({ routes: [{ provider: 'sandbox', adapter: createAdapter('sandbox'), currencies: ['NGN'] }] });
  const res = await r.payout({ reference: 'r1', amount: 100, currency: 'NGN' });
  if (res.status !== 'submitted' || !(await r.payout({ reference: 'r1', amount: 100, currency: 'NGN' })).reused) throw new Error('orchestration broken');
  console.log('orchestration ok');
})();
"
node -e "
const { reconcilePayouts, toMinorUnits, parseCsv } = require('@finxjs/reconciliation');
const { Ledger, MemoryLedgerStore } = require('@finxjs/ledger');
(async () => {
  if (toMinorUnits('1,500.50', 'NGN') !== 150050n || parseCsv('a,b\\n1,2')[0].b !== '2') throw new Error('reconciliation helpers broken');
  const r = await reconcilePayouts({ provider: 'p', ledger: new Ledger(new MemoryLedgerStore()), rows: [{ reference: 'x', amount: 1, currency: 'NGN', status: 'completed' }] });
  if (r.findings[0].kind !== 'missing_in_ledger') throw new Error('reconciliation broken');
  console.log('reconciliation ok');
})();
"
node check.mjs

EXTRA=$(ls node_modules | grep -v '^@finxjs$' || true)
if [ -n "$EXTRA" ]; then
  echo "Unexpected runtime dependencies installed: $EXTRA"
  exit 1
fi
echo "packages install cleanly with no extra dependencies"
