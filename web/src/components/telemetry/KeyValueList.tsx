import type * as React from "react";
import { cn } from "@/lib/utils";

export interface KeyValueItem {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}

export interface KeyValueListProps {
  items: KeyValueItem[];
  columns?: 1 | 2;
  className?: string;
}

export function KeyValueList({
  items,
  columns = 1,
  className,
}: KeyValueListProps) {
  return (
    <dl
      className={cn(
        columns === 2
          ? "grid grid-cols-1 gap-x-6 divide-y divide-slate-400/10 sm:grid-cols-2"
          : "divide-y divide-slate-400/10",
        className
      )}
    >
      {items.map((item) => (
        <div
          key={item.label}
          className="flex items-center justify-between gap-4 py-2 text-xs"
        >
          <dt className="shrink-0 text-[#7c92b0]">{item.label}</dt>
          <dd
            className={cn(
              "min-w-0 truncate text-right text-[#e6edf7]",
              item.mono && "font-mono-tabular text-[11px]"
            )}
          >
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
