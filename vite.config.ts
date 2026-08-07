import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  base: "/cvd/",
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        dual: resolve(__dirname, "dual.html"),
      },
    },
  },
});
