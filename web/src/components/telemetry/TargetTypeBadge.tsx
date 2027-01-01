import { Cpu, FileText, Globe, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatTargetTypeLabel } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { TargetType } from "@/types/api";

export interface TargetTypeBadgeProps {
  type: TargetType;
  className?: string;
}

const TARGET_TYPE_CONFIG: Record<
  TargetType,
  {
    variant: "info" | "accent" | "degraded" | "operational";
    icon: typeof Globe;
  }
> = {
  http: { variant: "info", icon: Globe },
  ssl: { variant: "accent", icon: ShieldCheck },
  log: { variant: "degraded", icon: FileText },
  host: { variant: "operational", icon: Cpu },
};

export function TargetTypeBadge({ type, className }: TargetTypeBadgeProps) {
  const config = TARGET_TYPE_CONFIG[type];
  const Icon = config.icon;

  return (
    <Badge
      variant={config.variant}
      className={cn("font-mono-tabular text-[10px] tracking-wide uppercase", className)}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {formatTargetTypeLabel(type)}
    </Badge>
  );
}
