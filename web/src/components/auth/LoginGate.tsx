import * as React from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/useAuth";
import { ApiClientError } from "@/services/api";

export function LoginGate() {
  const { status, tokenHint, offlineError, login, recheckSession } = useAuth();
  const [token, setToken] = React.useState("");
  const [showToken, setShowToken] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [isRateLimited, setIsRateLimited] = React.useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = token.trim();
    if (!cleaned) {
      setErrorMessage("Informe o token administrativo para acessar o console.");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    setIsRateLimited(false);

    try {
      await login(cleaned);
      setToken("");
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (error.status === 429 || error.code === "RATE_LIMITED") {
          setIsRateLimited(true);
          setErrorMessage(
            "Muitas tentativas de autenticação. Aguarde alguns minutos antes de tentar novamente."
          );
        } else if (error.status === 401 || error.code === "UNAUTHORIZED") {
          setErrorMessage("Token administrativo inválido. Verifique o valor configurado.");
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage("Falha inesperada ao autenticar no console.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-5">
        <div className="flex flex-col items-center text-center space-y-2.5">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/35 bg-[#0f1623] shadow-lg shadow-emerald-950/30">
            <Activity className="h-6 w-6 text-emerald-400" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <div className="inline-flex items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-[#e6edf7]">
                Monitora
              </h1>
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium uppercase tracking-wider text-emerald-300">
                Console
              </span>
            </div>
            <p className="text-xs text-[#8da2bf]">
              Plataforma local-first de observabilidade e resposta a incidentes
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-slate-400/16 bg-[#0f1623]/95 shadow-2xl shadow-black/60 overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-400/12 bg-[#0c121e] px-5 py-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#e6edf7]">
              <ShieldCheck className="h-4 w-4 text-emerald-400" aria-hidden="true" />
              Acesso Administrativo
            </div>
            <span className="font-mono-tabular text-[10px] uppercase tracking-wider text-[#6c7f99]">
              HttpOnly · CSRF
            </span>
          </div>

          <div className="p-5 space-y-4">
            {status === "offline" && (
              <div
                role="alert"
                className="rounded-md border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-200 space-y-2"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold">Servidor Monitora indisponível</p>
                    <p className="text-amber-200/85 leading-relaxed">
                      {offlineError ??
                        "Verifique se o serviço HTTP do Monitora está em execução."}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => void recheckSession()}
                >
                  <RefreshCw className="h-3 w-3" />
                  Tentar reconectar
                </Button>
              </div>
            )}

            {errorMessage && (
              <div
                role="alert"
                className={`rounded-md border p-3 text-xs flex items-start gap-2 ${
                  isRateLimited
                    ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                    : "border-rose-500/35 bg-rose-500/10 text-rose-200"
                }`}
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span className="leading-relaxed">{errorMessage}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="admin-token">Token Administrativo</Label>
                <div className="relative">
                  <KeyRound
                    className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6c7f99]"
                    aria-hidden="true"
                  />
                  <Input
                    id="admin-token"
                    type={showToken ? "text" : "password"}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder="Cole o token local do Monitora"
                    autoComplete="current-password"
                    autoFocus
                    disabled={submitting || status === "offline"}
                    className="pl-9 pr-9 font-mono-tabular"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((prev) => !prev)}
                    aria-label={showToken ? "Ocultar token" : "Exibir token"}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[#6c7f99] hover:text-[#e6edf7] cursor-pointer"
                  >
                    {showToken ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </div>

              <Button
                type="submit"
                className="w-full"
                disabled={submitting || status === "offline"}
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Validando credenciais...
                  </>
                ) : (
                  "Entrar no Console"
                )}
              </Button>
            </form>

            <div className="rounded-md border border-slate-400/12 bg-[#090d16] p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#cbd7e8]">
                <Terminal className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                Onde encontrar o token local
              </div>
              <p className="text-[11px] leading-relaxed text-[#7c92b0]">
                {tokenHint}
              </p>
              <div className="space-y-1 pt-0.5 font-mono-tabular text-[11px] text-[#9fb0c8]">
                <div>
                  1. Variável <span className="text-emerald-300">MONITORA_ADMIN_TOKEN</span> no{" "}
                  <span className="text-[#cbd7e8]">.env</span>
                </div>
                <div>
                  2. Ou arquivo gerado automaticamente:{" "}
                  <span className="text-emerald-300">data/.admin-token</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between px-1 text-[11px] text-[#6c7f99]">
          <span>Sessão protegida por cookie HttpOnly</span>
          <a
            href="/status"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[#9fb0c8] transition-colors hover:text-emerald-300"
          >
            Status Público
            <ArrowUpRight className="h-3 w-3" />
          </a>
        </div>
      </div>
    </div>
  );
}
