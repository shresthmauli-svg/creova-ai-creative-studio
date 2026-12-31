import { mergeConfig } from "vite";
import baseConfig from "./vite.config";

export default mergeConfig(baseConfig, {
  // Vercel serves static assets from public/ alongside the Express function.
  // Keep normal local builds in dist/ and disable copying public/ into itself.
  publicDir: false,
  build: {
    outDir: "public",
    emptyOutDir: true,
  },
});
