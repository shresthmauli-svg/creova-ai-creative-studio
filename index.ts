import express from "express";
import { createApp } from "./server/index.js";

// Vercel's Express entry point. Local development and `npm start` keep using
// server/index.ts directly; Vercel imports this app as a serverless function.
const app: express.Express = createApp();

export default app;
