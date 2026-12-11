import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5178, strictPort: true },
  build: {
    outDir: "dist/client",
    sourcemap: false,
    chunkSizeWarningLimit: 950,
    rollupOptions: {
      output: {
        // The office launcher accepts .js files as client assets. PDF.js still loads this worker as a module.
        assetFileNames: ({ names }) => names.includes("pdf.worker.min.mjs")
          ? "assets/[name]-[hash].js"
          : "assets/[name]-[hash][extname]",
      },
    },
  },
});
