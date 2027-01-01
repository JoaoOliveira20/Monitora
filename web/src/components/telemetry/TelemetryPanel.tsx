import type * as React from "react";
import { cn } from "@/lib/utils";

export interface TelemetryPanelProps extends React.HTMLAttributes<HTMLElement> {
  title?: string;
  subtitle?: string;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  noPadding?: boolean;
  bodyClassName?: string;
}

export function TelemetryPanel({
  title,
  subtitle,
  icon,
  actions,
  noPadding = false,
  className,
  bodyClassName,
  children,
  ...props
}: TelemetryPanelProps) {
  const hasHeader = Boolean(title || subtitle || icon || actions);

  return (
    <section
      className={cn(
        "rounded-lg border border-slate-400/14 bg-[#0f1623]/95 shadow-xs overflow-hidden",
        className
      )}
      {...props}
    >
      {hasHeader && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-400/12 bg-[#0c121e]/80 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {icon && <span className="text-[#7c92b0] shrink-0">{icon}</span>}
            <div className="min-w-0">
              {title && (
                <h2 className="truncate text-xs font-semibold tracking-tight text-[#e6edf7]">
                  {title}
                </h2>
              )}
              {subtitle && (
                <p className="truncate text-[11px] text-[#7c92b0]">{subtitle}</p>
              )}
            </div>
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </header>
      )}
      <div className={cn(!noPadding && "p-4", bodyClassName)}>{children}</div>
    </section>
  );
}
