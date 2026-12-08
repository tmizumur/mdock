import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    css: { include: [/styles\.css\?raw$/] },
  },
});
