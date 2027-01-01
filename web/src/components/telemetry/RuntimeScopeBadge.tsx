import { Lock, RefreshCw, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { RuntimeScope } from "@/types/api";

export interface RuntimeScopeBadgeProps {
  scope: RuntimeScope;
  className?: string;
}

const SCOPE_CONFIG: Record<
  RuntimeScope,
  {
    label: string;
    variant: "operational" | "degraded" | "muted";
    icon: typeof Zap;
  }
> = {
  realtime: {
    label: "Tempo real",
    variant: "operational",
    icon: Zap,
  },
  restart_required: {
    label: "Requer reinicialização",
    variant: "degraded",
    icon: RefreshCw,
  },
  write_only: {
    label: "Somente escrita",
    variant: "muted",
    icon: Lock,
  },
};

export function RuntimeScopeBadge({ scope, className }: RuntimeScopeBadgeProps) {
  const config = SCOPE_CONFIG[scope];
  const Icon = config.icon;

  return (
    <Badge variant={config.variant} className={cn("text-[10px]", className)}>
      <Icon className="h-3 w-3" aria-hidden="true" />
      {config.label}
    </Badge>
  );
}
