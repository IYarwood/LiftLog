// Shared API + token layer for LiftLog (browser ES module; also imported by
// backend/test/api-timeout.test.js).
const TOKEN_KEY = 'liftlog_token';
const API = '/api';

// Every request gives up after this long (ms) — on dead gym wifi a stalled
// request would otherwise hang forever, and reloads/FINISH wait on saves.
// A timed-out request throws like a network error (no `status`, `timeout:
// true`), so the save queue keeps and retries it and the UI shows the usual
// "check your connection" message. Override per call with { timeoutMs }
// (0 = no limit), or for every call with setApiTimeout().
export const DEFAULT_TIMEOUT_MS = 15000;
// The full workout history (GET /sessions) can be large: slow but fine.
export const LONG_TIMEOUT_MS = 60000;
let defaultTimeoutMs = DEFAULT_TIMEOUT_MS;
export function setApiTimeout(ms) {
  defaultTimeoutMs = ms;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(token) {
  localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export async function api(method, path, body, { timeoutMs = defaultTimeoutMs } = {}) {
  const token = getToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  // The timer covers reading the body too: a response can stall mid-way.
  const ctrl = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let gotStatus = 0;
  const timer =
    ctrl &&
    setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
  try {
    const res = await fetch(API + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl ? ctrl.signal : undefined,
    });
    gotStatus = res.status;

    if (res.status === 401) {
      clearToken();
      window.location.href = '/login.html';
      throw new Error('Unauthorized');
    }
    if (!res.ok) {
      const err = new Error(`API ${method} ${path} failed: ${res.status}`);
      err.status = res.status;
      err.body = await res.json().catch(() => null); // e.g. 409 { error, name }
      throw err;
    }
    return await res.json();
  } catch (err) {
    // An HTTP error whose body stalled keeps its status (err.body is null):
    // the server answered, so it is not a network error.
    if (timedOut && !err.status) {
      // No `status`: callers treat it exactly like a dropped connection.
      const e = new Error(`API ${method} ${path} timed out after ${timeoutMs}ms`);
      e.name = 'TimeoutError';
      e.timeout = true;
      // A 2xx whose body stalled: still a timeout (callers can't use the
      // answer, and a retried write is harmless), but say what came back.
      if (gotStatus) e.responseStatus = gotStatus;
      throw e;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const GET = (path, opts) => api('GET', path, undefined, opts);
export const POST = (path, body, opts) => api('POST', path, body, opts);
export const PUT = (path, body, opts) => api('PUT', path, body, opts);
export const PATCH = (path, body, opts) => api('PATCH', path, body, opts);
export const DELETE = (path, opts) => api('DELETE', path, undefined, opts);
