import { PrismaClient } from "@prisma/client";

let prismaInstance = null;

function getPrismaInstance() {
  if (!prismaInstance) {
    prismaInstance = new PrismaClient({
      log: ["error", "warn"], // log errors but not every query
      datasources: {
        db: {
          url: process.env.DATABASE_URL,
        },
      },
    });
  }
  return prismaInstance;
}

export default getPrismaInstance;
