import type * as React from "react";
import { cn } from "@/lib/utils";

export type TelemetryTone = "default" | "operational" | "degraded" | "outage" | "info" | "muted";

export interface TelemetryStripItem {
  id: string;
  label: string;
  value: string | number;
  detail?: string;
  tone?: TelemetryTone;
  icon?: React.ReactNode;
}

export interface TelemetryStripProps {
  items: TelemetryStripItem[];
  className?: string;
}

const TONE_VALUE_CLASS: Record<TelemetryTone, string> = {
  default: "text-[#e6edf7]",
  operational: "text-emerald-300",
  degraded: "text-amber-300",
  outage: "text-rose-300",
  info: "text-sky-300",
  muted: "text-slate-400",
};

export function TelemetryStrip({ items, className }: TelemetryStripProps) {
  return (
    <div
      className={cn(
        "grid grid-cols-2 divide-y divide-slate-400/12 rounded-lg border border-slate-400/14 bg-[#0f1623]/95 sm:grid-cols-3 lg:grid-flow-col lg:auto-cols-fr lg:divide-x lg:divide-y-0 overflow-hidden",
        className
      )}
    >
      {items.map((item) => {
        const tone = item.tone ?? "default";
        return (
          <div
            key={item.id}
            className="flex flex-col justify-between gap-1.5 px-4 py-3 odd:border-r odd:border-slate-400/12 sm:odd:border-r-0 lg:border-r-0"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-[#6c7f99]">
                {item.label}
              </span>
              {item.icon && <span className="text-[#6c7f99]">{item.icon}</span>}
            </div>
            <div className="flex items-baseline gap-2">
              <span
                className={cn(
                  "font-mono-tabular text-xl font-semibold tracking-tight",
                  TONE_VALUE_CLASS[tone]
                )}
              >
                {item.value}
              </span>
            </div>
            {item.detail && (
              <span className="truncate text-[11px] text-[#7c92b0]">{item.detail}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
