import type * as React from "react";
import { cn } from "@/lib/utils";

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "px-4 py-7 gap-2" : "px-6 py-12 gap-3",
        className
      )}
    >
      {icon && (
        <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-400/15 bg-[#090d16] text-[#6c7f99]">
          {icon}
        </div>
      )}
      <div className="max-w-md space-y-1">
        <p className="text-xs font-semibold text-[#d7e2f1]">{title}</p>
        {description && (
          <p className="text-xs leading-relaxed text-[#7c92b0]">{description}</p>
        )}
      </div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
