import type { Browser } from 'playwright';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { applyVerificationToken, installTurnstileMock } from '../src/mock.js';
import {
  DEFAULT_TEST_SECRET_KEY,
  TEST_SITEKEYS,
  startTurnstileStand,
  type RunningTurnstileStand,
} from '../src/stand/server.js';
import { launchTestBrowser } from './helpers/browser.js';

describe('Turnstile local test stand', () => {
  let stand: RunningTurnstileStand | undefined;
  let browser: Browser | undefined;

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await stand?.close().catch(() => undefined);
  });

  it('serves multi-sitekey HTML and proxies /submit verification using dummy or live secret keys', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      const secret = params.get('secret');
      const token = params.get('response');
      return new Response(
        JSON.stringify({
          success: token === 'XXXX.DUMMY.TOKEN.XXXX' || token === 'x'.repeat(64),
          secretUsed: secret,
          tokenReceived: token,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    stand = await startTurnstileStand({
      port: 0,
      liveSiteKey: '0x4AAAAAAALiveSiteKey',
      liveSecretKey: '0x4AAAAAAALiveSecretKey',
      fetchImpl: fetchMock,
    });

    const htmlRes = await fetch(`${stand.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    for (const sk of TEST_SITEKEYS) {
      expect(html).toContain(sk.value);
    }
    expect(html).toContain('0x4AAAAAAALiveSiteKey');

    // Test dummy token
    const dummyRes = await fetch(`${stand.url}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'alice',
        sitekey: TEST_SITEKEYS[0]!.value,
        'cf-turnstile-response': 'XXXX.DUMMY.TOKEN.XXXX',
      }),
    });
    expect(dummyRes.status).toBe(200);
    expect(await dummyRes.json()).toEqual({
      success: true,
      secretUsed: DEFAULT_TEST_SECRET_KEY,
      tokenReceived: 'XXXX.DUMMY.TOKEN.XXXX',
    });

    // Live token (>50 chars or matching liveSiteKey) uses liveSecretKey
    const liveToken = 'x'.repeat(64);
    const liveRes = await fetch(`${stand.url}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'bob',
        sitekey: '0x4AAAAAAALiveSiteKey',
        'cf-turnstile-response': liveToken,
      }),
    });
    expect(liveRes.status).toBe(200);
    expect(await liveRes.json()).toEqual({
      success: true,
      secretUsed: '0x4AAAAAAALiveSecretKey',
      tokenReceived: liveToken,
    });

    await stand.close();
    stand = undefined;
  });

  it('returns 502 if upstream siteverify fails and 400 when live key lacks LIVE_SECRET_KEY', async () => {
    const failingFetch = vi.fn<typeof fetch>(async () => {
      throw new Error('network down');
    });
    stand = await startTurnstileStand({
      port: 0,
      liveSiteKey: '0x4AAAAAAALiveOnly',
      fetchImpl: failingFetch,
    });

    const missingSecretRes = await fetch(`${stand.url}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'carol',
        sitekey: '0x4AAAAAAALiveOnly',
        'cf-turnstile-response': 'short',
      }),
    });
    expect(missingSecretRes.status).toBe(400);

    const networkErrRes = await fetch(`${stand.url}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'carol',
        sitekey: TEST_SITEKEYS[0]!.value,
        'cf-turnstile-response': 'dummy',
      }),
    });
    expect(networkErrRes.status).toBe(502);
    const body = (await networkErrRes.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain('siteverify');

    await stand.close();
    stand = undefined;
  });

  it('works end-to-end in Playwright with installTurnstileMock + applyVerificationToken', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          success: params.get('response') === 'XXXX.DUMMY.TOKEN.XXXX',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    stand = await startTurnstileStand({ port: 0, fetchImpl: fetchMock });
    browser = await launchTestBrowser();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    // Prevent external Cloudflare script from overwriting our mock
    await page.route('https://challenges.cloudflare.com/**', (route) => route.abort());
    await installTurnstileMock(page);

    await page.goto(stand.url);
    await page.fill('#username', 'qa-user');

    const mockResult = await applyVerificationToken(page, 'XXXX.DUMMY.TOKEN.XXXX');
    expect(mockResult.callbackCalled).toBe(true);
    expect(await page.locator('#token-output').textContent()).toBe('XXXX.DUMMY.TOKEN.XXXX');

    await Promise.all([
      page.waitForURL(`${stand.url}/submit`),
      page.click('button[type="submit"]'),
    ]);

    const responseJson = JSON.parse((await page.locator('body').innerText()).trim()) as {
      success: boolean;
    };
    expect(responseJson).toEqual({ success: true });

    await ctx.close();
    await browser.close();
    browser = undefined;
    await stand.close();
    stand = undefined;
  });
});
