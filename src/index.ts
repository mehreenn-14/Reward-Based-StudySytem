import path from 'node:path';
import { checkDatabaseHealth, createPool } from './data-access/db.js';
import { createApp } from './presentation/app.js';
import { getAppConfig, loadEnvFileIfExists } from './shared/config.js';

loadEnvFileIfExists();
const config = getAppConfig();
const pool = createPool(config.databaseUrl);

const app = createApp({
  checkHealth: () => checkDatabaseHealth(pool),
  authMode: config.authMode,
  clientDistDir: path.resolve(process.cwd(), 'dist/client'),
});

const server = app.listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
});

async function shutdown(): Promise<void> {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  void shutdown();
});

process.on('SIGTERM', () => {
  void shutdown();
});
