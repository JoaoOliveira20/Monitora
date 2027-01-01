import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  Eraser,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  ScrollText,
  Search,
  Shield,
} from "lucide-react";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { TelemetryPanel } from "@/components/telemetry/TelemetryPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useRealtimeEvents } from "@/hooks/useRealtimeEvents";
import { adminApi } from "@/services/api";
import type { SystemLogEntry, SystemLogLevel } from "@/types/api";

type LevelFilter = "all" | SystemLogLevel;

const CATEGORIES = [
  { value: "all", label: "Todas categorias" },
  { value: "system", label: "system" },
  { value: "startup", label: "startup" },
  { value: "monitor", label: "monitor" },
  { value: "alerts", label: "alerts" },
  { value: "config", label: "config" },
  { value: "http", label: "http" },
  { value: "discord-bot", label: "discord-bot" },
  { value: "admin", label: "admin" },
  { value: "admin-api", label: "admin-api" },
  { value: "security", label: "security" },
  { value: "storage", label: "storage" },
];

function formatLogTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--.---";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

const LEVEL_BADGE_VARIANT: Record<
  SystemLogLevel,
  "info" | "degraded" | "outage" | "accent"
> = {
  info: "info",
  warn: "degraded",
  error: "outage",
  audit: "accent",
};

export function LogsPage() {
  const { connectionState, liveLogs, clearLiveLogs } = useRealtimeEvents();

  const [levelFilter, setLevelFilter] = React.useState<LevelFilter>("all");
  const [categoryFilter, setCategoryFilter] = React.useState<string>("all");
  const [targetFilter, setTargetFilter] = React.useState<string>("all");
  const [search, setSearch] = React.useState("");
  const [liveEnabled, setLiveEnabled] = React.useState(true);
  const [pauseScroll, setPauseScroll] = React.useState(false);

  const [olderEntries, setOlderEntries] = React.useState<SystemLogEntry[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = React.useState(false);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [clearedAtIso, setClearedAtIso] = React.useState<string | null>(null);
  const [expandedIds, setExpandedIds] = React.useState<Set<number>>(new Set());

  const containerRef = React.useRef<HTMLDivElement | null>(null);

  const servicesQuery = useQuery({
    queryKey: ["services"],
    queryFn: ({ signal }) => adminApi.services.list(undefined, signal),
  });

  const logsQuery = useQuery({
    queryKey: ["logs", { levelFilter, categoryFilter, targetFilter, search }],
    queryFn: ({ signal }) =>
      adminApi.logs.list(
        {
          level: levelFilter === "all" ? undefined : levelFilter,
          category: categoryFilter === "all" ? undefined : categoryFilter,
          targetId: targetFilter === "all" ? undefined : targetFilter,
          q: search.trim() || undefined,
          source: "all",
          limit: 120,
        },
        signal
      ),
  });

  React.useEffect(() => {
    setOlderEntries([]);
    setClearedAtIso(null);
    if (logsQuery.data) {
      setHasMoreOlder(logsQuery.data.hasMore);
    }
  }, [levelFilter, categoryFilter, targetFilter, search, logsQuery.data]);

  const combinedEntries = React.useMemo(() => {
    const byId = new Map<number, SystemLogEntry>();
    const term = search.trim().toLowerCase();

    const matchesLocalFilters = (entry: SystemLogEntry): boolean => {
      if (clearedAtIso && entry.timestamp < clearedAtIso) {
        return false;
      }
      if (levelFilter !== "all" && entry.level !== levelFilter) {
        return false;
      }
      if (categoryFilter !== "all" && entry.category !== categoryFilter) {
        return false;
      }
      if (targetFilter !== "all" && entry.targetId !== targetFilter) {
        return false;
      }
      if (term) {
        const hay = `${entry.message} ${entry.category} ${entry.targetId ?? ""}`.toLowerCase();
        if (!hay.includes(term)) {
          return false;
        }
      }
      return true;
    };

    for (const entry of olderEntries) {
      if (matchesLocalFilters(entry)) {
        byId.set(entry.id, entry);
      }
    }
    for (const entry of logsQuery.data?.entries ?? []) {
      if (matchesLocalFilters(entry)) {
        byId.set(entry.id, entry);
      }
    }
    if (liveEnabled) {
      for (const entry of liveLogs) {
        if (matchesLocalFilters(entry)) {
          byId.set(entry.id, entry);
        }
      }
    }

    return [...byId.values()].sort((a, b) => {
      const timeDiff =
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return b.id - a.id;
    });
  }, [
    olderEntries,
    logsQuery.data?.entries,
    liveLogs,
    liveEnabled,
    clearedAtIso,
    levelFilter,
    categoryFilter,
    targetFilter,
    search,
  ]);

  React.useEffect(() => {
    if (!pauseScroll && liveEnabled && containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [combinedEntries.length, pauseScroll, liveEnabled]);

  async function handleLoadOlder() {
    if (combinedEntries.length === 0 || loadingOlder) {
      return;
    }
    const oldestId = combinedEntries[combinedEntries.length - 1]?.id;
    if (oldestId === undefined) {
      return;
    }
    setLoadingOlder(true);
    try {
      const res = await adminApi.logs.list({
        level: levelFilter === "all" ? undefined : levelFilter,
        category: categoryFilter === "all" ? undefined : categoryFilter,
        targetId: targetFilter === "all" ? undefined : targetFilter,
        q: search.trim() || undefined,
        source: "all",
        limit: 100,
        beforeId: oldestId,
      });
      setOlderEntries((prev) => [...prev, ...res.entries]);
      setHasMoreOlder(res.hasMore);
    } finally {
      setLoadingOlder(false);
    }
  }

  function toggleExpand(id: number) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function handleClearLocalView() {
    setClearedAtIso(new Date().toISOString());
    setOlderEntries([]);
    clearLiveLogs();
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Logs e Diagnóstico
          </h2>
          <p className="text-xs text-[#7c92b0]">
            Stream operacional ao vivo (SSE) combinado com registros persistidos no SQLite
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant={liveEnabled ? "default" : "secondary"}
            onClick={() => setLiveEnabled((prev) => !prev)}
          >
            <Radio className="h-3 w-3" />
            {liveEnabled
              ? connectionState === "connected"
                ? "Ao vivo"
                : "Ao vivo (reconectando)"
              : "Stream pausado"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => setPauseScroll((prev) => !prev)}
          >
            {pauseScroll ? (
              <>
                <Play className="h-3 w-3" />
                Retomar rolagem
              </>
            ) : (
              <>
                <Pause className="h-3 w-3" />
                Pausar rolagem
              </>
            )}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={handleClearLocalView}
          >
            <Eraser className="h-3 w-3" />
            Limpar visualização
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => {
              setClearedAtIso(null);
              void logsQuery.refetch();
            }}
          >
            <RefreshCw className="h-3 w-3" />
            Atualizar
          </Button>
        </div>
      </div>

      <TelemetryPanel>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-md border border-slate-400/14 bg-[#090d16] p-0.5">
              {(
                [
                  { value: "all", label: "Todos" },
                  { value: "info", label: "INFO" },
                  { value: "warn", label: "WARN" },
                  { value: "error", label: "ERROR" },
                  { value: "audit", label: "AUDIT" },
                ] as const
              ).map((lvl) => (
                <button
                  key={lvl.value}
                  type="button"
                  onClick={() => setLevelFilter(lvl.value)}
                  className={`rounded px-2.5 py-1 font-mono-tabular text-[11px] transition-colors cursor-pointer ${
                    levelFilter === lvl.value
                      ? "bg-[#151f30] text-[#e6edf7] font-medium"
                      : "text-[#7c92b0] hover:text-[#cbd7e8]"
                  }`}
                >
                  {lvl.label}
                </button>
              ))}
            </div>

            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="h-8 w-44 text-xs font-mono-tabular">
                <SelectValue placeholder="Categoria" />
              </SelectTrigger>
              <SelectContent>
                {CATEGORIES.map((cat) => (
                  <SelectItem key={cat.value} value={cat.value}>
                    {cat.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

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
          </div>

          <div className="relative flex-1 lg:max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6c7f99]" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filtrar mensagem ou categoria..."
              className="pl-9 h-8 font-mono-tabular text-xs"
            />
          </div>
        </div>
      </TelemetryPanel>

      <TelemetryPanel
        title="Console de Eventos"
        subtitle={`${combinedEntries.length} linha(s) exibida(s) · buffer em memória: ${logsQuery.data?.bufferSize ?? 0}`}
        icon={<ScrollText className="h-4 w-4" />}
        noPadding
      >
        <div
          ref={containerRef}
          className="max-h-[580px] overflow-y-auto bg-[var(--surface-inset)] font-mono-tabular text-[11px]"
        >
          {logsQuery.isLoading ? (
            <div className="p-4 space-y-2">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
            </div>
          ) : combinedEntries.length === 0 ? (
            <EmptyState
              compact
              icon={<ScrollText className="h-4 w-4" />}
              title="Nenhum log corresponde aos filtros atuais"
              description="Ajuste o nível, categoria ou aguarde novos eventos do agendador."
            />
          ) : (
            <div className="divide-y divide-slate-400/8">
              {combinedEntries.map((entry) => {
                const hasDetails =
                  entry.details !== null &&
                  Object.keys(entry.details).length > 0;
                const expanded = expandedIds.has(entry.id);

                return (
                  <div
                    key={entry.id}
                    className="px-3.5 py-2 transition-colors hover:bg-[#111929]/75"
                  >
                    <div className="flex items-start gap-2.5">
                      <button
                        type="button"
                        disabled={!hasDetails}
                        onClick={() => hasDetails && toggleExpand(entry.id)}
                        aria-label="Expandir detalhes do log"
                        className={`mt-0.5 shrink-0 text-[#6c7f99] ${
                          hasDetails
                            ? "hover:text-[#e6edf7] cursor-pointer"
                            : "opacity-25 cursor-default"
                        }`}
                      >
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <span className="shrink-0 text-[#5e718b] w-[86px]">
                        {formatLogTimestamp(entry.timestamp)}
                      </span>

                      <Badge
                        variant={LEVEL_BADGE_VARIANT[entry.level]}
                        className="shrink-0 uppercase text-[10px] px-1.5 py-0"
                      >
                        {entry.level}
                      </Badge>

                      <span className="shrink-0 text-sky-300/85">
                        [{entry.category}]
                      </span>

                      {entry.targetId && (
                        <span className="shrink-0 rounded border border-slate-400/20 bg-[#151f30] px-1.5 py-0 text-[10px] text-[#cbd7e8]">
                          {entry.targetId}
                        </span>
                      )}

                      <span className="min-w-0 flex-1 break-words text-[#dce6f5] leading-relaxed">
                        {entry.message}
                      </span>
                    </div>

                    {expanded && hasDetails && (
                      <pre className="mt-2 ml-8 overflow-x-auto rounded border border-slate-400/14 bg-[#070b12] p-2.5 text-[11px] leading-relaxed text-emerald-200/90">
                        {JSON.stringify(entry.details, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-400/12 bg-[#0c121e] px-4 py-2.5">
          <div className="inline-flex items-center gap-1.5 text-[11px] text-[#7c92b0]">
            <Shield className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
            <span>
              Segredos, tokens e URLs de webhook são automaticamente mascarados pelo servidor antes do registro.
            </span>
          </div>

          {hasMoreOlder && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={loadingOlder}
              onClick={() => void handleLoadOlder()}
            >
              {loadingOlder && <Loader2 className="h-3 w-3 animate-spin" />}
              Carregar mais antigos
            </Button>
          )}
        </div>
      </TelemetryPanel>
    </div>
  );
}
