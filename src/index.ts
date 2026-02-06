import 'dotenv/config';
import express from 'express';
import { initDb, closeDb } from './db';
import healthRouter from './routes/health';
import tracesRouter from './routes/traces';
import { logger } from './utils/logger';

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

// json body parser, 10mb limit should be plenty for even massive traces
app.use(express.json({ limit: '10mb' }));

// log every request w/ how long it took
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info(`${req.method} ${req.path} ${res.statusCode}`, {
      duration_ms: duration,
    });
  });
  next();
});

app.use('/api', healthRouter);
app.use('/api', tracesRouter);

// catch anything that doesn't match a route
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// global error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // client screwups (bad json, etc) get their own status code
  const status =
    'status' in err && typeof (err as Record<string, unknown>).status === 'number'
      ? ((err as Record<string, unknown>).status as number)
      : undefined;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: err.message || 'Bad request' });
    return;
  }

  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

function start(): void {
  initDb();
  logger.info('Database initialized');

  const server = app.listen(port, () => {
    logger.info(`Telemetry Pipeline API running on port ${port}`);
  });

  // clean shutdown so we don't corrupt the db
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully`);
    server.close(() => {
      closeDb();
      logger.info('Server closed');
      process.exit(0);
    });

    // if something hangs, bail after 10s
    setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });
}

export { app }; // for tests

// only start the server if this file is run directly (not imported)
if (require.main === module) {
  start();
}
