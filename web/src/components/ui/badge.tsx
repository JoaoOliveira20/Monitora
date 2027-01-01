import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium leading-4 tracking-tight border whitespace-nowrap select-none",
  {
    variants: {
      variant: {
        default: "bg-[#151f30] text-[#d7e2f1] border-slate-400/20",
        secondary: "bg-[#090d16] text-[#9fb0c8] border-slate-400/15",
        operational: "bg-emerald-500/12 text-emerald-300 border-emerald-500/30",
        degraded: "bg-amber-500/12 text-amber-300 border-amber-500/35",
        outage: "bg-rose-500/12 text-rose-300 border-rose-500/35",
        info: "bg-sky-500/12 text-sky-300 border-sky-500/30",
        accent: "bg-violet-500/12 text-violet-300 border-violet-500/35",
        muted: "bg-slate-500/12 text-slate-400 border-slate-500/25",
        outline: "bg-transparent text-[#9fb0c8] border-slate-400/25",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
