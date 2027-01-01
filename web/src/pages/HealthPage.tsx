import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Cpu,
  Database,
  HeartPulse,
  Info,
  RefreshCw,
  Server,
  ShieldAlert,
} from "lucide-react";
import { Link } from "react-router-dom";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { KeyValueList } from "@/components/telemetry/KeyValueList";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
} from "@/lib/formatters";
import { adminApi } from "@/services/api";
import type { AdminSystemHealthResponse, OperationalStatus } from "@/types/api";

interface DiagnosticWarning {
  id: string;
  severity: "error" | "warn" | "info";
  message: string;
  actionLabel?: string;
  actionPath?: string;
}

function buildDiagnosticWarnings(
  health: AdminSystemHealthResponse
): DiagnosticWarning[] {
  const warnings: DiagnosticWarning[] = [];

  if (!health.database.ok) {
    warnings.push({
      id: "db-error",
      severity: "error",
      message: "Falha ao validar integridade ou acesso ao banco SQLite.",
      actionLabel: "Ver configurações",
      actionPath: "/settings",
    });
  }

  if (!health.database.walMode) {
    warnings.push({
      id: "db-wal",
      severity: "warn",
      message:
        "O banco SQLite não está operando em modo WAL (Write-Ahead Logging).",
    });
  }

  if (health.config.lastReloadError) {
    warnings.push({
      id: "config-reload-error",
      severity: "error",
      message: `Último hot-reload falhou: ${health.config.lastReloadError}`,
      actionLabel: "Recarregar configuração",
      actionPath: "/settings",
    });
  }

  if (health.scheduler.globalPaused) {
    warnings.push({
      id: "global-paused",
      severity: "warn",
      message:
        "O monitoramento global está pausado manualmente. Nenhuma checagem agendada está sendo executada.",
      actionLabel: "Retomar monitoramento",
      actionPath: "/settings",
    });
  } else if (health.scheduler.pausedTargets > 0) {
    warnings.push({
      id: "partial-paused",
      severity: "info",
      message: `${health.scheduler.pausedTargets} serviço(s) estão pausados individualmente.`,
      actionLabel: "Ver serviços",
      actionPath: "/services",
    });
  }

  if (health.discordBot.enabled && !health.discordBot.connected) {
    warnings.push({
      id: "discord-bot-disconnected",
      severity: "warn",
      message:
        health.discordBot.lastError ??
        "Bot Discord está habilitado, mas não está conectado ao gateway.",
      actionLabel: "Gerenciar Bot Discord",
      actionPath: "/integrations",
    });
  }

  if (health.delivery.pendingRetries > 0) {
    warnings.push({
      id: "pending-retries",
      severity: "warn",
      message: `${health.delivery.pendingRetries} notificação(ões) aguardando reenvio na fila de retry.`,
      actionLabel: "Ver entregas",
      actionPath: "/integrations",
    });
  }

  if (health.config.targetCount === 0) {
    warnings.push({
      id: "no-targets",
      severity: "info",
      message: "Nenhum serviço cadastrado para monitoramento.",
      actionLabel: "Cadastrar serviço",
      actionPath: "/services?new=1",
    });
  }

  return warnings;
}

export function HealthPage() {
  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => adminApi.health.get(signal),
    refetchInterval: 15_000,
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => adminApi.settings.get(signal),
  });

  if (healthQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-full" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Skeleton className="h-52 w-full" />
          <Skeleton className="h-52 w-full" />
          <Skeleton className="h-52 w-full" />
          <Skeleton className="h-52 w-full" />
        </div>
      </div>
    );
  }

  if (healthQuery.isError || !healthQuery.data) {
    return (
      <TelemetryPanel title="Saúde do Sistema">
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
          title="Não foi possível executar o diagnóstico do sistema"
          description={
            healthQuery.error instanceof Error
              ? healthQuery.error.message
              : "Verifique a comunicação com /api/admin/health."
          }
          action={
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Tentar novamente
            </Button>
          }
        />
      </TelemetryPanel>
    );
  }

  const health = healthQuery.data;
  const env = settingsQuery.data?.environment;
  const warnings = buildDiagnosticWarnings(health);
  const pulseStatus: OperationalStatus =
    health.status === "healthy" ? "operational" : "degraded";
  const startedAtIso = new Date(
    new Date(health.timestamp).getTime() - health.process.uptimeSeconds * 1000
  ).toISOString();

  return (
    <div className="space-y-5">
      <div
        className={`flex flex-wrap items-center justify-between gap-4 rounded-lg border px-4 py-3.5 ${
          health.status === "healthy"
            ? "border-emerald-500/30 bg-emerald-500/6"
            : "border-amber-500/35 bg-amber-500/8"
        }`}
      >
        <div className="flex flex-wrap items-center gap-4 min-w-0">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-400/18 bg-[#0f1623]">
            <HeartPulse
              className={`h-5 w-5 ${
                health.status === "healthy" ? "text-emerald-400" : "text-amber-400"
              }`}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusPulse
                status={pulseStatus}
                label={
                  health.status === "healthy"
                    ? "Processo Saudável"
                    : "Atenção Operacional"
                }
                size="md"
              />
              <Badge variant="secondary" className="font-mono-tabular text-[10px]">
                Node {health.process.nodeVersion}
              </Badge>
              <Badge variant="secondary" className="font-mono-tabular text-[10px]">
                PID {health.process.pid}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-tabular text-[11px] text-[#8da2bf]">
              <span>
                Uptime: {formatDuration(health.process.uptimeSeconds * 1000)}
              </span>
              <span>Iniciado em: {formatDateTime(startedAtIso)}</span>
              <span>
                RSS: {formatBytes(health.process.memoryRssBytes)} · Heap:{" "}
                {formatBytes(health.process.memoryHeapUsedBytes)} /{" "}
                {formatBytes(health.process.memoryHeapTotalBytes)}
              </span>
            </div>
          </div>
        </div>

        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={healthQuery.isFetching}
          onClick={() => void healthQuery.refetch()}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${healthQuery.isFetching ? "animate-spin" : ""}`}
          />
          Executar diagnóstico agora
        </Button>
      </div>

      {warnings.length > 0 && (
        <TelemetryPanel
          title="Avisos e Problemas Detectados"
          subtitle={`${warnings.length} item(ns) para revisão`}
          icon={<ShieldAlert className="h-4 w-4 text-amber-400" />}
          noPadding
        >
          <div className="divide-y divide-slate-400/10">
            {warnings.map((warn) => (
              <div
                key={warn.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Badge
                    variant={
                      warn.severity === "error"
                        ? "outage"
                        : warn.severity === "warn"
                          ? "degraded"
                          : "info"
                    }
                    className="uppercase text-[10px]"
                  >
                    {warn.severity === "info" && <Info className="h-3 w-3" />}
                    {warn.severity}
                  </Badge>
                  <span className="text-[#dce6f5]">{warn.message}</span>
                </div>

                {warn.actionPath && warn.actionLabel && (
                  <Button asChild size="xs" variant="ghost">
                    <Link to={warn.actionPath}>
                      {warn.actionLabel}
                      <ArrowRight className="h-3 w-3" />
                    </Link>
                  </Button>
                )}
              </div>
            ))}
          </div>
        </TelemetryPanel>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TelemetryPanel
          title="Backend & Servidor HTTP"
          subtitle="Processo Node.js, memória e clientes SSE"
          icon={<Server className="h-4 w-4" />}
        >
          <KeyValueList
            items={[
              {
                label: "Estado Geral",
                value: (
                  <Badge
                    variant={
                      health.status === "healthy" ? "operational" : "degraded"
                    }
                  >
                    {health.status === "healthy" ? "Saudável" : "Degradado"}
                  </Badge>
                ),
              },
              {
                label: "Bind HTTP",
                value: env ? `${env.httpHost}:${env.httpPort}` : "Ativo",
                mono: true,
              },
              {
                label: "Trust Proxy",
                value: env
                  ? env.trustProxy
                    ? "Habilitado"
                    : "Desabilitado"
                  : "—",
              },
              {
                label: "Clientes SSE Conectados",
                value: String(health.sse.connectedClients),
                mono: true,
              },
              {
                label: "Plataforma / Runtime",
                value: `${health.process.platform} · ${health.process.nodeVersion}`,
                mono: true,
              },
              {
                label: "Memória RSS",
                value: formatBytes(health.process.memoryRssBytes),
                mono: true,
              },
              {
                label: "Heap Usado / Total",
                value: `${formatBytes(health.process.memoryHeapUsedBytes)} / ${formatBytes(health.process.memoryHeapTotalBytes)}`,
                mono: true,
              },
            ]}
          />
        </TelemetryPanel>

        <TelemetryPanel
          title="Banco de Dados SQLite"
          subtitle="Persistência local-first com node:sqlite"
          icon={<Database className="h-4 w-4" />}
        >
          <KeyValueList
            items={[
              {
                label: "Status",
                value: (
                  <Badge variant={health.database.ok ? "operational" : "outage"}>
                    {health.database.ok ? "OK" : "Erro"}
                  </Badge>
                ),
              },
              {
                label: "Caminho",
                value: health.database.path,
                mono: true,
              },
              {
                label: "Versão do Schema",
                value: `v${health.database.schemaVersion}`,
                mono: true,
              },
              {
                label: "Modo WAL",
                value: health.database.walMode ? "Ativo (WAL)" : "Desativado",
              },
              {
                label: "Tamanho em Disco",
                value: formatBytes(health.database.fileSizeBytes),
                mono: true,
              },
              {
                label: "Linhas em check_history",
                value: health.database.checkHistoryCount.toLocaleString("pt-BR"),
                mono: true,
              },
              {
                label: "Linhas em incidents",
                value: health.database.incidentsCount.toLocaleString("pt-BR"),
                mono: true,
              },
            ]}
          />
        </TelemetryPanel>

        <TelemetryPanel
          title="Motor de Monitoramento & Hot-Reload"
          subtitle="Agendador assíncrono e ConfigReloader"
          icon={<Cpu className="h-4 w-4" />}
        >
          <KeyValueList
            items={[
              {
                label: "Agendador",
                value: (
                  <Badge
                    variant={
                      health.scheduler.globalPaused
                        ? "info"
                        : health.scheduler.running
                          ? "operational"
                          : "outage"
                    }
                  >
                    {health.scheduler.globalPaused
                      ? "Pausado globalmente"
                      : health.scheduler.running
                        ? "Em execução"
                        : "Parado"}
                  </Badge>
                ),
              },
              {
                label: "Loops Ativos",
                value: String(health.scheduler.activeLoops),
                mono: true,
              },
              {
                label: "Serviços Ativos / Total",
                value: `${health.config.enabledCount} / ${health.config.targetCount}`,
                mono: true,
              },
              {
                label: "Serviços Pausados",
                value: String(health.scheduler.pausedTargets),
                mono: true,
              },
              {
                label: "Arquivo de Configuração",
                value: health.config.path,
                mono: true,
              },
              {
                label: "Último Carregamento",
                value: health.config.lastLoadedAt
                  ? `${formatDateTime(health.config.lastLoadedAt)} (${formatRelativeTime(health.config.lastLoadedAt)})`
                  : "—",
                mono: true,
              },
              {
                label: "Último Erro de Reload",
                value: health.config.lastReloadError ?? "Nenhum",
                mono: Boolean(health.config.lastReloadError),
              },
            ]}
          />
        </TelemetryPanel>

        <TelemetryPanel
          title="Integrações & Fila de Entrega"
          subtitle="Bot Discord e AlertDelivery com retry"
          icon={<Bell className="h-4 w-4" />}
        >
          <KeyValueList
            items={[
              {
                label: "Bot Discord",
                value: (
                  <Badge
                    variant={
                      health.discordBot.connected
                        ? "operational"
                        : health.discordBot.status === "error"
                          ? "outage"
                          : health.discordBot.enabled
                            ? "degraded"
                            : "muted"
                    }
                  >
                    {health.discordBot.connected
                      ? "Conectado"
                      : health.discordBot.status}
                  </Badge>
                ),
              },
              {
                label: "Identidade do Bot",
                value: health.discordBot.botTag ?? "—",
                mono: true,
              },
              {
                label: "Servidores Conectados",
                value: String(health.discordBot.guildCount),
                mono: true,
              },
              {
                label: "Origem da Credencial",
                value: health.discordBot.source,
                mono: true,
              },
              {
                label: "Canais de Alerta Ativos",
                value: String(health.delivery.activeChannels),
                mono: true,
              },
              {
                label: "Fila de Reenvio (Pending Retries)",
                value: String(health.delivery.pendingRetries),
                mono: true,
              },
              {
                label: "Último Erro do Bot",
                value: health.discordBot.lastError ?? "Nenhum",
                mono: Boolean(health.discordBot.lastError),
              },
            ]}
          />
        </TelemetryPanel>
      </div>
    </div>
  );
}
