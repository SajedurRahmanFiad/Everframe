import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config, ensureStorageDirectories } from './server/config';
import { getDb } from './server/db';
import { isAllowedOrigin } from './server/auth';
import { attachSocketServer } from './server/socket';
import { createApiRouter } from './server/routes';
import { startCleanupScheduler } from './server/cleanup';

async function bootstrap(): Promise<void> {
  ensureStorageDirectories();
  getDb();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers (omit X-Frame-Options so AI Studio preview iframe works cleanly)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');

    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
    if (origin && isAllowedOrigin(origin, host)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const httpServer = http.createServer(app);
  const hub = attachSocketServer(httpServer);

  app.use('/api', createApiRouter(hub));

  // Unmatched API routes return clean JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  startCleanupScheduler((movieId) => hub.isMovieActivelyPlaying(movieId));

  if (config.isProd) {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir, { index: false }));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(config.port, '0.0.0.0', () => {
    console.log(`Private Together server listening on http://localhost:${config.port}`);
  });

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start Private Together server:', err);
  process.exit(1);
});
