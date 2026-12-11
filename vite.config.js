import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig(({ command, mode }) => {
  const includeDebugRoutes = command === "serve"
    || mode === "development"
    || process.env.VITE_DEBUG_CATALOG === "1";

  return {
    root: "src",
    base: "./",
    define: {
      __INCLUDE_DEBUG_ROUTES__: JSON.stringify(includeDebugRoutes),
    },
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
  };
});
