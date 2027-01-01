import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatUptimePercent } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { BucketStatus, DailyUptimeBar } from "@/types/api";

export interface UptimeBarStripProps {
  bars: DailyUptimeBar[];
  compact?: boolean;
  className?: string;
}

const BAR_STATUS_COLOR: Record<BucketStatus, string> = {
  operational: "bg-emerald-500/85 hover:bg-emerald-400",
  degraded: "bg-amber-400/85 hover:bg-amber-300",
  outage: "bg-rose-500/90 hover:bg-rose-400",
  nodata: "bg-slate-600/35 hover:bg-slate-500/50",
};

const BAR_STATUS_LABEL: Record<BucketStatus, string> = {
  operational: "Operacional",
  degraded: "Degradado",
  outage: "Indisponível",
  nodata: "Sem dados",
};

export function UptimeBarStrip({
  bars,
  compact = false,
  className,
}: UptimeBarStripProps) {
  if (bars.length === 0) {
    return (
      <div className={cn("text-[11px] text-[#6c7f99]", className)}>
        Sem histórico diário
      </div>
    );
  }

  return (
    <div
      className={cn("flex items-end gap-[2px]", compact ? "h-5" : "h-7", className)}
      role="img"
      aria-label={`Histórico de disponibilidade dos últimos ${bars.length} dias`}
    >
      {bars.map((bar) => (
        <Tooltip key={bar.date}>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              className={cn(
                "flex-1 min-w-[3px] h-full rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400",
                BAR_STATUS_COLOR[bar.status]
              )}
            />
          </TooltipTrigger>
          <TooltipContent side="top" className="space-y-0.5">
            <div className="font-mono-tabular text-[11px] font-semibold text-[#e6edf7]">
              {bar.date}
            </div>
            <div className="text-[11px] text-[#9fb0c8]">
              {BAR_STATUS_LABEL[bar.status]}
              {bar.uptimePercent !== null && (
                <span className="font-mono-tabular text-emerald-300">
                  {" "}· {formatUptimePercent(bar.uptimePercent)}
                </span>
              )}
            </div>
            <div className="font-mono-tabular text-[10px] text-[#6c7f99]">
              {bar.totalChecks} {bar.totalChecks === 1 ? "checagem" : "checagens"}
            </div>
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}
