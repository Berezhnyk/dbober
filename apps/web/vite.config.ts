import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://localhost:8080", changeOrigin: false } },
  },
  build: { chunkSizeWarningLimit: 2000 },
  test: { environment: "happy-dom" },
} as Parameters<typeof defineConfig>[0]);
