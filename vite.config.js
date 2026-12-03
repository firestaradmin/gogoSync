import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: "src",
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  build: {
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./src/index.html", import.meta.url)),
        tray: fileURLToPath(new URL("./src/tray-popup.html", import.meta.url)),
      },
    },
    outDir: "../dist",
    emptyOutDir: true,
  },
});
