import express from "express";
import { createApp } from "./server/index.js";

// Vercel's Express entry point. Local development and `npm start` keep using
// server/index.ts directly; Vercel imports this app as a serverless function.
const app: express.Express = createApp();

// Vercel is the single trusted reverse proxy for this deployment. This lets
// Express rate limits use Vercel's verified client IP instead of rejecting
// the platform's X-Forwarded-For header. Keep local server defaults unchanged.
app.set("trust proxy", 1);

export default app;
