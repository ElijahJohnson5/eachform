// F7: a rejected Origin used to make the panel silently not render. The browser still gets a
// bare 403; the operator gets one actionable log line per distinct origin.
import { describe, expect, it } from 'vitest';

import { createEachformServer } from './server.ts';
import type { SlotRouteOptions } from './slot-handler.ts';
import { TENANT_A, captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

function setup(slotRoute: SlotRouteOptions): {
  capture: CapturingLogger;
  post: (origin: string) => Promise<Response>;
} {
  const capture = captureLogger();
  const eachform = createEachformServer({
    appId: 'app_1',
    environment: 'development',
    logger: capture.logger,
    resolveContext: () => TENANT_A,
    slotRoute,
  });
  const post = (origin: string) =>
    eachform.handleSlotRequest(
      new Request('http://localhost:3000/api/eachform/slots', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eachform-request': '1', origin },
        body: JSON.stringify({ slot: 'job.details.sidebar', slotContext: {} }),
      }),
    );
  return { capture, post };
}

const rejections = (capture: CapturingLogger) =>
  capture.events.filter((event) => event.event === 'eachform.slot.origin_rejected');

describe('origin diagnostics', () => {
  it('logs received and expected origin and how to fix it; the browser gets a bare 403', async () => {
    const { capture, post } = setup({ allowedOrigins: ['http://localhost:3000'] });
    const response = await post('http://127.0.0.1:3000');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
    expect(rejections(capture)).toEqual([
      {
        level: 'warn',
        event: 'eachform.slot.origin_rejected',
        fields: {
          receivedOrigin: 'http://127.0.0.1:3000',
          expectedOrigins: 'http://localhost:3000',
          hint: expect.stringMatching(/slotRoute\.allowedOrigins.*APP_ORIGIN/),
        },
      },
    ]);
  });

  it('explains a missing allowedOrigins setting too', async () => {
    const { capture, post } = setup({});
    expect((await post('http://localhost:3000')).status).toBe(403);
    expect(rejections(capture)[0]?.fields).toMatchObject({
      receivedOrigin: 'http://localhost:3000',
      expectedOrigins: '(slotRoute.allowedOrigins not set)',
      hint: expect.stringContaining('Set slotRoute.allowedOrigins'),
    });
  });

  it('logs each origin once, at most 32 of them, and never unprintable input', async () => {
    const { capture, post } = setup({ allowedOrigins: ['https://app.example'] });
    await post('https://evil.example');
    await post('https://evil.example');
    for (let i = 0; i < 40; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      await post(`https://evil-${i}.example`);
    }
    expect(rejections(capture)).toHaveLength(32);
    const fresh = setup({ allowedOrigins: ['https://app.example'] });
    await fresh.post(`https://${'a'.repeat(200)}.example`);
    expect(rejections(fresh.capture)[0]?.fields['receivedOrigin']).toBe(
      '(not printable or too long)',
    );
  });

  it('logs nothing for an allowed origin', async () => {
    const { capture, post } = setup({ allowedOrigins: ['http://localhost:3000'] });
    await post('http://localhost:3000');
    expect(rejections(capture)).toEqual([]);
  });
});
