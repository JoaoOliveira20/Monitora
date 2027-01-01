import type { IncomingMessage, ServerResponse } from "node:http";

import type { AdminSseEvent } from "./admin-types.js";

export const MAX_SSE_CLIENTS = 20;
const HEARTBEAT_INTERVAL_MS = 25_000;

export interface SseClientSessionMeta {
  sessionHash: string | null;
  expiresAtMs: number | null;
}

interface SseClientEntry {
  res: ServerResponse;
  sessionHash: string | null;
  expiresAtMs: number | null;
}

export class AdminSseHub {
  private readonly clients = new Map<ServerResponse, SseClientEntry>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly maxClients: number;
  private readonly nowFn: () => Date;

  constructor(options: { maxClients?: number; now?: () => Date } = {}) {
    this.maxClients = Math.max(1, Math.floor(options.maxClients ?? MAX_SSE_CLIENTS));
    this.nowFn = options.now ?? (() => new Date());
  }

  get activeClientCount(): number {
    return this.clients.size;
  }

  addClient(
    req: IncomingMessage,
    res: ServerResponse,
    extraHeaders: Record<string, string> = {},
    sessionMeta?: SseClientSessionMeta
  ): boolean {
    return this.attachClient(req, res, extraHeaders, sessionMeta);
  }

  attachClient(
    req: IncomingMessage,
    res: ServerResponse,
    extraHeaders: Record<string, string> = {},
    sessionMeta?: SseClientSessionMeta
  ): boolean {
    if (this.clients.size >= this.maxClients) {
      return false;
    }

    req.socket.setTimeout(0);
    res.setTimeout(0);

    res.writeHead(200, {
      ...extraHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, private",
      Pragma: "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      Vary: "Cookie, Origin",
    });

    const entry: SseClientEntry = {
      res,
      sessionHash: sessionMeta?.sessionHash ?? null,
      expiresAtMs: sessionMeta?.expiresAtMs ?? null,
    };

    this.clients.set(res, entry);
    this.ensureHeartbeat();

    const cleanup = (): void => {
      this.removeClient(res);
    };
    req.once("close", cleanup);
    req.once("error", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);

    const connectedEvent: AdminSseEvent = {
      type: "connected",
      timestamp: this.nowFn().toISOString(),
      payload: { activeClients: this.clients.size },
    };
    this.writeToClient(res, this.formatEvent(connectedEvent));
    return true;
  }

  closeSession(sessionHash: string): void {
    if (!sessionHash) {
      return;
    }
    for (const [res, entry] of [...this.clients.entries()]) {
      if (entry.sessionHash === sessionHash) {
        this.closeAndRemoveClient(res);
      }
    }
  }

  broadcast(event: AdminSseEvent): void {
    if (this.clients.size === 0) {
      return;
    }
    const nowMs = this.nowFn().getTime();
    const serialized = this.formatEvent(event);
    for (const [res, entry] of [...this.clients.entries()]) {
      if (entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs) {
        this.closeAndRemoveClient(res);
        continue;
      }
      this.writeToClient(res, serialized);
    }
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const res of [...this.clients.keys()]) {
      try {
        res.end();
      } catch {
      }
    }
    this.clients.clear();
  }

  private formatEvent(event: AdminSseEvent): string {
    return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  private writeToClient(res: ServerResponse, chunk: string): void {
    if (res.writableEnded || res.destroyed) {
      this.removeClient(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      this.removeClient(res);
    }
  }

  private closeAndRemoveClient(res: ServerResponse): void {
    this.removeClient(res);
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
      }
    }
  }

  private removeClient(res: ServerResponse): void {
    if (!this.clients.delete(res)) {
      return;
    }
    if (this.clients.size === 0) {
      this.stopHeartbeat();
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      const nowMs = this.nowFn().getTime();
      for (const [res, entry] of [...this.clients.entries()]) {
        if (entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs) {
          this.closeAndRemoveClient(res);
          continue;
        }
        this.writeToClient(res, ": keepalive\n\n");
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
