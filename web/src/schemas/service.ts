import { z } from "zod";
import type {
  AdminTargetDetail,
  AdminTargetMutationInput,
  AdminTargetPatchInput,
  TargetDefaults,
  TargetType,
} from "../types/api.js";

export const TARGET_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_VAR_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;

export function slugifyTargetId(input: string): string {
  const normalized = input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "");
  return normalized.slice(0, 64);
}

const optionalPositiveIntString = (min: number, max: number, label: string) =>
  z
    .string()
    .trim()
    .refine(
      (val) => {
        if (val === "") {
          return true;
        }
        if (!/^\d+$/.test(val)) {
          return false;
        }
        const n = Number(val);
        return Number.isInteger(n) && n >= min && n <= max;
      },
      { message: `${label} deve ser um número inteiro entre ${min} e ${max}.` }
    );

const optionalPercentString = (label: string) =>
  z
    .string()
    .trim()
    .refine(
      (val) => {
        if (val === "") {
          return true;
        }
        const n = Number(val);
        return Number.isFinite(n) && n > 0 && n <= 100;
      },
      { message: `${label} deve estar entre 1 e 100.` }
    );

export const serviceFormSchema = z
  .object({
    type: z.enum(["http", "ssl", "log", "host"]),
    name: z.string().trim().min(1, "Informe o nome do serviço.").max(100, "Máximo de 100 caracteres."),
    id: z
      .string()
      .trim()
      .min(1, "Informe o identificador único.")
      .regex(
        TARGET_ID_REGEX,
        "Use apenas letras minúsculas, números, hífen ou underscore (iniciando por letra/número)."
      ),
    enabled: z.boolean(),
    public: z.boolean(),

    urlMode: z.enum(["direct", "env"]),
    url: z.string().trim(),
    urlEnv: z.string().trim(),
    method: z.enum(["GET", "HEAD", "OPTIONS"]),
    warnDaysBeforeExpiry: optionalPositiveIntString(1, 365, "Aviso de expiração SSL"),

    path: z.string().trim(),
    patterns: z.array(z.string().trim().min(1)),

    metricsUrl: z.string().trim(),
    diskMountpoint: z.string().trim(),
    cpuThresholdPercent: optionalPercentString("Limite de CPU"),
    memoryThresholdPercent: optionalPercentString("Limite de RAM"),
    diskThresholdPercent: optionalPercentString("Limite de Disco"),

    integrationIds: z.array(z.string()),
    discordChannelId: z.string().trim(),
    discordWebhookEnv: z.string().trim(),
    telegramBotTokenEnv: z.string().trim(),
    telegramChatIdEnv: z.string().trim(),

    intervalSeconds: optionalPositiveIntString(1, 86_400, "Intervalo (s)"),
    timeoutMs: optionalPositiveIntString(100, 60_000, "Timeout (ms)"),
    failureThreshold: optionalPositiveIntString(1, 100, "Falhas para alerta"),
    recoveryThreshold: optionalPositiveIntString(1, 100, "Sucessos para recuperação"),
    cooldownSeconds: optionalPositiveIntString(1, 604_800, "Cooldown (s)"),
  })
  .superRefine((data, ctx) => {
    if (data.type === "http") {
      if (data.urlMode === "direct") {
        if (!data.url) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: "Informe a URL HTTP/HTTPS do serviço.",
          });
        } else {
          try {
            const parsed = new URL(data.url);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["url"],
                message: "A URL deve iniciar com http:// ou https://.",
              });
            }
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["url"],
              message: "Informe uma URL válida (ex.: https://api.exemplo.com/health).",
            });
          }
        }
      } else {
        if (!data.urlEnv) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["urlEnv"],
            message: "Informe o nome da variável de ambiente (ex.: API_HEALTH_URL).",
          });
        } else if (!ENV_VAR_REGEX.test(data.urlEnv)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["urlEnv"],
            message: "Use formato MAIÚSCULO_COM_UNDERSCORE.",
          });
        }
      }
    }

    if (data.type === "ssl") {
      if (data.urlMode === "direct") {
        if (!data.url) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["url"],
            message: "Informe a URL HTTPS para inspeção TLS/SSL.",
          });
        } else {
          try {
            const parsed = new URL(data.url);
            if (parsed.protocol !== "https:") {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["url"],
                message: "Alvos SSL exigem protocolo https://.",
              });
            }
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["url"],
              message: "Informe uma URL HTTPS válida.",
            });
          }
        }
      } else {
        if (!data.urlEnv) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["urlEnv"],
            message: "Informe o nome da variável de ambiente com a URL HTTPS.",
          });
        } else if (!ENV_VAR_REGEX.test(data.urlEnv)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["urlEnv"],
            message: "Use formato MAIÚSCULO_COM_UNDERSCORE.",
          });
        }
      }
    }

    if (data.type === "log") {
      if (!data.path) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["path"],
          message: "Informe o caminho do arquivo de log.",
        });
      }
      if (data.patterns.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["patterns"],
          message: "Adicione ao menos 1 padrão de busca (ex.: ERROR, FATAL).",
        });
      }
    }

    if (data.type === "host") {
      if (!data.metricsUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["metricsUrl"],
          message: "Informe a URL do endpoint de métricas Prometheus / Node Exporter.",
        });
      } else {
        try {
          const parsed = new URL(data.metricsUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["metricsUrl"],
              message: "A URL de métricas deve usar http:// ou https://.",
            });
          }
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["metricsUrl"],
            message: "Informe uma URL válida para as métricas de host.",
          });
        }
      }

      if (
        data.enabled &&
        !data.cpuThresholdPercent &&
        !data.memoryThresholdPercent &&
        !data.diskThresholdPercent
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cpuThresholdPercent"],
          message: "Defina ao menos um limite (CPU, RAM ou Disco) quando o alvo estiver ativo.",
        });
      }
    }

    const hasTelegramToken = data.telegramBotTokenEnv.length > 0;
    const hasTelegramChat = data.telegramChatIdEnv.length > 0;

    if (hasTelegramToken !== hasTelegramChat) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasTelegramToken ? "telegramChatIdEnv" : "telegramBotTokenEnv"],
        message: "Configure ambas as variáveis do Telegram (Token e Chat ID).",
      });
    }

    if (data.discordWebhookEnv && !ENV_VAR_REGEX.test(data.discordWebhookEnv)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["discordWebhookEnv"],
        message: "Nome de variável inválido (ex.: DISCORD_WEBHOOK_URL).",
      });
    }
    if (data.telegramBotTokenEnv && !ENV_VAR_REGEX.test(data.telegramBotTokenEnv)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["telegramBotTokenEnv"],
        message: "Nome de variável inválido (ex.: TELEGRAM_BOT_TOKEN).",
      });
    }
    if (data.telegramChatIdEnv && !ENV_VAR_REGEX.test(data.telegramChatIdEnv)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["telegramChatIdEnv"],
        message: "Nome de variável inválido (ex.: TELEGRAM_CHAT_ID).",
      });
    }

    const hasAnyChannel =
      data.integrationIds.length > 0 ||
      data.discordWebhookEnv.length > 0 ||
      (hasTelegramToken && hasTelegramChat);

    if (!hasAnyChannel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["integrationIds"],
        message: "Selecione ao menos 1 canal de notificação (integração cadastrada ou variável .env).",
      });
    }
  });

export type ServiceFormValues = z.infer<typeof serviceFormSchema>;

export function createDefaultFormValues(type: TargetType = "http"): ServiceFormValues {
  return {
    type,
    name: "",
    id: "",
    enabled: true,
    public: type === "http" || type === "ssl",
    urlMode: "direct",
    url: "",
    urlEnv: "",
    method: "GET",
    warnDaysBeforeExpiry: "14",
    path: "",
    patterns: [],
    metricsUrl: "",
    diskMountpoint: "/",
    cpuThresholdPercent: "85",
    memoryThresholdPercent: "85",
    diskThresholdPercent: "90",
    integrationIds: [],
    discordChannelId: "",
    discordWebhookEnv: "",
    telegramBotTokenEnv: "",
    telegramChatIdEnv: "",
    intervalSeconds: type === "ssl" ? "3600" : "",
    timeoutMs: "",
    failureThreshold: "",
    recoveryThreshold: "",
    cooldownSeconds: "",
  };
}

export function targetDetailToFormValues(
  detail: AdminTargetDetail,
  defaults?: TargetDefaults
): ServiceFormValues {
  const usesEnv = Boolean(detail.urlEnv && !detail.url);
  const method =
    detail.method === "HEAD" || detail.method === "OPTIONS" ? detail.method : "GET";

  const optionalDiff = (value: number | undefined, def: number | undefined): string => {
    if (value === undefined) {
      return "";
    }
    if (def !== undefined && value === def) {
      return "";
    }
    return String(value);
  };

  return {
    type: detail.type,
    name: detail.name,
    id: detail.id,
    enabled: detail.enabled,
    public: detail.public,
    urlMode: usesEnv ? "env" : "direct",
    url: detail.url ?? "",
    urlEnv: detail.urlEnv ?? "",
    method,
    warnDaysBeforeExpiry:
      detail.warnDaysBeforeExpiry !== undefined ? String(detail.warnDaysBeforeExpiry) : "14",
    path: detail.path ?? "",
    patterns: detail.patterns ?? [],
    metricsUrl: detail.metricsUrl ?? "",
    diskMountpoint: detail.diskMountpoint ?? "/",
    cpuThresholdPercent:
      detail.cpuThresholdPercent !== undefined ? String(detail.cpuThresholdPercent) : "",
    memoryThresholdPercent:
      detail.memoryThresholdPercent !== undefined ? String(detail.memoryThresholdPercent) : "",
    diskThresholdPercent:
      detail.diskThresholdPercent !== undefined ? String(detail.diskThresholdPercent) : "",
    integrationIds: detail.integrationIds ?? [],
    discordChannelId: detail.discordChannelId ?? "",
    discordWebhookEnv: detail.discordWebhookEnv ?? "",
    telegramBotTokenEnv: detail.telegramBotTokenEnv ?? "",
    telegramChatIdEnv: detail.telegramChatIdEnv ?? "",
    intervalSeconds: optionalDiff(detail.intervalSeconds, defaults?.intervalSeconds),
    timeoutMs: optionalDiff(detail.timeoutMs, defaults?.timeoutMs),
    failureThreshold: optionalDiff(detail.failureThreshold, defaults?.failureThreshold),
    recoveryThreshold: optionalDiff(detail.recoveryThreshold, defaults?.recoveryThreshold),
    cooldownSeconds: optionalDiff(detail.cooldownSeconds, defaults?.cooldownSeconds),
  };
}

function parseOptionalInt(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function buildTargetPayload(
  values: ServiceFormValues,
  isEditing: false
): AdminTargetMutationInput;
export function buildTargetPayload(
  values: ServiceFormValues,
  isEditing: true
): AdminTargetPatchInput;
export function buildTargetPayload(
  values: ServiceFormValues,
  isEditing: boolean
): AdminTargetMutationInput | AdminTargetPatchInput;
export function buildTargetPayload(
  values: ServiceFormValues,
  isEditing: boolean
): AdminTargetMutationInput | AdminTargetPatchInput {
  const intervalSeconds = parseOptionalInt(values.intervalSeconds);
  const timeoutMs = parseOptionalInt(values.timeoutMs);
  const failureThreshold = parseOptionalInt(values.failureThreshold);
  const recoveryThreshold = parseOptionalInt(values.recoveryThreshold);
  const cooldownSeconds = parseOptionalInt(values.cooldownSeconds);

  if (isEditing) {
    const patch: AdminTargetPatchInput = {
      name: values.name.trim(),
      type: values.type,
      enabled: values.enabled,
      public: values.public,
      integrationIds: values.integrationIds,
      discordChannelId: values.discordChannelId.trim(),
      discordWebhookEnv: values.discordWebhookEnv.trim(),
      telegramBotTokenEnv: values.telegramBotTokenEnv.trim(),
      telegramChatIdEnv: values.telegramChatIdEnv.trim(),
      intervalSeconds: intervalSeconds ?? null,
      timeoutMs: timeoutMs ?? null,
      failureThreshold: failureThreshold ?? null,
      recoveryThreshold: recoveryThreshold ?? null,
      cooldownSeconds: cooldownSeconds ?? null,
    };

    if (values.type === "http") {
      if (values.urlMode === "direct") {
        patch.url = values.url.trim();
      } else {
        patch.urlEnv = values.urlEnv.trim();
      }
      patch.method = values.method;
    } else if (values.type === "ssl") {
      if (values.urlMode === "direct") {
        patch.url = values.url.trim();
      } else {
        patch.urlEnv = values.urlEnv.trim();
      }
      const warnDays = parseOptionalInt(values.warnDaysBeforeExpiry);
      if (warnDays !== undefined) {
        patch.warnDaysBeforeExpiry = warnDays;
      }
    } else if (values.type === "log") {
      patch.path = values.path.trim();
      patch.patterns = values.patterns.map((p) => p.trim()).filter(Boolean);
    } else if (values.type === "host") {
      patch.metricsUrl = values.metricsUrl.trim();
      patch.diskMountpoint = values.diskMountpoint.trim() || "/";
      patch.cpuThresholdPercent = parseOptionalNumber(values.cpuThresholdPercent) ?? null;
      patch.memoryThresholdPercent =
        parseOptionalNumber(values.memoryThresholdPercent) ?? null;
      patch.diskThresholdPercent =
        parseOptionalNumber(values.diskThresholdPercent) ?? null;
    }

    return patch;
  }

  const payload: AdminTargetMutationInput = {
    id: values.id.trim(),
    name: values.name.trim(),
    type: values.type,
    enabled: values.enabled,
    public: values.public,
  };

  if (values.type === "http") {
    if (values.urlMode === "direct") {
      payload.url = values.url.trim();
    } else {
      payload.urlEnv = values.urlEnv.trim();
    }
    payload.method = values.method;
  } else if (values.type === "ssl") {
    if (values.urlMode === "direct") {
      payload.url = values.url.trim();
    } else {
      payload.urlEnv = values.urlEnv.trim();
    }
    const warnDays = parseOptionalInt(values.warnDaysBeforeExpiry);
    if (warnDays !== undefined) {
      payload.warnDaysBeforeExpiry = warnDays;
    }
  } else if (values.type === "log") {
    payload.path = values.path.trim();
    payload.patterns = values.patterns.map((p) => p.trim()).filter(Boolean);
  } else if (values.type === "host") {
    payload.metricsUrl = values.metricsUrl.trim();
    payload.diskMountpoint = values.diskMountpoint.trim() || "/";
    const cpu = parseOptionalNumber(values.cpuThresholdPercent);
    const mem = parseOptionalNumber(values.memoryThresholdPercent);
    const disk = parseOptionalNumber(values.diskThresholdPercent);
    if (cpu !== undefined) {
      payload.cpuThresholdPercent = cpu;
    }
    if (mem !== undefined) {
      payload.memoryThresholdPercent = mem;
    }
    if (disk !== undefined) {
      payload.diskThresholdPercent = disk;
    }
  }

  if (values.integrationIds.length > 0) {
    payload.integrationIds = values.integrationIds;
  }
  if (values.discordChannelId.trim()) {
    payload.discordChannelId = values.discordChannelId.trim();
  }
  if (values.discordWebhookEnv.trim()) {
    payload.discordWebhookEnv = values.discordWebhookEnv.trim();
  }
  if (values.telegramBotTokenEnv.trim() && values.telegramChatIdEnv.trim()) {
    payload.telegramBotTokenEnv = values.telegramBotTokenEnv.trim();
    payload.telegramChatIdEnv = values.telegramChatIdEnv.trim();
  }

  if (intervalSeconds !== undefined) {
    payload.intervalSeconds = intervalSeconds;
  }
  if (timeoutMs !== undefined) {
    payload.timeoutMs = timeoutMs;
  }
  if (failureThreshold !== undefined) {
    payload.failureThreshold = failureThreshold;
  }
  if (recoveryThreshold !== undefined) {
    payload.recoveryThreshold = recoveryThreshold;
  }
  if (cooldownSeconds !== undefined) {
    payload.cooldownSeconds = cooldownSeconds;
  }

  return payload;
}
