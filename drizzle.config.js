import { defineConfig } from "drizzle-kit";
import { resolveDbPath } from "./src/store/paths.js";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/store/schema.js",
  out: "./.migrations",
  dbCredentials: { url: process.env.WINCH_DB || resolveDbPath() },
});
