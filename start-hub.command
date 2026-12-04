#!/bin/sh
# CPWT Crew Intercom: start the hub server and open the hub page in Chrome (Mac).
# Double-click this file. Keep the Terminal window open during the event.
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Node.js is not installed. Get it from https://nodejs.org and try again."; read _; exit 1; }
(sleep 2; open -a "Google Chrome" "http://localhost:8080/#hub") &
node server/hub-server.mjs
