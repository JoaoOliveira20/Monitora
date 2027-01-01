import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-xs font-medium transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 focus-visible:ring-offset-1 focus-visible:ring-offset-[#070b12]",
  {
    variants: {
      variant: {
        default:
          "bg-emerald-500 text-[#04120c] hover:bg-emerald-400 active:bg-emerald-500/90 shadow-xs font-semibold",
        secondary:
          "bg-[#151f30] text-[#e6edf7] border border-slate-400/15 hover:bg-[#1c283d] hover:border-slate-400/25",
        outline:
          "bg-transparent text-[#d7e2f1] border border-slate-400/20 hover:bg-[#151f30]/80 hover:border-slate-400/35",
        ghost:
          "bg-transparent text-[#9fb0c8] hover:text-[#e6edf7] hover:bg-slate-400/10",
        destructive:
          "bg-rose-500/15 text-rose-300 border border-rose-500/35 hover:bg-rose-500/25 hover:text-rose-200",
        "destructive-solid":
          "bg-rose-600 text-white hover:bg-rose-500 font-semibold",
        warning:
          "bg-amber-500/15 text-amber-300 border border-amber-500/35 hover:bg-amber-500/25 hover:text-amber-200",
        link: "text-emerald-400 underline-offset-4 hover:underline p-0 h-auto",
      },
      size: {
        xs: "h-7 px-2.5 text-[11px] rounded",
        sm: "h-8 px-3 text-xs",
        default: "h-9 px-3.5 text-xs",
        lg: "h-10 px-4 text-sm",
        icon: "h-8 w-8 p-0",
        "icon-sm": "h-7 w-7 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export { Button, buttonVariants };
