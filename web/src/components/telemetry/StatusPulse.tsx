import { formatStatusLabel } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { OperationalStatus } from "@/types/api";

export interface StatusPulseProps {
  status: OperationalStatus;
  label?: string;
  showLabel?: boolean;
  pulse?: boolean;
  size?: "sm" | "md";
  className?: string;
}

const STATUS_DOT_STYLES: Record<
  OperationalStatus,
  { dot: string; ring: string; text: string }
> = {
  operational: {
    dot: "bg-emerald-400",
    ring: "bg-emerald-400/60",
    text: "text-emerald-300",
  },
  degraded: {
    dot: "bg-amber-400",
    ring: "bg-amber-400/60",
    text: "text-amber-300",
  },
  outage: {
    dot: "bg-rose-500",
    ring: "bg-rose-500/65",
    text: "text-rose-300",
  },
  paused: {
    dot: "bg-sky-400",
    ring: "bg-sky-400/50",
    text: "text-sky-300",
  },
  disabled: {
    dot: "bg-slate-500",
    ring: "bg-slate-500/40",
    text: "text-slate-400",
  },
  unknown: {
    dot: "bg-slate-400",
    ring: "bg-slate-400/40",
    text: "text-slate-400",
  },
};

export function StatusPulse({
  status,
  label,
  showLabel = true,
  pulse,
  size = "sm",
  className,
}: StatusPulseProps) {
  const styles = STATUS_DOT_STYLES[status];
  const shouldPulse =
    pulse ?? (status === "operational" || status === "outage" || status === "degraded");
  const dotSize = size === "md" ? "h-2.5 w-2.5" : "h-2 w-2";

  return (
    <span className={cn("inline-flex items-center gap-2 whitespace-nowrap", className)}>
      <span className={cn("relative inline-flex shrink-0", dotSize)} aria-hidden="true">
        {shouldPulse && (
          <span
            className={cn(
              "animate-telemetry-ping absolute inline-flex h-full w-full rounded-full",
              styles.ring
            )}
          />
        )}
        <span className={cn("relative inline-flex rounded-full", dotSize, styles.dot)} />
      </span>
      {showLabel && (
        <span className={cn("text-xs font-medium", styles.text)}>
          {label ?? formatStatusLabel(status)}
        </span>
      )}
    </span>
  );
}
