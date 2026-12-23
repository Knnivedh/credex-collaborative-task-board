// Cloudflare Workers deployment wrapper for the live demo.
// The canonical app is server/ (Express + ws + SQLite). This wrapper exposes
// the exact same REST + WebSocket API and serves the built React UI, backed
// by Cloudflare D1 (SQLite) since Workers have no filesystem. Passwords use
// PBKDF2 (WebCrypto) instead of scrypt; JWTs stay HS256. JWT_SECRET is a
// Worker secret binding, never committed. __HTML_JSON__ is replaced at
// deploy time with the inlined dist/index.html — see deploy/README.md.
const HTML = __HTML_JSON__;

let ready = null;
function init(db) {
  if (!ready) {
    ready = db.batch([
      `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS workspaces (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        owner_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS workspace_members (workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
        PRIMARY KEY (workspace_id, user_id))`,
      `CREATE TABLE IF NOT EXISTS boards (id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, title TEXT NOT NULL,
        created_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS lists (id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, title TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY AUTOINCREMENT,
        list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        author_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        board_id INTEGER REFERENCES boards(id) ON DELETE CASCADE,
        actor_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    ].map((sql) => db.prepare(sql)));
  }
  return ready;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const bad = (code, msg) => json({ error: msg }, code);
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
const b64url = (data) => btoa(String.fromCharCode(...new Uint8Array(
  typeof data === 'string' ? new TextEncoder().encode(data) : data)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return `pbkdf2:${hex(salt)}:${hex(bits)}`;
}
async function verifyPassword(password, stored) {
  const [, saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unhex(saltHex), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hex(bits) === hashHex;
}
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signToken(secret, payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600 }));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret),
    new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${b64url(sig)}`;
}
async function verifyToken(secret, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret),
    new TextEncoder().encode(`${header}.${body}`)));
  if (sig !== expected) return null;
  try {
    const payload = JSON.parse(unb64url(body));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// Realtime rooms: sockets held in this isolate (best-effort across isolates).
const clients = new Set();
function broadcast(boardId, event, data) {
  if (!boardId) return;
  const frame = JSON.stringify({ type: event, boardId, data, at: new Date().toISOString() });
  for (const c of clients) if (c.boardId === boardId && c.ws.readyState === 1) c.ws.send(frame);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const db = env.DB;
    const secret = env.JWT_SECRET || 'dev-only-secret-change-me-in-production';
    const row = (sql, ...p) => db.prepare(sql).bind(...p).first();
    const rows = async (sql, ...p) => (await db.prepare(sql).bind(...p).all()).results;
    const run = (sql, ...p) => db.prepare(sql).bind(...p).run();
    const isMember = async (wsId, userId) =>
      !!(await row('SELECT 1 AS x FROM workspace_members WHERE workspace_id = ? AND user_id = ?', wsId, userId));
    const boardOf = (id) => row('SELECT * FROM boards WHERE id = ?', id);
    const listBoard = (id) => row('SELECT b.* FROM lists l JOIN boards b ON b.id = l.board_id WHERE l.id = ?', id);
    const cardBoard = (id) => row(
      'SELECT b.* FROM cards c JOIN lists l ON l.id = c.list_id JOIN boards b ON b.id = l.board_id WHERE c.id = ?', id);
    const logActivity = (wsId, boardId, actorId, action, detail = '') =>
      run('INSERT INTO activity (workspace_id, board_id, actor_id, action, detail) VALUES (?,?,?,?,?)',
        wsId, boardId, actorId, action, detail);

    try {
      await init(db);

      if (path === '/ws') {
        if (request.headers.get('Upgrade') !== 'websocket') return bad(426, 'Expected websocket');
        const payload = await verifyToken(secret, url.searchParams.get('token') || '');
        if (!payload) return bad(401, 'unauthorized');
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];
        server.accept();
        const entry = { ws: server, userId: payload.sub, boardId: null };
        clients.add(entry);
        server.send(JSON.stringify({ type: 'connected', userId: entry.userId }));
        server.addEventListener('message', async (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'join' && Number.isInteger(msg.boardId)) {
              const board = await boardOf(msg.boardId);
              if (board && await isMember(board.workspace_id, entry.userId)) {
                entry.boardId = msg.boardId;
                server.send(JSON.stringify({ type: 'joined', boardId: msg.boardId }));
              } else server.send(JSON.stringify({ type: 'error', error: 'Not a member of this board workspace' }));
            }
            if (msg.type === 'ping') server.send(JSON.stringify({ type: 'pong' }));
          } catch { /* ignore malformed frames */ }
        });
        const drop = () => clients.delete(entry);
        server.addEventListener('close', drop);
        server.addEventListener('error', drop);
        return new Response(null, { status: 101, webSocket: client });
      }

      if (!path.startsWith('/api/'))
        return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

      const method = request.method;
      const body = ['POST', 'PATCH', 'PUT'].includes(method)
        ? await request.json().catch(() => ({})) : {};
      let m;

      if (path === '/api/health' && method === 'GET')
        return json({ ok: true, service: 'credex-task-board', time: new Date().toISOString() });

      if (path === '/api/auth/register' && method === 'POST') {
        const name = str(body.name, 100), email = str(body.email, 200).toLowerCase();
        const password = String(body.password || '');
        if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6)
          return bad(400, 'Name, a valid email and a password of 6+ characters are required');
        if (await row('SELECT id FROM users WHERE email = ?', email)) return bad(409, 'Email already registered');
        const info = await run('INSERT INTO users (name, email, password_hash) VALUES (?,?,?)',
          name, email, await hashPassword(password));
        const user = { id: info.meta.last_row_id, name, email };
        return json({ user, token: await signToken(secret, { sub: user.id, email }) }, 201);
      }
      if (path === '/api/auth/login' && method === 'POST') {
        const email = str(body.email, 200).toLowerCase(), password = String(body.password || '');
        const user = await row('SELECT * FROM users WHERE email = ?', email);
        if (!user || !(await verifyPassword(password, user.password_hash)))
          return bad(401, 'Invalid email or password');
        return json({ user: { id: user.id, name: user.name, email: user.email },
          token: await signToken(secret, { sub: user.id, email }) });
      }

      const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const payload = token ? await verifyToken(secret, token) : null;
      if (!payload) return bad(401, 'Missing or invalid token');
      const user = await row('SELECT id, name, email FROM users WHERE id = ?', payload.sub);
      if (!user) return bad(401, 'User no longer exists');

      if (path === '/api/auth/me' && method === 'GET') return json({ user });

      if (path === '/api/workspaces' && method === 'POST') {
        const name = str(body.name, 120);
        if (!name) return bad(400, 'Workspace name is required');
        const info = await run('INSERT INTO workspaces (name, owner_id) VALUES (?,?)', name, user.id);
        const id = info.meta.last_row_id;
        await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,'owner')", id, user.id);
        await logActivity(id, null, user.id, 'workspace.created', name);
        return json({ workspace: { id, name, owner_id: user.id, role: 'owner' } }, 201);
      }
      if (path === '/api/workspaces' && method === 'GET') {
        return json({ workspaces: await rows(
          `SELECT w.*, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
           WHERE m.user_id = ? ORDER BY w.id`, user.id) });
      }
      if ((m = path.match(/^\/api\/workspaces\/(\d+)$/)) && method === 'GET') {
        const id = Number(m[1]);
        if (!(await isMember(id, user.id))) return bad(403, 'Not a member of this workspace');
        return json({
          workspace: await row('SELECT * FROM workspaces WHERE id = ?', id),
          members: await rows(
            `SELECT u.id, u.name, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
             WHERE m.workspace_id = ? ORDER BY u.id`, id),
          boards: await rows('SELECT * FROM boards WHERE workspace_id = ? ORDER BY id', id),
        });
      }
      if ((m = path.match(/^\/api\/workspaces\/(\d+)\/members$/)) && method === 'POST') {
        const id = Number(m[1]);
        if (!(await isMember(id, user.id))) return bad(403, 'Not a member of this workspace');
        const email = str(body.email, 200).toLowerCase();
        const role = ['admin', 'member'].includes(body.role) ? body.role : 'member';
        const invitee = await row('SELECT id, name, email FROM users WHERE email = ?', email);
        if (!invitee) return bad(404, 'No registered user with that email (ask them to register first)');
        await run('INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,?)', id, invitee.id, role);
        await logActivity(id, null, user.id, 'member.added', email);
        return json({ member: { ...invitee, role } }, 201);
      }
      if ((m = path.match(/^\/api\/workspaces\/(\d+)\/boards$/)) && method === 'POST') {
        const wsId = Number(m[1]), title = str(body.title, 160);
        if (!(await isMember(wsId, user.id))) return bad(403, 'Not a member of this workspace');
        if (!title) return bad(400, 'Board title is required');
        const info = await run('INSERT INTO boards (workspace_id, title, created_by) VALUES (?,?,?)', wsId, title, user.id);
        const boardId = info.meta.last_row_id;
        await db.batch(['To Do', 'In Progress', 'Done'].map((t, i) =>
          db.prepare('INSERT INTO lists (board_id, title, position) VALUES (?,?,?)').bind(boardId, t, i)));
        await logActivity(wsId, boardId, user.id, 'board.created', title);
        return json({ board: await boardOf(boardId) }, 201);
      }
      if ((m = path.match(/^\/api\/boards\/(\d+)$/)) && method === 'GET') {
        const board = await boardOf(Number(m[1]));
        if (!board) return bad(404, 'Board not found');
        if (!(await isMember(board.workspace_id, user.id))) return bad(403, 'Not a member of this workspace');
        const lists = [];
        for (const l of await rows('SELECT * FROM lists WHERE board_id = ? ORDER BY position, id', board.id)) {
          lists.push({ ...l, cards: await rows(
            `SELECT c.*, (SELECT COUNT(*) FROM comments WHERE card_id = c.id) AS comment_count
             FROM cards c WHERE c.list_id = ? ORDER BY c.position, c.id`, l.id) });
        }
        return json({ board, lists });
      }
      if ((m = path.match(/^\/api\/boards\/(\d+)$/)) && method === 'PATCH') {
        const board = await boardOf(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        const title = str(body.title, 160);
        if (title) await run('UPDATE boards SET title = ? WHERE id = ?', title, board.id);
        await logActivity(board.workspace_id, board.id, user.id, 'board.updated', title);
        const updated = await boardOf(board.id);
        broadcast(board.id, 'board.updated', { board: updated });
        return json({ board: updated });
      }
      if ((m = path.match(/^\/api\/boards\/(\d+)$/)) && method === 'DELETE') {
        const board = await boardOf(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        broadcast(board.id, 'board.deleted', { boardId: board.id });
        await run('DELETE FROM boards WHERE id = ?', board.id);
        return json({ ok: true });
      }
      if ((m = path.match(/^\/api\/boards\/(\d+)\/lists$/)) && method === 'POST') {
        const board = await boardOf(Number(m[1])), title = str(body.title, 120);
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        if (!title) return bad(400, 'List title is required');
        const { p } = await row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM lists WHERE board_id = ?', board.id);
        const info = await run('INSERT INTO lists (board_id, title, position) VALUES (?,?,?)', board.id, title, p);
        const list = await row('SELECT * FROM lists WHERE id = ?', info.meta.last_row_id);
        await logActivity(board.workspace_id, board.id, user.id, 'list.created', title);
        broadcast(board.id, 'list.created', { list });
        return json({ list }, 201);
      }
      if ((m = path.match(/^\/api\/lists\/(\d+)$/)) && method === 'PATCH') {
        const board = await listBoard(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        const title = str(body.title, 120);
        if (title) await run('UPDATE lists SET title = ? WHERE id = ?', title, Number(m[1]));
        if (Number.isInteger(body.position)) await run('UPDATE lists SET position = ? WHERE id = ?', body.position, Number(m[1]));
        broadcast(board.id, 'list.updated', { listId: Number(m[1]) });
        return json({ list: await row('SELECT * FROM lists WHERE id = ?', Number(m[1])) });
      }
      if ((m = path.match(/^\/api\/lists\/(\d+)$/)) && method === 'DELETE') {
        const board = await listBoard(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        await run('DELETE FROM lists WHERE id = ?', Number(m[1]));
        await logActivity(board.workspace_id, board.id, user.id, 'list.deleted', String(m[1]));
        broadcast(board.id, 'list.deleted', { listId: Number(m[1]) });
        return json({ ok: true });
      }
      if ((m = path.match(/^\/api\/lists\/(\d+)\/cards$/)) && method === 'POST') {
        const listId = Number(m[1]), board = await listBoard(listId), title = str(body.title, 200);
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        if (!title) return bad(400, 'Card title is required');
        const { p } = await row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM cards WHERE list_id = ?', listId);
        const info = await run(
          'INSERT INTO cards (list_id, title, description, position, created_by) VALUES (?,?,?,?,?)',
          listId, title, str(body.description, 2000), p, user.id);
        const card = await row('SELECT * FROM cards WHERE id = ?', info.meta.last_row_id);
        await logActivity(board.workspace_id, board.id, user.id, 'card.created', title);
        broadcast(board.id, 'card.created', { card });
        return json({ card }, 201);
      }
      if ((m = path.match(/^\/api\/cards\/(\d+)$/)) && method === 'PATCH') {
        const cardId = Number(m[1]), board = await cardBoard(cardId);
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        const before = await row('SELECT * FROM cards WHERE id = ?', cardId);
        const title = str(body.title, 200) || before.title;
        const description = typeof body.description === 'string' ? str(body.description, 2000) : before.description;
        let listId = before.list_id, position = before.position;
        if (Number.isInteger(body.listId)) {
          const target = await listBoard(body.listId);
          if (!target || target.id !== board.id) return bad(400, 'Target list is not on this board');
          listId = body.listId;
          position = Number.isInteger(body.position) ? body.position
            : (await row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM cards WHERE list_id = ?', listId)).p;
        } else if (Number.isInteger(body.position)) position = body.position;
        await run("UPDATE cards SET title=?, description=?, list_id=?, position=?, updated_at=datetime('now') WHERE id=?",
          title, description, listId, position, cardId);
        const card = await row('SELECT * FROM cards WHERE id = ?', cardId);
        const moved = before.list_id !== listId;
        await logActivity(board.workspace_id, board.id, user.id, moved ? 'card.moved' : 'card.updated',
          moved ? `${card.title} -> list ${listId}` : card.title);
        broadcast(board.id, moved ? 'card.moved' : 'card.updated', { card, fromListId: before.list_id });
        return json({ card });
      }
      if ((m = path.match(/^\/api\/cards\/(\d+)$/)) && method === 'DELETE') {
        const cardId = Number(m[1]), board = await cardBoard(cardId);
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        const card = await row('SELECT * FROM cards WHERE id = ?', cardId);
        await run('DELETE FROM cards WHERE id = ?', cardId);
        await logActivity(board.workspace_id, board.id, user.id, 'card.deleted', card?.title || '');
        broadcast(board.id, 'card.deleted', { cardId });
        return json({ ok: true });
      }
      if ((m = path.match(/^\/api\/cards\/(\d+)\/comments$/)) && method === 'GET') {
        const board = await cardBoard(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        return json({ comments: await rows(
          `SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.author_id
           WHERE c.card_id = ? ORDER BY c.id`, Number(m[1])) });
      }
      if ((m = path.match(/^\/api\/cards\/(\d+)\/comments$/)) && method === 'POST') {
        const cardId = Number(m[1]), board = await cardBoard(cardId), text = str(body.body, 2000);
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        if (!text) return bad(400, 'Comment body is required');
        const info = await run('INSERT INTO comments (card_id, author_id, body) VALUES (?,?,?)', cardId, user.id, text);
        const comment = await row(
          `SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.author_id WHERE c.id = ?`,
          info.meta.last_row_id);
        await logActivity(board.workspace_id, board.id, user.id, 'comment.created', text.slice(0, 80));
        broadcast(board.id, 'comment.created', { comment, cardId });
        return json({ comment }, 201);
      }
      if ((m = path.match(/^\/api\/boards\/(\d+)\/activity$/)) && method === 'GET') {
        const board = await boardOf(Number(m[1]));
        if (!board || !(await isMember(board.workspace_id, user.id))) return bad(403, 'Forbidden');
        return json({ activity: await rows(
          `SELECT a.*, u.name AS actor_name FROM activity a JOIN users u ON u.id = a.actor_id
           WHERE a.board_id = ? ORDER BY a.id DESC LIMIT 100`, board.id) });
      }
      if ((m = path.match(/^\/api\/workspaces\/(\d+)\/activity$/)) && method === 'GET') {
        const id = Number(m[1]);
        if (!(await isMember(id, user.id))) return bad(403, 'Not a member of this workspace');
        return json({ activity: await rows(
          `SELECT a.*, u.name AS actor_name FROM activity a JOIN users u ON u.id = a.actor_id
           WHERE a.workspace_id = ? ORDER BY a.id DESC LIMIT 100`, id) });
      }
      return bad(404, 'API route not found');
    } catch (e) {
      console.error(e);
      return bad(500, 'Internal server error');
    }
  },
};
