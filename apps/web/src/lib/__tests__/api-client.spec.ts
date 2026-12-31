import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_BASE_URL,
  ApiClientError,
  apiFetch,
  clearAccessToken,
  getAccessToken,
  onAuthSessionExpired,
  refreshAccessToken,
  setAccessToken,
} from '../api-client';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('api-client single-flight cross-tab refresh', () => {
  const originalFetch = globalThis.fetch;
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    clearAccessToken();
  });

  afterEach(() => {
    clearAccessToken();
    globalThis.fetch = originalFetch;
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    }
    vi.restoreAllMocks();
  });

  it('coalesces concurrent 401 responses through a single POST /api/auth/refresh call and retries all pending requests', async () => {
    setAccessToken('expired-token');

    let lockChain = Promise.resolve();
    const lockRequestSpy = vi.fn(
      <T>(_name: string, callback: () => Promise<T> | T): Promise<T> => {
        const next = lockChain.then(() => callback());
        lockChain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    );

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...globalThis.navigator,
        locks: { request: lockRequestSpy },
      },
    });

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url === `${API_BASE_URL}/api/auth/refresh`) {
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBe('include');
        expect(headers.has('Content-Type')).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 15));
        return jsonResponse(200, { accessToken: 'fresh-token-123' });
      }

      if (url.startsWith(`${API_BASE_URL}/api/buckets`)) {
        expect(init?.credentials).toBe('include');
        const authHeader = headers.get('Authorization');
        if (authHeader !== 'Bearer fresh-token-123') {
          return jsonResponse(401, {
            error: { code: 'UNAUTHORIZED', message: 'Access token expired' },
          });
        }
        return jsonResponse(200, { url, ok: true });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    const [res1, res2, res3] = await Promise.all([
      apiFetch<{ url: string; ok: boolean }>('/api/buckets?page=1'),
      apiFetch<{ url: string; ok: boolean }>('/api/buckets?page=2'),
      apiFetch<{ url: string; ok: boolean }>('/api/buckets?page=3'),
    ]);

    expect(res1).toEqual({ url: `${API_BASE_URL}/api/buckets?page=1`, ok: true });
    expect(res2).toEqual({ url: `${API_BASE_URL}/api/buckets?page=2`, ok: true });
    expect(res3).toEqual({ url: `${API_BASE_URL}/api/buckets?page=3`, ok: true });

    const refreshCalls = fetchSpy.mock.calls.filter(
      ([url]) => String(url) === `${API_BASE_URL}/api/auth/refresh`,
    );
    expect(refreshCalls).toHaveLength(1);
    expect(lockRequestSpy).toHaveBeenCalledTimes(1);
    expect(lockRequestSpy.mock.calls[0]?.[0]).toBe('auth-refresh');
    expect(getAccessToken()).toBe('fresh-token-123');
  });

  it('falls back to an in-process single-flight promise mutex when navigator.locks is unavailable', async () => {
    setAccessToken('expired-token');

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {},
    });

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url === `${API_BASE_URL}/api/auth/refresh`) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return jsonResponse(200, { accessToken: 'fallback-fresh-token' });
      }

      if (headers.get('Authorization') !== 'Bearer fallback-fresh-token') {
        return jsonResponse(401, {
          error: { code: 'UNAUTHORIZED', message: 'Expired' },
        });
      }

      return jsonResponse(200, { items: [url] });
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    const results = await Promise.all([
      apiFetch<{ items: string[] }>('/api/buckets/1'),
      apiFetch<{ items: string[] }>('/api/buckets/2'),
      apiFetch<{ items: string[] }>('/api/buckets/3'),
    ]);

    expect(results).toHaveLength(3);
    const refreshCalls = fetchSpy.mock.calls.filter(
      ([url]) => String(url) === `${API_BASE_URL}/api/auth/refresh`,
    );
    expect(refreshCalls).toHaveLength(1);
    expect(getAccessToken()).toBe('fallback-fresh-token');
  });

  it('skips calling POST /api/auth/refresh if the token was already updated while waiting for navigator.locks', async () => {
    setAccessToken('stale-token');

    const lockRequestSpy = vi.fn(
      async <T>(_name: string, callback: () => Promise<T> | T): Promise<T> => {
        // Simulate another caller/tab updating the in-memory token before lock callback executes
        setAccessToken('rotated-by-peer');
        return callback();
      },
    );

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: { request: lockRequestSpy } },
    });

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const token = await refreshAccessToken('stale-token');
    expect(token).toBe('rotated-by-peer');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('clears access token, notifies session-expired listeners, and rejects cleanly when refresh fails', async () => {
    setAccessToken('expired-token');
    const expiredListener = vi.fn();
    const unsubscribe = onAuthSessionExpired(expiredListener);

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/refresh`) {
        return jsonResponse(401, {
          error: {
            code: 'TOKEN_EXPIRED',
            message: 'Refresh token has expired',
          },
        });
      }
      return jsonResponse(401, {
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or expired access token',
        },
      });
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    const results = await Promise.allSettled([
      apiFetch('/api/buckets'),
      apiFetch('/api/access-keys'),
    ]);

    expect(results[0]?.status).toBe('rejected');
    expect(results[1]?.status).toBe('rejected');
    if (results[0]?.status === 'rejected') {
      expect(results[0].reason).toBeInstanceOf(ApiClientError);
      expect((results[0].reason as ApiClientError).status).toBe(401);
    }

    expect(getAccessToken()).toBeNull();
    expect(expiredListener).toHaveBeenCalledTimes(1);
    // Initial 2 calls + 1 refresh call = 3 total (never retried after failed refresh)
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('does not attempt refresh on 401 from /api/auth/login', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(401, {
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
        },
      }),
    );
    globalThis.fetch = fetchSpy as typeof fetch;

    await expect(
      apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: 'user@example.com', password: 'wrong' }),
      }),
    ).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
