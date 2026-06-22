import { createApp } from "./app.js";
import { env } from "./lib/env.js";
import { prisma } from "./lib/prisma.js";
import { startSchedulers, stopSchedulers } from "./lib/scheduler.js";

const app = createApp();

const server = app.listen(env.port, () => {
  console.log(`Inventory Service listening on http://localhost:${env.port}`);
  startSchedulers();
});

async function shutdown(signal: string) {
  console.log(`\n${signal} received, shutting down...`);
  stopSchedulers();
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
