/**
 * BeatCollab — Shared Auth Utilities
 * Guest-only: just a username, no password.
 */

// ─── Storage Helpers ───────────────────────────────────────────
function getToken()  { return localStorage.getItem('bc_token'); }
function getUser()   {
  try {
    return JSON.parse(localStorage.getItem('bc_user') || 'null');
  } catch (_error) {
    return null;
  }
}
function getUserId() {
  const user = getUser();
  if (!user) return null;
  return user.userId || user.uid || (user.username ? `legacy:${user.username.toLowerCase()}` : null);
}
function isCurrentUser(entity) {
  if (!entity) return false;
  const currentUser = getUser();
  const currentUserId = getUserId();
  const entityUserId = entity.userId || entity.uid || null;

  if (currentUserId && entityUserId) {
    return currentUserId === entityUserId;
  }

  return !!currentUser && entity.username === currentUser.username;
}
function setAuth(token, user) {
  localStorage.setItem('bc_token', token);
  localStorage.setItem('bc_user', JSON.stringify(user));
}
function clearAuth() {
  localStorage.removeItem('bc_token');
  localStorage.removeItem('bc_user');
}

function requireAuth() {
  if (!getToken()) { window.location.href = '/'; return false; }
  return true;
}

function getBackendBaseUrl() {
  const raw = window.BEATCOLLAB_CONFIG?.backendUrl || '';
  return raw.replace(/\/+$/, '');
}

function apiUrl(pathname) {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const base = getBackendBaseUrl();
  return base ? `${base}${path}` : path;
}

function assetUrl(pathname) {
  if (!pathname) return pathname;
  if (/^https?:\/\//i.test(pathname) || pathname.startsWith('blob:') || pathname.startsWith('data:')) {
    return pathname;
  }
  return apiUrl(pathname);
}

function createSocket(options = {}) {
  const base = getBackendBaseUrl();
  return base ? io(base, options) : io(options);
}

// ─── API Helper ────────────────────────────────────────────────
async function apiFetch(endpoint, options = {}) {
  const token = getToken();
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {}),
  };
  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(apiUrl(endpoint), {
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ─── Toast Notifications ───────────────────────────────────────
let _toastArea = null;
function getToastArea() {
  if (!_toastArea) {
    _toastArea = document.createElement('div');
    _toastArea.className = 'toast-area';
    document.body.appendChild(_toastArea);
  }
  return _toastArea;
}
function showToast(message, type = 'info') {
  const area = getToastArea();
  const t = document.createElement('div');
  const emoji = type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️';
  t.className = 'toast';
  t.textContent = `${emoji}  ${message}`;
  area.appendChild(t);
  setTimeout(() => {
    t.classList.add('removing');
    setTimeout(() => t.remove(), 300);
  }, 3000);
}

// ─── Avatar Color ──────────────────────────────────────────────
const AV_COLORS = [
  'linear-gradient(135deg,#7c3aed,#ec4899)',
  'linear-gradient(135deg,#06b6d4,#7c3aed)',
  'linear-gradient(135deg,#f59e0b,#ef4444)',
  'linear-gradient(135deg,#10b981,#06b6d4)',
  'linear-gradient(135deg,#ec4899,#f59e0b)',
  'linear-gradient(135deg,#7c3aed,#06b6d4)',
  'linear-gradient(135deg,#ef4444,#ec4899)',
  'linear-gradient(135deg,#06b6d4,#10b981)',
];
function avatarStyle(username) {
  let hash = 0;
  for (const c of username) hash = (hash * 31 + c.charCodeAt(0)) & 0xffffffff;
  return AV_COLORS[Math.abs(hash) % AV_COLORS.length];
}
function makeAvatar(username, size = '') {
  const div = document.createElement('div');
  div.className = `avatar ${size}`;
  div.style.background = avatarStyle(username);
  div.textContent = username[0].toUpperCase();
  return div;
}
