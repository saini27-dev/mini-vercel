import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const connectionString = process.env.DATABASE_URL ?? "postgres://mini:mini@localhost:5432/mini_vercel";
const client = postgres(connectionString, { max: 1 });

try {
  await migrate(drizzle(client), { migrationsFolder: path.resolve(import.meta.dir, "../drizzle") });
  console.info("Database migrations are up to date.");
} catch (cause) {
  console.error("Database migration failed:", cause);
  process.exitCode = 1;
} finally {
  await client.end();
}
