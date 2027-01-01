import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  ArrowUpRight,
  Bell,
  ChevronLeft,
  ChevronRight,
  HeartPulse,
  LayoutDashboard,
  LineChart,
  LogOut,
  Menu,
  PauseCircle,
  Plus,
  Radio,
  ScrollText,
  Server,
  Settings,
  WifiOff,
} from "lucide-react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { StatusPulse } from "@/components/telemetry/StatusPulse";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAuth } from "@/hooks/useAuth";
import {
  useRealtimeEvents,
  type RealtimeConnectionState,
} from "@/hooks/useRealtimeEvents";
import { formatRelativeTime, formatStatusLabel } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { adminApi } from "@/services/api";
import type { AdminOverviewResponse, OperationalStatus } from "@/types/api";

const SIDEBAR_STORAGE_KEY = "monitora:sidebar-collapsed";

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  end?: boolean;
  badgeKey?: "openIncidents";
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: "Monitoramento",
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
      { to: "/services", label: "Serviços", icon: Server },
      {
        to: "/incidents",
        label: "Incidentes",
        icon: AlertOctagon,
        badgeKey: "openIncidents",
      },
      { to: "/history", label: "Histórico e Métricas", icon: LineChart },
    ],
  },
  {
    label: "Operação",
    items: [
      { to: "/integrations", label: "Integrações e Alertas", icon: Bell },
      { to: "/logs", label: "Logs e Diagnóstico", icon: ScrollText },
      { to: "/health", label: "Saúde do Sistema", icon: HeartPulse },
    ],
  },
  {
    label: "Sistema",
    items: [
      { to: "/settings", label: "Configurações Gerais", icon: Settings },
    ],
  },
];

interface RouteBreadcrumb {
  section: string;
  title: string;
  parentTo?: string;
}

function resolveRouteBreadcrumb(pathname: string): RouteBreadcrumb {
  if (pathname === "/" || pathname === "") {
    return { section: "Monitoramento", title: "Dashboard" };
  }
  if (pathname === "/services") {
    return { section: "Monitoramento", title: "Serviços" };
  }
  if (pathname.startsWith("/services/")) {
    const id = decodeURIComponent(pathname.slice("/services/".length));
    return { section: "Serviços", title: id, parentTo: "/services" };
  }
  if (pathname.startsWith("/incidents")) {
    return { section: "Monitoramento", title: "Incidentes" };
  }
  if (pathname.startsWith("/history")) {
    return { section: "Monitoramento", title: "Histórico e Métricas" };
  }
  if (pathname.startsWith("/integrations")) {
    return { section: "Operação", title: "Integrações e Alertas" };
  }
  if (pathname.startsWith("/logs")) {
    return { section: "Operação", title: "Logs e Diagnóstico" };
  }
  if (pathname.startsWith("/health")) {
    return { section: "Operação", title: "Saúde do Sistema" };
  }
  if (pathname.startsWith("/settings")) {
    return { section: "Sistema", title: "Configurações Gerais" };
  }
  return { section: "Console", title: "Monitora" };
}

function readInitialCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function LiveConnectionBadge({
  state,
  lastEventAt,
}: {
  state: RealtimeConnectionState;
  lastEventAt: string | null;
}) {
  const config =
    state === "connected"
      ? {
          label: "Tempo real",
          classes:
            "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
          dot: "bg-emerald-400",
          icon: Radio,
        }
      : state === "reconnecting"
        ? {
            label: "Reconectando",
            classes: "border-amber-500/30 bg-amber-500/10 text-amber-300",
            dot: "bg-amber-400",
            icon: Radio,
          }
        : {
            label: "Offline",
            classes: "border-slate-500/30 bg-slate-500/10 text-slate-400",
            dot: "bg-slate-400",
            icon: WifiOff,
          };

  const Icon = config.icon;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium select-none",
            config.classes
          )}
        >
          <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{config.label}</span>
        </div>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <div className="space-y-0.5">
          <div className="font-medium">Stream SSE: {config.label}</div>
          <div className="font-mono-tabular text-[10px] text-[#9fb0c8]">
            {lastEventAt
              ? `Último evento ${formatRelativeTime(lastEventAt)}`
              : "Aguardando eventos do servidor"}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function deriveOverallStatus(overview: AdminOverviewResponse): OperationalStatus {
  if (overview.globalPaused) {
    return "paused";
  }
  const { enabled, operational, degraded, outage } = overview.counts;
  if (enabled === 0) {
    return "unknown";
  }
  if (outage > 0 && outage === enabled) {
    return "outage";
  }
  if (outage > 0 || degraded > 0) {
    return "degraded";
  }
  if (operational > 0) {
    return "operational";
  }
  return "unknown";
}

function GlobalHealthPill({
  overview,
  isLoading,
  isError,
}: {
  overview: AdminOverviewResponse | undefined;
  isLoading: boolean;
  isError: boolean;
}) {
  if (isLoading) {
    return (
      <div className="hidden md:inline-flex h-7 items-center gap-2 rounded-md border border-slate-400/15 bg-[#0f1623] px-2.5 text-[11px] text-[#6c7f99]">
        <span className="h-2 w-2 rounded-full bg-slate-500/60 animate-pulse" />
        Carregando...
      </div>
    );
  }

  if (isError || !overview) {
    return (
      <div className="hidden md:inline-flex h-7 items-center gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 text-[11px] text-rose-300">
        Sem telemetria
      </div>
    );
  }

  if (overview.globalPaused) {
    return (
      <Link
        to="/services"
        className="hidden md:inline-flex h-7 items-center gap-1.5 rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 text-[11px] font-medium text-sky-300 transition-colors hover:bg-sky-500/15"
      >
        <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
        Monitoramento pausado
      </Link>
    );
  }

  const overallStatus = deriveOverallStatus(overview);
  const { operational, total } = overview.counts;
  const openIncidentsCount = overview.summary.openIncidents;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          to={openIncidentsCount > 0 ? "/incidents" : "/"}
          className="hidden md:inline-flex h-7 items-center gap-2 rounded-md border border-slate-400/16 bg-[#0f1623] px-2.5 text-[11px] transition-colors hover:border-slate-400/30 hover:bg-[#151f30]"
        >
          <StatusPulse
            status={overallStatus}
            label={formatStatusLabel(overallStatus)}
          />
          <span className="h-3 w-px bg-slate-400/20" aria-hidden="true" />
          <span className="font-mono-tabular text-[#9fb0c8]">
            {operational}/{total}
          </span>
        </Link>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <div className="space-y-0.5">
          <div className="font-medium">{overview.monitorName}</div>
          <div className="font-mono-tabular text-[10px] text-[#9fb0c8]">
            {operational} de {total} serviços operacionais ·{" "}
            {openIncidentsCount} incidente(s) ativo(s)
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

interface SidebarContentProps {
  collapsed: boolean;
  openIncidentsCount: number;
  monitorName: string;
  onNavigate?: () => void;
  onToggleCollapse?: () => void;
  onLogout: () => void;
}

function SidebarContent({
  collapsed,
  openIncidentsCount,
  monitorName,
  onNavigate,
  onToggleCollapse,
  onLogout,
}: SidebarContentProps) {
  return (
    <div className="flex h-full flex-col bg-[#0a0f1a] text-[#d7e2f1]">
      <div
        className={cn(
          "flex h-14 items-center border-b border-slate-400/12 px-3",
          collapsed ? "justify-center" : "justify-between"
        )}
      >
        <Link
          to="/"
          onClick={onNavigate}
          className="flex min-w-0 items-center gap-2.5 focus-visible:outline-none"
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-400">
            <Activity className="h-4 w-4" aria-hidden="true" />
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold tracking-tight text-[#e6edf7]">
                {monitorName}
              </div>
              <div className="font-mono-tabular text-[10px] uppercase tracking-wider text-[#6c7f99]">
                Observabilidade
              </div>
            </div>
          )}
        </Link>

        {onToggleCollapse && !collapsed && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label="Recolher menu lateral"
            className="rounded p-1 text-[#6c7f99] transition-colors hover:bg-slate-400/10 hover:text-[#e6edf7] cursor-pointer"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5" aria-label="Navegação principal">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="space-y-1">
            {!collapsed && (
              <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#5b6e87]">
                {group.label}
              </div>
            )}
            {group.items.map((item) => {
              const Icon = item.icon;
              const badgeCount =
                item.badgeKey === "openIncidents" ? openIncidentsCount : 0;

              const linkNode = (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={onNavigate}
                  className={({ isActive }) =>
                    cn(
                      "group relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-xs font-medium transition-colors",
                      collapsed && "justify-center px-0",
                      isActive
                        ? "bg-[#151f30] text-[#e6edf7] border border-slate-400/18 shadow-xs"
                        : "border border-transparent text-[#8ea2be] hover:bg-[#111929] hover:text-[#e6edf7]"
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-r bg-emerald-400"
                        />
                      )}
                      <Icon
                        className={cn(
                          "h-4 w-4 shrink-0",
                          isActive
                            ? "text-emerald-400"
                            : "text-[#6c7f99] group-hover:text-[#9fb0c8]"
                        )}
                        aria-hidden="true"
                      />
                      {!collapsed && (
                        <span className="flex-1 truncate">{item.label}</span>
                      )}
                      {badgeCount > 0 && !collapsed && (
                        <span className="font-mono-tabular rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300 border border-rose-500/35">
                          {badgeCount}
                        </span>
                      )}
                      {badgeCount > 0 && collapsed && (
                        <span
                          aria-label={`${badgeCount} incidentes abertos`}
                          className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-500"
                        />
                      )}
                    </>
                  )}
                </NavLink>
              );

              if (collapsed) {
                return (
                  <Tooltip key={item.to}>
                    <TooltipTrigger asChild>{linkNode}</TooltipTrigger>
                    <TooltipContent side="right">
                      {item.label}
                      {badgeCount > 0 ? ` (${badgeCount})` : ""}
                    </TooltipContent>
                  </Tooltip>
                );
              }

              return linkNode;
            })}
          </div>
        ))}
      </nav>

      <div className="border-t border-slate-400/12 p-2.5 space-y-1">
        {onToggleCollapse && collapsed && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onToggleCollapse}
                aria-label="Expandir menu lateral"
                className="flex w-full items-center justify-center rounded-md py-2 text-[#6c7f99] transition-colors hover:bg-[#111929] hover:text-[#e6edf7] cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">Expandir menu</TooltipContent>
          </Tooltip>
        )}

        <a
          href="/status"
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-xs font-medium text-[#8ea2be] transition-colors hover:bg-[#111929] hover:text-emerald-300",
            collapsed && "justify-center px-0"
          )}
          title={collapsed ? "Status Público" : undefined}
        >
          <ArrowUpRight className="h-4 w-4 shrink-0 text-[#6c7f99]" aria-hidden="true" />
          {!collapsed && <span className="truncate">Status Público</span>}
        </a>

        <Separator className="my-1" />

        <button
          type="button"
          onClick={onLogout}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-xs font-medium text-[#8ea2be] transition-colors hover:bg-rose-500/10 hover:text-rose-300 cursor-pointer",
            collapsed && "justify-center px-0"
          )}
          title={collapsed ? "Encerrar sessão" : undefined}
        >
          <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
          {!collapsed && <span className="truncate">Sair</span>}
        </button>
      </div>
    </div>
  );
}

export function AppShell() {
  const { logout } = useAuth();
  const { connectionState, lastEventAt } = useRealtimeEvents();
  const location = useLocation();
  const navigate = useNavigate();

  const [collapsed, setCollapsed] = React.useState<boolean>(readInitialCollapsed);
  const [mobileOpen, setMobileOpen] = React.useState(false);

  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: ({ signal }) => adminApi.overview.get(signal),
    refetchInterval: 30_000,
  });

  function toggleCollapse() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
      }
      return next;
    });
  }

  const breadcrumb = resolveRouteBreadcrumb(location.pathname);
  const openIncidentsCount = overviewQuery.data?.summary.openIncidents ?? 0;
  const monitorName = overviewQuery.data?.monitorName ?? "Monitora";

  return (
    <div className="flex min-h-screen w-full bg-transparent">
      <aside
        className={cn(
          "hidden lg:flex lg:flex-col lg:shrink-0 border-r border-slate-400/12 sticky top-0 h-screen transition-[width] duration-200",
          collapsed ? "w-16" : "w-60"
        )}
      >
        <SidebarContent
          collapsed={collapsed}
          openIncidentsCount={openIncidentsCount}
          monitorName={monitorName}
          onToggleCollapse={toggleCollapse}
          onLogout={() => void logout()}
        />
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-64 p-0" hideClose>
          <SheetTitle className="sr-only">Navegação do Monitora</SheetTitle>
          <SidebarContent
            collapsed={false}
            openIncidentsCount={openIncidentsCount}
            monitorName={monitorName}
            onNavigate={() => setMobileOpen(false)}
            onLogout={() => {
              setMobileOpen(false);
              void logout();
            }}
          />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-slate-400/12 bg-[#070b12]/90 px-4 backdrop-blur-md lg:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="Abrir menu de navegação"
            >
              <Menu className="h-4 w-4" />
            </Button>

            <div className="flex min-w-0 items-center gap-1.5 text-xs">
              {breadcrumb.parentTo ? (
                <Link
                  to={breadcrumb.parentTo}
                  className="text-[#6c7f99] transition-colors hover:text-[#cbd7e8]"
                >
                  {breadcrumb.section}
                </Link>
              ) : (
                <span className="hidden sm:inline text-[#6c7f99]">
                  {breadcrumb.section}
                </span>
              )}
              <span
                className={cn(
                  "text-[#4a5b73]",
                  !breadcrumb.parentTo && "hidden sm:inline"
                )}
                aria-hidden="true"
              >
                /
              </span>
              <h1 className="truncate font-semibold tracking-tight text-[#e6edf7]">
                {breadcrumb.title}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <GlobalHealthPill
              overview={overviewQuery.data}
              isLoading={overviewQuery.isLoading}
              isError={overviewQuery.isError}
            />
            <LiveConnectionBadge
              state={connectionState}
              lastEventAt={lastEventAt}
            />
            <Button
              type="button"
              size="xs"
              onClick={() => navigate("/services?new=1")}
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Novo Serviço</span>
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 lg:px-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
