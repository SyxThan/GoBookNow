import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import journeys from "../../playwright.journey.config.mts";
import { bankQrEnvironment } from "./bank-qr-fixtures.ts";

const [backend, customer] = Array.isArray(journeys.webServer)
  ? journeys.webServer
  : [];
if (!backend || !customer)
  throw new Error("Bank QR journeys need the backend and customer servers");

const frontend = (path: string) =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));

export default defineConfig({
  ...journeys,
  testDir: ".",
  testMatch: "**/bank-qr.spec.ts",
  globalSetup: "./global-setup.ts",
  outputDir: frontend("test-results/bank-qr-journey"),
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: frontend("playwright-report/bank-qr-journey"),
        open: "never",
      },
    ],
    ["junit", { outputFile: frontend("test-results/bank-qr-journey.xml") }],
  ],
  webServer: [
    { ...backend, env: { ...backend.env, ...bankQrEnvironment } },
    customer,
  ],
});
