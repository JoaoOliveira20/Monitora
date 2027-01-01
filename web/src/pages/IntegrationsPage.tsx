import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  Link2,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
  Webhook,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { ChannelBadge } from "@/components/telemetry/ChannelBadge";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { RuntimeScopeBadge } from "@/components/telemetry/RuntimeScopeBadge";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatDateTime, formatLatency, formatRelativeTime } from "@/lib/formatters";
import { adminApi, ApiClientError } from "@/services/api";
import type { AdminIntegrationRecord } from "@/types/api";

type EditableChannelType = "discord_webhook" | "telegram";

interface ChannelDialogState {
  open: boolean;
  type: EditableChannelType;
  editing: AdminIntegrationRecord | null;
}

const SLASH_COMMANDS = [
  { command: "/status", description: "Exibe o status atual dos serviços monitorados no Discord" },
  { command: "/pause", description: "Pausa temporariamente o monitoramento de um serviço ou global" },
  { command: "/resume", description: "Retoma o monitoramento pausado imediatamente" },
];

export function IntegrationsPage() {
  const queryClient = useQueryClient();

  const [channelDialog, setChannelDialog] = React.useState<ChannelDialogState>({
    open: false,
    type: "discord_webhook",
    editing: null,
  });
  const [formName, setFormName] = React.useState("");
  const [formEnabled, setFormEnabled] = React.useState(true);
  const [formWebhookUrl, setFormWebhookUrl] = React.useState("");
  const [formBotToken, setFormBotToken] = React.useState("");
  const [formChatId, setFormChatId] = React.useState("");

  const [assignDialog, setAssignDialog] = React.useState<AdminIntegrationRecord | null>(
    null
  );
  const [selectedTargetIds, setSelectedTargetIds] = React.useState<string[]>([]);
  const [deleteDialog, setDeleteDialog] = React.useState<AdminIntegrationRecord | null>(
    null
  );
  const [testingId, setTestingId] = React.useState<string | null>(null);

  const [botEnabled, setBotEnabled] = React.useState(false);
  const [botTokenDraft, setBotTokenDraft] = React.useState("");
  const [botClientId, setBotClientId] = React.useState("");
  const [botGuildId, setBotGuildId] = React.useState("");
  const [botFormDirty, setBotFormDirty] = React.useState(false);

  const integrationsQuery = useQuery({
    queryKey: ["integrations"],
    queryFn: ({ signal }) => adminApi.integrations.list(signal),
    refetchInterval: 30_000,
  });

  const servicesQuery = useQuery({
    queryKey: ["services"],
    queryFn: ({ signal }) => adminApi.services.list(undefined, signal),
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => adminApi.settings.get(signal),
  });

  const overviewQuery = useQuery({
    queryKey: ["overview"],
    queryFn: ({ signal }) => adminApi.overview.get(signal),
  });

  const notificationsQuery = useQuery({
    queryKey: ["notifications"],
    queryFn: ({ signal }) =>
      adminApi.notifications.history({ limit: 50, offset: 0 }, signal),
    refetchInterval: 20_000,
  });

  const discordBot = integrationsQuery.data?.discordBot;

  React.useEffect(() => {
    if (!discordBot || botFormDirty) {
      return;
    }
    setBotEnabled(discordBot.enabled);
    setBotClientId(discordBot.clientId ?? "");
    setBotGuildId(discordBot.guildId ?? "");
  }, [discordBot, botFormDirty]);

  const invalidateIntegrations = () => {
    void queryClient.invalidateQueries({ queryKey: ["integrations"] });
    void queryClient.invalidateQueries({ queryKey: ["services"] });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["notifications"] });
  };

  const saveChannelMutation = useMutation({
    mutationFn: async () => {
      const name = formName.trim();
      if (!name) {
        throw new Error("Informe um nome para a integração.");
      }

      if (channelDialog.editing) {
        if (channelDialog.type === "discord_webhook") {
          return adminApi.integrations.update(channelDialog.editing.id, {
            name,
            enabled: formEnabled,
            ...(formWebhookUrl.trim() ? { webhookUrl: formWebhookUrl.trim() } : {}),
          });
        }
        return adminApi.integrations.update(channelDialog.editing.id, {
          name,
          enabled: formEnabled,
          ...(formBotToken.trim() ? { botToken: formBotToken.trim() } : {}),
          ...(formChatId.trim() ? { chatId: formChatId.trim() } : {}),
        });
      }

      if (channelDialog.type === "discord_webhook") {
        if (!formWebhookUrl.trim()) {
          throw new Error("Informe a URL do Webhook do Discord.");
        }
        return adminApi.integrations.create({
          type: "discord_webhook",
          name,
          enabled: formEnabled,
          webhookUrl: formWebhookUrl.trim(),
        });
      }

      if (!formBotToken.trim() || !formChatId.trim()) {
        throw new Error("Informe o Bot Token e o Chat ID do Telegram.");
      }
      return adminApi.integrations.create({
        type: "telegram",
        name,
        enabled: formEnabled,
        botToken: formBotToken.trim(),
        chatId: formChatId.trim(),
      });
    },
    onSuccess: (saved) => {
      invalidateIntegrations();
      toast.success(`Integração "${saved.name}" salva com sucesso.`);
      setChannelDialog((prev) => ({ ...prev, open: false }));
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError || error instanceof Error
          ? error.message
          : "Falha ao salvar integração."
      );
    },
  });

  const testChannelMutation = useMutation({
    mutationFn: (id: string) => adminApi.integrations.test(id),
    onMutate: (id) => setTestingId(id),
    onSuccess: (res) => {
      invalidateIntegrations();
      if (res.success) {
        toast.success(`Teste enviado com sucesso (${formatLatency(res.durationMs)}).`);
      } else {
        toast.error(res.error ?? "Falha no teste de envio.");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Erro ao testar integração."
      );
    },
    onSettled: () => setTestingId(null),
  });

  const assignTargetsMutation = useMutation({
    mutationFn: ({ id, targetIds }: { id: string; targetIds: string[] }) =>
      adminApi.integrations.setTargets(id, targetIds),
    onSuccess: (updated) => {
      invalidateIntegrations();
      toast.success(
        `Serviços vinculados a "${updated.name}" atualizados (${updated.assignedTargetIds.length}).`
      );
      setAssignDialog(null);
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao atualizar vínculos de serviços."
      );
    },
  });

  const deleteChannelMutation = useMutation({
    mutationFn: (id: string) => adminApi.integrations.remove(id),
    onSuccess: () => {
      invalidateIntegrations();
      toast.success("Integração removida.");
      setDeleteDialog(null);
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao excluir integração."
      );
    },
  });

  const saveBotMutation = useMutation({
    mutationFn: () =>
      adminApi.integrations.updateDiscordBot({
        enabled: botEnabled,
        ...(botTokenDraft.trim() ? { botToken: botTokenDraft.trim() } : {}),
        clientId: botClientId.trim() || null,
        guildId: botGuildId.trim() || null,
      }),
    onSuccess: () => {
      setBotTokenDraft("");
      setBotFormDirty(false);
      invalidateIntegrations();
      toast.success("Configuração do Bot Discord atualizada.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao salvar configuração do Bot Discord."
      );
    },
  });

  const reconnectBotMutation = useMutation({
    mutationFn: () => adminApi.integrations.reconnectDiscordBot(),
    onSuccess: (status) => {
      invalidateIntegrations();
      toast.success(
        status.connected
          ? `Bot reconectado (${status.botTag ?? "online"}).`
          : "Reconexão solicitada ao Bot Discord."
      );
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao reconectar bot."
      );
    },
  });

  const testBotMutation = useMutation({
    mutationFn: () => adminApi.integrations.testDiscordBot(),
    onSuccess: (res) => {
      invalidateIntegrations();
      if (res.success) {
        toast.success(
          `Bot operacional: ${res.botTag ?? "Discord"} (${res.guildCount} servidor(es)).`
        );
      } else {
        toast.error(res.error ?? "Bot Discord não respondeu ao teste.");
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError ? error.message : "Falha ao testar bot."
      );
    },
  });

  const defaultChannelMutation = useMutation({
    mutationFn: (defaultIntegrationId: string | null) =>
      adminApi.settings.update({
        alertPreferences: { defaultIntegrationId },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      toast.success("Canal padrão de alertas atualizado.");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiClientError
          ? error.message
          : "Falha ao salvar canal padrão."
      );
    },
  });

  function openCreateChannel(type: EditableChannelType) {
    setFormName("");
    setFormEnabled(true);
    setFormWebhookUrl("");
    setFormBotToken("");
    setFormChatId("");
    setChannelDialog({ open: true, type, editing: null });
  }

  function openEditChannel(record: AdminIntegrationRecord) {
    const type: EditableChannelType =
      record.type === "telegram" ? "telegram" : "discord_webhook";
    setFormName(record.name);
    setFormEnabled(record.enabled);
    setFormWebhookUrl("");
    setFormBotToken("");
    setFormChatId("");
    setChannelDialog({ open: true, type, editing: record });
  }

  function openAssignDialog(record: AdminIntegrationRecord) {
    setSelectedTargetIds([...record.assignedTargetIds]);
    setAssignDialog(record);
  }

  const allIntegrations = integrationsQuery.data?.integrations ?? [];
  const discordWebhooks = allIntegrations.filter((i) => i.type === "discord_webhook");
  const telegramChannels = allIntegrations.filter((i) => i.type === "telegram");
  const storedChannels = allIntegrations.filter(
    (i) => i.source === "stored" && (i.type === "discord_webhook" || i.type === "telegram")
  );
  const allTargets = servicesQuery.data?.targets ?? [];

  function renderChannelList(
    items: AdminIntegrationRecord[],
    type: EditableChannelType
  ) {
    if (integrationsQuery.isLoading) {
      return (
        <div className="p-4 space-y-2.5">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      );
    }

    if (items.length === 0) {
      return (
        <EmptyState
          compact
          icon={
            type === "discord_webhook" ? (
              <Webhook className="h-4 w-4" />
            ) : (
              <Send className="h-4 w-4" />
            )
          }
          title={
            type === "discord_webhook"
              ? "Nenhum Webhook Discord configurado"
              : "Nenhum canal Telegram configurado"
          }
          description="Adicione um canal criptografado no banco para associá-lo aos seus serviços."
          action={
            <Button size="xs" onClick={() => openCreateChannel(type)}>
              <Plus className="h-3.5 w-3.5" />
              {type === "discord_webhook" ? "Novo Webhook Discord" : "Novo Canal Telegram"}
            </Button>
          }
        />
      );
    }

    return (
      <div className="divide-y divide-slate-400/10">
        {items.map((item) => {
          const isEnv = item.source === "env";
          const hasAssigned = item.assignedTargetIds.length > 0;
          const isTesting = testingId === item.id;
          return (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ChannelBadge channel={item.type} />
                  <span className="font-semibold text-[#e6edf7]">{item.name}</span>
                  <Badge variant={isEnv ? "secondary" : "info"} className="text-[10px]">
                    {isEnv ? ".env" : "SQLite AES-256"}
                  </Badge>
                  {!item.enabled && (
                    <Badge variant="muted" className="text-[10px]">
                      Desativado
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-tabular text-[11px] text-[#6c7f99]">
                  <span>Credencial: {item.secretHint ?? "oculta"}</span>
                  <span>
                    {item.assignedTargetIds.length}{" "}
                    {item.assignedTargetIds.length === 1
                      ? "serviço vinculado"
                      : "serviços vinculados"}
                  </span>
                  {item.lastTestedAt && (
                    <span
                      className={
                        item.lastTestOk ? "text-emerald-300/90" : "text-rose-300/90"
                      }
                    >
                      Último teste: {item.lastTestOk ? "OK" : "Falha"} (
                      {formatRelativeTime(item.lastTestedAt)})
                    </span>
                  )}
                </div>
                {item.lastTestError && (
                  <p className="font-mono-tabular text-[11px] text-rose-300/85">
                    {item.lastTestError}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isTesting}
                  onClick={() => testChannelMutation.mutate(item.id)}
                >
                  {isTesting ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Send className="h-3 w-3" />
                  )}
                  Testar envio
                </Button>

                {!isEnv && (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => openAssignDialog(item)}
                    >
                      <Link2 className="h-3 w-3" />
                      Serviços ({item.assignedTargetIds.length})
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      title="Editar"
                      onClick={() => openEditChannel(item)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      title={
                        hasAssigned
                          ? "Remova os serviços vinculados antes de excluir"
                          : "Excluir integração"
                      }
                      disabled={hasAssigned}
                      onClick={() => setDeleteDialog(item)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-rose-300" />
                    </Button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-[#e6edf7]">
            Integrações e Alertas
          </h2>
          <p className="text-xs text-[#7c92b0]">
            Credenciais armazenadas com criptografia AES-256-GCM (somente escrita)
          </p>
        </div>
        <div className="flex items-center gap-2">
          <RuntimeScopeBadge scope="write_only" />
          <RuntimeScopeBadge scope="realtime" />
        </div>
      </div>

      {integrationsQuery.isError && (
        <div className="rounded-md border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>Falha ao carregar integrações de /api/admin/integrations.</span>
        </div>
      )}

      <Tabs defaultValue="channels">
        <TabsList>
          <TabsTrigger value="channels">
            Webhooks e Telegram ({discordWebhooks.length + telegramChannels.length})
          </TabsTrigger>
          <TabsTrigger value="bot">Bot Discord</TabsTrigger>
          <TabsTrigger value="preferences">Preferências e Matriz</TabsTrigger>
          <TabsTrigger value="history">
            Histórico de Entregas ({notificationsQuery.data?.total ?? 0})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="channels" className="space-y-4">
          <TelemetryPanel
            title="Webhooks do Discord"
            subtitle="Envio instantâneo de embeds ricos de incidente e recuperação"
            icon={<MessageSquare className="h-4 w-4" />}
            noPadding
            actions={
              <Button
                type="button"
                size="xs"
                onClick={() => openCreateChannel("discord_webhook")}
              >
                <Plus className="h-3.5 w-3.5" />
                Novo Webhook
              </Button>
            }
          >
            {renderChannelList(discordWebhooks, "discord_webhook")}
          </TelemetryPanel>

          <TelemetryPanel
            title="Canais Telegram"
            subtitle="Notificações via Telegram Bot API para grupos ou chats privados"
            icon={<Send className="h-4 w-4" />}
            noPadding
            actions={
              <Button
                type="button"
                size="xs"
                onClick={() => openCreateChannel("telegram")}
              >
                <Plus className="h-3.5 w-3.5" />
                Novo Telegram
              </Button>
            }
          >
            {renderChannelList(telegramChannels, "telegram")}
          </TelemetryPanel>
        </TabsContent>

        <TabsContent value="bot" className="space-y-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <TelemetryPanel
              className="lg:col-span-7"
              title="Configuração do Bot Discord"
              subtitle="Comandos slash interativos e controle operacional"
              icon={<Bot className="h-4 w-4" />}
              actions={
                discordBot && (
                  <Badge
                    variant={
                      discordBot.connected
                        ? "operational"
                        : discordBot.status === "error"
                          ? "outage"
                          : discordBot.enabled
                            ? "degraded"
                            : "muted"
                    }
                  >
                    {discordBot.connected
                      ? `Online · ${discordBot.botTag ?? "Bot"}`
                      : discordBot.status}
                  </Badge>
                )
              }
            >
              <div className="space-y-4">
                {discordBot?.lastError && (
                  <div className="rounded-md border border-rose-500/30 bg-rose-500/10 p-3 font-mono-tabular text-[11px] text-rose-200">
                    {discordBot.lastError}
                  </div>
                )}

                <div className="flex items-center justify-between rounded-md border border-slate-400/14 bg-[#090d16] px-3.5 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-[#e6edf7]">
                      Ativar Bot Discord
                    </div>
                    <div className="text-[11px] text-[#6c7f99]">
                      Origem atual: {discordBot?.source ?? "none"} ·{" "}
                      {discordBot?.guildCount ?? 0} servidor(es) conectado(s)
                    </div>
                  </div>
                  <Switch
                    checked={botEnabled}
                    onCheckedChange={(checked) => {
                      setBotEnabled(checked);
                      setBotFormDirty(true);
                    }}
                    aria-label="Ativar Bot Discord"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="discord-bot-token">Bot Token (somente escrita)</Label>
                    {discordBot?.tokenHint && (
                      <span className="font-mono-tabular text-[11px] text-[#6c7f99]">
                        Atual: {discordBot.tokenHint}
                      </span>
                    )}
                  </div>
                  <Input
                    id="discord-bot-token"
                    type="password"
                    className="font-mono-tabular"
                    placeholder="Deixe vazio para manter o token atual"
                    value={botTokenDraft}
                    onChange={(e) => {
                      setBotTokenDraft(e.target.value);
                      setBotFormDirty(true);
                    }}
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="discord-client-id">Application / Client ID</Label>
                    <Input
                      id="discord-client-id"
                      className="font-mono-tabular"
                      placeholder="Opcional"
                      value={botClientId}
                      onChange={(e) => {
                        setBotClientId(e.target.value);
                        setBotFormDirty(true);
                      }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="discord-guild-id">Guild ID (Servidor)</Label>
                    <Input
                      id="discord-guild-id"
                      className="font-mono-tabular"
                      placeholder="Opcional"
                      value={botGuildId}
                      onChange={(e) => {
                        setBotGuildId(e.target.value);
                        setBotFormDirty(true);
                      }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    disabled={saveBotMutation.isPending}
                    onClick={() => saveBotMutation.mutate()}
                  >
                    {saveBotMutation.isPending && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    Salvar
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={reconnectBotMutation.isPending}
                    onClick={() => reconnectBotMutation.mutate()}
                  >
                    {reconnectBotMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    Reconectar
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={testBotMutation.isPending}
                    onClick={() => testBotMutation.mutate()}
                  >
                    {testBotMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    Testar
                  </Button>
                </div>
              </div>
            </TelemetryPanel>

            <TelemetryPanel
              className="lg:col-span-5"
              title="Comandos Slash Disponíveis"
              subtitle="Operação direta pelo servidor Discord"
              icon={<Terminal className="h-4 w-4" />}
              noPadding
            >
              <div className="divide-y divide-slate-400/10">
                {SLASH_COMMANDS.map((item) => (
                  <div key={item.command} className="px-4 py-3 text-xs space-y-1">
                    <div className="font-mono-tabular font-semibold text-violet-300">
                      {item.command}
                    </div>
                    <p className="text-[11px] text-[#7c92b0]">{item.description}</p>
                  </div>
                ))}
              </div>
            </TelemetryPanel>
          </div>
        </TabsContent>

        <TabsContent value="preferences" className="space-y-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <TelemetryPanel
              className="lg:col-span-5"
              title="Preferências de Roteamento"
              subtitle="Canal padrão sugerido e fila de reenvio"
              icon={<Bell className="h-4 w-4" />}
            >
              <div className="space-y-4 text-xs">
                <div className="space-y-1.5">
                  <Label>Canal Padrão de Alertas</Label>
                  <Select
                    value={
                      settingsQuery.data?.alertPreferences.defaultIntegrationId ?? "__none__"
                    }
                    onValueChange={(value) =>
                      defaultChannelMutation.mutate(value === "__none__" ? null : value)
                    }
                    disabled={defaultChannelMutation.isPending}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Nenhum canal padrão" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">Nenhum (definir por serviço)</SelectItem>
                      {storedChannels.map((ch) => (
                        <SelectItem key={ch.id} value={ch.id}>
                          {ch.name} ({ch.type === "discord_webhook" ? "Discord" : "Telegram"})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="rounded-md border border-slate-400/12 bg-[#090d16] p-3 flex items-center justify-between">
                  <div>
                    <div className="font-medium text-[#e6edf7]">Fila de Reenvio</div>
                    <div className="text-[11px] text-[#6c7f99]">
                      Entregas pendentes aguardando retry automático
                    </div>
                  </div>
                  <span className="font-mono-tabular text-base font-semibold text-amber-300">
                    {overviewQuery.data?.summary.pendingDeliveries ?? 0}
                  </span>
                </div>
              </div>
            </TelemetryPanel>

            <TelemetryPanel
              className="lg:col-span-7"
              title="Matriz de Roteamento por Serviço"
              subtitle="Canais vinculados a cada alvo monitorado"
              noPadding
            >
              {allTargets.length === 0 ? (
                <EmptyState
                  compact
                  title="Nenhum serviço cadastrado"
                  description="Cadastre serviços para visualizar seus canais de alerta."
                />
              ) : (
                <div className="divide-y divide-slate-400/10 max-h-[340px] overflow-y-auto">
                  {allTargets.map((target) => {
                    const matched = allIntegrations.filter((ch) =>
                      target.integrationIds.includes(ch.id)
                    );
                    return (
                      <div
                        key={target.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <TargetTypeBadge type={target.type} />
                          <span className="truncate font-medium text-[#e6edf7]">
                            {target.name}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {matched.map((ch) => (
                            <ChannelBadge
                              key={ch.id}
                              channel={ch.type}
                              label={ch.name}
                            />
                          ))}
                          {target.hasDiscordWebhookEnv && (
                            <ChannelBadge channel="discord" label="Discord (.env)" />
                          )}
                          {target.hasTelegramEnv && (
                            <ChannelBadge channel="telegram" label="Telegram (.env)" />
                          )}
                          {matched.length === 0 &&
                            !target.hasDiscordWebhookEnv &&
                            !target.hasTelegramEnv && (
                              <Badge variant="muted" className="text-[10px]">
                                Sem canal
                              </Badge>
                            )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </TelemetryPanel>
          </div>
        </TabsContent>

        <TabsContent value="history">
          <TelemetryPanel
            title="Histórico de Entregas de Alertas"
            subtitle="Últimas 50 notificações registradas no SQLite"
            noPadding
          >
            {notificationsQuery.isLoading ? (
              <div className="p-4 space-y-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : (notificationsQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState
                compact
                title="Nenhuma notificação registrada ainda"
                description="Envie um teste ou aguarde eventos de alerta para acompanhar o histórico."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-400/12 bg-[#0c121e] text-[10px] font-semibold uppercase tracking-wider text-[#6c7f99]">
                      <th className="px-4 py-2">Data / Hora</th>
                      <th className="px-3 py-2">Canal</th>
                      <th className="px-3 py-2">Evento</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-4 py-2">Mensagem / Erro</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-400/10">
                    {(notificationsQuery.data?.items ?? []).map((entry) => {
                      const ok =
                        entry.status === "sent" || entry.status === "test_ok";
                      return (
                        <tr key={entry.id} className="hover:bg-[#151f30]/40">
                          <td className="px-4 py-2 font-mono-tabular text-[11px] text-[#9fb0c8] whitespace-nowrap">
                            {formatDateTime(entry.createdAt)}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap text-[#e6edf7]">
                            {entry.channelName}
                          </td>
                          <td className="px-3 py-2 font-mono-tabular text-[11px] text-[#cbd7e8] whitespace-nowrap">
                            {entry.eventType}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <Badge
                              variant={
                                ok
                                  ? "operational"
                                  : entry.status === "retrying"
                                    ? "degraded"
                                    : "outage"
                              }
                            >
                              {ok ? (
                                <CheckCircle2 className="h-3 w-3" />
                              ) : (
                                <XCircle className="h-3 w-3" />
                              )}
                              {entry.status}
                            </Badge>
                          </td>
                          <td className="px-4 py-2 text-[11px] text-[#9fb0c8] max-w-md truncate">
                            {entry.error ?? entry.message}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </TelemetryPanel>
        </TabsContent>
      </Tabs>

      <Dialog
        open={channelDialog.open}
        onOpenChange={(open) => setChannelDialog((prev) => ({ ...prev, open }))}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {channelDialog.editing
                ? `Editar ${
                    channelDialog.type === "discord_webhook"
                      ? "Webhook Discord"
                      : "Canal Telegram"
                  }`
                : channelDialog.type === "discord_webhook"
                  ? "Novo Webhook Discord"
                  : "Novo Canal Telegram"}
            </DialogTitle>
            <DialogDescription>
              Credenciais são criptografadas com AES-256-GCM e nunca retornadas em texto plano.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3.5 py-1">
            <div className="space-y-1.5">
              <Label htmlFor="ch-name">Nome da Integração</Label>
              <Input
                id="ch-name"
                placeholder={
                  channelDialog.type === "discord_webhook"
                    ? "Ex.: Discord Alertas Produção"
                    : "Ex.: Telegram Plantão SRE"
                }
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
              />
            </div>

            {channelDialog.type === "discord_webhook" ? (
              <div className="space-y-1.5">
                <Label htmlFor="ch-webhook">
                  URL do Webhook Discord (somente escrita)
                </Label>
                <Input
                  id="ch-webhook"
                  type="password"
                  className="font-mono-tabular"
                  placeholder={
                    channelDialog.editing
                      ? "Deixe vazio para manter a URL atual"
                      : "https://discord.com/api/webhooks/..."
                  }
                  value={formWebhookUrl}
                  onChange={(e) => setFormWebhookUrl(e.target.value)}
                />
                {channelDialog.editing?.secretHint && (
                  <p className="font-mono-tabular text-[11px] text-[#6c7f99]">
                    Salvo atualmente: {channelDialog.editing.secretHint}
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="ch-tg-token">Bot Token Telegram (somente escrita)</Label>
                  <Input
                    id="ch-tg-token"
                    type="password"
                    className="font-mono-tabular"
                    placeholder={
                      channelDialog.editing
                        ? "Deixe vazio para manter o token atual"
                        : "123456789:AA..."
                    }
                    value={formBotToken}
                    onChange={(e) => setFormBotToken(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ch-tg-chat">
                    {channelDialog.editing ? "Chat ID (somente escrita)" : "Chat ID"}
                  </Label>
                  <Input
                    id="ch-tg-chat"
                    className="font-mono-tabular"
                    placeholder={
                      channelDialog.editing
                        ? "Deixe em branco para manter o Chat ID atual"
                        : "-1001234567890 ou @canal"
                    }
                    value={formChatId}
                    onChange={(e) => setFormChatId(e.target.value)}
                  />
                  {channelDialog.editing && (
                    <p className="text-[11px] text-[#6c7f99]">
                      Deixe em branco para manter o Chat ID atual
                      {channelDialog.editing.secretHint
                        ? ` (${channelDialog.editing.secretHint})`
                        : "."}
                    </p>
                  )}
                </div>
              </>
            )}

            <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#090d16] px-3 py-2">
              <span className="text-xs text-[#cbd7e8]">Integração ativa</span>
              <Switch
                checked={formEnabled}
                onCheckedChange={setFormEnabled}
                aria-label="Integração ativa"
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setChannelDialog((prev) => ({ ...prev, open: false }))}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saveChannelMutation.isPending}
              onClick={() => saveChannelMutation.mutate()}
            >
              {saveChannelMutation.isPending && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              )}
              Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(assignDialog)}
        onOpenChange={(open) => {
          if (!open) {
            setAssignDialog(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Vincular Serviços — {assignDialog?.name}
            </DialogTitle>
            <DialogDescription>
              Selecione quais serviços devem disparar alertas através deste canal.
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-72 overflow-y-auto space-y-1.5 py-1">
            {allTargets.length === 0 ? (
              <p className="text-xs text-[#7c92b0]">
                Nenhum serviço cadastrado no momento.
              </p>
            ) : (
              allTargets.map((target) => {
                const checked = selectedTargetIds.includes(target.id);
                return (
                  <button
                    key={target.id}
                    type="button"
                    onClick={() =>
                      setSelectedTargetIds((prev) =>
                        prev.includes(target.id)
                          ? prev.filter((item) => item !== target.id)
                          : [...prev, target.id]
                      )
                    }
                    className={`flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2 text-left text-xs transition-colors cursor-pointer ${
                      checked
                        ? "border-emerald-500/45 bg-emerald-500/10"
                        : "border-slate-400/14 bg-[#090d16] hover:border-slate-400/28"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <TargetTypeBadge type={target.type} />
                      <span className="truncate font-medium text-[#e6edf7]">
                        {target.name}
                      </span>
                    </div>
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                        checked
                          ? "border-emerald-400 bg-emerald-500 text-[#04120c]"
                          : "border-slate-400/30"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setAssignDialog(null)}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={assignTargetsMutation.isPending}
              onClick={() => {
                if (assignDialog) {
                  assignTargetsMutation.mutate({
                    id: assignDialog.id,
                    targetIds: selectedTargetIds,
                  });
                }
              }}
            >
              {assignTargetsMutation.isPending && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              )}
              Salvar Vínculos
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deleteDialog)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteDialog(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Excluir integração "{deleteDialog?.name}"?
            </AlertDialogTitle>
            <AlertDialogDescription>
              As credenciais criptografadas serão removidas permanentemente do banco de dados local.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteChannelMutation.isPending}
              onClick={() => {
                if (deleteDialog) {
                  deleteChannelMutation.mutate(deleteDialog.id);
                }
              }}
            >
              {deleteChannelMutation.isPending ? "Excluindo..." : "Confirmar Exclusão"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
