import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  adminApi,
  ApiClientError,
  setCsrfToken,
  setUnauthorizedHandler,
} from "@/services/api";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "offline";

export interface AuthContextValue {
  status: AuthStatus;
  expiresAt: string | null;
  tokenHint: string;
  offlineError: string | null;
  login: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  recheckSession: () => Promise<void>;
}

const DEFAULT_TOKEN_HINT =
  "Configurado via variável MONITORA_ADMIN_TOKEN ou gerado automaticamente em data/.admin-token";

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = React.useState<AuthStatus>("loading");
  const [expiresAt, setExpiresAt] = React.useState<string | null>(null);
  const [tokenHint, setTokenHint] = React.useState<string>(DEFAULT_TOKEN_HINT);
  const [offlineError, setOfflineError] = React.useState<string | null>(null);

  const checkSession = React.useCallback(async () => {
    setStatus("loading");
    setOfflineError(null);
    try {
      const response = await adminApi.auth.me();
      if (response.authenticated) {
        setCsrfToken(response.csrfToken);
        setExpiresAt(response.expiresAt);
        setStatus("authenticated");
      } else {
        setCsrfToken(null);
        setExpiresAt(null);
        if (response.tokenHint) {
          setTokenHint(response.tokenHint);
        }
        setStatus("unauthenticated");
      }
    } catch (error) {
      setCsrfToken(null);
      setExpiresAt(null);
      if (error instanceof ApiClientError && error.status === 0) {
        setOfflineError(error.message);
        setStatus("offline");
        return;
      }
      if (error instanceof ApiClientError && error.status === 404) {
        setOfflineError(
          "O painel administrativo está desativado (MONITORA_ADMIN_ENABLED=false) ou a API não está disponível."
        );
        setStatus("offline");
        return;
      }
      setStatus("unauthenticated");
    }
  }, []);

  React.useEffect(() => {
    void checkSession();
  }, [checkSession]);

  React.useEffect(() => {
    setUnauthorizedHandler(() => {
      setCsrfToken(null);
      setExpiresAt(null);
      setStatus("unauthenticated");
      queryClient.clear();
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [queryClient]);

  const login = React.useCallback(async (token: string) => {
    const trimmed = token.trim();
    const response = await adminApi.auth.login(trimmed);
    setCsrfToken(response.csrfToken);
    setExpiresAt(response.expiresAt);
    setOfflineError(null);
    setStatus("authenticated");
  }, []);

  const logout = React.useCallback(async () => {
    try {
      await adminApi.auth.logout();
    } catch {
    } finally {
      setCsrfToken(null);
      setExpiresAt(null);
      setStatus("unauthenticated");
      queryClient.clear();
    }
  }, [queryClient]);

  const value = React.useMemo<AuthContextValue>(
    () => ({
      status,
      expiresAt,
      tokenHint,
      offlineError,
      login,
      logout,
      recheckSession: checkSession,
    }),
    [status, expiresAt, tokenHint, offlineError, login, logout, checkSession]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = React.useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth deve ser usado dentro de AuthProvider");
  }
  return context;
}
