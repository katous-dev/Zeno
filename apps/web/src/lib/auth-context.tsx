'use client';

import type { LoginInput, UserRole, UserStatus } from '@rustfs-cloud/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  apiFetch,
  clearAccessToken,
  getAccessToken,
  onAuthSessionExpired,
  refreshAccessToken,
  setAccessToken,
} from './api-client';

export interface MeUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  status: UserStatus;
  bucketPrefix: string;
  planId: string;
  customStorageBytes: number | null;
  isOverQuota: boolean;
  createdAt: string;
}

interface LoginApiResponse {
  accessToken: string;
  user: {
    id: string;
    email: string;
    fullName: string;
    role: UserRole;
    status: UserStatus;
    bucketPrefix: string;
  };
}

export interface AuthContextValue {
  user: MeUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (input: LoginInput) => Promise<MeUser>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<MeUser | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<MeUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const refreshUser = useCallback(async (): Promise<MeUser | null> => {
    try {
      const me = await apiFetch<MeUser>('/api/auth/me');
      setUser(me);
      return me;
    } catch {
      clearAccessToken(false);
      setUser(null);
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        const token = getAccessToken() ?? (await refreshAccessToken());
        if (!token || cancelled) {
          if (!cancelled) {
            setUser(null);
          }
          return;
        }
        const me = await apiFetch<MeUser>('/api/auth/me');
        if (!cancelled) {
          setUser(me);
        }
      } catch {
        if (!cancelled) {
          clearAccessToken(false);
          setUser(null);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void bootstrap();

    const unsubscribe = onAuthSessionExpired(() => {
      if (!cancelled) {
        setUser(null);
        queryClient.clear();
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [queryClient]);

  const login = useCallback(async (input: LoginInput): Promise<MeUser> => {
    const response = await apiFetch<LoginApiResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    setAccessToken(response.accessToken, true);
    const me = await apiFetch<MeUser>('/api/auth/me');
    setUser(me);
    return me;
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    try {
      await apiFetch<{ ok: boolean }>('/api/auth/logout', {
        method: 'POST',
      });
    } catch {
      // Ignore logout network errors so local session always clears cleanly
    } finally {
      clearAccessToken(true);
      setUser(null);
      queryClient.clear();
    }
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAuthenticated: user !== null,
      login,
      logout,
      refreshUser,
    }),
    [user, isLoading, login, logout, refreshUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
