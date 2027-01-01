import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ChannelBadge } from "@/components/telemetry/ChannelBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  buildTargetPayload,
  createDefaultFormValues,
  serviceFormSchema,
  slugifyTargetId,
  targetDetailToFormValues,
  type ServiceFormValues,
} from "@/schemas/service";
import { adminApi, ApiClientError } from "@/services/api";
import type {
  AdminIntegrationRecord,
  AdminTargetDetail,
  TargetDefaults,
  TargetType,
} from "@/types/api";

export interface ServiceFormSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingTarget?: AdminTargetDetail | null;
  defaults?: TargetDefaults;
  onSaved?: (saved: AdminTargetDetail) => void;
}

const TARGET_TYPE_CARDS: Array<{
  type: TargetType;
  label: string;
  description: string;
  icon: typeof Globe;
}> = [
  {
    type: "http",
    label: "HTTP / HTTPS",
    description: "Disponibilidade e latência de endpoints web e APIs",
    icon: Globe,
  },
  {
    type: "ssl",
    label: "Certificado SSL",
    description: "Validade, cadeia TLS e aviso prévio de expiração",
    icon: ShieldCheck,
  },
  {
    type: "log",
    label: "Monitor de Logs",
    description: "Detecção contínua de padrões críticos em arquivos",
    icon: FileText,
  },
  {
    type: "host",
    label: "Métricas de Host",
    description: "CPU, RAM e Disco via Prometheus / Node Exporter",
    icon: Cpu,
  },
];

function extractEnvConfigString(
  record: AdminIntegrationRecord,
  keys: string[]
): string | null {
  for (const key of keys) {
    const val = record.config[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function ServiceFormSheet({
  open,
  onOpenChange,
  editingTarget,
  defaults,
  onSaved,
}: ServiceFormSheetProps) {
  const isEditing = Boolean(editingTarget);
  const queryClient = useQueryClient();

  const [idManuallyEdited, setIdManuallyEdited] = React.useState(false);
  const [patternDraft, setPatternDraft] = React.useState("");
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [showEnvChannels, setShowEnvChannels] = React.useState(false);
  const [showJsonPreview, setShowJsonPreview] = React.useState(false);
  const [serverError, setServerError] = React.useState<{
    message: string;
    details?: Record<string, string[]>;
  } | null>(null);

  const integrationsQuery = useQuery({
    queryKey: ["integrations"],
    queryFn: ({ signal }) => adminApi.integrations.list(signal),
    enabled: open,
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => adminApi.settings.get(signal),
    enabled: open,
  });

  const resolvedDefaults = defaults ?? settingsQuery.data?.defaults;
  const appliedCreateDefaultsRef = React.useRef(false);

  const form = useForm<ServiceFormValues>({
    resolver: zodResolver(serviceFormSchema),
    defaultValues: createDefaultFormValues("http"),
  });

  const watchedValues = form.watch();
  const currentType = watchedValues.type;
  const currentUrlMode = watchedValues.urlMode;

  React.useEffect(() => {
    if (!open) {
      appliedCreateDefaultsRef.current = false;
      return;
    }
    setServerError(null);
    setPatternDraft("");
    setShowJsonPreview(false);

    if (editingTarget) {
      const next = targetDetailToFormValues(editingTarget, resolvedDefaults);
      form.reset(next);
      setIdManuallyEdited(true);
      setShowAdvanced(
        Boolean(
          next.intervalSeconds ||
            next.timeoutMs ||
            next.failureThreshold ||
            next.recoveryThreshold ||
            next.cooldownSeconds
        )
      );
      setShowEnvChannels(
        Boolean(
          next.discordWebhookEnv ||
            next.telegramBotTokenEnv ||
            next.telegramChatIdEnv
        )
      );
    } else {
      form.reset(createDefaultFormValues("http"));
      appliedCreateDefaultsRef.current = false;
      setIdManuallyEdited(false);
      setShowAdvanced(false);
      setShowEnvChannels(false);
    }
  }, [open, editingTarget, resolvedDefaults, form]);

  const storedIntegrations = React.useMemo(
    () =>
      (integrationsQuery.data?.integrations ?? []).filter(
        (item) =>
          item.source === "stored" &&
          (item.type === "discord_webhook" || item.type === "telegram")
      ),
    [integrationsQuery.data]
  );

  React.useEffect(() => {
    if (!open || editingTarget || appliedCreateDefaultsRef.current) {
      return;
    }
    const alertPreferences = settingsQuery.data?.alertPreferences;
    if (!alertPreferences) {
      return;
    }

    const defaultWarnDays = String(alertPreferences.defaultSslWarnDays);
    if (form.getValues("warnDaysBeforeExpiry") === "14") {
      form.setValue("warnDaysBeforeExpiry", defaultWarnDays, {
        shouldDirty: false,
      });
    }

    const defaultId = alertPreferences.defaultIntegrationId;
    if (defaultId) {
      if (integrationsQuery.isLoading) {
        return;
      }
      const exists = storedIntegrations.some((item) => item.id === defaultId);
      if (exists && form.getValues("integrationIds").length === 0) {
        form.setValue("integrationIds", [defaultId], { shouldDirty: false });
      }
    }

    appliedCreateDefaultsRef.current = true;
  }, [
    open,
    editingTarget,
    settingsQuery.data,
    integrationsQuery.isLoading,
    storedIntegrations,
    form,
  ]);

  const envIntegrations = React.useMemo(
    () =>
      (integrationsQuery.data?.integrations ?? []).filter(
        (item) =>
          item.source === "env" &&
          (item.type === "discord_webhook" || item.type === "telegram")
      ),
    [integrationsQuery.data]
  );

  const saveMutation = useMutation({
    mutationFn: async (values: ServiceFormValues) => {
      if (isEditing && editingTarget) {
        const patch = buildTargetPayload(values, true);
        return adminApi.services.update(editingTarget.id, patch);
      }
      const payload = buildTargetPayload(values, false);
      return adminApi.services.create(payload);
    },
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: ["services"] });
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["service", saved.id] });
      toast.success(
        isEditing
          ? `Serviço "${saved.name}" atualizado com sucesso.`
          : `Serviço "${saved.name}" criado e ativado no agendador.`
      );
      onSaved?.(saved);
      onOpenChange(false);
    },
    onError: (error) => {
      if (error instanceof ApiClientError) {
        setServerError({
          message: error.message,
          details: error.details,
        });
        toast.error(error.message);
      } else {
        setServerError({
          message: "Falha inesperada ao salvar o serviço.",
        });
        toast.error("Falha inesperada ao salvar o serviço.");
      }
    },
  });

  function handleSelectType(nextType: TargetType) {
    if (isEditing || nextType === currentType) {
      return;
    }
    form.setValue("type", nextType, { shouldValidate: false });
    form.setValue("public", nextType === "http" || nextType === "ssl");
    if (nextType === "ssl" && !form.getValues("intervalSeconds")) {
      form.setValue("intervalSeconds", "3600");
    } else if (nextType !== "ssl" && form.getValues("intervalSeconds") === "3600") {
      form.setValue("intervalSeconds", "");
    }
  }

  function handleNameChange(value: string) {
    form.setValue("name", value, { shouldDirty: true });
    if (!isEditing && !idManuallyEdited) {
      form.setValue("id", slugifyTargetId(value), { shouldValidate: false });
    }
  }

  function handleAddPattern() {
    const trimmed = patternDraft.trim();
    if (!trimmed) {
      return;
    }
    const existing = form.getValues("patterns");
    if (!existing.includes(trimmed)) {
      form.setValue("patterns", [...existing, trimmed], { shouldValidate: true });
    }
    setPatternDraft("");
  }

  function handleRemovePattern(patternToRemove: string) {
    const existing = form.getValues("patterns");
    form.setValue(
      "patterns",
      existing.filter((item) => item !== patternToRemove),
      { shouldValidate: true }
    );
  }

  function toggleStoredIntegration(id: string) {
    const current = form.getValues("integrationIds");
    const next = current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id];
    form.setValue("integrationIds", next, { shouldValidate: true });
  }

  function toggleEnvIntegration(record: AdminIntegrationRecord) {
    if (record.type === "discord_webhook") {
      const envName =
        extractEnvConfigString(record, ["envVar", "webhookEnv", "discordWebhookEnv"]) ??
        record.name;
      const current = form.getValues("discordWebhookEnv");
      form.setValue("discordWebhookEnv", current === envName ? "" : envName, {
        shouldValidate: true,
      });
    } else if (record.type === "telegram") {
      const tokenEnv =
        extractEnvConfigString(record, [
          "tokenEnvVar",
          "tokenEnv",
          "botTokenEnv",
          "telegramBotTokenEnv",
        ]) ?? "TELEGRAM_BOT_TOKEN";
      const chatEnv =
        extractEnvConfigString(record, [
          "chatIdEnvVar",
          "chatIdEnv",
          "telegramChatIdEnv",
        ]) ?? "TELEGRAM_CHAT_ID";
      const isSelected =
        form.getValues("telegramBotTokenEnv") === tokenEnv &&
        form.getValues("telegramChatIdEnv") === chatEnv;
      form.setValue("telegramBotTokenEnv", isSelected ? "" : tokenEnv, {
        shouldValidate: true,
      });
      form.setValue("telegramChatIdEnv", isSelected ? "" : chatEnv, {
        shouldValidate: true,
      });
    }
  }

  const previewJson = React.useMemo(
    () => JSON.stringify(buildTargetPayload(watchedValues, isEditing), null, 2),
    [watchedValues, isEditing]
  );

  const errors = form.formState.errors;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>
            {isEditing ? `Editar Serviço — ${editingTarget?.name}` : "Novo Serviço Monitorado"}
          </SheetTitle>
          <SheetDescription>
            {isEditing
              ? "As alterações são aplicadas imediatamente no agendador e salvas no arquivo de configuração."
              : "Configure um alvo HTTP, SSL, Log ou Host com alertas em tempo real."}
          </SheetDescription>
        </SheetHeader>

        <form
          id="monitora-service-form"
          onSubmit={form.handleSubmit((values) => {
            setServerError(null);
            saveMutation.mutate(values);
          })}
          className="flex flex-1 flex-col overflow-hidden"
        >
          <SheetBody className="space-y-6">
            {serverError && (
              <div
                role="alert"
                className="rounded-md border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200 space-y-1.5"
              >
                <div className="flex items-start gap-2 font-semibold">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400 mt-0.5" />
                  <span>{serverError.message}</span>
                </div>
                {serverError.details && (
                  <ul className="list-disc pl-6 space-y-0.5 text-[11px] text-rose-200/90">
                    {Object.entries(serverError.details).map(([field, msgs]) => (
                      <li key={field}>
                        <span className="font-mono-tabular text-rose-300">{field}:</span>{" "}
                        {msgs.join(", ")}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Tipo de Monitoramento</Label>
                {isEditing && (
                  <span className="text-[11px] text-[#6c7f99]">
                    Bloqueado na edição
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {TARGET_TYPE_CARDS.map((card) => {
                  const Icon = card.icon;
                  const selected = currentType === card.type;
                  return (
                    <button
                      key={card.type}
                      type="button"
                      disabled={isEditing}
                      onClick={() => handleSelectType(card.type)}
                      className={cn(
                        "flex items-start gap-3 rounded-md border p-3 text-left transition-colors",
                        isEditing && !selected && "opacity-40 cursor-not-allowed",
                        !isEditing && "cursor-pointer",
                        selected
                          ? "border-emerald-500/50 bg-emerald-500/10"
                          : "border-slate-400/14 bg-[#090d16] hover:border-slate-400/30 hover:bg-[#111929]"
                      )}
                    >
                      <div
                        className={cn(
                          "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded border",
                          selected
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                            : "border-slate-400/15 bg-[#0f1623] text-[#7c92b0]"
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#e6edf7]">
                          {card.label}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-snug text-[#7c92b0]">
                          {card.description}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-3 rounded-md border border-slate-400/14 bg-[#090d16]/70 p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#7c92b0]">
                Identificação
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="svc-name">Nome do Serviço</Label>
                  <Input
                    id="svc-name"
                    placeholder="Ex.: API Principal Produção"
                    value={watchedValues.name}
                    onChange={(e) => handleNameChange(e.target.value)}
                  />
                  {errors.name && (
                    <p className="text-[11px] text-rose-300">{errors.name.message}</p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="svc-id">ID Técnico (slug)</Label>
                  <Input
                    id="svc-id"
                    placeholder="api-principal-producao"
                    readOnly={isEditing}
                    className={cn(
                      "font-mono-tabular",
                      isEditing && "opacity-65 cursor-not-allowed"
                    )}
                    value={watchedValues.id}
                    onChange={(e) => {
                      if (isEditing) {
                        return;
                      }
                      setIdManuallyEdited(true);
                      form.setValue("id", e.target.value.toLowerCase(), {
                        shouldDirty: true,
                      });
                    }}
                  />
                  {errors.id && (
                    <p className="text-[11px] text-rose-300">{errors.id.message}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#0f1623] px-3 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-[#e6edf7]">
                      Monitoramento ativo
                    </div>
                    <div className="text-[11px] text-[#6c7f99]">
                      Executa checagens automáticas
                    </div>
                  </div>
                  <Controller
                    control={form.control}
                    name="enabled"
                    render={({ field }) => (
                      <Switch
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        aria-label="Monitoramento ativo"
                      />
                    )}
                  />
                </div>

                <div className="flex items-center justify-between rounded-md border border-slate-400/12 bg-[#0f1623] px-3 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-[#e6edf7]">
                      Exibir no Status Público
                    </div>
                    <div className="text-[11px] text-[#6c7f99]">
                      Visível na página /status
                    </div>
                  </div>
                  <Controller
                    control={form.control}
                    name="public"
                    render={({ field }) => (
                      <Switch
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        aria-label="Exibir no Status Público"
                      />
                    )}
                  />
                </div>
              </div>
            </div>

            <div className="space-y-3 rounded-md border border-slate-400/14 bg-[#090d16]/70 p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#7c92b0]">
                Parâmetros do Alvo ({currentType.toUpperCase()})
              </div>

              {(currentType === "http" || currentType === "ssl") && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant={currentUrlMode === "direct" ? "default" : "secondary"}
                      onClick={() => {
                        form.setValue("urlMode", "direct");
                        form.setValue("urlEnv", "");
                      }}
                    >
                      URL Direta
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={currentUrlMode === "env" ? "default" : "secondary"}
                      onClick={() => {
                        form.setValue("urlMode", "env");
                        form.setValue("url", "");
                        form.setValue("public", false);
                      }}
                    >
                      Variável de Ambiente (.env)
                    </Button>
                  </div>

                  {currentUrlMode === "direct" ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-url">
                        {currentType === "ssl" ? "URL HTTPS" : "URL do Endpoint"}
                      </Label>
                      <Input
                        id="svc-url"
                        className="font-mono-tabular"
                        placeholder={
                          currentType === "ssl"
                            ? "https://meusite.com.br"
                            : "https://api.meusite.com.br/health"
                        }
                        {...form.register("url")}
                      />
                      {errors.url && (
                        <p className="text-[11px] text-rose-300">{errors.url.message}</p>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-url-env">Nome da Variável (.env)</Label>
                      <Input
                        id="svc-url-env"
                        className="font-mono-tabular uppercase"
                        placeholder="MONITOR_TARGET_URL"
                        {...form.register("urlEnv")}
                      />
                      {errors.urlEnv && (
                        <p className="text-[11px] text-rose-300">{errors.urlEnv.message}</p>
                      )}
                    </div>
                  )}

                  {currentType === "http" && (
                    <div className="space-y-1.5 sm:max-w-[180px]">
                      <Label>Método HTTP</Label>
                      <Controller
                        control={form.control}
                        name="method"
                        render={({ field }) => (
                          <Select value={field.value} onValueChange={field.onChange}>
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="GET">GET</SelectItem>
                              <SelectItem value="HEAD">HEAD</SelectItem>
                              <SelectItem value="OPTIONS">OPTIONS</SelectItem>
                            </SelectContent>
                          </Select>
                        )}
                      />
                    </div>
                  )}

                  {currentType === "ssl" && (
                    <div className="space-y-1.5 sm:max-w-[240px]">
                      <Label htmlFor="svc-ssl-warn">
                        Alertar quantos dias antes da expiração
                      </Label>
                      <Input
                        id="svc-ssl-warn"
                        type="number"
                        min={1}
                        max={365}
                        className="font-mono-tabular"
                        placeholder="14"
                        {...form.register("warnDaysBeforeExpiry")}
                      />
                      {errors.warnDaysBeforeExpiry && (
                        <p className="text-[11px] text-rose-300">
                          {errors.warnDaysBeforeExpiry.message}
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}

              {currentType === "log" && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="svc-log-path">Caminho do Arquivo de Log</Label>
                    <Input
                      id="svc-log-path"
                      className="font-mono-tabular"
                      placeholder="logs/app.log"
                      {...form.register("path")}
                    />
                    <p className="text-[11px] text-[#6c7f99]">
                      Deve estar dentro dos diretórios permitidos (MONITORA_ALLOWED_LOG_DIRS).
                    </p>
                    {errors.path && (
                      <p className="text-[11px] text-rose-300">{errors.path.message}</p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="svc-log-pattern">Padrões de Busca</Label>
                    <div className="flex gap-2">
                      <Input
                        id="svc-log-pattern"
                        className="font-mono-tabular"
                        placeholder="Ex.: ERROR, FATAL, ECONNREFUSED"
                        value={patternDraft}
                        onChange={(e) => setPatternDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleAddPattern();
                          }
                        }}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={handleAddPattern}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Adicionar
                      </Button>
                    </div>
                    {watchedValues.patterns.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {watchedValues.patterns.map((pattern) => (
                          <span
                            key={pattern}
                            className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/12 px-2 py-0.5 font-mono-tabular text-[11px] text-amber-200"
                          >
                            {pattern}
                            <button
                              type="button"
                              aria-label={`Remover padrão ${pattern}`}
                              onClick={() => handleRemovePattern(pattern)}
                              className="text-amber-300/80 hover:text-white cursor-pointer"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    {errors.patterns && (
                      <p className="text-[11px] text-rose-300">{errors.patterns.message}</p>
                    )}
                  </div>
                </>
              )}

              {currentType === "host" && (
                <>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="svc-metrics-url">URL de Métricas (Prometheus)</Label>
                      <Input
                        id="svc-metrics-url"
                        className="font-mono-tabular"
                        placeholder="http://node-exporter:9100/metrics"
                        {...form.register("metricsUrl")}
                      />
                      {errors.metricsUrl && (
                        <p className="text-[11px] text-rose-300">
                          {errors.metricsUrl.message}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="svc-mount">Ponto de Montagem</Label>
                      <Input
                        id="svc-mount"
                        className="font-mono-tabular"
                        placeholder="/"
                        {...form.register("diskMountpoint")}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-cpu">Limite CPU (%)</Label>
                      <Input
                        id="svc-cpu"
                        type="number"
                        min={1}
                        max={100}
                        className="font-mono-tabular"
                        placeholder="85"
                        {...form.register("cpuThresholdPercent")}
                      />
                      {errors.cpuThresholdPercent && (
                        <p className="text-[11px] text-rose-300">
                          {errors.cpuThresholdPercent.message}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-mem">Limite RAM (%)</Label>
                      <Input
                        id="svc-mem"
                        type="number"
                        min={1}
                        max={100}
                        className="font-mono-tabular"
                        placeholder="85"
                        {...form.register("memoryThresholdPercent")}
                      />
                      {errors.memoryThresholdPercent && (
                        <p className="text-[11px] text-rose-300">
                          {errors.memoryThresholdPercent.message}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-disk">Limite Disco (%)</Label>
                      <Input
                        id="svc-disk"
                        type="number"
                        min={1}
                        max={100}
                        className="font-mono-tabular"
                        placeholder="90"
                        {...form.register("diskThresholdPercent")}
                      />
                      {errors.diskThresholdPercent && (
                        <p className="text-[11px] text-rose-300">
                          {errors.diskThresholdPercent.message}
                        </p>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="space-y-3 rounded-md border border-slate-400/14 bg-[#090d16]/70 p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#7c92b0]">
                  <Bell className="h-3.5 w-3.5" />
                  Canais de Notificação
                </div>
                <Link
                  to="/integrations"
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300"
                >
                  Gerenciar integrações
                  <ExternalLink className="h-3 w-3" />
                </Link>
              </div>

              {integrationsQuery.isLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-[#6c7f99]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Carregando integrações disponíveis...
                </div>
              ) : storedIntegrations.length === 0 && envIntegrations.length === 0 ? (
                <div className="rounded border border-amber-500/25 bg-amber-500/8 p-3 text-xs text-amber-200 space-y-1.5">
                  <p className="font-medium">Nenhuma integração cadastrada no painel.</p>
                  <p className="text-[11px] text-amber-200/80">
                    Cadastre um Webhook Discord ou canal Telegram em{" "}
                    <Link
                      to="/integrations"
                      onClick={() => onOpenChange(false)}
                      className="underline text-amber-100"
                    >
                      Integrações e Alertas
                    </Link>{" "}
                    ou informe variáveis .env abaixo.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {storedIntegrations.length > 0 && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {storedIntegrations.map((integration) => {
                        const selected = watchedValues.integrationIds.includes(
                          integration.id
                        );
                        return (
                          <button
                            key={integration.id}
                            type="button"
                            onClick={() => toggleStoredIntegration(integration.id)}
                            className={cn(
                              "flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors cursor-pointer",
                              selected
                                ? "border-emerald-500/50 bg-emerald-500/12"
                                : "border-slate-400/14 bg-[#0f1623] hover:border-slate-400/30"
                            )}
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-1.5">
                                <ChannelBadge channel={integration.type} />
                                {!integration.enabled && (
                                  <Badge variant="muted" className="text-[10px]">
                                    Inativo
                                  </Badge>
                                )}
                              </div>
                              <div className="truncate text-xs font-medium text-[#e6edf7]">
                                {integration.name}
                              </div>
                            </div>
                            <span
                              className={cn(
                                "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                                selected
                                  ? "border-emerald-400 bg-emerald-500 text-[#04120c]"
                                  : "border-slate-400/30"
                              )}
                            >
                              {selected && <Check className="h-3 w-3" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {envIntegrations.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11px] text-[#6c7f99]">
                        Canais detectados no ambiente (.env)
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {envIntegrations.map((record) => {
                          const envVar =
                            extractEnvConfigString(record, [
                              "envVar",
                              "webhookEnv",
                              "discordWebhookEnv",
                            ]) ?? record.name;
                          const tokenEnv =
                            extractEnvConfigString(record, [
                              "tokenEnvVar",
                              "tokenEnv",
                              "botTokenEnv",
                              "telegramBotTokenEnv",
                            ]) ?? "TELEGRAM_BOT_TOKEN";
                          const chatEnv =
                            extractEnvConfigString(record, [
                              "chatIdEnvVar",
                              "chatIdEnv",
                              "telegramChatIdEnv",
                            ]) ?? "TELEGRAM_CHAT_ID";

                          const isSelected =
                            record.type === "discord_webhook"
                              ? watchedValues.discordWebhookEnv === envVar
                              : watchedValues.telegramBotTokenEnv === tokenEnv &&
                                watchedValues.telegramChatIdEnv === chatEnv;

                          return (
                            <button
                              key={record.id}
                              type="button"
                              onClick={() => toggleEnvIntegration(record)}
                              className={cn(
                                "inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors cursor-pointer",
                                isSelected
                                  ? "border-emerald-500/50 bg-emerald-500/12 text-emerald-200"
                                  : "border-slate-400/16 bg-[#0f1623] text-[#9fb0c8] hover:border-slate-400/30"
                              )}
                            >
                              <ChannelBadge channel={record.type} />
                              <span className="font-mono-tabular text-[11px]">
                                {record.name}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => setShowEnvChannels((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 text-[11px] text-[#8da2bf] hover:text-[#e6edf7] cursor-pointer"
                >
                  {showEnvChannels ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  Configurar variáveis .env manualmente (compatibilidade)
                </button>

                {showEnvChannels && (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-discord-env">Discord Webhook Env</Label>
                      <Input
                        id="svc-discord-env"
                        className="font-mono-tabular"
                        placeholder="DISCORD_WEBHOOK_URL"
                        {...form.register("discordWebhookEnv")}
                      />
                      {errors.discordWebhookEnv && (
                        <p className="text-[11px] text-rose-300">
                          {errors.discordWebhookEnv.message}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-discord-ch">Discord Channel ID (opcional)</Label>
                      <Input
                        id="svc-discord-ch"
                        className="font-mono-tabular"
                        placeholder="123456789012345678"
                        {...form.register("discordChannelId")}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-tg-token-env">Telegram Bot Token Env</Label>
                      <Input
                        id="svc-tg-token-env"
                        className="font-mono-tabular"
                        placeholder="TELEGRAM_BOT_TOKEN"
                        {...form.register("telegramBotTokenEnv")}
                      />
                      {errors.telegramBotTokenEnv && (
                        <p className="text-[11px] text-rose-300">
                          {errors.telegramBotTokenEnv.message}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="svc-tg-chat-env">Telegram Chat ID Env</Label>
                      <Input
                        id="svc-tg-chat-env"
                        className="font-mono-tabular"
                        placeholder="TELEGRAM_CHAT_ID"
                        {...form.register("telegramChatIdEnv")}
                      />
                      {errors.telegramChatIdEnv && (
                        <p className="text-[11px] text-rose-300">
                          {errors.telegramChatIdEnv.message}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {errors.integrationIds && (
                <p className="text-[11px] text-rose-300">
                  {errors.integrationIds.message}
                </p>
              )}
            </div>

            <div className="rounded-md border border-slate-400/14 bg-[#090d16]/70">
              <button
                type="button"
                onClick={() => setShowAdvanced((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-medium text-[#cbd7e8] hover:text-white cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[#7c92b0]" />
                  Temporização e Limiares Avançados
                </span>
                {showAdvanced ? (
                  <ChevronDown className="h-4 w-4 text-[#6c7f99]" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-[#6c7f99]" />
                )}
              </button>

              {showAdvanced && (
                <div className="grid grid-cols-1 gap-3 border-t border-slate-400/12 p-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="svc-interval">Intervalo (segundos)</Label>
                    <Input
                      id="svc-interval"
                      type="number"
                      className="font-mono-tabular"
                      placeholder={
                        resolvedDefaults ? `Padrão: ${resolvedDefaults.intervalSeconds}s` : "60"
                      }
                      {...form.register("intervalSeconds")}
                    />
                    {errors.intervalSeconds && (
                      <p className="text-[11px] text-rose-300">
                        {errors.intervalSeconds.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="svc-timeout">Timeout (ms)</Label>
                    <Input
                      id="svc-timeout"
                      type="number"
                      className="font-mono-tabular"
                      placeholder={
                        resolvedDefaults ? `Padrão: ${resolvedDefaults.timeoutMs}ms` : "5000"
                      }
                      {...form.register("timeoutMs")}
                    />
                    {errors.timeoutMs && (
                      <p className="text-[11px] text-rose-300">
                        {errors.timeoutMs.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="svc-fail-th">Falhas consecutivas p/ alerta</Label>
                    <Input
                      id="svc-fail-th"
                      type="number"
                      className="font-mono-tabular"
                      placeholder={
                        resolvedDefaults ? `Padrão: ${resolvedDefaults.failureThreshold}` : "3"
                      }
                      {...form.register("failureThreshold")}
                    />
                    {errors.failureThreshold && (
                      <p className="text-[11px] text-rose-300">
                        {errors.failureThreshold.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="svc-rec-th">Sucessos p/ recuperação</Label>
                    <Input
                      id="svc-rec-th"
                      type="number"
                      className="font-mono-tabular"
                      placeholder={
                        resolvedDefaults ? `Padrão: ${resolvedDefaults.recoveryThreshold}` : "2"
                      }
                      {...form.register("recoveryThreshold")}
                    />
                    {errors.recoveryThreshold && (
                      <p className="text-[11px] text-rose-300">
                        {errors.recoveryThreshold.message}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="svc-cooldown">Cooldown entre alertas (segundos)</Label>
                    <Input
                      id="svc-cooldown"
                      type="number"
                      className="font-mono-tabular"
                      placeholder={
                        resolvedDefaults ? `Padrão: ${resolvedDefaults.cooldownSeconds}s` : "300"
                      }
                      {...form.register("cooldownSeconds")}
                    />
                    {errors.cooldownSeconds && (
                      <p className="text-[11px] text-rose-300">
                        {errors.cooldownSeconds.message}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="rounded-md border border-slate-400/14 bg-[#090d16]/70">
              <button
                type="button"
                onClick={() => setShowJsonPreview((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-[#9fb0c8] hover:text-white cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <Code2 className="h-3.5 w-3.5 text-[#7c92b0]" />
                  Prévia da Configuração (JSON)
                </span>
                {showJsonPreview ? (
                  <ChevronDown className="h-4 w-4 text-[#6c7f99]" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-[#6c7f99]" />
                )}
              </button>
              {showJsonPreview && (
                <pre className="max-h-56 overflow-auto border-t border-slate-400/12 bg-[#070b12] p-3 font-mono-tabular text-[11px] leading-relaxed text-emerald-200/90">
                  {previewJson}
                </pre>
              )}
            </div>
          </SheetBody>

          <SheetFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={saveMutation.isPending}
            >
              Cancelar
            </Button>
            <Button type="submit" size="sm" disabled={saveMutation.isPending}>
              {saveMutation.isPending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Salvando...
                </>
              ) : isEditing ? (
                "Salvar Alterações"
              ) : (
                "Criar Serviço"
              )}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
