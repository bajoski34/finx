#!/usr/bin/env bash
# Packs the built libraries, installs them into an empty project and imports them with
# both require() and import, the way someone installing from npm would.
# Run after `nx run-many -t build`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

npm pack "$ROOT/dist/packages/core-domain" "$ROOT/dist/packages/adapter" --pack-destination "$WORK" --loglevel=warn >/dev/null
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund ./finxjs-core-domain-*.tgz ./finxjs-adapters-*.tgz >/dev/null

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
node check.mjs

EXTRA=$(ls node_modules | grep -v '^@finxjs$' || true)
if [ -n "$EXTRA" ]; then
  echo "Unexpected runtime dependencies installed: $EXTRA"
  exit 1
fi
echo "packages install cleanly with no extra dependencies"
