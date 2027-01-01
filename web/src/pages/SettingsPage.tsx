import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Database,
  FileCode2,
  Globe,
  Loader2,
  Pause,
  Play,
  Power,
  RefreshCw,
  Save,
  Settings,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { KeyValueList } from "@/components/telemetry/KeyValueList";
import { RuntimeScopeBadge } from "@/components/telemetry/RuntimeScopeBadge";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { adminApi, ApiClientError } from "@/services/api";

export function SettingsPage() {
  const queryClient = useQueryClient();

  const [monitorName, setMonitorName] = React.useState("");
  const [publicStatusEnabled, setPublicStatusEnabled] = React.useState(true);
  const [publicStatusTitle, setPublicStatusTitle] = React.useState("");

  const [intervalSeconds, setIntervalSeconds] = React.useState("60");
  const [timeoutMs, setTimeoutMs] = React.useState("5000");
  const [failureThreshold, setFailureThreshold] = React.useState("3");
  const [recoveryThreshold, setRecoveryThreshold] = React.useState("2");
  const [cooldownSeconds, setCooldownSeconds] = React.useState("300");

  const [historyRetentionDays, setHistoryRetentionDays] = React.useState("90");
  const [muteCheckErrors, setMuteCheckErrors] = React.useState(false);
  const [defaultSslWarnDays, setDefaultSslWarnDays] = React.useState("14");
  const [permanentFailureCooldownMinutes, setPermanentFailureCooldownMinutes] =
    React.useState("30");

  const [hydrated, setHydrated] = React.useState(false);
  const [pauseConfirmOpen, setPauseConfirmOpen] = React.useState(false);
  const [pruneConfirmOpen, setPruneConfirmOpen] = React.useState(false);
  const [restartConfirmOpen, setRestartConfirmOpen] = React.useState(false);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => adminApi.settings.get(signal),
  });

  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: ({ signal }) => adminApi.overview.get(signal),
  });

  React.useEffect(() => {
    const data = settingsQuery.data;
    if (!data || hydrated) {
      return;
    }
    setMonitorName(data.monitorName);
    setPublicStatusEnabled(data.publicStatusEnabled);
    setPublicStatusTitle(data.publicStatusTitle);

    setIntervalSeconds(String(data.defaults.intervalSeconds));
    setTimeoutMs(String(data.defaults.timeoutMs));
    setFailureThreshold(String(data.defaults.failureThreshold));
    setRecoveryThreshold(String(data.defaults.recoveryThreshold));
    setCooldownSeconds(String(data.defaults.cooldownSeconds));

    setHistoryRetentionDays(String(data.historyRetentionDays));
    setMuteCheckErrors(data.alertPreferences.muteCheckErrors);
    setDefaultSslWarnDays(String(data.alertPreferences.defaultSslWarnDays));
    setPermanentFailureCooldownMinutes(
      String(data.alertPreferences.permanentFailureCooldownMinutes)
    );
    setHydrated(true);
  }, [settingsQuery.data, hydrated]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["settings"] });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["services"] });
    void queryClient.invalidateQueries({ queryKey: ["health"] });
  };

  const saveIdentityMutation = useMutation({
    mutationFn: () =>
      adminApi.settings.update({
        monitorName: monitorName.trim(),
        publicStatusEnabled,
        publicStatusTitle: publicStatusTitle.trim(),
      }),
    onSuccess: () => {
      invalidateAll();
      toast.success("Identidade e Status Público atualizados em tempo real.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao salvar identidade."
      );
    },
  });

  const saveDefaultsMutation = useMutation({
    mutationFn: () =>
      adminApi.settings.update({
        defaults: {
          intervalSeconds: Number(intervalSeconds),
          timeoutMs: Number(timeoutMs),
          failureThreshold: Number(failureThreshold),
          recoveryThreshold: Number(recoveryThreshold),
          cooldownSeconds: Number(cooldownSeconds),
        },
      }),
    onSuccess: () => {
      invalidateAll();
      toast.success("Padrões globais de monitoramento atualizados.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Verifique os valores informados nos padrões."
      );
    },
  });

  const saveRetentionMutation = useMutation({
    mutationFn: () =>
      adminApi.settings.update({
        historyRetentionDays: Number(historyRetentionDays),
        alertPreferences: {
          muteCheckErrors,
          defaultSslWarnDays: Number(defaultSslWarnDays),
          permanentFailureCooldownMinutes: Number(permanentFailureCooldownMinutes),
        },
      }),
    onSuccess: () => {
      invalidateAll();
      toast.success("Política de retenção e preferências de alerta salvas.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao salvar políticas de retenção."
      );
    },
  });

  const pruneMutation = useMutation({
    mutationFn: () => adminApi.settings.prune(),
    onSuccess: (res) => {
      invalidateAll();
      const total =
        res.deletedCheckHistory +
        res.deletedIncidents +
        res.deletedNotifications +
        res.deletedLogs +
        res.deletedDeliveredKeys;
      toast.success(
        total > 0
          ? `Limpeza concluída: ${res.deletedCheckHistory} checagens, ${res.deletedIncidents} incidentes, ${res.deletedNotifications} alertas e ${res.deletedLogs} logs removidos.`
          : "Limpeza concluída: nenhum registro excedeu a política de retenção."
      );
      setPruneConfirmOpen(false);
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao executar limpeza do banco."
      );
    },
  });

  const reloadConfigMutation = useMutation({
    mutationFn: () => adminApi.monitoring.reloadConfig(),
    onSuccess: (res) => {
      invalidateAll();
      if (res.error) {
        toast.error(res.error);
      } else if (res.reloaded) {
        toast.success(
          `Configuração recarregada: ${res.targetCount} alvos (${res.enabledCount} ativos).`
        );
      } else {
        toast.info("Configuração já está sincronizada com o disco (sem alterações).");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao recarregar configuração do disco."
      );
    },
  });

  const globalPauseMutation = useMutation({
    mutationFn: (pause: boolean) =>
      pause ? adminApi.monitoring.pauseAll() : adminApi.monitoring.resumeAll(),
    onSuccess: (res) => {
      invalidateAll();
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
          : "Falha ao alterar estado global."
      );
    },
  });

  const restartMutation = useMutation({
    mutationFn: () => adminApi.settings.restartSystem(),
    onSuccess: () => {
      setRestartConfirmOpen(false);
      toast.success("Reinicialização graciosa solicitada ao processo Monitora.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Reinicialização indisponível."
      );
    },
  });

  if (settingsQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-44 w-full" />
        <Skeleton className="h-44 w-full" />
      </div>
    );
  }

  if (settingsQuery.isError || !settingsQuery.data) {
    return (
      <TelemetryPanel title="Configurações Gerais">
        <EmptyState
          icon={<AlertTriangle className="h-5 w-5 text-amber-400" />}
          title="Não foi possível carregar as configurações"
          description={
            settingsQuery.error instanceof Error
              ? settingsQuery.error.message
              : "Verifique a comunicação com /api/admin/settings."
          }
          action={
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void settingsQuery.refetch()}
            >
              Tentar novamente
            </Button>
          }
        />
      </TelemetryPanel>
    );
  }

  const env = settingsQuery.data.environment;
  const globalPaused = overviewQuery.data?.globalPaused ?? false;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Configurações Gerais
          </h2>
          <p className="text-xs text-[#7c92b0]">
            Diferenciação explícita entre parâmetros em tempo real e variáveis de ambiente do processo
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <RuntimeScopeBadge scope="realtime" />
          <RuntimeScopeBadge scope="restart_required" />
          <RuntimeScopeBadge scope="write_only" />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <TelemetryPanel
          className="lg:col-span-6"
          title="Identidade e Status Público"
          subtitle="Nome da instância e exibição em /status"
          icon={<Globe className="h-4 w-4" />}
          actions={<RuntimeScopeBadge scope="realtime" />}
        >
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="set-monitor-name">Nome da Instância</Label>
              <Input
                id="set-monitor-name"
                value={monitorName}
                onChange={(e) => setMonitorName(e.target.value)}
                placeholder="Monitora"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="set-public-title">Título da Página Pública (/status)</Label>
              <Input
                id="set-public-title"
                value={publicStatusTitle}
                onChange={(e) => setPublicStatusTitle(e.target.value)}
                placeholder="Status dos Serviços"
              />
            </div>

            <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#090d16] px-3.5 py-2.5">
              <div>
                <div className="text-xs font-medium text-[#e6edf7]">
                  Página Pública Habilitada
                </div>
                <div className="text-[11px] text-[#6c7f99]">
                  Controla acesso público a /status e /api/status
                </div>
              </div>
              <Switch
                checked={publicStatusEnabled}
                onCheckedChange={setPublicStatusEnabled}
                aria-label="Página Pública Habilitada"
              />
            </div>

            <Button
              type="button"
              size="sm"
              disabled={saveIdentityMutation.isPending}
              onClick={() => saveIdentityMutation.mutate()}
            >
              {saveIdentityMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Salvar Identidade
            </Button>
          </div>
        </TelemetryPanel>

        <TelemetryPanel
          className="lg:col-span-6"
          title="Padrões Globais de Alvos (defaults)"
          subtitle="Aplicados a serviços sem sobrescrita individual"
          icon={<SlidersHorizontal className="h-4 w-4" />}
          actions={<RuntimeScopeBadge scope="realtime" />}
        >
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="def-interval">Intervalo (s)</Label>
                <Input
                  id="def-interval"
                  type="number"
                  className="font-mono-tabular"
                  value={intervalSeconds}
                  onChange={(e) => setIntervalSeconds(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="def-timeout">Timeout (ms)</Label>
                <Input
                  id="def-timeout"
                  type="number"
                  className="font-mono-tabular"
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="def-fail">Falhas p/ alerta</Label>
                <Input
                  id="def-fail"
                  type="number"
                  className="font-mono-tabular"
                  value={failureThreshold}
                  onChange={(e) => setFailureThreshold(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="def-rec">Sucessos p/ recuperação</Label>
                <Input
                  id="def-rec"
                  type="number"
                  className="font-mono-tabular"
                  value={recoveryThreshold}
                  onChange={(e) => setRecoveryThreshold(e.target.value)}
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="def-cooldown">Cooldown de Alertas (s)</Label>
                <Input
                  id="def-cooldown"
                  type="number"
                  className="font-mono-tabular"
                  value={cooldownSeconds}
                  onChange={(e) => setCooldownSeconds(e.target.value)}
                />
              </div>
            </div>

            <Button
              type="button"
              size="sm"
              disabled={saveDefaultsMutation.isPending}
              onClick={() => saveDefaultsMutation.mutate()}
            >
              {saveDefaultsMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Salvar Padrões
            </Button>
          </div>
        </TelemetryPanel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <TelemetryPanel
          className="lg:col-span-7"
          title="Retenção de Dados e Preferências de Alerta"
          subtitle="Políticas de expurgo SQLite e sensibilidade de notificações"
          icon={<Database className="h-4 w-4" />}
          actions={<RuntimeScopeBadge scope="realtime" />}
        >
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="ret-days">Retenção Histórico (dias)</Label>
                <Input
                  id="ret-days"
                  type="number"
                  min={1}
                  max={3650}
                  className="font-mono-tabular"
                  value={historyRetentionDays}
                  onChange={(e) => setHistoryRetentionDays(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ssl-warn-days">Aviso SSL Padrão (dias)</Label>
                <Input
                  id="ssl-warn-days"
                  type="number"
                  min={1}
                  max={365}
                  className="font-mono-tabular"
                  value={defaultSslWarnDays}
                  onChange={(e) => setDefaultSslWarnDays(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="perm-cooldown">Cooldown Falha Contínua (min)</Label>
                <Input
                  id="perm-cooldown"
                  type="number"
                  min={1}
                  max={10080}
                  className="font-mono-tabular"
                  value={permanentFailureCooldownMinutes}
                  onChange={(e) => setPermanentFailureCooldownMinutes(e.target.value)}
                />
              </div>
            </div>

            <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#090d16] px-3.5 py-2.5">
              <div>
                <div className="text-xs font-medium text-[#e6edf7]">
                  Silenciar alertas de Check Error
                </div>
                <div className="text-[11px] text-[#6c7f99]">
                  Evita notificações quando falhas forem de configuração ou leitura local
                </div>
              </div>
              <Switch
                checked={muteCheckErrors}
                onCheckedChange={setMuteCheckErrors}
                aria-label="Silenciar alertas de Check Error"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                disabled={saveRetentionMutation.isPending}
                onClick={() => saveRetentionMutation.mutate()}
              >
                {saveRetentionMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Salvar Políticas
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setPruneConfirmOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Executar Limpeza Agora
              </Button>
            </div>
          </div>
        </TelemetryPanel>

        <TelemetryPanel
          className="lg:col-span-5"
          title="Controles Operacionais"
          subtitle="Ações diretas sobre o agendador e arquivo de configuração"
          icon={<Settings className="h-4 w-4" />}
          actions={<RuntimeScopeBadge scope="realtime" />}
        >
          <div className="space-y-3 text-xs">
            <div className="rounded-md border border-slate-400/12 bg-[#090d16] p-3.5 flex items-center justify-between gap-3">
              <div>
                <div className="font-medium text-[#e6edf7]">
                  Pausa Global do Monitoramento
                </div>
                <div className="text-[11px] text-[#6c7f99]">
                  {globalPaused
                    ? "Agendador suspenso globalmente"
                    : "Agendador em execução normal"}
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant={globalPaused ? "default" : "warning"}
                onClick={() => setPauseConfirmOpen(true)}
              >
                {globalPaused ? (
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
            </div>

            <div className="rounded-md border border-slate-400/12 bg-[#090d16] p-3.5 flex items-center justify-between gap-3">
              <div>
                <div className="font-medium text-[#e6edf7]">
                  Recarregar targets.json do Disco
                </div>
                <div className="text-[11px] text-[#6c7f99]">
                  Sincroniza edições manuais feitas fora do painel
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={reloadConfigMutation.isPending}
                onClick={() => reloadConfigMutation.mutate()}
              >
                {reloadConfigMutation.isPending ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                Recarregar
              </Button>
            </div>

            {env.allowAdminRestart && (
              <div className="rounded-md border border-rose-500/25 bg-rose-500/6 p-3.5 flex items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-rose-200">
                    Reinicialização Graciosa
                  </div>
                  <div className="text-[11px] text-rose-200/75">
                    Encerra o processo para reinício via gerenciador/Docker
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => setRestartConfirmOpen(true)}
                >
                  <Power className="h-3 w-3" />
                  Reiniciar
                </Button>
              </div>
            )}
          </div>
        </TelemetryPanel>
      </div>

      <TelemetryPanel
        title="Ambiente do Processo (Somente Leitura)"
        subtitle="Variáveis definidas via .env ou container — requerem reinicialização do processo para alteração"
        icon={<FileCode2 className="h-4 w-4" />}
        actions={<RuntimeScopeBadge scope="restart_required" />}
      >
        <div className="space-y-4">
          <KeyValueList
            columns={2}
            items={[
              { label: "Node.js", value: env.nodeVersion, mono: true },
              {
                label: "Servidor HTTP",
                value: `${env.httpHost}:${env.httpPort}`,
                mono: true,
              },
              {
                label: "Trust Proxy",
                value: env.trustProxy ? "Habilitado" : "Desabilitado",
              },
              {
                label: "Alvos em Rede Privada",
                value: env.allowPrivateTargets ? "Permitido" : "Bloqueado (SSRF Guard)",
              },
              { label: "Arquivo de Configuração", value: env.configPath, mono: true },
              { label: "Banco SQLite", value: env.databasePath, mono: true },
              {
                label: "Diretórios de Log Permitidos",
                value: env.allowedLogDirs.join(", ") || "—",
                mono: true,
              },
              {
                label: "Reinício via Painel",
                value: env.allowAdminRestart ? "Permitido" : "Desabilitado",
              },
            ]}
          />

          <div className="rounded-md border border-slate-400/12 bg-[#090d16] p-3 text-[11px] text-[#7c92b0] leading-relaxed">
            Para alterar porta HTTP, política de rede privada ou diretórios permitidos de log,
            edite o arquivo <code className="font-mono-tabular text-[#cbd7e8]">.env</code>{" "}
            e reinicie o serviço (ex.:{" "}
            <code className="font-mono-tabular text-emerald-300">
              .\stop-monitora.ps1; .\start-monitora.ps1
            </code>{" "}
            ou <code className="font-mono-tabular text-emerald-300">docker compose restart</code>).
          </div>
        </div>
      </TelemetryPanel>

      <AlertDialog open={pauseConfirmOpen} onOpenChange={setPauseConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {globalPaused
                ? "Retomar monitoramento global?"
                : "Pausar monitoramento global?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {globalPaused
                ? "Todos os alvos ativos voltarão a ser verificados imediatamente."
                : "As verificações agendadas ficarão suspensas até a retomada manual."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => globalPauseMutation.mutate(!globalPaused)}
              className={
                globalPaused
                  ? "bg-emerald-500 text-[#04120c] hover:bg-emerald-400"
                  : undefined
              }
            >
              Confirmar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={pruneConfirmOpen} onOpenChange={setPruneConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Executar limpeza do banco SQLite agora?</AlertDialogTitle>
            <AlertDialogDescription>
              Serão removidos checagens, incidentes resolvidos, notificações e logs mais antigos
              que {historyRetentionDays} dia(s).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={pruneMutation.isPending}
              onClick={() => pruneMutation.mutate()}
            >
              {pruneMutation.isPending ? "Limpando..." : "Executar Limpeza"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={restartConfirmOpen} onOpenChange={setRestartConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reiniciar o processo Monitora?</AlertDialogTitle>
            <AlertDialogDescription>
              O servidor HTTP será encerrado graciosamente. Certifique-se de que um supervisor
              (Docker, systemd ou PM2) esteja configurado para subir o processo novamente.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={restartMutation.isPending}
              onClick={() => restartMutation.mutate()}
            >
              {restartMutation.isPending ? "Solicitando..." : "Confirmar Reinício"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
