import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TestContext, setupTestServer, startServer, stopServer, request } from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('create');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('POST /api/traces - Create Trace', () => {
  it('creates a trace with all required fields', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'https://github.com/example/app',
      branch: 'fix/bug-42',
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeTypeOf('string');
    expect((res.body.id as string).length).toBeGreaterThan(0);
    expect(res.body.status).toBe('active');
    expect(res.body.created_at).toBeTypeOf('string');
  });

  it('creates a trace with all optional fields', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-2',
      repo_url: 'https://github.com/example/app',
      branch: 'feature/new-thing',
      pr_number: 123,
      issue_ref: 'GH-456',
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
  });

  it('rejects missing developer_id with proper error shape', async () => {
    const res = await api('POST', '/api/traces', {
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
    expect(res.body).toHaveProperty('details');
    expect(res.body.error).toContain('Validation');
    expect(res.body.details).toBeTypeOf('string');
  });

  it('rejects missing repo_url with proper error shape', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      branch: 'main',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
    expect(res.body.details).toBeTypeOf('string');
  });

  it('rejects missing branch', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'https://github.com/example/app',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });

  it('rejects invalid repo_url (not a URL)', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'not-a-url',
      branch: 'main',
    });

    expect(res.status).toBe(400);
    expect(res.body.details).toBeTypeOf('string');
    expect((res.body.details as string).toLowerCase()).toContain('url');
  });

  it('rejects empty developer_id', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: '',
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });

  it('generates unique IDs for each trace', async () => {
    const res1 = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });
    const res2 = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });

    expect(res1.body.id).not.toBe(res2.body.id);
  });

  it('accepts developer_id at max length (255 chars)', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'x'.repeat(255),
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });

    expect(res.status).toBe(201);
  });

  it('rejects developer_id exceeding max length (256 chars)', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'x'.repeat(256),
      repo_url: 'https://github.com/example/app',
      branch: 'main',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });

  it('rejects negative pr_number', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-1',
      repo_url: 'https://github.com/example/app',
      branch: 'main',
      pr_number: -1,
    });

    expect(res.status).toBe(400);
  });

  it('rejects empty body', async () => {
    const res = await api('POST', '/api/traces', {});

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });
});
