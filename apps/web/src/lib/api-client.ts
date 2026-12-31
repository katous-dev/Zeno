import { type ApiErrorResponse, ERROR_CODES, type ErrorCode } from '@rustfs-cloud/shared';

export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(
  /\/+$/,
  '',
);

const AUTH_LOCK_NAME = 'auth-refresh';
const AUTH_CHANNEL_NAME = 'rustfs-cloud-auth';

const NON_REFRESHABLE_AUTH_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/verify-email',
  '/api/auth/resend-verification',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
]);

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let accessToken: string | null = null;
let inFlightRefresh: Promise<string | null> | null = null;
let fallbackMutexChain: Promise<void> = Promise.resolve();
const sessionExpiredListeners = new Set<() => void>();

type AuthSyncMessage =
  | { type: 'TOKEN_UPDATED'; accessToken: string }
  | { type: 'SESSION_CLEARED' };

let authChannel: BroadcastChannel | null = null;

function getAuthChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null;
  }
  if (!authChannel) {
    try {
      authChannel = new BroadcastChannel(AUTH_CHANNEL_NAME);
      authChannel.onmessage = (event: MessageEvent<AuthSyncMessage>) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object') {
          return;
        }
        if (msg.type === 'TOKEN_UPDATED' && typeof msg.accessToken === 'string') {
          accessToken = msg.accessToken;
        } else if (msg.type === 'SESSION_CLEARED') {
          accessToken = null;
          notifySessionExpired();
        }
      };
      (authChannel as unknown as { unref?: () => void }).unref?.();
    } catch {
      authChannel = null;
    }
  }
  return authChannel;
}

function broadcastAuthMessage(msg: AuthSyncMessage): void {
  try {
    getAuthChannel()?.postMessage(msg);
  } catch {
    // Ignore BroadcastChannel errors in restricted contexts
  }
}

function notifySessionExpired(): void {
  for (const listener of sessionExpiredListeners) {
    listener();
  }
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function setAccessToken(token: string | null, broadcast = true): void {
  accessToken = token;
  if (broadcast && token) {
    broadcastAuthMessage({ type: 'TOKEN_UPDATED', accessToken: token });
  }
}

export function clearAccessToken(broadcast = false): void {
  accessToken = null;
  if (broadcast) {
    broadcastAuthMessage({ type: 'SESSION_CLEARED' });
  }
}

export function onAuthSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return await locks.request(AUTH_LOCK_NAME, () => task());
  }

  const next = fallbackMutexChain.then(() => task());
  fallbackMutexChain = next.then(
    () => undefined,
    () => undefined,
  );
  return await next;
}

export function refreshAccessToken(expectedStaleToken?: string | null): Promise<string | null> {
  if (
    expectedStaleToken !== undefined &&
    accessToken !== null &&
    accessToken !== expectedStaleToken
  ) {
    return Promise.resolve(accessToken);
  }

  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  const refreshPromise = withRefreshLock(async () => {
    if (
      expectedStaleToken !== undefined &&
      accessToken !== null &&
      accessToken !== expectedStaleToken
    ) {
      return accessToken;
    }

    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        clearAccessToken(true);
        notifySessionExpired();
        return null;
      }

      const payload = (await response.json()) as { accessToken?: unknown };
      if (typeof payload.accessToken !== 'string' || !payload.accessToken) {
        clearAccessToken(true);
        notifySessionExpired();
        return null;
      }

      setAccessToken(payload.accessToken, true);
      return payload.accessToken;
    } catch {
      return null;
    }
  }).finally(() => {
    inFlightRefresh = null;
  });

  inFlightRefresh = refreshPromise;
  return refreshPromise;
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

function fallbackErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'VALIDATION_ERROR';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'FILE_TOO_LARGE';
    case 429:
      return 'RATE_LIMITED';
    case 502:
      return 'STORAGE_UNAVAILABLE';
    default:
      return 'INTERNAL_ERROR';
  }
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  const raw = await response.text().catch(() => '');
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<ApiErrorResponse>;
      if (parsed?.error && typeof parsed.error === 'object') {
        const code = isErrorCode(parsed.error.code)
          ? parsed.error.code
          : fallbackErrorCode(response.status);
        const message =
          typeof parsed.error.message === 'string' && parsed.error.message
            ? parsed.error.message
            : `Request failed with status ${response.status}`;
        return new ApiClientError(response.status, code, message, parsed.error.details);
      }
    } catch {
      // Non-JSON response body
    }
  }
  return new ApiClientError(
    response.status,
    fallbackErrorCode(response.status),
    `Request failed with status ${response.status}`,
  );
}

function resolveUrlAndPathname(path: string): { url: string; pathname: string } {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    const parsed = new URL(path);
    return { url: path, pathname: parsed.pathname };
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const qIdx = normalizedPath.indexOf('?');
  const pathname = qIdx >= 0 ? normalizedPath.slice(0, qIdx) : normalizedPath;
  return {
    url: `${API_BASE_URL}${normalizedPath}`,
    pathname,
  };
}

function buildHeaders(init: RequestInit | undefined, token: string | null): Headers {
  const headers = new Headers(init?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (
    init?.body !== undefined &&
    init.body !== null &&
    typeof init.body === 'string' &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

export async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const { url, pathname } = resolveUrlAndPathname(path);
  const tokenUsed = accessToken;

  const response = await fetch(url, {
    ...init,
    headers: buildHeaders(init, tokenUsed),
    credentials: init?.credentials ?? 'include',
  });

  if (response.status === 401 && !NON_REFRESHABLE_AUTH_PATHS.has(pathname)) {
    const refreshedToken = await refreshAccessToken(tokenUsed);
    if (refreshedToken) {
      const retryHeaders = new Headers(init?.headers);
      retryHeaders.set('Authorization', `Bearer ${refreshedToken}`);
      if (
        init?.body !== undefined &&
        init.body !== null &&
        typeof init.body === 'string' &&
        !retryHeaders.has('Content-Type')
      ) {
        retryHeaders.set('Content-Type', 'application/json');
      }

      const retryResponse = await fetch(url, {
        ...init,
        headers: retryHeaders,
        credentials: init?.credentials ?? 'include',
      });

      if (!retryResponse.ok) {
        throw await parseErrorResponse(retryResponse);
      }
      return parseSuccessBody<T>(retryResponse);
    }
  }

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  return parseSuccessBody<T>(response);
}

async function parseSuccessBody<T>(response: Response): Promise<T> {
  if (response.status === 204) {
    return undefined as T;
  }
  const text = await response.text();
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}
