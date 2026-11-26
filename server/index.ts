import "dotenv/config";
import path from "path";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import cookieParser from "cookie-parser";
import { createServer as createViteServer } from "vite";
import { pool, verifyDatabaseConnection } from "./db/index.ts";
import { attachSession } from "./middleware/auth.ts";
import { closeAllSseStreams, registerSseStream } from "./lib/sse.ts";
import { PLAYER_UPLOADS_DIR, UPLOADS_DIR } from "./lib/storage.ts";
import {
  buildCorsOptions,
  createRateLimiter,
  parseTrustProxySetting,
  validateProductionSessionSecret,
} from "./lib/security.ts";
import authRoutes from "./routes/auth.ts";
import bootstrapRoutes from "./routes/bootstrap.ts";
import clubRoutes from "./routes/clubs.ts";
import roleRoutes from "./routes/roles.ts";
import tournamentRoutes from "./routes/tournaments.ts";
import matchRoutes from "./routes/matches.ts";
import archiveRoutes from "./routes/archive.ts";
import playerRoutes from "./routes/players.ts";
import auctionRoutes from "./routes/auction.ts";

// Fail fast in production if SESSION_SECRET is missing or weak
validateProductionSessionSecret();

const PORT = Number(process.env.PORT ?? 3000);
const isProd = process.env.NODE_ENV === "production";

async function startServer() {
  await verifyDatabaseConnection();

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", parseTrustProxySetting());

  app.use(
    helmet({
      contentSecurityPolicy: isProd
        ? {
            directives: {
              defaultSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
              fontSrc: ["'self'", "https://fonts.gstatic.com"],
              imgSrc: ["'self'", "data:", "blob:"],
              scriptSrc: ["'self'"],
            },
          }
        : false,
    })
  );

  app.use(cors(buildCorsOptions()));

  app.use(
    compression({
      filter: (req, res) => {
        if (req.path.startsWith("/api/stream")) return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: "2mb" }));
  app.use(attachSession);

  // Campus-NAT-safe rate limiters (keyed by uid:<id> when signed in, req.ip when anonymous)
  const authLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyPrefix: "auth",
  });
  const writeLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 180,
    exemptPrivileged: true,
    keyPrefix: "write",
  });

  app.use("/api", (req, res, next) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      writeLimiter(req, res, next);
      return;
    }
    next();
  });

  app.use("/uploads/players", express.static(PLAYER_UPLOADS_DIR));
  app.use("/uploads", express.static(UPLOADS_DIR));

  // SSE Real-time Delta Stream
  app.get("/api/stream", (req, res) => {
    registerSseStream(req, res, req.actor?.id ?? null);
  });

  // API Routes
  app.use("/api/auth", authLimiter, authRoutes);
  app.use("/api", bootstrapRoutes);
  app.use("/api/clubs", clubRoutes);
  app.use("/api/roles", roleRoutes);
  app.use("/api/tournaments", tournamentRoutes);
  app.use("/api/matches", matchRoutes);
  app.use("/api/archive", archiveRoutes);
  app.use("/api/players", playerRoutes);
  app.use("/api/auction", auctionRoutes);

  // Clean API error handler (never leaks raw stack traces)
  app.use("/api", (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("[API ERROR]", err);
    const status = typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
    const message = status < 500 && err instanceof Error ? err.message : "An internal server error occurred.";
    res.status(status).json({ error: message });
  });

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPublic = path.resolve(process.cwd(), "dist/public");
    app.use(
      express.static(distPublic, {
        maxAge: "7d",
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPublic, "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[SERVER] IIITT Sports Platform listening on http://0.0.0.0:${PORT} (${isProd ? "production" : "development"})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[SERVER] Received ${signal}. Closing SSE streams, HTTP server, and PostgreSQL pool...`);
    closeAllSseStreams();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

startServer().catch((err) => {
  console.error("[BOOT ERROR]", err);
  process.exit(1);
});
