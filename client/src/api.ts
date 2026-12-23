export type User = { id: number; name: string; email: string };
export type Workspace = { id: number; name: string; role: string };
export type Board = { id: number; workspace_id: number; title: string };
export type Card = { id: number; list_id: number; title: string; description: string; position: number; comment_count?: number };
export type List = { id: number; board_id: number; title: string; position: number; cards: Card[] };
export type Comment = { id: number; card_id: number; body: string; author_name: string; created_at: string };
export type Activity = { id: number; action: string; detail: string; actor_name: string; created_at: string };

let token = localStorage.getItem('token') || '';
export const setToken = (t: string) => { token = t; t ? localStorage.setItem('token', t) : localStorage.removeItem('token'); };
export const getToken = () => token;

export async function api<T = any>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data as T;
}
export const post = (path: string, body: unknown) => api(path, { method: 'POST', body: JSON.stringify(body) });
export const patch = (path: string, body: unknown) => api(path, { method: 'PATCH', body: JSON.stringify(body) });
export const del = (path: string) => api(path, { method: 'DELETE' });
