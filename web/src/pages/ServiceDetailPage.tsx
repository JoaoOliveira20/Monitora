import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Cpu,
  FileText,
  Gauge,
  Loader2,
  Pause,
  Pencil,
  Play,
  Power,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { HostMetricsChart } from "@/components/charts/HostMetricsChart";
import { LatencyAreaChart } from "@/components/charts/LatencyAreaChart";
import { ServiceFormSheet } from "@/components/services/ServiceFormSheet";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { KeyValueList } from "@/components/telemetry/KeyValueList";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { TargetTypeBadge } from "@/components/telemetry/TargetTypeBadge";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { TelemetryStrip } from "@/components/telemetry/TelemetryStrip";
import { UptimeBarStrip } from "@/components/telemetry/UptimeBarStrip";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatDateTime,
  formatDuration,
  formatLatency,
  formatPercent,
  formatRelativeTime,
  formatSslConditionLabel,
  formatUptimePercent,
} from "@/lib/formatters";
import { adminApi, ApiClientError } from "@/services/api";
import type { BucketStatus, DailyUptimeBar, SslCondition } from "@/types/api";

type WindowRange = "24h" | "7d" | "30d";

const WINDOW_HOURS: Record<WindowRange, number> = {
  "24h": 24,
  "7d": 168,
  "30d": 720,
};

function toDailyUptimeBar(bucket: {
  date: string;
  totalChecks: number;
  uptimePercent: number | null;
}): DailyUptimeBar {
  let status: BucketStatus = "nodata";
  if (bucket.totalChecks > 0 && bucket.uptimePercent !== null) {
    if (bucket.uptimePercent < 95) {
      status = "outage";
    } else if (bucket.uptimePercent < 100) {
      status = "degraded";
    } else {
      status = "operational";
    }
  }
  return {
    date: bucket.date,
    status,
    uptimePercent: bucket.uptimePercent,
    totalChecks: bucket.totalChecks,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function ServiceDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [windowRange, setWindowRange] = React.useState<WindowRange>("24h");
  const [onlyFailures, setOnlyFailures] = React.useState(false);
  const [editOpen, setEditOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [purgeHistory, setPurgeHistory] = React.useState(false);

  const detailQuery = useQuery({
    queryKey: ["service", id],
    queryFn: ({ signal }) => adminApi.services.get(id, signal),
    enabled: Boolean(id),
    refetchInterval: 20_000,
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => adminApi.settings.get(signal),
  });

  const metricsQuery = useQuery({
    queryKey: ["service", id, "metrics", windowRange],
    queryFn: ({ signal }) =>
      adminApi.services.metrics(
        id,
        { hours: WINDOW_HOURS[windowRange], points: 120 },
        signal
      ),
    enabled: Boolean(id),
    refetchInterval: 30_000,
  });

  const historyQuery = useQuery({
    queryKey: ["service", id, "history", windowRange, onlyFailures],
    queryFn: ({ signal }) =>
      adminApi.services.history(
        id,
        {
          hours: WINDOW_HOURS[windowRange],
          limit: 100,
          offset: 0,
          onlyFailures,
        },
        signal
      ),
    enabled: Boolean(id),
    refetchInterval: 30_000,
  });

  const incidentsQuery = useQuery({
    queryKey: ["incidents", { targetId: id }],
    queryFn: ({ signal }) =>
      adminApi.incidents.list({ targetId: id, limit: 30, offset: 0 }, signal),
    enabled: Boolean(id),
    refetchInterval: 30_000,
  });

  const invalidateService = () => {
    void queryClient.invalidateQueries({ queryKey: ["service", id] });
    void queryClient.invalidateQueries({ queryKey: ["services"] });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
  };

  const checkMutation = useMutation({
    mutationFn: () => adminApi.services.checkNow(id),
    onSuccess: (res) => {
      invalidateService();
      if (res.success) {
        toast.success(`Checagem OK em ${formatLatency(res.durationMs)}.`);
      } else {
        toast.error(res.error ?? "Checagem retornou falha.");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Erro ao verificar serviço."
      );
    },
  });

  const pauseMutation = useMutation({
    mutationFn: (pause: boolean) =>
      pause ? adminApi.services.pause(id) : adminApi.services.resume(id),
    onSuccess: (res) => {
      invalidateService();
      toast.success(res.paused ? "Monitoramento pausado." : "Monitoramento retomado.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Erro ao alterar pausa."
      );
    },
  });

  const enableMutation = useMutation({
    mutationFn: (enable: boolean) =>
      enable ? adminApi.services.enable(id) : adminApi.services.disable(id),
    onSuccess: (res) => {
      invalidateService();
      toast.success(res.enabled ? "Serviço ativado." : "Serviço desativado.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Erro ao alterar estado."
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => adminApi.services.remove(id, purgeHistory),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["services"] });
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      toast.success("Serviço excluído.");
      navigate("/services", { replace: true });
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao excluir serviço."
      );
    },
  });

  if (detailQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <TelemetryPanel title="Serviço não encontrado">
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
          title={`Não foi possível carregar o serviço "${id}"`}
          description={
            detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "Verifique se o serviço ainda existe."
          }
          action={
            <Button asChild size="xs" variant="secondary">
              <Link to="/services">Voltar para Serviços</Link>
            </Button>
          }
        />
      </TelemetryPanel>
    );
  }

  const target = detailQuery.data;
  const meta = asRecord(target.lastMetadata);
  const dailyBars = (metricsQuery.data?.dailyBuckets ?? []).map(toDailyUptimeBar);

  const fourthKpi =
    target.type === "ssl"
      ? {
          id: "ssl-days",
          label: "Expiração SSL",
          value:
            target.sslDaysRemaining !== null && target.sslDaysRemaining !== undefined
              ? `${target.sslDaysRemaining}d`
              : "—",
          detail: formatSslConditionLabel(
            (target.sslCondition ?? undefined) as SslCondition | undefined
          ),
          tone:
            target.sslCondition === "expired" || target.sslCondition === "invalid"
              ? ("outage" as const)
              : target.sslCondition === "expiring_soon"
                ? ("degraded" as const)
                : ("operational" as const),
          icon: <ShieldCheck className="h-3.5 w-3.5" />,
        }
      : target.type === "host"
        ? {
            id: "host-cpu",
            label: "CPU / RAM / Disco",
            value: formatPercent(target.hostCpuPercent, 0),
            detail: `RAM ${formatPercent(target.hostMemoryPercent, 0)} · Disco ${formatPercent(target.hostDiskPercent, 0)}`,
            tone: "info" as const,
            icon: <Cpu className="h-3.5 w-3.5" />,
          }
        : {
            id: "latency",
            label: "Latência Atual",
            value: formatLatency(target.lastLatencyMs),
            detail: `P95: ${formatLatency(historyQuery.data?.stats.p95LatencyMs)}`,
            tone: "info" as const,
            icon: <Gauge className="h-3.5 w-3.5" />,
          };

  const configItems = [
    { label: "ID Técnico", value: target.id, mono: true },
    { label: "Endpoint / Alvo", value: target.targetSummary, mono: true },
    { label: "Intervalo", value: `${target.intervalSeconds}s`, mono: true },
    { label: "Timeout", value: `${target.timeoutMs} ms`, mono: true },
    {
      label: "Limiares (Falha / Recup.)",
      value: `${target.failureThreshold} / ${target.recoveryThreshold}`,
      mono: true,
    },
    { label: "Cooldown de Alertas", value: `${target.cooldownSeconds}s`, mono: true },
    {
      label: "Visibilidade Pública",
      value: target.public ? "Sim (/status)" : "Privado",
    },
    {
      label: "Última Checagem",
      value: formatDateTime(target.lastCheckedAt),
      mono: true,
    },
  ];

  if (target.type === "http" && target.method) {
    configItems.splice(2, 0, { label: "Método HTTP", value: target.method, mono: true });
  }
  if (target.type === "ssl" && target.warnDaysBeforeExpiry !== undefined) {
    configItems.splice(2, 0, {
      label: "Aviso de Expiração",
      value: `${target.warnDaysBeforeExpiry} dias`,
      mono: true,
    });
  }
  if (target.type === "log" && target.patterns) {
    configItems.splice(2, 0, {
      label: "Padrões Monitorados",
      value: target.patterns.join(", "),
      mono: true,
    });
  }
  if (target.type === "host") {
    configItems.splice(2, 0, {
      label: "Ponto de Montagem",
      value: target.diskMountpoint ?? "/",
      mono: true,
    });
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <Link
            to="/services"
            className="inline-flex items-center gap-1.5 text-[11px] text-[#7c92b0] hover:text-emerald-300"
          >
            <ArrowLeft className="h-3 w-3" />
            Voltar para Serviços
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold tracking-tight text-[#e6edf7]">
              {target.name}
            </h2>
            <TargetTypeBadge type={target.type} />
            <StatusPulse status={target.healthState} />
          </div>
          <div className="truncate font-mono-tabular text-xs text-[#6c7f99]">
            {target.targetSummary}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={checkMutation.isPending || !target.enabled}
            onClick={() => checkMutation.mutate()}
          >
            {checkMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Verificar agora
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={pauseMutation.isPending || !target.enabled}
            onClick={() => pauseMutation.mutate(!target.paused)}
          >
            {target.paused ? (
              <>
                <Play className="h-3 w-3" />
                Retomar
              </>
            ) : (
              <>
                <Pause className="h-3 w-3" />
                Pausar
              </>
            )}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={enableMutation.isPending}
            onClick={() => enableMutation.mutate(!target.enabled)}
          >
            <Power className="h-3 w-3" />
            {target.enabled ? "Desativar" : "Ativar"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setEditOpen(true)}
          >
            <Pencil className="h-3 w-3" />
            Editar
          </Button>
          <Button
            type="button"
            size="xs"
            variant="destructive"
            onClick={() => {
              setPurgeHistory(false);
              setDeleteOpen(true);
            }}
          >
            <Trash2 className="h-3 w-3" />
            Excluir
          </Button>
        </div>
      </div>

      {(target.lastError || target.checkError) && (
        <div
          role="alert"
          className={`rounded-lg border p-3.5 text-xs flex items-start gap-2.5 ${
            target.healthState === "outage"
              ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
              : "border-amber-500/35 bg-amber-500/10 text-amber-200"
          }`}
        >
          <AlertOctagon className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <div className="font-semibold">
              {target.checkError ? "Erro de execução da checagem" : "Última falha registrada"}
            </div>
            <div className="font-mono-tabular break-all text-[11px]">
              {target.checkError ?? target.lastError}
            </div>
          </div>
        </div>
      )}

      {target.type === "ssl" && meta && (
        <div className="rounded-lg border border-violet-500/25 bg-violet-500/6 px-4 py-3 text-xs grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <span className="text-[#7c92b0] block text-[11px]">Emissor / Subject</span>
            <span className="font-mono-tabular text-[#e6edf7] truncate block">
              {typeof meta.subject === "string"
                ? meta.subject
                : typeof meta.issuer === "string"
                  ? meta.issuer
                  : "—"}
            </span>
          </div>
          <div>
            <span className="text-[#7c92b0] block text-[11px]">Válido até</span>
            <span className="font-mono-tabular text-[#e6edf7]">
              {typeof meta.validTo === "string" ? formatDateTime(meta.validTo) : "—"}
            </span>
          </div>
          <div>
            <span className="text-[#7c92b0] block text-[11px]">Condição TLS</span>
            <span className="font-medium text-violet-300">
              {formatSslConditionLabel(
                (target.sslCondition ?? undefined) as SslCondition | undefined
              )}
            </span>
          </div>
        </div>
      )}

      {target.type === "log" && meta && typeof meta.matchedLine === "string" && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-4 py-3 text-xs space-y-1">
          <div className="flex items-center gap-1.5 font-semibold text-amber-200">
            <FileText className="h-3.5 w-3.5" />
            Última ocorrência detectada no log
          </div>
          <pre className="overflow-x-auto font-mono-tabular text-[11px] text-amber-100/90">
            {meta.matchedLine}
          </pre>
        </div>
      )}

      <TelemetryStrip
        items={[
          {
            id: "u24",
            label: "Uptime 24h",
            value: formatUptimePercent(target.uptime24h),
            detail: `${historyQuery.data?.stats.totalChecks ?? 0} checagens na janela`,
            tone:
              (target.uptime24h ?? 100) >= 99
                ? "operational"
                : (target.uptime24h ?? 100) >= 95
                  ? "degraded"
                  : "outage",
            icon: <Activity className="h-3.5 w-3.5" />,
          },
          {
            id: "u7",
            label: "Uptime 7d",
            value: formatUptimePercent(target.uptime7d),
            detail: `Falhas consecutivas: ${target.consecutiveFailures}`,
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
          },
          {
            id: "u30",
            label: "Uptime 30d",
            value: formatUptimePercent(target.uptime30d),
            detail: `Último sucesso ${formatRelativeTime(target.lastSuccessAt)}`,
            icon: <Activity className="h-3.5 w-3.5" />,
          },
          fourthKpi,
        ]}
      />

      <TelemetryPanel
        title="Disponibilidade Diária (30 dias)"
        subtitle="Passe o mouse sobre cada barra para ver a taxa diária"
      >
        <UptimeBarStrip bars={dailyBars} />
      </TelemetryPanel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8 space-y-4">
          <TelemetryPanel
            title="Série de Latência"
            subtitle={`Janela selecionada: ${windowRange}`}
            actions={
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
            }
          >
            {metricsQuery.isLoading ? (
              <Skeleton className="h-60 w-full" />
            ) : (
              <LatencyAreaChart
                points={metricsQuery.data?.latencyPoints ?? []}
                windowHours={WINDOW_HOURS[windowRange]}
              />
            )}
          </TelemetryPanel>

          {target.type === "host" && (
            <TelemetryPanel
              title="Recursos de Host (CPU / RAM / Disco)"
              subtitle={`Mountpoint ${target.diskMountpoint ?? "/"}`}
              icon={<Cpu className="h-4 w-4" />}
            >
              <HostMetricsChart
                points={metricsQuery.data?.hostPoints ?? []}
                cpuThresholdPercent={target.cpuThresholdPercent}
                memoryThresholdPercent={target.memoryThresholdPercent}
                diskThresholdPercent={target.diskThresholdPercent}
                windowHours={WINDOW_HOURS[windowRange]}
              />
            </TelemetryPanel>
          )}
        </div>

        <TelemetryPanel
          className="lg:col-span-4"
          title="Resumo de Configuração"
          subtitle="Parâmetros ativos no agendador"
        >
          <KeyValueList items={configItems} />
        </TelemetryPanel>
      </div>

      <Tabs defaultValue="checks">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger value="checks">
              Últimas Checagens ({historyQuery.data?.total ?? 0})
            </TabsTrigger>
            <TabsTrigger value="incidents">
              Incidentes Relacionados ({incidentsQuery.data?.total ?? 0})
            </TabsTrigger>
          </TabsList>

          <label className="inline-flex items-center gap-2 text-xs text-[#9fb0c8] cursor-pointer">
            <Switch
              checked={onlyFailures}
              onCheckedChange={setOnlyFailures}
              aria-label="Filtrar apenas falhas"
            />
            Apenas falhas
          </label>
        </div>

        <TabsContent value="checks">
          <TelemetryPanel noPadding>
            {historyQuery.isLoading ? (
              <div className="p-4 space-y-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : (historyQuery.data?.checks.length ?? 0) === 0 ? (
              <EmptyState
                compact
                title={
                  onlyFailures
                    ? "Nenhuma falha registrada nesta janela"
                    : "Nenhuma checagem registrada nesta janela"
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                      <th className="px-4 py-2">Data / Hora</th>
                      <th className="px-3 py-2">Resultado</th>
                      <th className="px-3 py-2 text-right">Duração</th>
                      <th className="px-4 py-2">Detalhes / Erro</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-400/10">
                    {(historyQuery.data?.checks ?? []).map((check) => (
                      <tr key={check.id} className="hover:bg-[#151f30]/40">
                        <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#9fb0c8] whitespace-nowrap">
                          {formatDateTime(check.checkedAt)}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <Badge
                            variant={
                              check.success
                                ? "operational"
                                : check.isCheckError
                                  ? "degraded"
                                  : "outage"
                            }
                          >
                            {check.success
                              ? "OK"
                              : check.isCheckError
                                ? "Erro de Checagem"
                                : "Falha"}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-right font-mono-tabular text-[#cbd7e8] whitespace-nowrap">
                          {formatLatency(check.durationMs)}
                        </td>
                        <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#9fb0c8] max-w-md truncate">
                          {check.error ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TelemetryPanel>
        </TabsContent>

        <TabsContent value="incidents">
          <TelemetryPanel noPadding>
            {incidentsQuery.isLoading ? (
              <div className="p-4">
                <Skeleton className="h-16 w-full" />
              </div>
            ) : (incidentsQuery.data?.incidents.length ?? 0) === 0 ? (
              <EmptyState
                compact
                icon={<CheckCircle2 className="h-4 w-4 text-emerald-400" />}
                title="Nenhum incidente registrado para este serviço"
              />
            ) : (
              <div className="divide-y divide-slate-400/10">
                {(incidentsQuery.data?.incidents ?? []).map((incident) => (
                  <div
                    key={incident.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge
                          variant={incident.status === "open" ? "outage" : "operational"}
                        >
                          {incident.status === "open" ? "Em andamento" : "Resolvido"}
                        </Badge>
                        <span className="font-mono-tabular text-[11px] text-[#9fb0c8]">
                          Início: {formatDateTime(incident.startedAt)}
                        </span>
                      </div>
                      {incident.error && (
                        <p className="font-mono-tabular text-[11px] text-[#7c92b0] truncate">
                          {incident.error}
                        </p>
                      )}
                    </div>
                    <div className="font-mono-tabular text-[11px] text-[#cbd7e8]">
                      Duração:{" "}
                      {incident.downtimeMs !== null
                        ? formatDuration(incident.downtimeMs)
                        : formatDuration(
                            Math.max(
                              0,
                              Date.now() - new Date(incident.startedAt).getTime()
                            )
                          )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TelemetryPanel>
        </TabsContent>
      </Tabs>

      <ServiceFormSheet
        open={editOpen}
        onOpenChange={setEditOpen}
        editingTarget={target}
        defaults={settingsQuery.data?.defaults}
      />

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir serviço "{target.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Esta ação remove o serviço da configuração ativa e encerra seu loop de monitoramento.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <label className="flex items-start gap-2.5 rounded-md border border-slate-400/14 bg-[#090d16] p-3 text-xs text-[#cbd7e8] cursor-pointer">
            <input
              type="checkbox"
              checked={purgeHistory}
              onChange={(e) => setPurgeHistory(e.target.checked)}
              className="mt-0.5 accent-rose-500"
            />
            <span>
              <span className="font-medium text-[#e6edf7]">
                Limpar histórico de checagens e incidentes no SQLite
              </span>
            </span>
          </label>

          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate()}
            >
              {deleteMutation.isPending ? "Excluindo..." : "Confirmar Exclusão"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
