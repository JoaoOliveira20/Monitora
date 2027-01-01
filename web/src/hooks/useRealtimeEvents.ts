import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { AdminSseEventType, SystemLogEntry, SystemLogLevel } from "@/types/api";

export type RealtimeConnectionState = "connected" | "reconnecting" | "disconnected";

export interface RealtimeContextValue {
  connectionState: RealtimeConnectionState;
  lastEventAt: string | null;
  liveLogs: SystemLogEntry[];
  clearLiveLogs: () => void;
}

const MAX_LIVE_LOGS = 300;
const DEBOUNCE_MS = 300;

const EVENT_TYPES: AdminSseEventType[] = [
  "connected",
  "check.completed",
  "incident.changed",
  "alert.delivered",
  "config.updated",
  "monitoring.pause_changed",
  "integration.updated",
  "settings.updated",
  "log.entry",
];

const RealtimeContext = React.createContext<RealtimeContextValue>({
  connectionState: "disconnected",
  lastEventAt: null,
  liveLogs: [],
  clearLiveLogs: () => {},
});

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asSystemLogEntry(payload: Record<string, unknown>): SystemLogEntry | null {
  const message = typeof payload.message === "string" ? payload.message : null;
  if (!message) {
    return null;
  }

  const levelRaw = typeof payload.level === "string" ? payload.level : "info";
  const level: SystemLogLevel =
    levelRaw === "info" || levelRaw === "warn" || levelRaw === "error" || levelRaw === "audit"
      ? levelRaw
      : "info";

  const id =
    typeof payload.id === "number"
      ? payload.id
      : Date.now() + Math.floor(Math.random() * 1000);

  return {
    id,
    timestamp:
      typeof payload.timestamp === "string"
        ? payload.timestamp
        : new Date().toISOString(),
    level,
    category: typeof payload.category === "string" ? payload.category : "system",
    targetId: typeof payload.targetId === "string" ? payload.targetId : null,
    message,
    details:
      typeof payload.details === "object" && payload.details !== null
        ? (payload.details as Record<string, unknown>)
        : null,
  };
}

export function RealtimeEventsProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const [connectionState, setConnectionState] =
    React.useState<RealtimeConnectionState>("disconnected");
  const [lastEventAt, setLastEventAt] = React.useState<string | null>(null);
  const [liveLogs, setLiveLogs] = React.useState<SystemLogEntry[]>([]);

  const timersRef = React.useRef<Map<string, number>>(new Map());

  const scheduleInvalidation = React.useCallback(
    (key: QueryKey) => {
      const signature = JSON.stringify(key);
      const existing = timersRef.current.get(signature);
      if (existing !== undefined) {
        window.clearTimeout(existing);
      }
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(signature);
        void queryClient.invalidateQueries({ queryKey: key });
      }, DEBOUNCE_MS);
      timersRef.current.set(signature, timerId);
    },
    [queryClient]
  );

  const handleEvent = React.useCallback(
    (eventType: AdminSseEventType, payload: Record<string, unknown>) => {
      const nowIso = new Date().toISOString();
      setLastEventAt(nowIso);

      const targetId =
        typeof payload.targetId === "string" ? payload.targetId : undefined;

      switch (eventType) {
        case "connected":
          setConnectionState("connected");
          break;
        case "check.completed":
          scheduleInvalidation(["overview"]);
          scheduleInvalidation(["services"]);
          scheduleInvalidation(["metrics"]);
          if (targetId) {
            scheduleInvalidation(["service", targetId]);
          }
          break;
        case "incident.changed":
          scheduleInvalidation(["overview"]);
          scheduleInvalidation(["incidents"]);
          scheduleInvalidation(["services"]);
          if (targetId) {
            scheduleInvalidation(["service", targetId]);
          }
          break;
        case "alert.delivered":
          scheduleInvalidation(["overview"]);
          scheduleInvalidation(["notifications"]);
          scheduleInvalidation(["integrations"]);
          break;
        case "config.updated":
        case "monitoring.pause_changed":
          scheduleInvalidation(["overview"]);
          scheduleInvalidation(["services"]);
          scheduleInvalidation(["health"]);
          scheduleInvalidation(["settings"]);
          break;
        case "integration.updated":
          scheduleInvalidation(["integrations"]);
          scheduleInvalidation(["overview"]);
          break;
        case "settings.updated":
          scheduleInvalidation(["settings"]);
          scheduleInvalidation(["overview"]);
          scheduleInvalidation(["health"]);
          break;
        case "log.entry": {
          const entryCandidate =
            typeof payload.entry === "object" && payload.entry !== null
              ? (payload.entry as Record<string, unknown>)
              : payload;
          const entry = asSystemLogEntry(entryCandidate);
          if (entry) {
            setLiveLogs((prev) => {
              const next = [entry, ...prev];
              return next.length > MAX_LIVE_LOGS ? next.slice(0, MAX_LIVE_LOGS) : next;
            });
          }
          break;
        }
      }
    },
    [scheduleInvalidation]
  );

  React.useEffect(() => {
    if (!enabled) {
      setConnectionState("disconnected");
      return;
    }

    setConnectionState("reconnecting");
    const source = new EventSource("/api/admin/events", { withCredentials: true });

    source.onopen = () => {
      setConnectionState("connected");
    };

    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) {
        setConnectionState("disconnected");
      } else {
        setConnectionState("reconnecting");
      }
    };

    const listeners = EVENT_TYPES.map((eventType) => {
      const listener = (event: MessageEvent<string>) => {
        const parsed = parseJsonSafe(event.data) ?? {};
        const nested =
          typeof parsed.payload === "object" && parsed.payload !== null
            ? (parsed.payload as Record<string, unknown>)
            : parsed;
        handleEvent(eventType, nested);
      };
      source.addEventListener(eventType, listener as EventListener);
      return { eventType, listener };
    });

    source.onmessage = (event: MessageEvent<string>) => {
      const parsed = parseJsonSafe(event.data);
      if (!parsed || typeof parsed.type !== "string") {
        return;
      }
      if (EVENT_TYPES.includes(parsed.type as AdminSseEventType)) {
        const nested =
          typeof parsed.payload === "object" && parsed.payload !== null
            ? (parsed.payload as Record<string, unknown>)
            : parsed;
        handleEvent(parsed.type as AdminSseEventType, nested);
      }
    };

    const timersMap = timersRef.current;

    return () => {
      for (const { eventType, listener } of listeners) {
        source.removeEventListener(eventType, listener as EventListener);
      }
      source.close();
      for (const timerId of timersMap.values()) {
        window.clearTimeout(timerId);
      }
      timersMap.clear();
    };
  }, [enabled, handleEvent]);

  const clearLiveLogs = React.useCallback(() => {
    setLiveLogs([]);
  }, []);

  const value = React.useMemo<RealtimeContextValue>(
    () => ({
      connectionState,
      lastEventAt,
      liveLogs,
      clearLiveLogs,
    }),
    [connectionState, lastEventAt, liveLogs, clearLiveLogs]
  );

  return React.createElement(RealtimeContext.Provider, { value }, children);
}

export function useRealtimeEvents(): RealtimeContextValue {
  return React.useContext(RealtimeContext);
}
