import pg from "pg";
import type { readConfig } from "./config.ts";

export async function openDatabase(config: ReturnType<typeof readConfig>["database"]) {
  const schema = JSON.stringify(config.schema);
  const pool = new pg.Pool({
    connectionString: config.url,
    options: `-c search_path=${schema}`,
    max: 4,
    connectionTimeoutMillis: 2000,
    query_timeout: 2000,
  });
  pool.on("error", () => console.error("Gateway database connection lost"));
  return {
    query: (sql: string, params?: unknown[]) => pool.query(sql, params),
    connect: () => pool.connect(),
    close: () => pool.end(),
  };
}
