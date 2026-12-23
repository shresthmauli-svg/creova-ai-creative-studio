import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import type { ApiErrorResponse } from "../shared/types.js";
import { logStartupMode } from "./agentClient.js";
import { env, getHealthState } from "./env.js";
import { chatRouter } from "./routes/chat.js";

const app = express();

app.disable("x-powered-by");

// Basic security headers without extra dependency overhead.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.use(express.json({ limit: "256kb" }));

app.get("/api/health", (_req, res) => {
  res.json(getHealthState());
});

app.use("/api", chatRouter);

// Serve built Vite frontend when present (single deployable production server).
const distDir = path.resolve(process.cwd(), "dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api/")) {
      res.sendFile(path.join(distDir, "index.html"));
      return;
    }
    next();
  });
}

// JSON parse & fallback error handler (never leaks stack traces).
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    (err as { type?: unknown }).type === "entity.parse.failed"
  ) {
    res.status(400).json({
      error: "Invalid JSON request body.",
      code: "invalid_json",
    } satisfies ApiErrorResponse);
    return;
  }

  console.error("[CREOVA] Unhandled server error");
  res.status(500).json({
    error: "An unexpected server error occurred.",
    code: "internal_error",
  } satisfies ApiErrorResponse);
});

app.listen(env.port, () => {
  console.log(`[CREOVA] Express server listening on http://localhost:${env.port}`);
  logStartupMode();
});
