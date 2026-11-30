import { EventEmitter } from 'node:events';
import type { Browser, Page } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import {
  TURNSTILE_ERROR_DESCRIPTIONS,
  attachTurnstileDiagnostics,
  describeTurnstileError,
} from '../src/diagnostics.js';
import { launchTestBrowser } from './helpers/browser.js';

function createMockPage(initialBodyText = '') {
  const emitter = new EventEmitter();
  let bodyText = initialBodyText;

  const page = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return page;
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return page;
    },
    evaluate: async <Arg>(fn: (arg: Arg) => string | null, arg: Arg) => {
      const prevDocument = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = { body: { innerText: bodyText } };
      try {
        return fn(arg);
      } finally {
        if (prevDocument === undefined) {
          delete (globalThis as { document?: unknown }).document;
        } else {
          (globalThis as { document?: unknown }).document = prevDocument;
        }
      }
    },
  } as unknown as Page;

  return {
    page,
    listenerCount: (event: string) => emitter.listenerCount(event),
    emitRequest: (url: string) => emitter.emit('request', { url: () => url }),
    emitRequestFailed: (url: string, errorText = 'net::ERR_FAILED') =>
      emitter.emit('requestfailed', {
        url: () => url,
        failure: () => ({ errorText }),
      }),
    emitResponse: (url: string, status = 200, body = '') =>
      emitter.emit('response', {
        url: () => url,
        status: () => status,
        text: async () => body,
      }),
    setBodyText: (text: string) => {
      bodyText = text;
    },
  };
}

describe('attachTurnstileDiagnostics', () => {
  it('tracks failure_retry and widget error requests passively', () => {
    const mock = createMockPage();
    const diag = attachTurnstileDiagnostics(mock.page);

    expect(diag.failedRequests).toBe(0);
    mock.emitRequest('https://example.com/api/normal');
    expect(diag.failedRequests).toBe(0);

    mock.emitRequest('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/failure_retry');
    mock.emitRequest('https://challenges.cloudflare.com/error?code=110200');
    expect(diag.failedRequests).toBe(2);

    diag.reset();
    expect(diag.failedRequests).toBe(0);
    diag.dispose();
    expect(mock.listenerCount('request')).toBe(0);
    expect(mock.listenerCount('response')).toBe(0);
    expect(mock.listenerCount('requestfailed')).toBe(0);
  });

  it('extracts and caches 6-digit error codes from DOM text and resets cleanly', async () => {
    const mock = createMockPage('Form loaded');
    const diag = attachTurnstileDiagnostics(mock.page);

    expect(await diag.checkDomError()).toBeNull();

    mock.setBodyText('Turnstile Error: 600010');
    expect(await diag.checkDomError()).toBe('600010');
    expect(diag.lastErrorCode).toBe('600010');

    // Cached value persists until reset()
    mock.setBodyText('Error 300021');
    expect(await diag.checkDomError()).toBe('600010');

    diag.reset();
    expect(diag.lastErrorCode).toBeNull();
    expect(await diag.checkDomError()).toBe('300021');
    diag.dispose();
  });

  it('fires onFailure on failure_retry and 600xxx/300xxx responses while skipping static assets', async () => {
    const mock = createMockPage();
    const events: Array<{ errorCode: string; source: string }> = [];
    const diag = attachTurnstileDiagnostics(mock.page, {
      onFailure: (ev) => events.push({ errorCode: ev.errorCode, source: ev.source }),
    });

    mock.emitRequest('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/failure_retry');
    expect(events).toEqual([{ errorCode: 'FAILURE_RETRY', source: 'request' }]);

    // Deduplicated within same cycle until reset()
    mock.emitResponse('https://challenges.cloudflare.com/turnstile/v0/api', 600010);
    expect(events).toHaveLength(1);

    diag.reset();
    mock.emitResponse('https://challenges.cloudflare.com/turnstile/v0/api', 300010);
    expect(events).toEqual([
      { errorCode: 'FAILURE_RETRY', source: 'request' },
      { errorCode: '300010', source: 'response' },
    ]);

    diag.reset();
    mock.emitResponse(
      'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/orchestrate',
      200,
      JSON.stringify({ errorCode: '600010' }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ errorCode: '600010', source: 'response' });

    // Non-widget responses do not trigger diagnostics
    diag.reset();
    mock.emitResponse('https://example.com/api/data', 500, 'error 600010');
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(3);

    // Static Turnstile JS bundle containing numeric constants must not false-trigger
    diag.reset();
    mock.emitResponse(
      'https://challenges.cloudflare.com/turnstile/v0/b/f8df4d4a0cd6/api.js',
      200,
      'function turnstile(){var ERR=300020;return ERR;}',
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(3);

    diag.dispose();
  });

  it('recognizes known Turnstile 110xxx/200500 codes and attaches errorDescription', async () => {
    expect(TURNSTILE_ERROR_DESCRIPTIONS['110200']).toBe('Domain not authorized for this sitekey');
    expect(describeTurnstileError('200500')).toBe('Turnstile iframe failed to load');
    expect(describeTurnstileError('600010')).toBeUndefined();

    const mock = createMockPage();
    const events: Array<{ errorCode: string; errorDescription?: string; source: string }> = [];
    const diag = attachTurnstileDiagnostics(mock.page, {
      onFailure: (ev) =>
        events.push({ errorCode: ev.errorCode, errorDescription: ev.errorDescription, source: ev.source }),
    });

    mock.setBodyText('Error 110200');
    expect(await diag.checkDomError()).toBe('110200');
    expect(events[0]).toEqual({
      errorCode: '110200',
      errorDescription: 'Domain not authorized for this sitekey',
      source: 'dom',
    });

    diag.reset();
    mock.emitResponse(
      'https://challenges.cloudflare.com/turnstile/v0/api',
      200,
      JSON.stringify({ errorCode: '200500' }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(events[1]).toEqual({
      errorCode: '200500',
      errorDescription: 'Turnstile iframe failed to load',
      source: 'response',
    });

    diag.dispose();
  });

  it('triggers critical host alerts according to configurable criticalHostPattern and threshold', () => {
    const mock = createMockPage();
    const events: Array<{ errorCode: string; source: string; httpStatus?: number }> = [];
    const diag = attachTurnstileDiagnostics(mock.page, {
      criticalHostPattern: /(?:cdn\.acme\.example|api\.acme\.example)/i,
      criticalFailureThreshold: 3,
      onFailure: (ev) =>
        events.push({
          errorCode: ev.errorCode,
          source: ev.source,
          ...(ev.httpStatus !== undefined ? { httpStatus: ev.httpStatus } : {}),
        }),
    });

    const cdnUrl = 'https://cdn.acme.example/assets/i18n.json';
    for (let i = 0; i < 4; i += 1) {
      mock.emitRequestFailed(cdnUrl, 'net::ERR_ABORTED');
    }
    expect(events).toHaveLength(0);

    mock.emitRequestFailed(cdnUrl, 'net::ERR_FAILED');
    mock.emitRequestFailed(cdnUrl, 'net::ERR_FAILED');
    expect(events).toHaveLength(0);

    mock.emitRequestFailed(cdnUrl, 'net::ERR_FAILED');
    expect(events).toEqual([{ errorCode: 'CRITICAL_SERVICE_FAILED', source: 'request' }]);

    diag.reset();
    const apiUrl = 'https://api.acme.example/auth/session';
    mock.emitResponse(apiUrl, 502, '');
    mock.emitResponse(apiUrl, 503, '');
    expect(events).toHaveLength(1);
    mock.emitResponse(apiUrl, 504, '');
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ errorCode: 'CRITICAL_SERVICE_5XX', source: 'response', httpStatus: 504 });

    diag.dispose();
  });
});

describe('attachTurnstileDiagnostics (Playwright DOM integration)', () => {
  let browser: Browser | undefined;

  afterAll(async () => {
    await browser?.close();
  });

  it('reads Turnstile error code from real browser DOM', async () => {
    browser = await launchTestBrowser();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.setContent('<main><p>Verification failed. Error 110600</p></main>');

    const events: Array<{ errorCode: string; errorDescription?: string }> = [];
    const diag = attachTurnstileDiagnostics(page, {
      onFailure: (ev) => events.push({ errorCode: ev.errorCode, errorDescription: ev.errorDescription }),
    });

    const code = await diag.checkDomError();
    expect(code).toBe('110600');
    expect(events).toEqual([{ errorCode: '110600', errorDescription: 'Challenge timed out' }]);

    diag.dispose();
    await ctx.close();
  });
});
