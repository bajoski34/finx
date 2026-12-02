#!/usr/bin/env bash
# Turns a built app into a folder that runs with plain `node`, the way it would after an npm install:
# the @finxjs libraries are packed and installed like published packages, plus the third-party
# runtime dependencies you name (at the versions in the root package.json).
#
#   npx nx run-many -t build
#   ./scripts/package-app.sh api-gateway fastify @fastify/helmet @fastify/rate-limit pg
#   node dist/runtime/api-gateway/main.js
set -euo pipefail

APP="$1"; shift
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/runtime/$APP"
[ -d "$ROOT/dist/apps/$APP/src" ] || { echo "build $APP first: npx nx build $APP"; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT/.packs"
cp -R "$ROOT/dist/apps/$APP/src/." "$OUT/"
find "$OUT" -name '*.d.ts' -delete -o -name '*.spec.js*' -delete

for pkg in "$ROOT"/dist/packages/*/; do
  [ -f "$pkg/package.json" ] && grep -q '"@finxjs/' "$pkg/package.json" && npm pack "$pkg" --pack-destination "$OUT/.packs" --loglevel=warn >/dev/null
done

node - "$OUT" "$ROOT" "$APP" "$@" <<'JS'
const fs = require('fs'), path = require('path');
const [out, root, app, ...thirdParty] = process.argv.slice(2);
const rootPkg = require(path.join(root, 'package.json'));
const versions = { ...rootPkg.devDependencies, ...rootPkg.dependencies };
const deps = {};
for (const name of thirdParty) {
  if (!versions[name]) throw new Error(`${name} is not in the root package.json`);
  deps[name] = versions[name];
}
for (const f of fs.readdirSync(path.join(out, '.packs'))) {
  const name = '@finxjs/' + f.replace(/^finxjs-/, '').replace(/-\d+\.\d+\.\d+.*\.tgz$/, '');
  deps[name] = `file:.packs/${f}`;
}
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: `finx-${app}`, private: true, main: 'main.js', type: 'commonjs', dependencies: deps }, null, 2) + '\n');
JS

(cd "$OUT" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null)
echo "ready: node $OUT/main.js"
