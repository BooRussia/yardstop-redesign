#!/usr/bin/env bash
set -euo pipefail
npm run build
npm run verify
node --test .github/lander/policy.test.mjs
