import { MessageSquare, Send, Webhook } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface ChannelBadgeProps {
  channel: string;
  label?: string;
  className?: string;
}

export function ChannelBadge({ channel, label, className }: ChannelBadgeProps) {
  const normalized = channel.toLowerCase();
  const isDiscord = normalized.includes("discord");
  const isTelegram = normalized.includes("telegram");

  if (isDiscord) {
    return (
      <Badge variant="accent" className={cn("text-[10px]", className)}>
        <MessageSquare className="h-3 w-3" aria-hidden="true" />
        {label ?? "Discord"}
      </Badge>
    );
  }

  if (isTelegram) {
    return (
      <Badge variant="info" className={cn("text-[10px]", className)}>
        <Send className="h-3 w-3" aria-hidden="true" />
        {label ?? "Telegram"}
      </Badge>
    );
  }

  return (
    <Badge variant="secondary" className={cn("text-[10px]", className)}>
      <Webhook className="h-3 w-3" aria-hidden="true" />
      {label ?? channel}
    </Badge>
  );
}
