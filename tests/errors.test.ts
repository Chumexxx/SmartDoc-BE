import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorHandler } from '../src/errors/error-handler.js';
import { api } from './helpers.js';

describe('request ids and unexpected errors', () => {
  it('every response carries a request id, and a valid incoming one is kept', async () => {
    const fresh = await api().get('/health').expect(200);
    expect(fresh.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const kept = await api().get('/health').set('X-Request-Id', 'trace-abc-12345').expect(200);
    expect(kept.headers['x-request-id']).toBe('trace-abc-12345');
    const bad = await api().get('/health').set('X-Request-Id', 'x y <script>').expect(200);
    expect(bad.headers['x-request-id']).not.toBe('x y <script>');
  });

  it('a crash returns a generic 500 with the request id and no internals', async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { id: string }).id = 'req-test-0001';
      next();
    });
    app.get('/boom', () => {
      throw new Error('database password is hunter2');
    });
    app.use(errorHandler);
    const res = await request(app).get('/boom').expect(500);
    expect(res.body.error).toMatchObject({ code: 'INTERNAL', requestId: 'req-test-0001' });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });
});
