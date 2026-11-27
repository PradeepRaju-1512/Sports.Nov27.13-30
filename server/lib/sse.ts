import type { Request, Response } from "express";

export type SseEventType =
  | "CONNECTED"
  | "HEARTBEAT"
  | "MATCH_EVENT"
  | "MATCH_STATUS"
  | "MATCH_CLOCK"
  | "NAV_UPDATED"
  | "NOTICE_UPDATED"
  | "CLUB_ACTIVITY"
  | "NOTIFICATION"
  | "AUCTION_STAGE"
  | "AUCTION_BID"
  | "AUCTION_OUTCOME"
  | "AUCTION_UPDATED"
  | "AUCTION_PROJECTOR";

interface SseClient {
  id: number;
  res: Response;
  userId: number | null;
}

const clients = new Set<SseClient>();
let nextClientId = 1;

export function registerSseStream(req: Request, res: Response, userId: number | null) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  req.socket?.setKeepAlive?.(true);
  req.socket?.setNoDelay?.(true);
  res.flushHeaders?.();

  const client: SseClient = { id: nextClientId++, res, userId };
  clients.add(client);

  res.write(`event: CONNECTED\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(`event: HEARTBEAT\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
    } catch {
      cleanup();
    }
  }, 25000);

  const cleanup = () => {
    clearInterval(heartbeat);
    clients.delete(client);
  };

  req.on("close", cleanup);
  req.on("error", cleanup);
}

export function broadcastSse(
  eventType: SseEventType,
  payload: Record<string, unknown>,
  targetUserIds?: number[]
) {
  const data = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    if (targetUserIds && (client.userId === null || !targetUserIds.includes(client.userId))) {
      continue;
    }
    try {
      client.res.write(data);
    } catch {
      clients.delete(client);
    }
  }
}

export function closeAllSseStreams() {
  for (const client of clients) {
    try {
      client.res.end();
    } catch {
      // ignore stream close errors on shutdown
    }
  }
  clients.clear();
}
