#!/usr/bin/env bash
# Builds the web app, packs it with the committed API source and zip-deploys
# both to App Service. Usage: APP=app-lendly-<suffix> scripts/deploy-azure.sh
set -euo pipefail
RG=rg-lendly; APP="${APP:?set APP=app-lendly-<suffix>}"
API="$(cd "$(dirname "$0")/.." && pwd)"; WEB="$(cd "$API/../lendly-web" && pwd)"

# Only deploy what is merged and committed.
for r in "$API" "$WEB"; do
  [ "$(git -C "$r" branch --show-current)" = "master" ] || { echo "$r: not on master"; exit 1; }
  [ -z "$(git -C "$r" status --porcelain)" ] || { echo "$r: uncommitted changes"; exit 1; }
done

(cd "$WEB" && npm ci && npx ng build)

rm -rf "$API/.deploy" "$API/deploy.zip" && mkdir "$API/.deploy"
trap 'rm -rf "$API/.deploy" "$API/deploy.zip"' EXIT   # the package is only needed for the upload
git -C "$API" archive HEAD | tar -x -C "$API/.deploy"   # committed files only: never .env
cp -R "$WEB/dist/lendly-web/browser" "$API/.deploy/public"
(cd "$API/.deploy" && zip -qr "$API/deploy.zip" .)
az webapp deploy -g "$RG" -n "$APP" --src-path "$API/deploy.zip" --type zip
