import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  Loader2,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  Server,
  Trash2,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ServiceFormSheet } from "@/components/services/ServiceFormSheet";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { TargetTypeBadge } from "@/components/telemetry/TargetTypeBadge";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatLatency,
  formatRelativeTime,
  formatStatusLabel,
  formatUptimePercent,
} from "@/lib/formatters";
import { adminApi, ApiClientError } from "@/services/api";
import type {
  AdminTargetDetail,
  AdminTargetHealthState,
  AdminTargetSummary,
  TargetType,
} from "@/types/api";

type TypeFilter = "all" | TargetType;
type StatusFilter = "all" | AdminTargetHealthState;

const TYPE_FILTERS: Array<{ value: TypeFilter; label: string }> = [
  { value: "all", label: "Todos" },
  { value: "http", label: "HTTP" },
  { value: "ssl", label: "SSL" },
  { value: "log", label: "LOG" },
  { value: "host", label: "HOST" },
];

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "Qualquer status" },
  { value: "operational", label: "Operacional" },
  { value: "degraded", label: "Degradado" },
  { value: "outage", label: "Indisponível" },
  { value: "paused", label: "Pausado" },
  { value: "disabled", label: "Desativado" },
];

export function ServicesPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [search, setSearch] = React.useState("");
  const [typeFilter, setTypeFilter] = React.useState<TypeFilter>("all");
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>("all");

  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [editingTarget, setEditingTarget] = React.useState<AdminTargetDetail | null>(
    null
  );
  const [loadingEditId, setLoadingEditId] = React.useState<string | null>(null);
  const [checkingId, setCheckingId] = React.useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = React.useState<AdminTargetSummary | null>(
    null
  );
  const [purgeHistory, setPurgeHistory] = React.useState(false);

  React.useEffect(() => {
    if (searchParams.get("new") === "1") {
      setEditingTarget(null);
      setSheetOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete("new");
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const servicesQuery = useQuery({
    queryKey: ["services"],
    queryFn: ({ signal }) => adminApi.services.list(undefined, signal),
    refetchInterval: 30_000,
  });

  const filteredTargets = React.useMemo(() => {
    const list = servicesQuery.data?.targets ?? [];
    const term = search.trim().toLowerCase();
    return list.filter((target) => {
      if (typeFilter !== "all" && target.type !== typeFilter) {
        return false;
      }
      if (statusFilter !== "all" && target.healthState !== statusFilter) {
        return false;
      }
      if (term) {
        const hay = `${target.name} ${target.id} ${target.targetSummary}`.toLowerCase();
        if (!hay.includes(term)) {
          return false;
        }
      }
      return true;
    });
  }, [servicesQuery.data?.targets, search, typeFilter, statusFilter]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["services"] });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
  };

  const checkMutation = useMutation({
    mutationFn: (id: string) => adminApi.services.checkNow(id),
    onMutate: (id) => setCheckingId(id),
    onSuccess: (res) => {
      invalidateAll();
      void queryClient.invalidateQueries({ queryKey: ["service", res.targetId] });
      if (res.success) {
        toast.success(`Checagem OK em ${formatLatency(res.durationMs)}.`);
      } else {
        toast.error(res.error ?? "Checagem registrou falha.");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Erro ao executar checagem."
      );
    },
    onSettled: () => setCheckingId(null),
  });

  const pauseMutation = useMutation({
    mutationFn: ({ id, pause }: { id: string; pause: boolean }) =>
      pause ? adminApi.services.pause(id) : adminApi.services.resume(id),
    onSuccess: (res) => {
      invalidateAll();
      toast.success(res.paused ? "Serviço pausado." : "Serviço retomado.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao alterar pausa."
      );
    },
  });

  const enableMutation = useMutation({
    mutationFn: ({ id, enable }: { id: string; enable: boolean }) =>
      enable ? adminApi.services.enable(id) : adminApi.services.disable(id),
    onSuccess: (res) => {
      invalidateAll();
      toast.success(
        res.enabled
          ? `Serviço "${res.name}" ativado.`
          : `Serviço "${res.name}" desativado.`
      );
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao alterar estado."
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: ({ id, purge }: { id: string; purge: boolean }) =>
      adminApi.services.remove(id, purge),
    onSuccess: () => {
      invalidateAll();
      toast.success("Serviço excluído com sucesso.");
      setDeleteTarget(null);
      setPurgeHistory(false);
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao excluir serviço."
      );
    },
  });

  async function handleOpenEdit(id: string) {
    setLoadingEditId(id);
    try {
      const detail = await adminApi.services.get(id);
      setEditingTarget(detail);
      setSheetOpen(true);
    } catch (error) {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Não foi possível carregar os detalhes do serviço."
      );
    } finally {
      setLoadingEditId(null);
    }
  }

  function handleOpenCreate() {
    setEditingTarget(null);
    setSheetOpen(true);
  }

  const allTargets = servicesQuery.data?.targets ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Catálogo de Serviços Monitorados
          </h2>
          <p className="text-xs text-[#7c92b0]">
            {allTargets.length} serviço(s) configurado(s) · edições aplicadas em tempo real
          </p>
        </div>

        <Button type="button" size="sm" onClick={handleOpenCreate}>
          <Plus className="h-3.5 w-3.5" />
          Novo Serviço
        </Button>
      </div>

      <TelemetryPanel>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative flex-1 lg:max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6c7f99]" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nome, ID ou endpoint..."
              className="pl-9 h-8"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
              {TYPE_FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setTypeFilter(item.value)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    typeFilter === item.value
                      ? "bg-[#151f30] text-[#e6edf7]"
                      : "text-[#7c92b0] hover:text-[#cbd7e8]"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
              {STATUS_FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setStatusFilter(item.value)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    statusFilter === item.value
                      ? "bg-[#151f30] text-[#e6edf7]"
                      : "text-[#7c92b0] hover:text-[#cbd7e8]"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </TelemetryPanel>

      <TelemetryPanel noPadding>
        {servicesQuery.isLoading ? (
          <div className="p-4 space-y-2.5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : servicesQuery.isError ? (
          <EmptyState
            icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
            title="Falha ao carregar os serviços"
            description={
              servicesQuery.error instanceof Error
                ? servicesQuery.error.message
                : "Erro de comunicação com /api/admin/services."
            }
            action={
              <Button
                size="xs"
                variant="secondary"
                onClick={() => void servicesQuery.refetch()}
              >
                Tentar novamente
              </Button>
            }
          />
        ) : allTargets.length === 0 ? (
          <EmptyState
            icon={<Server className="h-5 w-5 text-emerald-400" />}
            title="Nenhum serviço cadastrado"
            description="Crie seu primeiro serviço para monitorar disponibilidade HTTP, certificados SSL, arquivos de log ou métricas de host."
            action={
              <Button size="xs" onClick={handleOpenCreate}>
                <Plus className="h-3.5 w-3.5" />
                Novo Serviço
              </Button>
            }
          />
        ) : filteredTargets.length === 0 ? (
          <EmptyState
            compact
            icon={<Search className="h-4 w-4" />}
            title="Nenhum serviço corresponde aos filtros"
            description="Ajuste a busca ou limpe os filtros de tipo e status."
            action={
              <Button
                size="xs"
                variant="secondary"
                onClick={() => {
                  setSearch("");
                  setTypeFilter("all");
                  setStatusFilter("all");
                }}
              >
                Limpar filtros
              </Button>
            }
          />
        ) : (
          <>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                    <th className="px-4 py-2.5">Serviço</th>
                    <th className="px-3 py-2.5">Tipo</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5 text-right">Uptime 24h</th>
                    <th className="px-3 py-2.5 text-right">Latência</th>
                    <th className="px-3 py-2.5 text-right">Última Checagem</th>
                    <th className="px-4 py-2.5 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-400/10">
                  {filteredTargets.map((target) => {
                    const isChecking = checkingId === target.id;
                    const isLoadingEdit = loadingEditId === target.id;
                    return (
                      <tr
                        key={target.id}
                        className="transition-colors hover:bg-[#151f30]/50"
                      >
                        <td className="px-4 py-2.5 max-w-[300px]">
                          <Link
                            to={`/services/${encodeURIComponent(target.id)}`}
                            className="group block min-w-0"
                          >
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium text-[#e6edf7] group-hover:text-emerald-300 transition-colors">
                                {target.name}
                              </span>
                              {target.public && (
                                <Badge variant="secondary" className="text-[10px] px-1.5">
                                  <Globe className="h-2.5 w-2.5" />
                                  Público
                                </Badge>
                              )}
                            </div>
                            <div className="truncate font-mono-tabular text-[11px] text-[#6c7f99]">
                              {target.targetSummary}
                            </div>
                          </Link>
                        </td>

                        <td className="px-3 py-2.5">
                          <TargetTypeBadge type={target.type} />
                        </td>

                        <td className="px-3 py-2.5">
                          <StatusPulse
                            status={target.healthState}
                            label={formatStatusLabel(target.healthState)}
                          />
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono-tabular text-[#cbd7e8]">
                          {formatUptimePercent(target.uptime24h)}
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono-tabular text-[#9fb0c8]">
                          {formatLatency(target.lastLatencyMs)}
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono-tabular text-[11px] text-[#7c92b0]">
                          {formatRelativeTime(target.lastCheckedAt)}
                        </td>

                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              title="Verificar agora"
                              disabled={isChecking || !target.enabled}
                              onClick={() => checkMutation.mutate(target.id)}
                            >
                              {isChecking ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RefreshCw className="h-3.5 w-3.5" />
                              )}
                            </Button>

                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              title="Editar"
                              disabled={isLoadingEdit}
                              onClick={() => void handleOpenEdit(target.id)}
                            >
                              {isLoadingEdit ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Pencil className="h-3.5 w-3.5" />
                              )}
                            </Button>

                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  aria-label={`Mais ações para ${target.name}`}
                                >
                                  <MoreHorizontal className="h-3.5 w-3.5" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onSelect={() =>
                                    navigate(`/services/${encodeURIComponent(target.id)}`)
                                  }
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  Abrir detalhes
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={!target.enabled}
                                  onSelect={() =>
                                    pauseMutation.mutate({
                                      id: target.id,
                                      pause: !target.paused,
                                    })
                                  }
                                >
                                  {target.paused ? (
                                    <>
                                      <Play className="h-3.5 w-3.5" />
                                      Retomar monitoramento
                                    </>
                                  ) : (
                                    <>
                                      <Pause className="h-3.5 w-3.5" />
                                      Pausar monitoramento
                                    </>
                                  )}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() =>
                                    enableMutation.mutate({
                                      id: target.id,
                                      enable: !target.enabled,
                                    })
                                  }
                                >
                                  <Power className="h-3.5 w-3.5" />
                                  {target.enabled ? "Desativar" : "Ativar"}
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  destructive
                                  onSelect={() => {
                                    setPurgeHistory(false);
                                    setDeleteTarget(target);
                                  }}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Excluir serviço
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-slate-400/10 md:hidden">
              {filteredTargets.map((target) => (
                <div key={target.id} className="p-4 space-y-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      to={`/services/${encodeURIComponent(target.id)}`}
                      className="min-w-0 space-y-1"
                    >
                      <div className="flex items-center gap-2">
                        <TargetTypeBadge type={target.type} />
                        <span className="truncate font-semibold text-[#e6edf7]">
                          {target.name}
                        </span>
                      </div>
                      <div className="truncate font-mono-tabular text-[11px] text-[#6c7f99]">
                        {target.targetSummary}
                      </div>
                    </Link>
                    <StatusPulse status={target.healthState} />
                  </div>

                  <div className="flex items-center justify-between font-mono-tabular text-[11px] text-[#9fb0c8]">
                    <span>Uptime 24h: {formatUptimePercent(target.uptime24h)}</span>
                    <span>{formatLatency(target.lastLatencyMs)}</span>
                    <span>{formatRelativeTime(target.lastCheckedAt)}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={checkingId === target.id || !target.enabled}
                      onClick={() => checkMutation.mutate(target.id)}
                    >
                      <RefreshCw className="h-3 w-3" />
                      Verificar
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => void handleOpenEdit(target.id)}
                    >
                      <Pencil className="h-3 w-3" />
                      Editar
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!target.enabled}
                      onClick={() =>
                        pauseMutation.mutate({ id: target.id, pause: !target.paused })
                      }
                    >
                      {target.paused ? "Retomar" : "Pausar"}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => {
                        setPurgeHistory(false);
                        setDeleteTarget(target);
                      }}
                    >
                      Excluir
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </TelemetryPanel>

      <ServiceFormSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        editingTarget={editingTarget}
        defaults={servicesQuery.data?.defaults}
      />

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Excluir serviço "{deleteTarget?.name}"?
            </AlertDialogTitle>
            <AlertDialogDescription>
              O alvo será removido do arquivo de configuração e interrompido imediatamente no agendador.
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
                Apagar também todo o histórico no SQLite
              </span>
              <span className="block text-[11px] text-[#7c92b0]">
                Remove checagens, incidentes e métricas associadas ao ID{" "}
                <code className="font-mono-tabular">{deleteTarget?.id}</code>.
              </span>
            </span>
          </label>

          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteMutation.isPending}
              onClick={() => {
                if (deleteTarget) {
                  deleteMutation.mutate({
                    id: deleteTarget.id,
                    purge: purgeHistory,
                  });
                }
              }}
            >
              {deleteMutation.isPending ? "Excluindo..." : "Confirmar Exclusão"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
