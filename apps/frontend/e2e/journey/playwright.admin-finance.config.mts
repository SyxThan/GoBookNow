import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import journeys from "../../playwright.journey.config.mts";
import { bankQrEnvironment } from "./bank-qr-fixtures.ts";

const [backend, , , admin] = Array.isArray(journeys.webServer)
  ? journeys.webServer
  : [];
if (!backend || !admin)
  throw new Error("Admin finance journeys need the backend and Admin servers");

const frontend = (path: string) =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));

export default defineConfig({
  ...journeys,
  testDir: ".",
  testMatch: "**/admin-finance.spec.ts",
  globalSetup: "./global-setup.ts",
  outputDir: frontend("test-results/admin-finance-journey"),
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: frontend("playwright-report/admin-finance-journey"),
        open: "never",
      },
    ],
    [
      "junit",
      { outputFile: frontend("test-results/admin-finance-journey.xml") },
    ],
  ],
  use: { ...journeys.use, baseURL: process.env.ADMIN_E2E_BASE_URL },
  webServer: [
    { ...backend, env: { ...backend.env, ...bankQrEnvironment } },
    admin,
  ],
});
