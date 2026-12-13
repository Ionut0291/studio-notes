// Thin JSON client for the server API.
export class ApiError extends Error { constructor(status, msg, data) { super(msg); this.status = status; this.data = data; } }

export async function api(path, { method = 'GET', body, raw, headers = {}, keepalive } = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method, keepalive, credentials: 'same-origin',
      headers: { 'x-requested-with': 'studio-notes', ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch {
    throw new ApiError(0, 'You appear to be offline');
  }
  const data = await res.json().catch(() => ({}));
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
