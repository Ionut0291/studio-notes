// Thin JSON client for the server API.
export class ApiError extends Error { constructor(status, msg, data) { super(msg); this.status = status; this.data = data; } }

export async function api(path, { method = 'GET', body, raw, headers = {}, keepalive, timeout = method === 'GET' ? 15000 : 45000 } = {}) {
  let res; let data;
  const stop = new AbortController();
  const timer = raw ? null : setTimeout(() => stop.abort(), timeout); // uploads may take as long as they need
  try {
    res = await fetch('/api' + path, {
      method, keepalive, credentials: 'same-origin', signal: stop.signal,
      headers: { 'x-requested-with': 'studio-notes', ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    try { data = JSON.parse(text); } catch { data = null; }
  } catch {
    throw new ApiError(0, 'You appear to be offline');
  } finally { clearTimeout(timer); }
  // A sign-in or error page from a proxy in front of the server, not an answer from Studio Notes.
  if (res.ok && data === null) throw new ApiError(0, 'The server could not be reached');
  data ||= {};
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') window.dispatchEvent(new CustomEvent('auth-expired'));
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data);
  }
  return data;
}
export const get = (p) => api(p);
export const post = (p, body) => api(p, { method: 'POST', body: body ?? {} });
export const patch = (p, body) => api(p, { method: 'PATCH', body });
export const del = (p) => api(p, { method: 'DELETE', body: {} });

export async function upload(wsId, file) {
  return api(`/workspaces/${wsId}/uploads?name=${encodeURIComponent(file.name || 'file')}`, {
    method: 'POST', raw: file, headers: { 'content-type': file.type || 'application/octet-stream' },
  });
}

const previewCache = new Map();
export function linkPreview(url, refresh = false) {
  if (!refresh && previewCache.has(url)) return previewCache.get(url);
  const p = get(`/preview?url=${encodeURIComponent(url)}${refresh ? '&refresh=1' : ''}`).catch(() => ({ url, title: url, error: true }));
  previewCache.set(url, p);
  return p;
}
