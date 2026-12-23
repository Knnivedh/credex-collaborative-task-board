import express, { type Request, type Response, type NextFunction } from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { openDb, type Db } from './db.js';
import { hashPassword, verifyPassword, signToken, verifyToken } from './auth.js';

const PORT = Number(process.env.PORT || 4000);
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.db');
const db: Db = openDb(DB_PATH);

type AuthedRequest = Request & { user?: { id: number; email: string; name: string } };
const app = express();
app.use(express.json({ limit: '256kb' }));

// ---------- helpers ----------
const row = (sql: string, ...p: any[]) => db.prepare(sql).get(...p) as any;
const rows = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as any[];
const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...p) as any;
const bad = (res: Response, code: number, msg: string) => res.status(code).json({ error: msg });
const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = token ? verifyToken(token) : null;
  if (!payload) return bad(res, 401, 'Missing or invalid token');
  const user = row('SELECT id, name, email FROM users WHERE id = ?', payload.sub);
  if (!user) return bad(res, 401, 'User no longer exists');
  req.user = user;
  next();
}
const isMember = (workspaceId: number, userId: number) =>
  !!row('SELECT 1 AS x FROM workspace_members WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
const boardOf = (boardId: number) => row('SELECT * FROM boards WHERE id = ?', boardId);
const listBoard = (listId: number) =>
  row('SELECT b.* FROM lists l JOIN boards b ON b.id = l.board_id WHERE l.id = ?', listId);
const cardBoard = (cardId: number) =>
  row('SELECT b.* FROM cards c JOIN lists l ON l.id = c.list_id JOIN boards b ON b.id = l.board_id WHERE c.id = ?', cardId);

// ---------- realtime ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
type Client = WebSocket & { userId?: number; boardId?: number };
const clients = new Set<Client>();

wss.on('connection', (ws: Client, req) => {
  const url = new URL(req.url || '', 'http://localhost');
  const payload = verifyToken(url.searchParams.get('token') || '');
  if (!payload) { ws.close(4401, 'unauthorized'); return; }
  ws.userId = payload.sub;
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'connected', userId: ws.userId }));
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'join' && Number.isInteger(msg.boardId)) {
        const board = boardOf(msg.boardId);
        if (board && isMember(board.workspace_id, ws.userId!)) {
          ws.boardId = msg.boardId;
          ws.send(JSON.stringify({ type: 'joined', boardId: msg.boardId }));
        } else ws.send(JSON.stringify({ type: 'error', error: 'Not a member of this board workspace' }));
      }
      if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    } catch { /* ignore malformed frames */ }
  });
  ws.on('close', () => clients.delete(ws));
});

/** Broadcast to everyone currently viewing a board (the board "room"). */
function broadcast(boardId: number | null, event: string, data: unknown) {
  if (!boardId) return;
  const frame = JSON.stringify({ type: event, boardId, data, at: new Date().toISOString() });
  for (const c of clients) if (c.boardId === boardId && c.readyState === WebSocket.OPEN) c.send(frame);
}

function logActivity(workspaceId: number, boardId: number | null, actorId: number, action: string, detail = '') {
  run('INSERT INTO activity (workspace_id, board_id, actor_id, action, detail) VALUES (?,?,?,?,?)',
    workspaceId, boardId, actorId, action, detail);
}

// ---------- auth ----------
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'credex-task-board', time: new Date().toISOString() }));

app.post('/api/auth/register', (req, res) => {
  const name = str(req.body?.name, 100), email = str(req.body?.email, 200).toLowerCase(), password = String(req.body?.password || '');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6)
    return bad(res, 400, 'Name, a valid email and a password of 6+ characters are required');
  if (row('SELECT id FROM users WHERE email = ?', email)) return bad(res, 409, 'Email already registered');
  const info = run('INSERT INTO users (name, email, password_hash) VALUES (?,?,?)', name, email, hashPassword(password));
  const user = { id: Number(info.lastInsertRowid), name, email };
  res.status(201).json({ user, token: signToken({ sub: user.id, email }) });
});

app.post('/api/auth/login', (req, res) => {
  const email = str(req.body?.email, 200).toLowerCase(), password = String(req.body?.password || '');
  const user = row('SELECT * FROM users WHERE email = ?', email);
  if (!user || !verifyPassword(password, user.password_hash)) return bad(res, 401, 'Invalid email or password');
  res.json({ user: { id: user.id, name: user.name, email: user.email }, token: signToken({ sub: user.id, email }) });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => res.json({ user: req.user }));

// ---------- workspaces & members ----------
app.post('/api/workspaces', requireAuth, (req: AuthedRequest, res) => {
  const name = str(req.body?.name, 120);
  if (!name) return bad(res, 400, 'Workspace name is required');
  const info = run('INSERT INTO workspaces (name, owner_id) VALUES (?,?)', name, req.user!.id);
  const id = Number(info.lastInsertRowid);
  run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,'owner')", id, req.user!.id);
  logActivity(id, null, req.user!.id, 'workspace.created', name);
  res.status(201).json({ workspace: { id, name, owner_id: req.user!.id, role: 'owner' } });
});

app.get('/api/workspaces', requireAuth, (req: AuthedRequest, res) => {
  res.json({ workspaces: rows(
    `SELECT w.*, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
     WHERE m.user_id = ? ORDER BY w.id`, req.user!.id) });
});

app.get('/api/workspaces/:id', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user!.id)) return bad(res, 403, 'Not a member of this workspace');
  const workspace = row('SELECT * FROM workspaces WHERE id = ?', id);
  const members = rows(
    `SELECT u.id, u.name, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? ORDER BY u.id`, id);
  const boards = rows('SELECT * FROM boards WHERE workspace_id = ? ORDER BY id', id);
  res.json({ workspace, members, boards });
});

app.post('/api/workspaces/:id/members', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user!.id)) return bad(res, 403, 'Not a member of this workspace');
  const email = str(req.body?.email, 200).toLowerCase();
  const role = ['admin', 'member'].includes(req.body?.role) ? req.body.role : 'member';
  const invitee = row('SELECT id, name, email FROM users WHERE email = ?', email);
  if (!invitee) return bad(res, 404, 'No registered user with that email (ask them to register first)');
  run('INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,?)', id, invitee.id, role);
  logActivity(id, null, req.user!.id, 'member.added', email);
  res.status(201).json({ member: { ...invitee, role } });
});

// ---------- boards / lists / cards ----------
app.post('/api/workspaces/:id/boards', requireAuth, (req: AuthedRequest, res) => {
  const wsId = Number(req.params.id), title = str(req.body?.title, 160);
  if (!isMember(wsId, req.user!.id)) return bad(res, 403, 'Not a member of this workspace');
  if (!title) return bad(res, 400, 'Board title is required');
  const info = run('INSERT INTO boards (workspace_id, title, created_by) VALUES (?,?,?)', wsId, title, req.user!.id);
  const boardId = Number(info.lastInsertRowid);
  // Starter lists so a new board is immediately usable.
  ['To Do', 'In Progress', 'Done'].forEach((t, i) =>
    run('INSERT INTO lists (board_id, title, position) VALUES (?,?,?)', boardId, t, i));
  logActivity(wsId, boardId, req.user!.id, 'board.created', title);
  res.status(201).json({ board: boardOf(boardId) });
});

app.get('/api/boards/:id', requireAuth, (req: AuthedRequest, res) => {
  const board = boardOf(Number(req.params.id));
  if (!board) return bad(res, 404, 'Board not found');
  if (!isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Not a member of this workspace');
  const lists = rows('SELECT * FROM lists WHERE board_id = ? ORDER BY position, id', board.id).map((l: any) => ({
    ...l,
    cards: rows(
      `SELECT c.*, (SELECT COUNT(*) FROM comments WHERE card_id = c.id) AS comment_count
       FROM cards c WHERE c.list_id = ? ORDER BY c.position, c.id`, l.id),
  }));
  res.json({ board, lists });
});

app.patch('/api/boards/:id', requireAuth, (req: AuthedRequest, res) => {
  const board = boardOf(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  const title = str(req.body?.title, 160);
  if (title) run('UPDATE boards SET title = ? WHERE id = ?', title, board.id);
  logActivity(board.workspace_id, board.id, req.user!.id, 'board.updated', title);
  broadcast(board.id, 'board.updated', { board: boardOf(board.id) });
  res.json({ board: boardOf(board.id) });
});

app.delete('/api/boards/:id', requireAuth, (req: AuthedRequest, res) => {
  const board = boardOf(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  broadcast(board.id, 'board.deleted', { boardId: board.id });
  run('DELETE FROM boards WHERE id = ?', board.id);
  res.json({ ok: true });
});

app.post('/api/boards/:id/lists', requireAuth, (req: AuthedRequest, res) => {
  const board = boardOf(Number(req.params.id)), title = str(req.body?.title, 120);
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  if (!title) return bad(res, 400, 'List title is required');
  const pos = (row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM lists WHERE board_id = ?', board.id) as any).p;
  const info = run('INSERT INTO lists (board_id, title, position) VALUES (?,?,?)', board.id, title, pos);
  const list = row('SELECT * FROM lists WHERE id = ?', Number(info.lastInsertRowid));
  logActivity(board.workspace_id, board.id, req.user!.id, 'list.created', title);
  broadcast(board.id, 'list.created', { list });
  res.status(201).json({ list });
});

app.patch('/api/lists/:id', requireAuth, (req: AuthedRequest, res) => {
  const board = listBoard(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  const title = str(req.body?.title, 120);
  if (title) run('UPDATE lists SET title = ? WHERE id = ?', title, Number(req.params.id));
  if (Number.isInteger(req.body?.position)) run('UPDATE lists SET position = ? WHERE id = ?', req.body.position, Number(req.params.id));
  broadcast(board.id, 'list.updated', { listId: Number(req.params.id) });
  res.json({ list: row('SELECT * FROM lists WHERE id = ?', Number(req.params.id)) });
});

app.delete('/api/lists/:id', requireAuth, (req: AuthedRequest, res) => {
  const board = listBoard(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  run('DELETE FROM lists WHERE id = ?', Number(req.params.id));
  logActivity(board.workspace_id, board.id, req.user!.id, 'list.deleted', String(req.params.id));
  broadcast(board.id, 'list.deleted', { listId: Number(req.params.id) });
  res.json({ ok: true });
});

app.post('/api/lists/:id/cards', requireAuth, (req: AuthedRequest, res) => {
  const listId = Number(req.params.id), board = listBoard(listId), title = str(req.body?.title, 200);
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  if (!title) return bad(res, 400, 'Card title is required');
  const pos = (row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM cards WHERE list_id = ?', listId) as any).p;
  const info = run('INSERT INTO cards (list_id, title, description, position, created_by) VALUES (?,?,?,?,?)',
    listId, title, str(req.body?.description, 2000), pos, req.user!.id);
  const card = row('SELECT * FROM cards WHERE id = ?', Number(info.lastInsertRowid));
  logActivity(board.workspace_id, board.id, req.user!.id, 'card.created', title);
  broadcast(board.id, 'card.created', { card });
  res.status(201).json({ card });
});

app.patch('/api/cards/:id', requireAuth, (req: AuthedRequest, res) => {
  const cardId = Number(req.params.id), board = cardBoard(cardId);
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  const before = row('SELECT * FROM cards WHERE id = ?', cardId);
  const title = str(req.body?.title, 200) || before.title;
  const description = typeof req.body?.description === 'string' ? str(req.body.description, 2000) : before.description;
  let listId = before.list_id, position = before.position;
  if (Number.isInteger(req.body?.listId)) {
    const target = listBoard(req.body.listId);
    if (!target || target.id !== board.id) return bad(res, 400, 'Target list is not on this board');
    listId = req.body.listId;
    position = Number.isInteger(req.body?.position) ? req.body.position
      : (row('SELECT COALESCE(MAX(position),-1)+1 AS p FROM cards WHERE list_id = ?', listId) as any).p;
  } else if (Number.isInteger(req.body?.position)) position = req.body.position;
  run("UPDATE cards SET title=?, description=?, list_id=?, position=?, updated_at=datetime('now') WHERE id=?",
    title, description, listId, position, cardId);
  const card = row('SELECT * FROM cards WHERE id = ?', cardId);
  const moved = before.list_id !== listId;
  logActivity(board.workspace_id, board.id, req.user!.id, moved ? 'card.moved' : 'card.updated',
    moved ? `${card.title} -> list ${listId}` : card.title);
  broadcast(board.id, moved ? 'card.moved' : 'card.updated', { card, fromListId: before.list_id });
  res.json({ card });
});

app.delete('/api/cards/:id', requireAuth, (req: AuthedRequest, res) => {
  const cardId = Number(req.params.id), board = cardBoard(cardId);
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  const card = row('SELECT * FROM cards WHERE id = ?', cardId);
  run('DELETE FROM cards WHERE id = ?', cardId);
  logActivity(board.workspace_id, board.id, req.user!.id, 'card.deleted', card?.title || '');
  broadcast(board.id, 'card.deleted', { cardId });
  res.json({ ok: true });
});

// ---------- comments & activity ----------
app.get('/api/cards/:id/comments', requireAuth, (req: AuthedRequest, res) => {
  const board = cardBoard(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  res.json({ comments: rows(
    `SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.author_id
     WHERE c.card_id = ? ORDER BY c.id`, Number(req.params.id)) });
});

app.post('/api/cards/:id/comments', requireAuth, (req: AuthedRequest, res) => {
  const cardId = Number(req.params.id), board = cardBoard(cardId), body = str(req.body?.body, 2000);
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  if (!body) return bad(res, 400, 'Comment body is required');
  const info = run('INSERT INTO comments (card_id, author_id, body) VALUES (?,?,?)', cardId, req.user!.id, body);
  const comment = row(
    `SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.author_id WHERE c.id = ?`,
    Number(info.lastInsertRowid));
  logActivity(board.workspace_id, board.id, req.user!.id, 'comment.created', body.slice(0, 80));
  broadcast(board.id, 'comment.created', { comment, cardId });
  res.status(201).json({ comment });
});

app.get('/api/boards/:id/activity', requireAuth, (req: AuthedRequest, res) => {
  const board = boardOf(Number(req.params.id));
  if (!board || !isMember(board.workspace_id, req.user!.id)) return bad(res, 403, 'Forbidden');
  res.json({ activity: rows(
    `SELECT a.*, u.name AS actor_name FROM activity a JOIN users u ON u.id = a.actor_id
     WHERE a.board_id = ? ORDER BY a.id DESC LIMIT 100`, board.id) });
});

app.get('/api/workspaces/:id/activity', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.user!.id)) return bad(res, 403, 'Not a member of this workspace');
  res.json({ activity: rows(
    `SELECT a.*, u.name AS actor_name FROM activity a JOIN users u ON u.id = a.actor_id
     WHERE a.workspace_id = ? ORDER BY a.id DESC LIMIT 100`, id) });
});

app.use('/api', (_req, res) => bad(res, 404, 'API route not found'));

// ---------- serve built frontend (production / single-port run) ----------
const distDir = path.join(process.cwd(), 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

server.listen(PORT, () => console.log(`[credex] API + WebSocket on http://localhost:${PORT}  (db: ${DB_PATH})`));
export { server, app };
