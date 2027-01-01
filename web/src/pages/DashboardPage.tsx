import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  Bell,
  CheckCircle2,
  Clock,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
} from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { AvailabilityBarChart } from "@/components/charts/AvailabilityBarChart";
import { HostMetricsChart } from "@/components/charts/HostMetricsChart";
import { LatencyAreaChart } from "@/components/charts/LatencyAreaChart";
import { ChannelBadge } from "@/components/telemetry/ChannelBadge";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { TargetTypeBadge } from "@/components/telemetry/TargetTypeBadge";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { TelemetryStrip } from "@/components/telemetry/TelemetryStrip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatDuration,
  formatLatency,
  formatRelativeTime,
  formatStatusLabel,
  formatUptimePercent,
} from "@/lib/formatters";
import { adminApi, ApiClientError } from "@/services/api";
import type {
  AdminOverviewResponse,
  AdminTargetHealthState,
  OperationalStatus,
} from "@/types/api";

type WindowRange = "24h" | "7d" | "30d";

const WINDOW_HOURS: Record<WindowRange, number> = {
  "24h": 24,
  "7d": 168,
  "30d": 720,
};

const SEVERITY_ORDER: Record<AdminTargetHealthState, number> = {
  outage: 0,
  degraded: 1,
  paused: 2,
  unknown: 3,
  operational: 4,
  disabled: 5,
};

function deriveBannerStatus(overview: AdminOverviewResponse): {
  status: OperationalStatus;
  title: string;
  description: string;
  borderClass: string;
} {
  if (overview.globalPaused) {
    return {
      status: "paused",
      title: "Monitoramento Global Pausado",
      description:
        "Todas as checagens agendadas estão suspensas manualmente. Retome para voltar a coletar telemetria e disparar alertas.",
      borderClass: "border-sky-500/35 bg-sky-500/8",
    };
  }
  if (overview.counts.outage > 0) {
    return {
      status: "outage",
      title: `${overview.counts.outage} ${
        overview.counts.outage === 1 ? "serviço indisponível" : "serviços indisponíveis"
      }`,
      description: `${overview.summary.openIncidents} incidente(s) ativo(s) exigindo atenção operacional.`,
      borderClass: "border-rose-500/35 bg-rose-500/8",
    };
  }
  if (overview.counts.degraded > 0) {
    return {
      status: "degraded",
      title: `${overview.counts.degraded} ${
        overview.counts.degraded === 1 ? "serviço degradado" : "serviços degradados"
      }`,
      description:
        "Existem alertas de certificado SSL, erros de checagem ou falhas intermitentes em observação.",
      borderClass: "border-amber-500/35 bg-amber-500/8",
    };
  }
  if (overview.counts.total === 0) {
    return {
      status: "unknown",
      title: "Console pronto para monitoramento",
      description:
        "Nenhum serviço cadastrado ainda. Adicione seu primeiro alvo para iniciar a observabilidade.",
      borderClass: "border-slate-400/20 bg-[#0f1623]",
    };
  }
  return {
    status: "operational",
    title: "Todos os sistemas operacionais",
    description: `${overview.counts.operational} de ${overview.counts.enabled} serviços ativos operando normalmente.`,
    borderClass: "border-emerald-500/30 bg-emerald-500/6",
  };
}

export function DashboardPage() {
  const queryClient = useQueryClient();
  const [selectedTargetId, setSelectedTargetId] = React.useState<string>("");
  const [windowRange, setWindowRange] = React.useState<WindowRange>("24h");
  const [pauseConfirmOpen, setPauseConfirmOpen] = React.useState(false);
  const [checkingId, setCheckingId] = React.useState<string | null>(null);

  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: ({ signal }) => adminApi.overview.get(signal),
    refetchInterval: 30_000,
  });

  const integrationsQuery = useQuery({
    queryKey: ["integrations"],
    queryFn: ({ signal }) => adminApi.integrations.list(signal),
    refetchInterval: 60_000,
  });

  const sortedTargets = React.useMemo(() => {
    const targets = overviewQuery.data?.targets ?? [];
    return [...targets].sort((a, b) => {
      const diff = SEVERITY_ORDER[a.healthState] - SEVERITY_ORDER[b.healthState];
      if (diff !== 0) {
        return diff;
      }
      return a.name.localeCompare(b.name);
    });
  }, [overviewQuery.data?.targets]);

  React.useEffect(() => {
    if (sortedTargets.length === 0) {
      return;
    }
    const stillExists = sortedTargets.some((t) => t.id === selectedTargetId);
    if (!selectedTargetId || !stillExists) {
      const preferred =
        sortedTargets.find((t) => t.enabled && (t.type === "http" || t.type === "host")) ??
        sortedTargets[0];
      if (preferred) {
        setSelectedTargetId(preferred.id);
      }
    }
  }, [sortedTargets, selectedTargetId]);

  const selectedTarget = sortedTargets.find((t) => t.id === selectedTargetId);

  const metricsQuery = useQuery({
    queryKey: ["metrics", selectedTargetId, windowRange],
    queryFn: ({ signal }) =>
      adminApi.services.metrics(
        selectedTargetId,
        { hours: WINDOW_HOURS[windowRange], points: 120 },
        signal
      ),
    enabled: Boolean(selectedTargetId),
    refetchInterval: 30_000,
  });

  const globalPauseMutation = useMutation({
    mutationFn: (pause: boolean) =>
      pause ? adminApi.monitoring.pauseAll() : adminApi.monitoring.resumeAll(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["services"] });
      void queryClient.invalidateQueries({ queryKey: ["health"] });
      toast.success(
        res.globalPaused
          ? "Monitoramento global pausado."
          : "Monitoramento global retomado."
      );
      setPauseConfirmOpen(false);
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao alterar o estado global do monitoramento."
      );
    },
  });

  const quickCheckMutation = useMutation({
    mutationFn: (targetId: string) => adminApi.services.checkNow(targetId),
    onMutate: (targetId) => {
      setCheckingId(targetId);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["services"] });
      void queryClient.invalidateQueries({ queryKey: ["metrics", res.targetId] });
      if (res.success) {
        toast.success(`Checagem concluída (${formatLatency(res.durationMs)})`);
      } else {
        toast.error(res.error ?? "Checagem retornou falha.");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao executar checagem manual."
      );
    },
    onSettled: () => {
      setCheckingId(null);
    },
  });

  if (overviewQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-24 w-full" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <Skeleton className="h-80 lg:col-span-8" />
          <Skeleton className="h-80 lg:col-span-4" />
        </div>
      </div>
    );
  }

  if (overviewQuery.isError || !overviewQuery.data) {
    return (
      <TelemetryPanel title="Dashboard Operacional">
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
          title="Não foi possível carregar o panorama de telemetria"
          description={
            overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "Verifique a conectividade com /api/admin/overview."
          }
          action={
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void overviewQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Recarregar
            </Button>
          }
        />
      </TelemetryPanel>
    );
  }

  const overview = overviewQuery.data;
  const banner = deriveBannerStatus(overview);
  const warningsCount = overview.counts.degraded + overview.summary.openIncidents;

  if (overview.counts.total === 0) {
    return (
      <div className="space-y-5">
        <TelemetryPanel>
          <EmptyState
            icon={<Activity className="h-5 w-5 text-emerald-400" />}
            title="Bem-vindo ao Console do Monitora"
            description="Cadastre seu primeiro serviço HTTP, certificado SSL, monitor de logs ou métricas de host para iniciar a observabilidade em tempo real."
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button asChild size="sm">
                  <Link to="/services?new=1">
                    <Plus className="h-3.5 w-3.5" />
                    Cadastrar Primeiro Serviço
                  </Link>
                </Button>
                <Button asChild size="sm" variant="secondary">
                  <Link to="/integrations">Configurar Alertas</Link>
                </Button>
              </div>
            }
          />
        </TelemetryPanel>
      </div>
    );
  }

  const storedIntegrations = (integrationsQuery.data?.integrations ?? []).filter(
    (item) => item.enabled
  );
  const discordBot = integrationsQuery.data?.discordBot;

  return (
    <div className="space-y-5">
      <div
        className={`flex flex-wrap items-center justify-between gap-4 rounded-lg border px-4 py-3 ${banner.borderClass}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <StatusPulse status={banner.status} showLabel={false} size="md" />
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight text-[#e6edf7]">
              {banner.title}
            </div>
            <p className="text-xs text-[#9fb0c8]">{banner.description}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline font-mono-tabular text-[11px] text-[#6c7f99]">
            Atualizado {formatRelativeTime(overview.generatedAt)}
          </span>
          <Button
            type="button"
            size="xs"
            variant={overview.globalPaused ? "default" : "warning"}
            onClick={() => setPauseConfirmOpen(true)}
          >
            {overview.globalPaused ? (
              <>
                <Play className="h-3 w-3" />
                Retomar Tudo
              </>
            ) : (
              <>
                <Pause className="h-3 w-3" />
                Pausar Tudo
              </>
            )}
          </Button>
        </div>
      </div>

      <TelemetryStrip
        items={[
          {
            id: "total",
            label: "Total de Serviços",
            value: overview.counts.total,
            detail: `${overview.counts.enabled} ativos · ${overview.counts.paused} pausados`,
            icon: <Server className="h-3.5 w-3.5" />,
          },
          {
            id: "online",
            label: "Online",
            value: overview.counts.operational,
            detail: `${overview.counts.disabled} desativados`,
            tone: "operational",
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
          },
          {
            id: "offline",
            label: "Offline",
            value: overview.counts.outage,
            detail:
              overview.counts.outage > 0
                ? "Indisponibilidade ativa"
                : "Sem quedas ativas",
            tone: overview.counts.outage > 0 ? "outage" : "muted",
            icon: <AlertOctagon className="h-3.5 w-3.5" />,
          },
          {
            id: "alerts",
            label: "Alertas / Erros",
            value: warningsCount,
            detail: `${overview.counts.degraded} degradados · ${overview.summary.pendingDeliveries} fila`,
            tone: warningsCount > 0 ? "degraded" : "muted",
            icon: <ShieldAlert className="h-3.5 w-3.5" />,
          },
          {
            id: "uptime24h",
            label: "Disponibilidade 24h",
            value: formatUptimePercent(overview.summary.uptime24h),
            detail: `Média: ${formatLatency(overview.summary.averageLatencyMs)}`,
            tone: "info",
            icon: <Activity className="h-3.5 w-3.5" />,
          },
        ]}
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <TelemetryPanel
          className="lg:col-span-8"
          title={
            selectedTarget?.type === "host"
              ? "Métricas de Host (CPU / RAM / Disco)"
              : "Telemetria de Latência"
          }
          subtitle={
            selectedTarget
              ? `${selectedTarget.name} · ${selectedTarget.targetSummary}`
              : "Selecione um serviço"
          }
          icon={<Activity className="h-4 w-4" />}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={selectedTargetId}
                onValueChange={setSelectedTargetId}
              >
                <SelectTrigger className="h-7 w-44 text-[11px]">
                  <SelectValue placeholder="Serviço" />
                </SelectTrigger>
                <SelectContent>
                  {sortedTargets.map((target) => (
                    <SelectItem key={target.id} value={target.id}>
                      {target.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <div className="inline-flex rounded-md border border-slate-400/16 bg-[#090d16] p-0.5">
                {(["24h", "7d", "30d"] as const).map((range) => (
                  <button
                    key={range}
                    type="button"
                    onClick={() => setWindowRange(range)}
                    className={`rounded px-2 py-0.5 font-mono-tabular text-[11px] transition-colors cursor-pointer ${
                      windowRange === range
                        ? "bg-[#151f30] text-[#e6edf7] font-medium"
                        : "text-[#6c7f99] hover:text-[#cbd7e8]"
                    }`}
                  >
                    {range}
                  </button>
                ))}
              </div>
            </div>
          }
        >
          {metricsQuery.isLoading ? (
            <Skeleton className="h-60 w-full" />
          ) : metricsQuery.isError ? (
            <EmptyState
              compact
              icon={<AlertTriangle className="h-4 w-4 text-amber-400" />}
              title="Erro ao carregar métricas do serviço"
              description="Tente selecionar outro serviço ou recarregar os dados."
            />
          ) : selectedTarget?.type === "host" &&
            (metricsQuery.data?.hostPoints.length ?? 0) > 0 ? (
            <HostMetricsChart
              points={metricsQuery.data?.hostPoints ?? []}
              windowHours={WINDOW_HOURS[windowRange]}
              height={240}
            />
          ) : (metricsQuery.data?.latencyPoints.length ?? 0) > 0 ? (
            <LatencyAreaChart
              points={metricsQuery.data?.latencyPoints ?? []}
              windowHours={WINDOW_HOURS[windowRange]}
              height={240}
            />
          ) : (
            <AvailabilityBarChart series={overview.dailySeries} height={240} />
          )}
        </TelemetryPanel>

        <TelemetryPanel
          className="lg:col-span-4"
          title="Incidentes Ativos"
          subtitle={
            overview.activeIncidents.length > 0
              ? `${overview.activeIncidents.length} em andamento`
              : "Operação estável"
          }
          icon={<AlertOctagon className="h-4 w-4" />}
          noPadding
          actions={
            <Button asChild size="xs" variant="ghost">
              <Link to="/incidents">
                Ver todos
                <ArrowRight className="h-3 w-3" />
              </Link>
            </Button>
          }
        >
          {overview.activeIncidents.length === 0 ? (
            <EmptyState
              compact
              icon={<CheckCircle2 className="h-5 w-5 text-emerald-400" />}
              title="Nenhum incidente ativo"
              description="Todos os alvos monitorados estão dentro dos parâmetros esperados."
            />
          ) : (
            <div className="divide-y divide-slate-400/10 max-h-[300px] overflow-y-auto">
              {overview.activeIncidents.map((incident) => {
                const elapsedMs =
                  Date.now() - new Date(incident.startedAt).getTime();
                return (
                  <Link
                    key={incident.id}
                    to={`/services/${encodeURIComponent(incident.targetId)}`}
                    className="block px-4 py-3 transition-colors hover:bg-[#151f30]/60 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <StatusPulse status="outage" showLabel={false} />
                        <span className="truncate text-xs font-semibold text-[#e6edf7]">
                          {incident.targetName}
                        </span>
                      </div>
                      <Badge variant="outage" className="font-mono-tabular text-[10px]">
                        {formatDuration(Math.max(0, elapsedMs))}
                      </Badge>
                    </div>
                    {incident.error && (
                      <p className="line-clamp-2 font-mono-tabular text-[11px] text-rose-200/85">
                        {incident.error}
                      </p>
                    )}
                    <div className="font-mono-tabular text-[10px] text-[#6c7f99]">
                      Iniciado {formatRelativeTime(incident.startedAt)}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </TelemetryPanel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <TelemetryPanel
          className="lg:col-span-8"
          title="Matriz de Saúde dos Serviços"
          subtitle="Ordenado por severidade operacional"
          icon={<Server className="h-4 w-4" />}
          noPadding
          actions={
            <Button asChild size="xs" variant="secondary">
              <Link to="/services">Gerenciar ({overview.counts.total})</Link>
            </Button>
          }
        >
          <div className="divide-y divide-slate-400/10">
            {sortedTargets.map((target) => {
              const isChecking = checkingId === target.id;
              return (
                <div
                  key={target.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs transition-colors hover:bg-[#151f30]/45"
                >
                  <Link
                    to={`/services/${encodeURIComponent(target.id)}`}
                    className="flex min-w-0 flex-1 items-center gap-3"
                  >
                    <StatusPulse status={target.healthState} showLabel={false} />
                    <TargetTypeBadge type={target.type} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-[#e6edf7]">
                          {target.name}
                        </span>
                        {target.healthState !== "operational" && (
                          <span className="text-[10px] text-[#8da2bf]">
                            · {formatStatusLabel(target.healthState)}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono-tabular text-[11px] text-[#6c7f99]">
                        {target.lastError ?? target.checkError ?? target.targetSummary}
                      </div>
                    </div>
                  </Link>

                  <div className="flex items-center gap-4 shrink-0">
                    <div className="hidden sm:flex flex-col items-end font-mono-tabular text-[11px]">
                      <span className="text-[#cbd7e8]">
                        {formatUptimePercent(target.uptime24h)}
                      </span>
                      <span className="text-[10px] text-[#6c7f99]">
                        {formatLatency(target.lastLatencyMs)}
                      </span>
                    </div>
                    <span className="hidden md:inline-flex items-center gap-1 font-mono-tabular text-[11px] text-[#6c7f99] w-24 justify-end">
                      <Clock className="h-3 w-3" />
                      {formatRelativeTime(target.lastCheckedAt)}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isChecking || !target.enabled}
                      onClick={() => quickCheckMutation.mutate(target.id)}
                    >
                      {isChecking ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3 w-3" />
                      )}
                      <span className="hidden sm:inline">Verificar</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </TelemetryPanel>

        <div className="lg:col-span-4 space-y-4">
          <TelemetryPanel
            title="Canais de Alerta"
            subtitle="Integrações ativas e Bot Discord"
            icon={<Bell className="h-4 w-4" />}
            actions={
              <Button asChild size="xs" variant="ghost">
                <Link to="/integrations">Configurar</Link>
              </Button>
            }
          >
            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#090d16] px-3 py-2">
                <span className="text-[#9fb0c8]">Bot Discord</span>
                {discordBot ? (
                  <Badge
                    variant={
                      discordBot.connected
                        ? "operational"
                        : discordBot.enabled
                          ? "degraded"
                          : "muted"
                    }
                  >
                    {discordBot.connected
                      ? discordBot.botTag ?? "Conectado"
                      : discordBot.enabled
                        ? "Desconectado"
                        : "Desativado"}
                  </Badge>
                ) : (
                  <span className="text-[#6c7f99]">—</span>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {storedIntegrations.length === 0 ? (
                  <span className="text-[11px] text-[#6c7f99]">
                    Nenhum canal ativo detectado.
                  </span>
                ) : (
                  storedIntegrations.slice(0, 6).map((item) => (
                    <ChannelBadge
                      key={item.id}
                      channel={item.type}
                      label={item.name}
                    />
                  ))
                )}
              </div>
            </div>
          </TelemetryPanel>

          <TelemetryPanel
            title="Notificações Recentes"
            subtitle="Últimas entregas registradas"
            noPadding
            actions={
              <Button asChild size="xs" variant="ghost">
                <Link to="/integrations">Histórico</Link>
              </Button>
            }
          >
            {overview.recentNotifications.length === 0 ? (
              <EmptyState
                compact
                title="Sem entregas recentes"
                description="Alertas disparados aparecerão aqui em tempo real."
              />
            ) : (
              <div className="divide-y divide-slate-400/10 max-h-[260px] overflow-y-auto">
                {overview.recentNotifications.slice(0, 6).map((item) => (
                  <div key={item.id} className="px-4 py-2.5 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-[#e6edf7]">
                        {item.targetName ?? item.channelName}
                      </span>
                      <Badge
                        variant={
                          item.status === "sent" || item.status === "test_ok"
                            ? "operational"
                            : item.status === "retrying"
                              ? "degraded"
                              : "outage"
                        }
                        className="text-[10px]"
                      >
                        {item.eventType}
                      </Badge>
                    </div>
                    <p className="line-clamp-1 text-[11px] text-[#7c92b0]">
                      {item.error ?? item.message}
                    </p>
                    <div className="flex items-center justify-between font-mono-tabular text-[10px] text-[#5e718b]">
                      <span>{item.channelName}</span>
                      <span>{formatRelativeTime(item.createdAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TelemetryPanel>
        </div>
      </div>

      <AlertDialog open={pauseConfirmOpen} onOpenChange={setPauseConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {overview.globalPaused
                ? "Retomar monitoramento global?"
                : "Pausar todo o monitoramento?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {overview.globalPaused
                ? "O agendador voltará a executar checagens automáticas e enviar notificações para todos os serviços ativos."
                : "Todas as checagens automáticas serão suspensas temporariamente até que você retome manualmente."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => globalPauseMutation.mutate(!overview.globalPaused)}
              className={
                overview.globalPaused
                  ? "bg-emerald-500 text-[#04120c] hover:bg-emerald-400"
                  : undefined
              }
            >
              {overview.globalPaused ? "Retomar Tudo" : "Pausar Tudo"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
