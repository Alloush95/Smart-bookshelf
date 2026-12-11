import 'dotenv/config';
import { app } from './app.js';
import { closeEventStreams } from './services/event-stream.service.js';

const port = Number(process.env.PORT) || 3000;

const server = app.listen(port, () => {
  console.log(`Backend listening on port ${port}`);
});

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
  const hardDeadline = setTimeout(() => {
    console.error('Backend shutdown timed out.');
    process.exit(1);
  }, 10000);
  try {
    closeEventStreams();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    if (process.env.DATABASE_URL) {
      const { disconnectDatabase } = await import('./config/database.js');
      await disconnectDatabase();
    }
  } catch {
    console.error('Backend shutdown failed.');
    process.exitCode = 1;
  } finally {
    clearTimeout(forceClose);
    clearTimeout(hardDeadline);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
