import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL must be set before importing @mini/db.");
}

const client = postgres(connectionString, { max: 10 });
export const db = drizzle(client);
export * from "./schema";
