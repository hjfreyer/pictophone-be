import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const project = (name: string, folder: string, configPath: string) => ({
  plugins: [cloudflareTest({ wrangler: { configPath } })],
  test: { name, include: [`${folder}/**/*.test.ts`] },
});

export default defineConfig({
  test: {
    projects: [
      project("dolt", "test", "./test/wrangler.jsonc"),
      project("demo", "demo", "./wrangler.jsonc"),
    ],
  },
});
