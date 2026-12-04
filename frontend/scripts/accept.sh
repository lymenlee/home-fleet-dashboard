#!/usr/bin/env bash
# Acceptance sequence from the internal task brief, verbatim, plus the behavioural checks.
# Run from the workspace root (the dir containing app/): bash app/scripts/accept.sh
# Uses job control so `kill %1` kills exactly the preview it started (no pkill -f pattern matching).
set -m
run() { echo "\$ $*"; }

run 'cd app && npm install && npm run build'
cd app || exit 1
npm install --no-audit --no-fund 2>&1 | grep -v '^npm notice'
npm run build 2>&1 | grep -v '^npm notice'
run 'ls -la dist/index.html'; ls -la dist/index.html

run 'npx vite preview --port 8799 &'
npx vite preview --port 8799 --strictPort > /dev/null 2>&1 &
for i in $(seq 1 40); do curl -s -o /dev/null http://localhost:8799/ && break; sleep 0.25; done

run 'curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8799/'
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8799/
run 'curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8799/wall'
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8799/wall
run 'curl -s http://localhost:8799/wall | grep -c "<div id=\"root\">"    # /wall body really is index.html'
curl -s http://localhost:8799/wall | grep -c '<div id="root">'
run 'curl -s http://localhost:8799/api/health'
curl -s http://localhost:8799/api/health; echo
run 'curl -s -o /dev/null -w "%{http_code}\n" "http://localhost:8799/api/history?src=omen&metric=tctl&range=1h&interval=5m"   # P1.5, expected 404 today'
curl -s -o /dev/null -w "%{http_code}\n" "http://localhost:8799/api/history?src=omen&metric=tctl&range=1h&interval=5m"

run 'node scripts/verify.mjs    # behavioural checks, headless Chromium over CDP pipe'
timeout 400 node scripts/verify.mjs 2>&1
VERIFY=$?

run 'kill %1'
kill %1
for i in $(seq 1 20); do ss -ltn | grep -q ':8799 ' || break; sleep 0.25; done
run 'ss -ltn | grep 8799 || echo "8799 closed"'
ss -ltn | grep ':8799 ' || echo "8799 closed"
rm -rf .verify/profile
exit $VERIFY
