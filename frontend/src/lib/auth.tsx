'use client';

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  ReactNode,
} from 'react';
import { getMe, signIn as apiSignIn, getCognitoLoginUrl, exchangeCognitoCode } from './api';
import { AUTH_RETURN_PATH_KEY, getAuthReturnPath } from './auth-redirect';

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  role: 'CUSTOMER' | 'ADMIN' | 'SUPER_ADMIN';
  avatar_url?: string;
  phone?: string;
  marketing_consent?: boolean;
  category_preferences?: string[];
  city_preference?: string;
}

const OAUTH_STATE_KEY = 'bb_oauth_state';
const OAUTH_CODE_VERIFIER_KEY = 'bb_oauth_code_verifier';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  window.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function computePkceChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await window.crypto.subtle.digest('SHA-256', data);
  return toBase64Url(new Uint8Array(digest));
}

interface AuthContextType {
  user: AuthUser | null;
  token: string | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  loginWithCognito: (returnTo?: string) => Promise<void>;
  handleCognitoCallback: (code: string, state: string | null) => Promise<void>;
  logout: () => void;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  token: null,
  loading: true,
  signIn: async () => {},
  loginWithCognito: async () => {},
  handleCognitoCallback: async () => {},
  logout: () => {},
  isAdmin: false,
  isSuperAdmin: false,
  refreshUser: async () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Restore session on mount via httpOnly refresh-token cookie
  useEffect(() => {
    const restoreSession = async () => {
      try {
        const sessionRes = await fetch('/api/auth/session');
        if (sessionRes.ok) {
          const sessionData = await sessionRes.json();
          if (sessionData.success && sessionData.data?.id_token) {
            const idToken = sessionData.data.id_token as string;
            const userRes = await getMe(idToken);
            setUser(userRes.data);
            setToken(idToken);
          }
        }
      } catch {
        // No active session — user will need to sign in
      }
      setLoading(false);
    };
    restoreSession();
  }, []);

  async function establishSession(refreshToken: string) {
    const sessionRes = await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    if (!sessionRes.ok) {
      setUser(null);
      setToken(null);
      throw new Error('Failed to establish session. Please try signing in again.');
    }
  }

  const signIn = async (email: string, password: string) => {
    const res = await apiSignIn(email, password);
    const { id_token, refresh_token, user: userData } = res.data;
    setUser(userData);
    setToken(id_token);
    if (refresh_token) await establishSession(refresh_token);
  };

  const loginWithCognito = async (returnTo?: string) => {
    const state = generateRandomToken(24);
    const codeVerifier = generateRandomToken(32);
    const codeChallenge = await computePkceChallenge(codeVerifier);
    const res = await getCognitoLoginUrl({ state, codeChallenge });
    sessionStorage.setItem(OAUTH_STATE_KEY, state);
    sessionStorage.setItem(OAUTH_CODE_VERIFIER_KEY, codeVerifier);
    sessionStorage.setItem(AUTH_RETURN_PATH_KEY, getAuthReturnPath(returnTo));
    window.location.href = res.data.loginUrl;
  };

  const handleCognitoCallback = useCallback(async (code: string, state: string | null) => {
    const expectedState = sessionStorage.getItem(OAUTH_STATE_KEY);
    const codeVerifier = sessionStorage.getItem(OAUTH_CODE_VERIFIER_KEY);
    sessionStorage.removeItem(OAUTH_STATE_KEY);
    sessionStorage.removeItem(OAUTH_CODE_VERIFIER_KEY);

    if (!expectedState || !state || state !== expectedState) {
      throw new Error('Invalid or expired sign-in state. Please try signing in again.');
    }

    const redirectUri = `${window.location.origin}/auth/callback`;
    const res = await exchangeCognitoCode(code, redirectUri, codeVerifier || undefined);
    const { id_token, refresh_token, user: userData } = res.data;
    setUser(userData);
    setToken(id_token);
    if (refresh_token) await establishSession(refresh_token);
  }, []);

  const logout = () => {
    setUser(null);
    setToken(null);
    fetch('/api/auth/session', { method: 'DELETE', keepalive: true }).catch(() => {});
    window.location.href = '/';
  };

  const isAdmin = user ? user.role === 'ADMIN' || user.role === 'SUPER_ADMIN' : false;
  const isSuperAdmin = user?.role === 'SUPER_ADMIN';

  const refreshUser = async () => {
    if (!token) return;
    try {
      const res = await getMe(token);
      if (res.data) setUser(res.data as AuthUser);
    } catch {
      // silently fail
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        signIn,
        loginWithCognito,
        handleCognitoCallback,
        logout,
        isAdmin,
        isSuperAdmin,
        refreshUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
