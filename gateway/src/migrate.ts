import { openDatabase } from "./database.ts";
import { readConfig } from "./config.ts";
import { runMigrations } from "./migrations.ts";

const config = readConfig(process.env);
const database = await openDatabase(config.database);
try {
  const applied = await runMigrations(database, config.database.schema);
  console.info(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database migrations are already current");
} finally {
  await database.close();
}
