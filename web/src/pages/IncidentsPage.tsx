import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  History,
  RefreshCw,
  Server,
  XCircle,
} from "lucide-react";
import { Link } from "react-router-dom";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { TargetTypeBadge } from "@/components/telemetry/TargetTypeBadge";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { TelemetryStrip } from "@/components/telemetry/TelemetryStrip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatDateTime,
  formatDuration,
  formatLatency,
  formatRelativeTime,
} from "@/lib/formatters";
import { adminApi } from "@/services/api";
import type {
  AdminIncident,
  AdminIncidentDetail,
  TargetType,
} from "@/types/api";

type StatusFilter = "all" | "open" | "resolved";
type TypeFilter = "all" | TargetType;
type PeriodFilter = "24h" | "7d" | "30d" | "90d";

const PAGE_SIZE = 25;

const PERIOD_HOURS: Record<PeriodFilter, number> = {
  "24h": 24,
  "7d": 168,
  "30d": 720,
  "90d": 2160,
};

interface TimelineItem {
  id: string;
  timestamp: string;
  kind:
    | "opened"
    | "check_failed"
    | "check_recovered"
    | "alert_sent"
    | "alert_failed"
    | "resolved";
  title: string;
  detail: string | null;
}

function buildIncidentTimeline(detail: AdminIncidentDetail): TimelineItem[] {
  const items: TimelineItem[] = [
    {
      id: `opened-${detail.incident.id}`,
      timestamp: detail.incident.startedAt,
      kind: "opened",
      title: "Incidente aberto",
      detail: detail.incident.error ?? "Serviço entrou em estado indisponível.",
    },
  ];

  for (const check of detail.relatedChecks) {
    items.push({
      id: `check-${check.id}`,
      timestamp: check.checkedAt,
      kind: check.success ? "check_recovered" : "check_failed",
      title: check.success
        ? `Checagem bem-sucedida (${formatLatency(check.durationMs)})`
        : check.isCheckError
          ? `Erro de checagem (${formatLatency(check.durationMs)})`
          : `Checagem falhou (${formatLatency(check.durationMs)})`,
      detail: check.error,
    });
  }

  for (const notif of detail.relatedNotifications) {
    const ok = notif.status === "sent" || notif.status === "test_ok";
    items.push({
      id: `notif-${notif.id}`,
      timestamp: notif.createdAt,
      kind: ok ? "alert_sent" : "alert_failed",
      title: ok
        ? `Alerta entregue via ${notif.channelName} (${notif.eventType})`
        : `Falha ao notificar via ${notif.channelName} (${notif.eventType})`,
      detail: notif.error ?? notif.message,
    });
  }

  if (detail.incident.resolvedAt) {
    items.push({
      id: `resolved-${detail.incident.id}`,
      timestamp: detail.incident.resolvedAt,
      kind: "resolved",
      title: "Incidente resolvido",
      detail:
        detail.incident.downtimeMs !== null
          ? `Indisponibilidade total: ${formatDuration(detail.incident.downtimeMs)}`
          : null,
    });
  }

  return items.sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
}

const TIMELINE_STYLE: Record<
  TimelineItem["kind"],
  { dot: string; badge: "outage" | "operational" | "info" | "degraded" }
> = {
  opened: { dot: "bg-rose-500", badge: "outage" },
  check_failed: { dot: "bg-rose-400", badge: "outage" },
  check_recovered: { dot: "bg-emerald-400", badge: "operational" },
  alert_sent: { dot: "bg-sky-400", badge: "info" },
  alert_failed: { dot: "bg-amber-400", badge: "degraded" },
  resolved: { dot: "bg-emerald-500", badge: "operational" },
};

export function IncidentsPage() {
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>("all");
  const [targetFilter, setTargetFilter] = React.useState<string>("all");
  const [typeFilter, setTypeFilter] = React.useState<TypeFilter>("all");
  const [period, setPeriod] = React.useState<PeriodFilter>("30d");
  const [offset, setOffset] = React.useState(0);
  const [selectedIncidentId, setSelectedIncidentId] = React.useState<number | null>(
    null
  );

  const fromIso = React.useMemo(() => {
    const ms = Date.now() - PERIOD_HOURS[period] * 3_600_000;
    return new Date(ms).toISOString();
  }, [period]);

  React.useEffect(() => {
    setOffset(0);
  }, [statusFilter, targetFilter, typeFilter, period]);

  const servicesQuery = useQuery({
    queryKey: ["services"],
    queryFn: ({ signal }) => adminApi.services.list(undefined, signal),
  });

  const incidentsQuery = useQuery({
    queryKey: [
      "incidents",
      { statusFilter, targetFilter, typeFilter, period, offset },
    ],
    queryFn: ({ signal }) =>
      adminApi.incidents.list(
        {
          status: statusFilter,
          targetId: targetFilter === "all" ? undefined : targetFilter,
          type: typeFilter === "all" ? undefined : typeFilter,
          from: fromIso,
          limit: PAGE_SIZE,
          offset,
        },
        signal
      ),
    refetchInterval: 20_000,
  });

  const openIncidentsQuery = useQuery({
    queryKey: ["incidents", "open-banner"],
    queryFn: ({ signal }) =>
      adminApi.incidents.list({ status: "open", limit: 50, offset: 0 }, signal),
    refetchInterval: 20_000,
  });

  const detailQuery = useQuery({
    queryKey: ["incidents", "detail", selectedIncidentId],
    queryFn: ({ signal }) =>
      adminApi.incidents.get(selectedIncidentId as number, signal),
    enabled: selectedIncidentId !== null,
  });

  const incidents = incidentsQuery.data?.incidents ?? [];
  const total = incidentsQuery.data?.total ?? 0;
  const openList = openIncidentsQuery.data?.incidents ?? [];
  const openCount = openIncidentsQuery.data?.openCount ?? openList.length;

  const stats = React.useMemo(() => {
    const resolved = incidents.filter((item) => item.status === "resolved");
    const withDowntime = resolved.filter(
      (item): item is AdminIncident & { downtimeMs: number } =>
        typeof item.downtimeMs === "number" && Number.isFinite(item.downtimeMs)
    );
    const avgResolutionMs =
      withDowntime.length > 0
        ? withDowntime.reduce((acc, item) => acc + item.downtimeMs, 0) /
          withDowntime.length
        : null;
    const affectedNow = new Set(openList.map((item) => item.targetId)).size;

    return {
      resolvedCount: resolved.length,
      avgResolutionMs,
      affectedNow,
    };
  }, [incidents, openList]);

  const timelineItems = React.useMemo(
    () => (detailQuery.data ? buildIncidentTimeline(detailQuery.data) : []),
    [detailQuery.data]
  );

  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Central de Incidentes
          </h2>
          <p className="text-xs text-[#7c92b0]">
            Rastreamento de quedas ativas, duração de indisponibilidade e linha do tempo operacional
          </p>
        </div>

        <Button
          type="button"
          size="xs"
          variant="secondary"
          onClick={() => {
            void incidentsQuery.refetch();
            void openIncidentsQuery.refetch();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Atualizar
        </Button>
      </div>

      <TelemetryStrip
        items={[
          {
            id: "open",
            label: "Incidentes Abertos",
            value: openCount,
            detail:
              openCount > 0 ? "Ação operacional requerida" : "Sem incidentes ativos",
            tone: openCount > 0 ? "outage" : "operational",
            icon: <AlertOctagon className="h-3.5 w-3.5" />,
          },
          {
            id: "resolved",
            label: `Resolvidos (${period})`,
            value: stats.resolvedCount,
            detail: `${total} registro(s) no filtro atual`,
            tone: "info",
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
          },
          {
            id: "mttr",
            label: "Tempo Médio de Resolução",
            value: formatDuration(stats.avgResolutionMs),
            detail: "Média de incidentes resolvidos",
            icon: <Clock className="h-3.5 w-3.5" />,
          },
          {
            id: "affected",
            label: "Serviços Afetados Agora",
            value: stats.affectedNow,
            detail:
              stats.affectedNow > 0
                ? "Com incidente aberto"
                : "Todos operando sem queda",
            tone: stats.affectedNow > 0 ? "outage" : "operational",
            icon: <Server className="h-3.5 w-3.5" />,
          },
        ]}
      />

      {openCount > 0 && (
        <TelemetryPanel
          title="Incidentes em Andamento"
          subtitle={`${openCount} ocorrência(s) ativa(s) neste momento`}
          icon={<AlertOctagon className="h-4 w-4 text-rose-400" />}
          noPadding
          className="border-rose-500/35"
        >
          <div className="divide-y divide-rose-500/15">
            {openList.map((incident) => {
              const elapsedMs = Math.max(
                0,
                Date.now() - new Date(incident.startedAt).getTime()
              );
              return (
                <div
                  key={incident.id}
                  className="flex flex-wrap items-center justify-between gap-4 border-l-2 border-l-rose-500 bg-rose-500/5 px-4 py-3 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPulse status="outage" label="Em andamento" />
                      {incident.targetType !== "unknown" && (
                        <TargetTypeBadge type={incident.targetType} />
                      )}
                      <Link
                        to={`/services/${encodeURIComponent(incident.targetId)}`}
                        className="font-semibold text-[#e6edf7] hover:text-emerald-300 transition-colors"
                      >
                        {incident.targetName}
                      </Link>
                      <span className="font-mono-tabular text-[11px] text-rose-300">
                        · {formatDuration(elapsedMs)}
                      </span>
                    </div>
                    {incident.error && (
                      <p className="font-mono-tabular text-[11px] text-rose-200/85 break-all">
                        {incident.error}
                      </p>
                    )}
                    <div className="font-mono-tabular text-[10px] text-[#7c92b0]">
                      Aberto em {formatDateTime(incident.startedAt)} (
                      {formatRelativeTime(incident.startedAt)})
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      onClick={() => setSelectedIncidentId(incident.id)}
                    >
                      <History className="h-3 w-3" />
                      Ver linha do tempo
                    </Button>
                    <Button asChild size="xs" variant="ghost">
                      <Link to={`/services/${encodeURIComponent(incident.targetId)}`}>
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </TelemetryPanel>
      )}

      <TelemetryPanel>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
              {(
                [
                  { value: "all", label: "Todos" },
                  { value: "open", label: "Abertos" },
                  { value: "resolved", label: "Resolvidos" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    statusFilter === opt.value
                      ? "bg-[#151f30] text-[#e6edf7]"
                      : "text-[#7c92b0] hover:text-[#cbd7e8]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <Select value={targetFilter} onValueChange={setTargetFilter}>
              <SelectTrigger className="h-8 w-48 text-xs">
                <SelectValue placeholder="Serviço" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos os serviços</SelectItem>
                {(servicesQuery.data?.targets ?? []).map((target) => (
                  <SelectItem key={target.id} value={target.id}>
                    {target.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
              {(["all", "http", "ssl", "log", "host"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTypeFilter(t)}
                  className={`rounded px-2 py-1 text-[11px] font-medium uppercase transition-colors cursor-pointer ${
                    typeFilter === t
                      ? "bg-[#151f30] text-[#e6edf7]"
                      : "text-[#7c92b0] hover:text-[#cbd7e8]"
                  }`}
                >
                  {t === "all" ? "Todos" : t}
                </button>
              ))}
            </div>
          </div>

          <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
            {(["24h", "7d", "30d", "90d"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                className={`rounded px-2.5 py-1 font-mono-tabular text-[11px] transition-colors cursor-pointer ${
                  period === p
                    ? "bg-[#151f30] text-[#e6edf7] font-medium"
                    : "text-[#7c92b0] hover:text-[#cbd7e8]"
                }`}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      </TelemetryPanel>

      <TelemetryPanel
        title="Histórico de Incidentes"
        subtitle={`Exibindo ${incidents.length} de ${total} incidente(s)`}
        noPadding
        actions={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={!canPrev}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Anterior
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={!canNext}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
            >
              Próxima
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        }
      >
        {incidentsQuery.isLoading ? (
          <div className="p-4 space-y-2.5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : incidentsQuery.isError ? (
          <EmptyState
            icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
            title="Falha ao carregar incidentes"
            description="Verifique a conectividade com /api/admin/incidents."
          />
        ) : incidents.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 className="h-5 w-5 text-emerald-400" />}
            title="Nenhum incidente encontrado"
            description="Não há registros de indisponibilidade para os filtros e período selecionados."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Serviço</th>
                  <th className="px-3 py-2.5">Início</th>
                  <th className="px-3 py-2.5">Resolução</th>
                  <th className="px-3 py-2.5 text-right">Duração</th>
                  <th className="px-3 py-2.5">Motivo / Erro</th>
                  <th className="px-4 py-2.5 text-right">Linha do tempo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-400/10">
                {incidents.map((incident) => {
                  const durationMs =
                    incident.downtimeMs !== null
                      ? incident.downtimeMs
                      : Math.max(
                          0,
                          Date.now() - new Date(incident.startedAt).getTime()
                        );

                  return (
                    <tr
                      key={incident.id}
                      className="transition-colors hover:bg-[#151f30]/50"
                    >
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <Badge
                          variant={
                            incident.status === "open" ? "outage" : "operational"
                          }
                        >
                          {incident.status === "open" ? "Aberto" : "Resolvido"}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          {incident.targetType !== "unknown" && (
                            <TargetTypeBadge type={incident.targetType} />
                          )}
                          <Link
                            to={`/services/${encodeURIComponent(incident.targetId)}`}
                            className="font-medium text-[#e6edf7] hover:text-emerald-300"
                          >
                            {incident.targetName}
                          </Link>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono-tabular text-[11px] text-[#9fb0c8] whitespace-nowrap">
                        {formatDateTime(incident.startedAt)}
                      </td>
                      <td className="px-3 py-2.5 font-mono-tabular text-[11px] text-[#7c92b0] whitespace-nowrap">
                        {incident.resolvedAt
                          ? formatDateTime(incident.resolvedAt)
                          : "Em aberto"}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-[#cbd7e8] whitespace-nowrap">
                        {formatDuration(durationMs)}
                      </td>
                      <td className="px-3 py-2.5 font-mono-tabular text-[11px] text-[#9fb0c8] max-w-xs truncate">
                        {incident.error ?? "—"}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setSelectedIncidentId(incident.id)}
                        >
                          Detalhes
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </TelemetryPanel>

      <Sheet
        open={selectedIncidentId !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedIncidentId(null);
          }
        }}
      >
        <SheetContent side="right" className="w-full sm:max-w-2xl">
          <SheetHeader>
            <SheetTitle>
              {detailQuery.data
                ? `Incidente #${detailQuery.data.incident.id} — ${detailQuery.data.incident.targetName}`
                : `Detalhes do Incidente #${selectedIncidentId ?? ""}`}
            </SheetTitle>
            <SheetDescription>
              Linha do tempo completa de checagens e notificações relacionadas
            </SheetDescription>
          </SheetHeader>

          <SheetBody className="space-y-5">
            {detailQuery.isLoading ? (
              <div className="space-y-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-44 w-full" />
              </div>
            ) : detailQuery.isError || !detailQuery.data ? (
              <EmptyState
                compact
                icon={<AlertTriangle className="h-4 w-4 text-amber-400" />}
                title="Não foi possível carregar os detalhes do incidente"
              />
            ) : (
              <>
                <div className="rounded-md border border-slate-400/14 bg-[#090d16] p-3.5 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <span className="text-[11px] text-[#6c7f99] block">Status</span>
                    <Badge
                      className="mt-1"
                      variant={
                        detailQuery.data.incident.status === "open"
                          ? "outage"
                          : "operational"
                      }
                    >
                      {detailQuery.data.incident.status === "open"
                        ? "Em andamento"
                        : "Resolvido"}
                    </Badge>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6c7f99] block">Duração</span>
                    <span className="font-mono-tabular font-semibold text-[#e6edf7]">
                      {formatDuration(
                        detailQuery.data.incident.downtimeMs ??
                          Math.max(
                            0,
                            Date.now() -
                              new Date(detailQuery.data.incident.startedAt).getTime()
                          )
                      )}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6c7f99] block">Abertura</span>
                    <span className="font-mono-tabular text-[11px] text-[#cbd7e8]">
                      {formatDateTime(detailQuery.data.incident.startedAt)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] text-[#6c7f99] block">Resolução</span>
                    <span className="font-mono-tabular text-[11px] text-[#cbd7e8]">
                      {detailQuery.data.incident.resolvedAt
                        ? formatDateTime(detailQuery.data.incident.resolvedAt)
                        : "Em aberto"}
                    </span>
                  </div>
                </div>

                <div className="space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#e6edf7]">
                    <Activity className="h-3.5 w-3.5 text-emerald-400" />
                    Linha do Tempo ({timelineItems.length} eventos)
                  </div>

                  <ol className="relative ml-2 border-l border-slate-400/20 pl-4 space-y-3">
                    {timelineItems.map((item) => {
                      const style = TIMELINE_STYLE[item.kind];
                      return (
                        <li key={item.id} className="relative text-xs">
                          <span
                            className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#0c121e] ${style.dot}`}
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-[#e6edf7]">
                              {item.title}
                            </span>
                            <span className="font-mono-tabular text-[10px] text-[#6c7f99]">
                              {formatDateTime(item.timestamp)}
                            </span>
                          </div>
                          {item.detail && (
                            <p className="mt-0.5 font-mono-tabular text-[11px] text-[#8da2bf] break-all">
                              {item.detail}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#e6edf7]">
                    <Bell className="h-3.5 w-3.5 text-sky-400" />
                    Notificações Relacionadas (
                    {detailQuery.data.relatedNotifications.length})
                  </div>
                  {detailQuery.data.relatedNotifications.length === 0 ? (
                    <p className="text-xs text-[#6c7f99]">
                      Nenhuma notificação registrada para a janela deste incidente.
                    </p>
                  ) : (
                    <div className="rounded-md border border-slate-400/14 divide-y divide-slate-400/10 bg-[#090d16]">
                      {detailQuery.data.relatedNotifications.map((notif) => {
                        const ok =
                          notif.status === "sent" || notif.status === "test_ok";
                        return (
                          <div key={notif.id} className="p-3 text-xs space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-[#e6edf7]">
                                {notif.channelName} · {notif.eventType}
                              </span>
                              <Badge variant={ok ? "operational" : "outage"}>
                                {ok ? (
                                  <CheckCircle2 className="h-3 w-3" />
                                ) : (
                                  <XCircle className="h-3 w-3" />
                                )}
                                {notif.status}
                              </Badge>
                            </div>
                            <p className="text-[11px] text-[#8da2bf]">
                              {notif.error ?? notif.message}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-[#e6edf7]">
                    Checagens no Período ({detailQuery.data.relatedChecks.length})
                  </div>
                  {detailQuery.data.relatedChecks.length === 0 ? (
                    <p className="text-xs text-[#6c7f99]">
                      Sem checagens associadas neste recorte.
                    </p>
                  ) : (
                    <div className="overflow-x-auto rounded-md border border-slate-400/14 bg-[#090d16]">
                      <table className="w-full border-collapse text-left text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-400/12 text-[#6c7f99]">
                            <th className="px-3 py-2">Horário</th>
                            <th className="px-2 py-2">Status</th>
                            <th className="px-2 py-2 text-right">Latência</th>
                            <th className="px-3 py-2">Erro</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-400/10">
                          {detailQuery.data.relatedChecks.map((check) => (
                            <tr key={check.id}>
                              <td className="px-3 py-1.5 font-mono-tabular text-[#9fb0c8] whitespace-nowrap">
                                {formatDateTime(check.checkedAt)}
                              </td>
                              <td className="px-2 py-1.5">
                                <Badge
                                  variant={
                                    check.success
                                      ? "operational"
                                      : check.isCheckError
                                        ? "degraded"
                                        : "outage"
                                  }
                                  className="text-[10px]"
                                >
                                  {check.success ? "OK" : "Falha"}
                                </Badge>
                              </td>
                              <td className="px-2 py-1.5 text-right font-mono-tabular text-[#cbd7e8]">
                                {formatLatency(check.durationMs)}
                              </td>
                              <td className="px-3 py-1.5 font-mono-tabular text-[#8da2bf] max-w-[200px] truncate">
                                {check.error ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </div>
  );
}
