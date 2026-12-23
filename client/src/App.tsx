import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post, patch, del, setToken, getToken, type User, type Workspace, type Board, type List, type Card, type Comment, type Activity } from './api';

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [wsId, setWsId] = useState<number | null>(null);
  const [boards, setBoards] = useState<Board[]>([]);
  const [members, setMembers] = useState<any[]>([]);
  const [board, setBoard] = useState<Board | null>(null);
  const [lists, setLists] = useState<List[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [selected, setSelected] = useState<Card | null>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [live, setLive] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const dragCard = useRef<number | null>(null);
  const socket = useRef<WebSocket | null>(null);

  const flash = (m: string) => { setNotice(m); setTimeout(() => setNotice(''), 3500); };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const loadWorkspaces = useCallback(async () => {
    const d = await api('/api/workspaces'); setWorkspaces(d.workspaces);
    if (d.workspaces.length && wsId === null) setWsId(d.workspaces[0].id);
  }, [wsId]);

  const loadWorkspace = useCallback(async (id: number) => {
    const d = await api(`/api/workspaces/${id}`); setBoards(d.boards); setMembers(d.members);
    if (d.boards.length && !board) openBoard(d.boards[0].id);
  }, [board]);

  const loadBoard = useCallback(async (id: number) => {
    const d = await api(`/api/boards/${id}`); setBoard(d.board); setLists(d.lists);
    const a = await api(`/api/boards/${id}/activity`); setActivity(a.activity);
  }, []);
  const openBoard = (id: number) => loadBoard(id).catch(fail);

  useEffect(() => { if (getToken()) api('/api/auth/me').then(d => setUser(d.user)).catch(() => setToken('')); }, []);
  useEffect(() => { if (user) loadWorkspaces().catch(fail); }, [user]);
  useEffect(() => { if (wsId) loadWorkspace(wsId).catch(fail); }, [wsId]);

  // Realtime: join the open board's room; any broadcast refetches board + activity.
  useEffect(() => {
    if (!board || !getToken()) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(getToken())}`);
    socket.current = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', boardId: board.id }));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'joined') setLive(true);
      else if (msg.type !== 'connected') { flash(`Live update: ${msg.type}`); loadBoard(board.id).catch(() => {}); }
    };
    ws.onclose = () => setLive(false);
    return () => { ws.close(); setLive(false); };
  }, [board?.id]);

  useEffect(() => {
    if (selected) api(`/api/cards/${selected.id}/comments`).then(d => setComments(d.comments)).catch(fail);
  }, [selected?.id, activity.length]);

  async function auth(mode: 'login' | 'register', name: string, email: string, password: string) {
    const d = await post(`/api/auth/${mode}`, { name, email, password });
    setToken(d.token); setUser(d.user);
  }
  async function demo() {
    try { await auth('login', '', 'demo@credex.local', 'demo1234'); }
    catch { await auth('register', 'Demo User', 'demo@credex.local', 'demo1234'); }
  }

  if (!user) return <AuthScreen onAuth={(m, n, e, p) => auth(m, n, e, p).catch(fail)} onDemo={() => demo().catch(fail)} error={error} />;

  const promptAdd = async (label: string, fn: (v: string) => Promise<unknown>) => {
    const v = window.prompt(label); if (!v?.trim()) return;
    try { await fn(v.trim()); } catch (e) { fail(e); }
  };

  return (
    <div className="layout">
      <aside>
        <h1>Credex Board</h1>
        <p className="muted">{user.name}<br />{user.email}</p>
        <h3>Workspaces</h3>
        {workspaces.map(w => (
          <button key={w.id} className={w.id === wsId ? 'item active' : 'item'}
            onClick={() => { setWsId(w.id); setBoard(null); setLists([]); }}>{w.name} <span className="muted">({w.role})</span></button>
        ))}
        <button className="ghost" onClick={() => promptAdd('Workspace name', async v => {
          const d = await post('/api/workspaces', { name: v }); await loadWorkspaces(); setWsId(d.workspace.id);
        })}>+ New workspace</button>

        <h3>Boards</h3>
        {boards.map(b => (
          <button key={b.id} className={b.id === board?.id ? 'item active' : 'item'} onClick={() => openBoard(b.id)}>{b.title}</button>
        ))}
        {wsId && <button className="ghost" onClick={() => promptAdd('Board title', async v => {
          const d = await post(`/api/workspaces/${wsId}/boards`, { title: v });
          await loadWorkspace(wsId); openBoard(d.board.id);
        })}>+ New board</button>}

        <h3>Members</h3>
        {members.map(m => <div key={m.id} className="member">{m.name} <span className="muted">{m.email} · {m.role}</span></div>)}
        {wsId && <button className="ghost" onClick={() => promptAdd('Invite by email (must already be registered)', async v => {
          await post(`/api/workspaces/${wsId}/members`, { email: v }); await loadWorkspace(wsId); flash('Member added');
        })}>+ Invite member</button>}

        <button className="ghost logout" onClick={() => { setToken(''); setUser(null); }}>Log out</button>
      </aside>

      <main>
        {error && <div className="error" onClick={() => setError('')}>{error}</div>}
        {notice && <div className="notice">{notice}</div>}
        {!board ? (
          <div className="empty"><h2>Welcome, {user.name}</h2>
            <p>Create a workspace (left), then a board. Drag cards between lists, open a card to comment, and open this board in a second browser/account to see realtime updates.</p></div>
        ) : (
          <>
            <header className="board-head">
              <h2>{board.title}</h2>
              <span className={live ? 'live on' : 'live'}>{live ? '● Live (WebSocket connected)' : '○ Offline'}</span>
              <button className="ghost" onClick={() => promptAdd('New list title', async v => { await post(`/api/boards/${board.id}/lists`, { title: v }); loadBoard(board.id); })}>+ Add list</button>
            </header>
            <div className="lists">
              {lists.map(list => (
                <section key={list.id} className="list"
                  onDragOver={e => e.preventDefault()}
                  onDrop={async e => {
                    e.preventDefault();
                    const cardId = dragCard.current; dragCard.current = null;
                    if (!cardId) return;
                    // Optimistic move, then persist; server broadcasts card.moved to the room.
                    setLists(ls => {
                      const card = ls.flatMap(l => l.cards).find(c => c.id === cardId);
                      if (!card) return ls;
                      return ls.map(l => l.id === list.id
                        ? { ...l, cards: [...l.cards.filter(c => c.id !== cardId), { ...card, list_id: list.id }] }
                        : { ...l, cards: l.cards.filter(c => c.id !== cardId) });
                    });
                    try { await patch(`/api/cards/${cardId}`, { listId: list.id }); loadBoard(board.id); }
                    catch (err) { fail(err); loadBoard(board.id); }
                  }}>
                  <h4>{list.title} <span className="muted">{list.cards.length}</span>
                    <button className="tiny" title="Delete list" onClick={async () => {
                      if (confirm(`Delete list "${list.title}" and its cards?`)) { await del(`/api/lists/${list.id}`); loadBoard(board.id); }
                    }}>×</button></h4>
                  {list.cards.map(card => (
                    <article key={card.id} className="card" draggable
                      onDragStart={() => { dragCard.current = card.id; }}
                      onClick={() => setSelected(card)}>
                      <strong>{card.title}</strong>
                      {card.description && <p>{card.description}</p>}
                      <span className="muted">💬 {card.comment_count ?? 0} · drag me</span>
                    </article>
                  ))}
                  <button className="ghost" onClick={() => promptAdd(`Card title for "${list.title}"`, async v => {
                    await post(`/api/lists/${list.id}/cards`, { title: v }); loadBoard(board.id);
                  })}>+ Add card</button>
                </section>
              ))}
            </div>
            <section className="activity">
              <h3>Activity</h3>
              {activity.length === 0 && <p className="muted">No activity yet.</p>}
              {activity.slice(0, 20).map(a => (
                <div key={a.id} className="act"><strong>{a.actor_name}</strong> {a.action} {a.detail && <em>— {a.detail}</em>}
                  <span className="muted"> {a.created_at}</span></div>
              ))}
            </section>
          </>
        )}
      </main>

      {selected && board && (
        <div className="overlay" onClick={() => setSelected(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <h3>{selected.title}</h3>
            <label>Description
              <textarea defaultValue={selected.description} id="card-desc" rows={3} /></label>
            <div className="row">
              <button onClick={async () => {
                const v = (document.getElementById('card-desc') as HTMLTextAreaElement).value;
                await patch(`/api/cards/${selected.id}`, { description: v }); flash('Card updated'); loadBoard(board.id);
              }}>Save description</button>
              <button className="danger" onClick={async () => {
                if (confirm('Delete this card?')) { await del(`/api/cards/${selected.id}`); setSelected(null); loadBoard(board.id); }
              }}>Delete card</button>
              <button className="ghost" onClick={() => setSelected(null)}>Close</button>
            </div>
            <h4>Comments</h4>
            {comments.map(c => <div key={c.id} className="comment"><strong>{c.author_name}</strong> {c.body}
              <span className="muted"> {c.created_at}</span></div>)}
            <CommentBox onSend={async body => {
              await post(`/api/cards/${selected.id}/comments`, { body });
              const d = await api(`/api/cards/${selected.id}/comments`); setComments(d.comments); loadBoard(board.id);
            }} />
          </div>
        </div>
      )}
    </div>
  );
}

function CommentBox({ onSend }: { onSend: (b: string) => Promise<void> }) {
  const [body, setBody] = useState('');
  return <div className="row"><input value={body} onChange={e => setBody(e.target.value)} placeholder="Write a comment…"
    onKeyDown={e => { if (e.key === 'Enter' && body.trim()) { onSend(body.trim()); setBody(''); } }} />
    <button onClick={() => { if (body.trim()) { onSend(body.trim()); setBody(''); } }}>Comment</button></div>;
}

function AuthScreen({ onAuth, onDemo, error }: {
  onAuth: (m: 'login' | 'register', n: string, e: string, p: string) => void; onDemo: () => void; error: string;
}) {
  const [mode, setMode] = useState<'login' | 'register'>('register');
  const [name, setName] = useState(''); const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  return (
    <div className="auth">
      <h1>Credex Task Board</h1>
      <p className="muted">Real-time collaborative boards — workspaces, drag-and-drop cards, comments, live updates.</p>
      {error && <div className="error">{error}</div>}
      {mode === 'register' && <input placeholder="Full name" value={name} onChange={e => setName(e.target.value)} />}
      <input placeholder="Email" type="email" value={email} onChange={e => setEmail(e.target.value)} />
      <input placeholder="Password (6+ characters)" type="password" value={password} onChange={e => setPassword(e.target.value)} />
      <button className="primary" onClick={() => onAuth(mode, name, email, password)}>
        {mode === 'register' ? 'Create account' : 'Log in'}</button>
      <button className="ghost" onClick={() => setMode(mode === 'register' ? 'login' : 'register')}>
        {mode === 'register' ? 'Already have an account? Log in' : 'New here? Create account'}</button>
      <button className="ghost" onClick={onDemo}>Try the demo account (demo@credex.local)</button>
    </div>
  );
}
