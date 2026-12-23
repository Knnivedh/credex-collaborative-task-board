# Credex — Real-Time Collaborative Task Board

A Trello-style collaborative task board: authentication, workspaces with
members, boards / lists / cards, drag-and-drop between lists, card comments,
an activity log, and realtime updates over WebSocket. Built as a single
TypeScript codebase that runs locally with **no external services and no
secrets to configure**.

**Stack**

| Layer | Choice |
|---|---|
| Frontend | React 18 + Vite + TypeScript |
| Backend | Node.js + Express + TypeScript |
| Realtime | WebSocket (`ws`), board "rooms" |
| Database | SQLite via Node's built-in `node:sqlite` (zero-install locally; schema ports 1:1 to PostgreSQL — see below) |
| Auth | Email/password, scrypt-hashed passwords, HS256 JWT bearer tokens |
| Tests | Node's built-in test runner, full API + WebSocket integration tests |

> Why SQLite instead of Postgres/Mongo for the runnable version? So the
> reviewer can run everything with `npm install && npm run build && npm start`
> — no database server, Docker, or credentials. The schema is plain
> relational SQL with foreign keys and unique constraints, designed to move
> to PostgreSQL unchanged in structure (see "Swapping SQLite for Postgres").

## Quick start

Requires **Node.js ≥ 22.5** (for the built-in SQLite driver).

```bash
npm install
npm run build     # compiles the TypeScript server + builds the React client
npm start         # serves API + WebSocket + built UI on http://localhost:4000
```

Open <http://localhost:4000>, click **"Try the demo account"**
(`demo@credex.local` / `demo1234`, created on first click), or register your
own account. Create a workspace → a board (starter lists To Do / In Progress /
Done are created for you) → add cards, drag them between lists, click a card
to edit its description and comment.

**See realtime work:** register a second account in another browser/incognito
window, invite it to the workspace by email (Members → Invite), open the same
board in both windows, and move/create a card in one — the other updates
instantly and shows a "Live update" notice. The header shows
`● Live (WebSocket connected)` when the socket is joined to the board room.

### Development mode (hot reload)

```bash
npm run dev:server   # terminal 1: API + WS on :4000
npm run dev:client   # terminal 2: Vite on :5173 (proxies /api and /ws)
```

### Tests

```bash
npm test   # builds the server, boots it on a scratch port with an in-memory DB,
           # runs API/auth/authorization/WebSocket integration tests
```

### Configuration (`.env.example`)

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `4000` | HTTP + WebSocket port |
| `JWT_SECRET` | dev-only fallback | **Set a long random value in production.** If unset, the server logs a warning and uses a clearly-marked dev-only secret so the assignment runs out of the box. |
| `DB_PATH` | `data/app.db` | SQLite file; `:memory:` for ephemeral |

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[React + Vite + TS<br/>drag-and-drop board UI]
    end
    subgraph Server["Node.js + Express + TS (single process)"]
        API[REST API<br/>auth · workspaces · boards<br/>lists · cards · comments · activity]
        WS[WebSocket server<br/>board rooms]
        AUTH[JWT auth +<br/>workspace-membership checks]
    end
    DB[(SQLite<br/>node:sqlite)]
    UI -->|HTTPS JSON + Bearer JWT| API
    UI <-->|ws://…/ws?token=JWT<br/>join board room, live events| WS
    API --> AUTH
    WS --> AUTH
    API --> DB
    API -.->|broadcast card.moved etc.<br/>to board room| WS
```

**Request flow:** every REST call carries a JWT; middleware verifies it and
loads the user. Every workspace/board/list/card/comment handler then checks
workspace membership before reading or writing, so non-members get `403`
(covered by tests). Every mutation also writes an `activity` row and
broadcasts an event to all sockets joined to that board's room; clients
refetch the board on receipt, which keeps the UI consistent without complex
client-side merge logic.

**Data model**

```
users ──< workspace_members >── workspaces ──< boards ──< lists ──< cards ──< comments
  │                                                              │
  └────────────── activity (workspace_id, board_id, actor_id) ───┘
```

Tables: `users(id, name, email UNIQUE, password_hash)`,
`workspaces(id, name, owner_id)`,
`workspace_members(workspace_id, user_id, role ∈ owner/admin/member)`,
`boards(id, workspace_id, title, created_by)`,
`lists(id, board_id, title, position)`,
`cards(id, list_id, title, description, position, created_by, timestamps)`,
`comments(id, card_id, author_id, body)`,
`activity(id, workspace_id, board_id, actor_id, action, detail)`.
Full DDL is in `server/src/db.ts`.

### Swapping SQLite for Postgres

The DDL is standard relational SQL. To move to PostgreSQL: replace
`INTEGER PRIMARY KEY AUTOINCREMENT` with `BIGSERIAL PRIMARY KEY`, `TEXT`
timestamps with `TIMESTAMPTZ DEFAULT now()`, keep the same foreign keys /
`ON DELETE CASCADE` / unique constraints, and swap the `node:sqlite` calls in
`server/src/db.ts` + the small `row/rows/run` helpers in `server/src/index.ts`
for a `pg` pool with `$1, $2…` placeholders. No API or frontend changes are
needed. (MongoDB would work too, but the data is inherently relational —
membership checks and board→list→card joins — so Postgres is the natural fit.)

## API reference

All endpoints except `/api/health` and `/api/auth/*` require
`Authorization: Bearer <JWT>`. Errors are JSON: `{ "error": "…" }`.

| Method & path | Description |
|---|---|
| `GET /api/health` | Liveness check |
| `POST /api/auth/register` `{name,email,password}` | Create account → `{user, token}` (201; 409 if email taken) |
| `POST /api/auth/login` `{email,password}` | Log in → `{user, token}` (401 on bad credentials) |
| `GET /api/auth/me` | Current user |
| `POST /api/workspaces` `{name}` | Create workspace (caller becomes owner) |
| `GET /api/workspaces` | Workspaces the caller belongs to |
| `GET /api/workspaces/:id` | Workspace + members + boards (members only) |
| `POST /api/workspaces/:id/members` `{email, role?}` | Invite a registered user by email |
| `POST /api/workspaces/:id/boards` `{title}` | Create board with starter lists |
| `GET /api/boards/:id` | Board with lists and their cards (+ comment counts) |
| `PATCH /api/boards/:id` `{title}` · `DELETE /api/boards/:id` | Rename / delete board |
| `POST /api/boards/:id/lists` `{title}` | Add list |
| `PATCH /api/lists/:id` `{title?, position?}` · `DELETE /api/lists/:id` | Rename/reorder / delete list |
| `POST /api/lists/:id/cards` `{title, description?}` | Add card |
| `PATCH /api/cards/:id` `{title?, description?, listId?, position?}` | Edit card; `listId` = drag-and-drop move |
| `DELETE /api/cards/:id` | Delete card |
| `GET /api/cards/:id/comments` · `POST /api/cards/:id/comments` `{body}` | List / add comments |
| `GET /api/boards/:id/activity` | Latest 100 activity entries for a board |
| `GET /api/workspaces/:id/activity` | Latest 100 activity entries for a workspace |

## WebSocket protocol

Connect to `ws://<host>/ws?token=<JWT>` (unauthenticated sockets are closed
with code `4401`). Then:

```jsonc
// client → server
{ "type": "join", "boardId": 1 }   // join a board room (membership checked)
{ "type": "ping" }

// server → client
{ "type": "connected", "userId": 1 }
{ "type": "joined", "boardId": 1 }
{ "type": "error", "error": "Not a member of this board workspace" }
{ "type": "pong" }
// broadcast events (to everyone in the board room):
{ "type": "card.created" | "card.updated" | "card.moved" | "card.deleted"
        | "list.created" | "list.updated" | "list.deleted"
        | "comment.created" | "board.updated" | "board.deleted",
  "boardId": 1, "data": { /* affected entity */ }, "at": "<ISO timestamp>" }
```

## Project structure

```
client/src/   App.tsx (board UI, drag-and-drop, comments, activity, live updates)
              api.ts  (typed API client) · styles.css · main.tsx
server/src/   index.ts (Express API + WebSocket rooms + activity + static UI)
              auth.ts  (scrypt password hashing, HS256 JWT)
              db.ts    (SQLite schema)
tests/        api.test.mjs (integration tests: auth, CRUD, authorization, WS)
```

## Honest limitations

- **Single-process realtime:** WebSocket rooms live in server memory. Scaling
  to multiple instances would need a shared pub/sub (e.g. Redis) — the
  broadcast function is the single seam where that would plug in.
- **SQLite locally** instead of a hosted Postgres/Mongo (deliberate, for
  zero-setup review; migration path documented above). `node:sqlite` is
  still marked experimental in Node, though stable enough for this scope.
- **Invites** only work for already-registered emails (no email-sending
  service, so no invite links / password reset / email verification).
- **Card ordering** stores integer positions; drag-and-drop appends to the
  target list (no precise within-list drop index or fractional ordering yet).
- **No** file attachments, labels, due dates, assignees, search, rate
  limiting, or refresh tokens — JWTs expire after 7 days. Roles
  (owner/admin/member) are stored but not yet enforced beyond membership.
- The demo account is a convenience for review; remove/disable it before any
  real deployment, and always set `JWT_SECRET` in production.

## Live demo

https://credex-task-board.nivedhbhat15.workers.dev

Deployed on Cloudflare Workers + D1 (see `deploy/README.md`); the local
Express + SQLite version above is the canonical run.
