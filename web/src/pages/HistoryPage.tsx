import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cpu,
  Gauge,
  RefreshCw,
} from "lucide-react";
import { Link } from "react-router-dom";
import { AvailabilityBarChart } from "@/components/charts/AvailabilityBarChart";
import { HostMetricsChart } from "@/components/charts/HostMetricsChart";
import { LatencyAreaChart } from "@/components/charts/LatencyAreaChart";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { TargetTypeBadge } from "@/components/telemetry/TargetTypeBadge";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { TelemetryStrip } from "@/components/telemetry/TelemetryStrip";
import { UptimeBarStrip } from "@/components/telemetry/UptimeBarStrip";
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
import { Switch } from "@/components/ui/switch";
import {
  formatDateTime,
  formatDuration,
  formatLatency,
  formatUptimePercent,
} from "@/lib/formatters";
import { adminApi } from "@/services/api";
import type { BucketStatus, DailyUptimeBar } from "@/types/api";

type RangeOption = "24h" | "7d" | "30d";
type CheckStatusFilter = "all" | "ok" | "fail" | "check_error";

const RANGE_HOURS: Record<RangeOption, number> = {
  "24h": 24,
  "7d": 168,
  "30d": 720,
};

const CHECKS_PAGE_SIZE = 30;

function formatDeltaPercent(
  current: number | null,
  previous: number | null,
  hasPreviousData: boolean
): string | undefined {
  if (!hasPreviousData || current === null || previous === null) {
    return undefined;
  }
  const diff = current - previous;
  const sign = diff > 0 ? "+" : "";
  return `${sign}${diff.toFixed(2)} pp vs período anterior`;
}

function formatDeltaLatency(
  current: number | null,
  previous: number | null,
  hasPreviousData: boolean
): string | undefined {
  if (!hasPreviousData || current === null || previous === null) {
    return undefined;
  }
  const diff = Math.round(current - previous);
  const sign = diff > 0 ? "+" : "";
  return `${sign}${diff} ms vs período anterior`;
}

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

export function HistoryPage() {
  const [selectedService, setSelectedService] = React.useState<string>("__all__");
  const [range, setRange] = React.useState<RangeOption>("7d");
  const [checkStatusFilter, setCheckStatusFilter] =
    React.useState<CheckStatusFilter>("all");
  const [onlyFailures, setOnlyFailures] = React.useState(false);
  const [checksOffset, setChecksOffset] = React.useState(0);

  const isAggregated = selectedService === "__all__";
  const windowHours = RANGE_HOURS[range];

  React.useEffect(() => {
    setChecksOffset(0);
  }, [selectedService, range, checkStatusFilter, onlyFailures]);

  const servicesQuery = useQuery({
    queryKey: ["services"],
    queryFn: ({ signal }) => adminApi.services.list(undefined, signal),
  });

  const overviewMetricsQuery = useQuery({
    queryKey: ["metrics", "overview", range],
    queryFn: ({ signal }) =>
      adminApi.metrics.overview({ range, compare: true }, signal),
    enabled: isAggregated,
    refetchInterval: 30_000,
  });

  const aggChecksQuery = useQuery({
    queryKey: ["metrics", "checks", range, checkStatusFilter, checksOffset],
    queryFn: ({ signal }) =>
      adminApi.metrics.checks(
        {
          status: checkStatusFilter,
          from: new Date(Date.now() - windowHours * 3_600_000).toISOString(),
          limit: CHECKS_PAGE_SIZE,
          offset: checksOffset,
        },
        signal
      ),
    enabled: isAggregated,
  });

  const singleMetricsQuery = useQuery({
    queryKey: ["service", selectedService, "metrics", range],
    queryFn: ({ signal }) =>
      adminApi.services.metrics(
        selectedService,
        { hours: windowHours, points: 160 },
        signal
      ),
    enabled: !isAggregated,
    refetchInterval: 30_000,
  });

  const singleHistoryQuery = useQuery({
    queryKey: [
      "service",
      selectedService,
      "history",
      range,
      onlyFailures,
      checksOffset,
    ],
    queryFn: ({ signal }) =>
      adminApi.services.history(
        selectedService,
        {
          hours: windowHours,
          limit: CHECKS_PAGE_SIZE,
          offset: checksOffset,
          onlyFailures,
        },
        signal
      ),
    enabled: !isAggregated,
  });

  const singleIncidentsQuery = useQuery({
    queryKey: ["incidents", "history-view", selectedService, range],
    queryFn: ({ signal }) =>
      adminApi.incidents.list(
        {
          targetId: selectedService,
          from: new Date(Date.now() - windowHours * 3_600_000).toISOString(),
          limit: 30,
          offset: 0,
        },
        signal
      ),
    enabled: !isAggregated,
  });

  const singleDetailQuery = useQuery({
    queryKey: ["service", selectedService],
    queryFn: ({ signal }) => adminApi.services.get(selectedService, signal),
    enabled: !isAggregated,
  });

  function handleRefresh() {
    if (isAggregated) {
      void overviewMetricsQuery.refetch();
      void aggChecksQuery.refetch();
    } else {
      void singleMetricsQuery.refetch();
      void singleHistoryQuery.refetch();
      void singleIncidentsQuery.refetch();
    }
  }

  const allTargets = servicesQuery.data?.targets ?? [];
  const selectedTargetMeta = allTargets.find((t) => t.id === selectedService);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Histórico e Métricas
          </h2>
          <p className="text-xs text-[#7c92b0]">
            Tendências de disponibilidade, latência P95 e auditoria de checagens
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={selectedService} onValueChange={setSelectedService}>
            <SelectTrigger className="h-8 w-64 text-xs">
              <SelectValue placeholder="Escopo de análise" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">
                Visão Agregada (Todos os serviços)
              </SelectItem>
              {allTargets.map((target) => (
                <SelectItem key={target.id} value={target.id}>
                  {target.name} ({target.type.toUpperCase()})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
            {(["24h", "7d", "30d"] as const).map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setRange(opt)}
                className={`rounded px-2.5 py-1 font-mono-tabular text-[11px] transition-colors cursor-pointer ${
                  range === opt
                    ? "bg-[#151f30] text-[#e6edf7] font-medium"
                    : "text-[#7c92b0] hover:text-[#cbd7e8]"
                }`}
              >
                {opt}
              </button>
            ))}
          </div>

          <Button type="button" size="xs" variant="secondary" onClick={handleRefresh}>
            <RefreshCw className="h-3.5 w-3.5" />
            Atualizar
          </Button>
        </div>
      </div>

      {isAggregated ? (
        overviewMetricsQuery.isLoading ? (
          <div className="space-y-4">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : overviewMetricsQuery.isError || !overviewMetricsQuery.data ? (
          <TelemetryPanel title="Métricas Consolidadas">
            <EmptyState
              icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
              title="Erro ao carregar métricas consolidadas"
              description="Verifique a comunicação com /api/admin/metrics/overview."
            />
          </TelemetryPanel>
        ) : (
          (() => {
            const data = overviewMetricsQuery.data;
            const prev = data.previous;
            const hasPrev = Boolean(prev && prev.totalChecks > 0);
            const okChecks = Math.max(
              0,
              data.current.totalChecks - data.current.failedChecks
            );
            const aggTotal = aggChecksQuery.data?.total ?? 0;

            return (
              <>
                <TelemetryStrip
                  items={[
                    {
                      id: "uptime",
                      label: "Disponibilidade Geral",
                      value: formatUptimePercent(data.current.uptimePercent),
                      detail:
                        formatDeltaPercent(
                          data.current.uptimePercent,
                          prev?.uptimePercent ?? null,
                          hasPrev
                        ) ?? `Janela de ${range}`,
                      tone:
                        (data.current.uptimePercent ?? 100) >= 99
                          ? "operational"
                          : (data.current.uptimePercent ?? 100) >= 95
                            ? "degraded"
                            : "outage",
                      icon: <Activity className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "checks",
                      label: "Total de Checagens",
                      value: data.current.totalChecks,
                      detail: `${okChecks} ok · ${data.current.failedChecks} falhas`,
                      icon: <CheckCircle2 className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "latency",
                      label: "Latência Média",
                      value: formatLatency(data.current.avgLatencyMs),
                      detail:
                        formatDeltaLatency(
                          data.current.avgLatencyMs,
                          prev?.avgLatencyMs ?? null,
                          hasPrev
                        ) ?? "Média no período",
                      tone: "info",
                      icon: <Gauge className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "incidents",
                      label: "Incidentes & Downtime",
                      value: data.current.incidentCount,
                      detail: `Downtime total: ${formatDuration(data.current.totalDowntimeMs)}`,
                      tone: data.current.incidentCount > 0 ? "outage" : "operational",
                      icon: <AlertOctagon className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "mttr",
                      label: "MTTR",
                      value: formatDuration(data.current.mttrMs),
                      detail: "Tempo médio de recuperação",
                      icon: <Clock className="h-3.5 w-3.5" />,
                    },
                  ]}
                />

                <TelemetryPanel
                  title="Tendência Diária de Disponibilidade"
                  subtitle={`Agregado de todos os serviços (${range})`}
                >
                  <AvailabilityBarChart series={data.dailySeries} height={240} />
                </TelemetryPanel>

                <TelemetryPanel
                  title="Comparativo por Serviço"
                  subtitle="Uptime, latência média/P95 e falhas no período"
                  noPadding
                >
                  {data.perTarget.length === 0 ? (
                    <EmptyState
                      compact
                      title="Sem métricas registradas por serviço neste período"
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                            <th className="px-4 py-2.5">Serviço</th>
                            <th className="px-3 py-2.5">Tipo</th>
                            <th className="px-3 py-2.5 text-right">Uptime</th>
                            <th className="px-3 py-2.5 text-right">Latência Média</th>
                            <th className="px-3 py-2.5 text-right">P95</th>
                            <th className="px-3 py-2.5 text-right">Checagens</th>
                            <th className="px-4 py-2.5 text-right">Falhas</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-400/10">
                          {data.perTarget.map((row) => (
                            <tr
                              key={row.targetId}
                              className="transition-colors hover:bg-[#151f30]/50"
                            >
                              <td className="px-4 py-2.5">
                                <button
                                  type="button"
                                  onClick={() => setSelectedService(row.targetId)}
                                  className="font-medium text-[#e6edf7] hover:text-emerald-300 text-left cursor-pointer"
                                >
                                  {row.targetName}
                                </button>
                              </td>
                              <td className="px-3 py-2.5">
                                <TargetTypeBadge type={row.targetType} />
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono-tabular">
                                <span
                                  className={
                                    (row.uptimePercent ?? 100) >= 99
                                      ? "text-emerald-300"
                                      : (row.uptimePercent ?? 100) >= 95
                                        ? "text-amber-300"
                                        : "text-rose-300"
                                  }
                                >
                                  {formatUptimePercent(row.uptimePercent)}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono-tabular text-[#cbd7e8]">
                                {formatLatency(row.avgLatencyMs)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono-tabular text-[#9fb0c8]">
                                {formatLatency(row.p95LatencyMs)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono-tabular text-[#9fb0c8]">
                                {row.totalChecks}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono-tabular">
                                <span
                                  className={
                                    row.failedChecks > 0
                                      ? "text-rose-300 font-medium"
                                      : "text-[#6c7f99]"
                                  }
                                >
                                  {row.failedChecks}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </TelemetryPanel>

                <TelemetryPanel
                  title="Registro Recente de Checagens"
                  subtitle={`${aggTotal} registro(s) encontrado(s)`}
                  noPadding
                  actions={
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
                        {(
                          [
                            { value: "all", label: "Todas" },
                            { value: "ok", label: "OK" },
                            { value: "fail", label: "Falhas" },
                            { value: "check_error", label: "Erros" },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setCheckStatusFilter(opt.value)}
                            className={`rounded px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
                              checkStatusFilter === opt.value
                                ? "bg-[#151f30] text-[#e6edf7] font-medium"
                                : "text-[#7c92b0] hover:text-[#cbd7e8]"
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={checksOffset === 0}
                        onClick={() =>
                          setChecksOffset((prevOffset) =>
                            Math.max(0, prevOffset - CHECKS_PAGE_SIZE)
                          )
                        }
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={checksOffset + CHECKS_PAGE_SIZE >= aggTotal}
                        onClick={() =>
                          setChecksOffset((prevOffset) => prevOffset + CHECKS_PAGE_SIZE)
                        }
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  }
                >
                  {aggChecksQuery.isLoading ? (
                    <div className="p-4 space-y-2">
                      <Skeleton className="h-8 w-full" />
                      <Skeleton className="h-8 w-full" />
                    </div>
                  ) : (aggChecksQuery.data?.checks.length ?? 0) === 0 ? (
                    <EmptyState
                      compact
                      title="Nenhuma checagem encontrada para o filtro selecionado"
                    />
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                            <th className="px-4 py-2">Data / Hora</th>
                            <th className="px-3 py-2">Serviço</th>
                            <th className="px-3 py-2">Resultado</th>
                            <th className="px-3 py-2 text-right">Duração</th>
                            <th className="px-4 py-2">Erro / Detalhes</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-400/10">
                          {(aggChecksQuery.data?.checks ?? []).map((check) => (
                            <tr key={check.id} className="hover:bg-[#151f30]/40">
                              <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#9fb0c8] whitespace-nowrap">
                                {formatDateTime(check.checkedAt)}
                              </td>
                              <td className="px-3 py-2">
                                <Link
                                  to={`/services/${encodeURIComponent(check.targetId)}`}
                                  className="inline-flex items-center gap-2 font-medium text-[#e6edf7] hover:text-emerald-300"
                                >
                                  {check.targetType !== "unknown" && (
                                    <TargetTypeBadge type={check.targetType} />
                                  )}
                                  {check.targetName}
                                </Link>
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
                              <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#8da2bf] max-w-md truncate">
                                {check.error ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </TelemetryPanel>
              </>
            );
          })()
        )
      ) : singleHistoryQuery.isLoading || singleMetricsQuery.isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : (
        (() => {
          const stats = singleHistoryQuery.data?.stats;
          const totalChecks = singleHistoryQuery.data?.total ?? 0;
          const dailyBars = (singleMetricsQuery.data?.dailyBuckets ?? []).map(
            toDailyUptimeBar
          );
          const isHost =
            singleMetricsQuery.data?.targetType === "host" ||
            selectedTargetMeta?.type === "host";

          return (
            <>
              <TelemetryStrip
                items={[
                  {
                    id: "single-uptime",
                    label: `Disponibilidade (${range})`,
                    value: formatUptimePercent(stats?.uptimePercent),
                    detail: `${stats?.failedChecks ?? 0} falhas · ${stats?.checkErrorCount ?? 0} erros`,
                    tone:
                      (stats?.uptimePercent ?? 100) >= 99
                        ? "operational"
                        : (stats?.uptimePercent ?? 100) >= 95
                          ? "degraded"
                          : "outage",
                    icon: <Activity className="h-3.5 w-3.5" />,
                  },
                  {
                    id: "single-total",
                    label: "Total de Checagens",
                    value: stats?.totalChecks ?? 0,
                    detail: `${stats?.successfulChecks ?? 0} com sucesso`,
                    icon: <CheckCircle2 className="h-3.5 w-3.5" />,
                  },
                  {
                    id: "single-avg",
                    label: "Latência Média",
                    value: formatLatency(stats?.avgLatencyMs),
                    detail: `P95: ${formatLatency(stats?.p95LatencyMs)}`,
                    tone: "info",
                    icon: <Gauge className="h-3.5 w-3.5" />,
                  },
                  {
                    id: "single-range",
                    label: "Mín / Máx Latência",
                    value: `${formatLatency(stats?.minLatencyMs)}`,
                    detail: `Máx: ${formatLatency(stats?.maxLatencyMs)}`,
                    icon: <Clock className="h-3.5 w-3.5" />,
                  },
                ]}
              />

              <TelemetryPanel
                title="Disponibilidade Diária (30 dias)"
                actions={
                  <Button asChild size="xs" variant="ghost">
                    <Link to={`/services/${encodeURIComponent(selectedService)}`}>
                      Abrir página do serviço
                    </Link>
                  </Button>
                }
              >
                <UptimeBarStrip bars={dailyBars} />
              </TelemetryPanel>

              <TelemetryPanel
                title="Série Temporal de Latência"
                subtitle={`${selectedTargetMeta?.name ?? selectedService} · ${range}`}
              >
                <LatencyAreaChart
                  points={singleMetricsQuery.data?.latencyPoints ?? []}
                  windowHours={windowHours}
                />
              </TelemetryPanel>

              {isHost && (
                <TelemetryPanel
                  title="Série de Recursos de Host"
                  icon={<Cpu className="h-4 w-4" />}
                >
                  <HostMetricsChart
                    points={singleMetricsQuery.data?.hostPoints ?? []}
                    cpuThresholdPercent={singleDetailQuery.data?.cpuThresholdPercent}
                    memoryThresholdPercent={
                      singleDetailQuery.data?.memoryThresholdPercent
                    }
                    diskThresholdPercent={singleDetailQuery.data?.diskThresholdPercent}
                    windowHours={windowHours}
                  />
                </TelemetryPanel>
              )}

              <TelemetryPanel
                title="Janelas de Indisponibilidade no Período"
                subtitle={`${singleIncidentsQuery.data?.total ?? 0} incidente(s)`}
                noPadding
              >
                {(singleIncidentsQuery.data?.incidents.length ?? 0) === 0 ? (
                  <EmptyState
                    compact
                    icon={<CheckCircle2 className="h-4 w-4 text-emerald-400" />}
                    title="Sem janelas de indisponibilidade neste período"
                  />
                ) : (
                  <div className="divide-y divide-slate-400/10">
                    {(singleIncidentsQuery.data?.incidents ?? []).map((incident) => (
                      <div
                        key={incident.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2">
                            <Badge
                              variant={
                                incident.status === "open" ? "outage" : "operational"
                              }
                            >
                              {incident.status === "open" ? "Aberto" : "Resolvido"}
                            </Badge>
                            <span className="font-mono-tabular text-[11px] text-[#9fb0c8]">
                              {formatDateTime(incident.startedAt)}
                              {incident.resolvedAt
                                ? ` → ${formatDateTime(incident.resolvedAt)}`
                                : ""}
                            </span>
                          </div>
                          {incident.error && (
                            <div className="font-mono-tabular text-[11px] text-[#7c92b0] truncate">
                              {incident.error}
                            </div>
                          )}
                        </div>
                        <span className="font-mono-tabular text-[11px] text-[#cbd7e8]">
                          {formatDuration(
                            incident.downtimeMs ??
                              Math.max(
                                0,
                                Date.now() - new Date(incident.startedAt).getTime()
                              )
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </TelemetryPanel>

              <TelemetryPanel
                title="Histórico Detalhado de Checagens"
                subtitle={`${totalChecks} checagem(ns) na janela`}
                noPadding
                actions={
                  <div className="flex items-center gap-3">
                    <label className="inline-flex items-center gap-2 text-xs text-[#9fb0c8] cursor-pointer">
                      <Switch
                        checked={onlyFailures}
                        onCheckedChange={setOnlyFailures}
                        aria-label="Apenas falhas"
                      />
                      Apenas falhas
                    </label>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={checksOffset === 0}
                        onClick={() =>
                          setChecksOffset((p) => Math.max(0, p - CHECKS_PAGE_SIZE))
                        }
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={checksOffset + CHECKS_PAGE_SIZE >= totalChecks}
                        onClick={() =>
                          setChecksOffset((p) => p + CHECKS_PAGE_SIZE)
                        }
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                }
              >
                {(singleHistoryQuery.data?.checks.length ?? 0) === 0 ? (
                  <EmptyState
                    compact
                    title="Nenhuma checagem registrada para os filtros atuais"
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                          <th className="px-4 py-2">Data / Hora</th>
                          <th className="px-3 py-2">Status</th>
                          <th className="px-3 py-2 text-right">Duração</th>
                          <th className="px-4 py-2">Detalhes / Erro</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-400/10">
                        {(singleHistoryQuery.data?.checks ?? []).map((check) => (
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
                            <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#8da2bf] max-w-md truncate">
                              {check.error ?? "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </TelemetryPanel>
            </>
          );
        })()
      )}
    </div>
  );
}
