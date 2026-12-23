// Integration tests: boots the compiled server on a scratch port with an
// in-memory DB, then exercises auth, workspaces, boards/cards, comments,
// activity, authorization, and realtime WebSocket broadcast end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT = 4317;
const BASE = `http://127.0.0.1:${PORT}`;
let server;

async function req(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const register = (name, email) => req('/api/auth/register', { method: 'POST', body: { name, email, password: 'secret123' } });

before(async () => {
  server = spawn('node', ['dist-server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: ':memory:', JWT_SECRET: 'test-secret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});
after(() => server?.kill());

test('health endpoint', async () => {
  const { status, data } = await req('/api/health');
  assert.equal(status, 200); assert.equal(data.ok, true);
});

test('auth: register, duplicate rejected, login, wrong password, /me, unauthenticated blocked', async () => {
  const a = await register('Alice', 'alice@test.dev');
  assert.equal(a.status, 201); assert.ok(a.data.token);
  assert.equal((await register('Alice2', 'alice@test.dev')).status, 409);
  assert.equal((await req('/api/auth/register', { method: 'POST', body: { name: 'X', email: 'bad', password: '123' } })).status, 400);
  const login = await req('/api/auth/login', { method: 'POST', body: { email: 'alice@test.dev', password: 'secret123' } });
  assert.equal(login.status, 200); assert.ok(login.data.token);
  assert.equal((await req('/api/auth/login', { method: 'POST', body: { email: 'alice@test.dev', password: 'wrong-pass' } })).status, 401);
  const me = await req('/api/auth/me', { token: login.data.token });
  assert.equal(me.data.user.email, 'alice@test.dev');
  assert.equal((await req('/api/workspaces')).status, 401);
  assert.equal((await req('/api/workspaces', { token: 'garbage.token.here' })).status, 401);
});

test('workspace/board/list/card/comment/activity flow + member authorization', async () => {
  const alice = (await register('Alice B', 'alice2@test.dev')).data;
  const bob = (await register('Bob', 'bob@test.dev')).data;
  const carol = (await register('Carol', 'carol@test.dev')).data; // never invited

  const ws = await req('/api/workspaces', { method: 'POST', token: alice.token, body: { name: 'Product' } });
  assert.equal(ws.status, 201);
  const wsId = ws.data.workspace.id;

  // Non-member cannot see the workspace; inviting an unregistered email 404s.
  assert.equal((await req(`/api/workspaces/${wsId}`, { token: bob.token })).status, 403);
  assert.equal((await req(`/api/workspaces/${wsId}/members`, { method: 'POST', token: alice.token, body: { email: 'ghost@test.dev' } })).status, 404);
  const invite = await req(`/api/workspaces/${wsId}/members`, { method: 'POST', token: alice.token, body: { email: 'bob@test.dev' } });
  assert.equal(invite.status, 201);

  const board = await req(`/api/workspaces/${wsId}/boards`, { method: 'POST', token: bob.token, body: { title: 'Sprint 1' } });
  assert.equal(board.status, 201);
  const boardId = board.data.board.id;

  const view = await req(`/api/boards/${boardId}`, { token: alice.token });
  assert.equal(view.status, 200);
  assert.deepEqual(view.data.lists.map(l => l.title), ['To Do', 'In Progress', 'Done']);
  assert.equal((await req(`/api/boards/${boardId}`, { token: carol.token })).status, 403);

  const [todo, doing] = view.data.lists;
  const card = await req(`/api/lists/${todo.id}/cards`, { method: 'POST', token: alice.token, body: { title: 'Ship realtime', description: 'WebSocket broadcast' } });
  assert.equal(card.status, 201);
  const cardId = card.data.card.id;

  // Drag-and-drop equivalent: move card to another list.
  const moved = await req(`/api/cards/${cardId}`, { method: 'PATCH', token: bob.token, body: { listId: doing.id } });
  assert.equal(moved.status, 200); assert.equal(moved.data.card.list_id, doing.id);
  // Moving to a list on another board / unknown list is rejected.
  assert.equal((await req(`/api/cards/${cardId}`, { method: 'PATCH', token: alice.token, body: { listId: 99999 } })).status, 400);

  const comment = await req(`/api/cards/${cardId}/comments`, { method: 'POST', token: bob.token, body: { body: 'Looks good!' } });
  assert.equal(comment.status, 201); assert.equal(comment.data.comment.author_name, 'Bob');
  const comments = await req(`/api/cards/${cardId}/comments`, { token: alice.token });
  assert.equal(comments.data.comments.length, 1);
  assert.equal((await req(`/api/cards/${cardId}/comments`, { token: carol.token })).status, 403);

  const extra = await req(`/api/boards/${boardId}/lists`, { method: 'POST', token: alice.token, body: { title: 'Review' } });
  assert.equal(extra.status, 201);
  assert.equal((await req(`/api/lists/${extra.data.list.id}`, { method: 'DELETE', token: alice.token })).status, 200);

  const activity = await req(`/api/boards/${boardId}/activity`, { token: alice.token });
  const actions = activity.data.activity.map(a => a.action);
  for (const expected of ['board.created', 'card.created', 'card.moved', 'comment.created', 'list.created', 'list.deleted'])
    assert.ok(actions.includes(expected), `activity should include ${expected}, got ${actions}`);

  assert.equal((await req(`/api/cards/${cardId}`, { method: 'DELETE', token: alice.token })).status, 200);
  const afterDelete = await req(`/api/boards/${boardId}`, { token: alice.token });
  assert.equal(afterDelete.data.lists.flatMap(l => l.cards).length, 0);
});

test('websocket: member joins board room and receives card.created broadcast; outsider rejected', async () => {
  const dave = (await register('Dave', 'dave@test.dev')).data;
  const erin = (await register('Erin', 'erin@test.dev')).data;
  const wsId = (await req('/api/workspaces', { method: 'POST', token: dave.token, body: { name: 'RT' } })).data.workspace.id;
  const boardId = (await req(`/api/workspaces/${wsId}/boards`, { method: 'POST', token: dave.token, body: { title: 'Live' } })).data.board.id;
  const listId = (await req(`/api/boards/${boardId}`, { token: dave.token })).data.lists[0].id;

  const connect = (token) => new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${token}`);
    sock.once('open', () => resolve(sock)); sock.once('error', reject);
  });
  const nextMsg = (sock, type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 5000);
    sock.on('message', function handler(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) { clearTimeout(timer); sock.off('message', handler); resolve(msg); }
    });
  });

  const member = await connect(dave.token);
  const joined = nextMsg(member, 'joined');
  member.send(JSON.stringify({ type: 'join', boardId }));
  assert.equal((await joined).boardId, boardId);

  const outsider = await connect(erin.token);
  const rejected = nextMsg(outsider, 'error');
  outsider.send(JSON.stringify({ type: 'join', boardId }));
  await rejected;

  const broadcast = nextMsg(member, 'card.created');
  await req(`/api/lists/${listId}/cards`, { method: 'POST', token: dave.token, body: { title: 'Live card' } });
  const event = await broadcast;
  assert.equal(event.data.card.title, 'Live card');
  assert.equal(event.boardId, boardId);
  member.close(); outsider.close();
});
