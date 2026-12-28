import dotenv from "dotenv";
dotenv.config();
import app from "./app";
import { prisma } from "./config/lib";

const PORT = process.env.PORT;
const server = app.listen(PORT, () => {
  console.log(`server is running on port ${PORT}.
        link: http://localhost:${PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down gracefully...`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
