# Live demo deployment (Cloudflare Workers + D1)

The canonical app runs locally with `npm install && npm run build && npm start`
(Express + SQLite file). For a free public demo it is also deployed as a
Cloudflare Worker: `deploy/worker.js` exposes the same REST API (and, for the
task board, the same WebSocket protocol), serves the built React UI inlined
into one HTML file, and stores data in Cloudflare D1 (SQLite) instead of a
local file, since Workers have no filesystem.

Redeploy:

```bash
npm install
npm run build
node deploy/inline.mjs /tmp/worker-bundle.js
# Upload /tmp/worker-bundle.js as Worker "credex-task-board" with a D1 binding
# named DB pointing at database "credex-task-board", then enable its workers.dev route. Set a `JWT_SECRET` secret binding (long random value) — never commit it.
```

Demo data is seeded on first request when the database is empty.
