import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import type { ApiErrorResponse } from "../shared/types.js";
import { logStartupMode } from "./agentClient.js";
import { env, getHealthState } from "./env.js";
import { createChatRouter, type ChatRouterOptions } from "./routes/chat.js";
import { createEditRouter, type EditRouterOptions } from "./routes/edits.js";

export function createApp(
  routerOptions?: ChatRouterOptions,
  editRouterOptions?: EditRouterOptions
): express.Express {
  const app = express();

  app.disable("x-powered-by");

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  // Prevent caching of API GET JSON responses (including 400/404/429/503/errors)
  // while preserving SSE stream headers (`no-cache, no-transform`) on /stream.
  app.use("/api", (req, res, next) => {
    if (req.method === "GET" && !req.path.endsWith("/stream") && !res.headersSent) {
      res.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json(getHealthState());
  });

  // Body parsing happens per-route inside routers AFTER rate limiting.
  app.use("/api", createChatRouter(routerOptions));
  app.use("/api", createEditRouter(editRouterOptions));

  // Serve the normal local build from dist/, or the Vercel build from public/.
  // Vercel bundles public/ with the Express function as a fallback for the SPA
  // entry point while its static-file layer serves the same assets directly.
  const distDir = path.resolve(process.cwd(), "dist");
  const vercelPublicDir = path.resolve(process.cwd(), "public");
  const frontendDir = fs.existsSync(distDir) ? distDir : vercelPublicDir;
  if (fs.existsSync(frontendDir)) {
    app.use(express.static(frontendDir));
    app.use((req, res, next) => {
      if (req.method === "GET" && !req.path.startsWith("/api/")) {
        res.sendFile(path.join(frontendDir, "index.html"));
        return;
      }
      next();
    });
  }

  // Fallback safe JSON error handler (never leaks stack traces or HTML error pages).
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (
      req.method === "GET" &&
      (req.originalUrl === "/api" || req.originalUrl.startsWith("/api/")) &&
      !req.path.endsWith("/stream") &&
      !res.headersSent
    ) {
      res.setHeader("Cache-Control", "no-store");
    }
    if (typeof err === "object" && err !== null) {
      const e = err as { type?: unknown; status?: unknown };
      if (e.type === "entity.too.large" || e.status === 413) {
        res.status(413).json({
          error: "Request body exceeds the 256 KB limit.",
          code: "payload_too_large",
        } satisfies ApiErrorResponse);
        return;
      }
      if (e.type === "entity.parse.failed" || e.status === 400) {
        res.status(400).json({
          error: "Invalid JSON request body.",
          code: "invalid_request",
        } satisfies ApiErrorResponse);
        return;
      }
    }

    console.error("[CREOVA] Unhandled server error");
    res.status(500).json({
      error: "An unexpected server error occurred.",
      code: "internal_error",
    } satisfies ApiErrorResponse);
  });

  return app;
}

// Start server only when executed as entrypoint (allows importing createApp in tests).
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const app = createApp();
  app.listen(env.port, () => {
    console.log(`[CREOVA] Express server listening on http://localhost:${env.port}`);
    logStartupMode();
  });
}
