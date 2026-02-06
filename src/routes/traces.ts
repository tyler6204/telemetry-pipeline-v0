import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import * as tracesRepo from '../db/traces.repository';
import * as eventsRepo from '../db/events.repository';
import {
  CreateTraceSchema,
  CreateEventsSchema,
  FinalizeTraceSchema,
  rowToTrace,
} from '../models/trace';
import { runQAPipeline } from '../services/qa.service';
import { logger } from '../utils/logger';
import { asyncHandler, formatZodError } from '../utils/route-helpers';

const router = Router();

router.post(
  '/traces',
  asyncHandler((req: Request, res: Response) => {
    const parsed = CreateTraceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', details: formatZodError(parsed.error) });
      return;
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    tracesRepo.insert({
      id,
      developer_id: parsed.data.developer_id,
      repo_url: parsed.data.repo_url,
      pr_number: parsed.data.pr_number ?? null,
      issue_ref: parsed.data.issue_ref ?? null,
      branch: parsed.data.branch,
      created_at: now,
      updated_at: now,
    });

    logger.info('Trace created', { trace_id: id, developer_id: parsed.data.developer_id });

    res.status(201).json({ id, status: 'active', created_at: now });
  }),
);

router.get(
  '/traces',
  asyncHandler((req: Request, res: Response) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);

    const { rows, total } = tracesRepo.list(limit, offset);
    const traces = rows.map((row) => rowToTrace(row));

    res.json({ traces, count: traces.length, total, limit, offset });
  }),
);

router.get(
  '/traces/:id',
  asyncHandler((req: Request, res: Response) => {
    const id = req.params.id as string;

    const row = tracesRepo.findById(id);
    if (!row) {
      res.status(404).json({ error: 'Trace not found' });
      return;
    }

    const events = eventsRepo.findByTraceId(id);
    res.json(rowToTrace(row, events));
  }),
);

router.post(
  '/traces/:id/events',
  asyncHandler((req: Request, res: Response) => {
    const id = req.params.id as string;

    const trace = tracesRepo.findStatus(id);
    if (!trace) {
      res.status(404).json({ error: 'Trace not found' });
      return;
    }

    if (trace.status !== 'active') {
      res.status(409).json({
        error: 'Trace is not active',
        details: `Trace status is '${trace.status}'. Events can only be added to active traces.`,
      });
      return;
    }

    const parsed = CreateEventsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', details: formatZodError(parsed.error) });
      return;
    }

    let nextSeq = eventsRepo.getMaxSequence(id) + 1;
    const eventParams = parsed.data.events.map((event) => ({
      id: uuidv4(),
      trace_id: id,
      type: event.type,
      timestamp: event.timestamp || new Date().toISOString(),
      data: JSON.stringify(event.data),
      sequence: nextSeq++,
    }));

    eventsRepo.insertBatch(id, eventParams);

    logger.info('Events added to trace', { trace_id: id, count: eventParams.length });

    res.status(201).json({
      trace_id: id,
      events_added: eventParams.length,
      events: eventParams.map((e) => ({ id: e.id, sequence: e.sequence })),
    });
  }),
);

router.post(
  '/traces/:id/finalize',
  asyncHandler((req: Request, res: Response) => {
    const id = req.params.id as string;

    // validate before touching the db
    const parsed = FinalizeTraceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', details: formatZodError(parsed.error) });
      return;
    }

    const now = new Date().toISOString();

    // atomic update, only works if trace is currently active (prevents double-finalize)
    const changes = tracesRepo.finalize(
      id,
      parsed.data.final_diff,
      parsed.data.pr_number ?? null,
      now,
    );

    if (changes === 0) {
      const current = tracesRepo.findStatus(id);
      if (!current) {
        res.status(404).json({ error: 'Trace not found' });
      } else {
        res.status(409).json({
          error: 'Trace is not active',
          details: `Trace status is '${current.status}'. Only active traces can be finalized.`,
        });
      }
      return;
    }

    logger.info('Trace finalized', { trace_id: id });

    runQAPipeline(id).catch((err) => {
      logger.error('QA pipeline failed', {
        trace_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    res.json({
      id,
      status: 'finalized',
      finalized_at: now,
      message: 'Trace finalized. QA pipeline started.',
    });
  }),
);

export default router;
