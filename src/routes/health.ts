import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import { asyncHandler } from '../utils/route-helpers';

const router = Router();

router.get(
  '/health',
  asyncHandler((_req: Request, res: Response) => {
    let dbOk = false;
    try {
      const row = getDb().prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
      dbOk = row?.ok === 1;
    } catch {
      // db is down, we'll report it below
    }

    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'healthy' : 'unhealthy',
      timestamp: new Date().toISOString(),
      db: dbOk ? 'connected' : 'error',
    });
  }),
);

export default router;
