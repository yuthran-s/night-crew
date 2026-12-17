import { createApp } from "./app.js";
import { DEFAULT_PORT } from "./config.js";

const app = createApp();
const server = app.listen(DEFAULT_PORT, "127.0.0.1", () => {
  console.log(`Harbor Notes API listening on http://127.0.0.1:${DEFAULT_PORT}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
