import { defineConfig } from "vite";

export default defineConfig({
  // The relayer SDK loads its wasm via `new URL(..., import.meta.url)`; keep it out of dep pre-bundling.
  optimizeDeps: { exclude: ["@zama-fhe/relayer-sdk"] },
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
});
