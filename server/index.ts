import { loadConfig } from './config.js';
import { createAppServer } from './app.js';

process.title = 'tmux-deck';

async function main(): Promise<void> {
  const config = loadConfig();
  const { start } = createAppServer(config);
  const instance = await start();
  console.log(`tmux-deck listening on http://${instance.host}:${instance.port}`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`Received ${signal}, shutting down...`);
    await instance.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start tmux-deck:', err instanceof Error ? err.message : err);
  process.exit(1);
});
