import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { transformSync } from 'esbuild';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  applyVerificationToken,
  installTurnstileMock,
  triggerTurnstileError,
  triggerTurnstileExpired,
} from '../src/mock.js';
import { launchTestBrowser } from './helpers/browser.js';

function assertNoEsbuildNameHelpers(filePath: string): void {
  const src = fs.readFileSync(filePath, 'utf8');
  const compiled = transformSync(src, { loader: 'ts', keepNames: true, format: 'esm' }).code;
  const browserCall = /\.(evaluate|addInitScript)\(/g;
  for (const m of compiled.matchAll(browserCall)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let i = start;
    let quote: string | null = null;
    while (i < compiled.length && depth > 0) {
      const ch = compiled[i];
      if (quote !== null) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }
    expect(compiled.slice(start, i - 1)).not.toContain('__name(');
  }
}

describe('browser-context esbuild/tsx keepNames compatibility', () => {
  it('emits no __name() inside addInitScript or evaluate callbacks in mock.ts and diagnostics.ts', () => {
    assertNoEsbuildNameHelpers('src/mock.ts');
    assertNoEsbuildNameHelpers('src/diagnostics.ts');
  });
});

describe('Turnstile widget mock (E2E)', () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl = '';
  const contexts: BrowserContext[] = [];

  beforeAll(async () => {
    browser = await launchTestBrowser();
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });

      if (url === '/directive-only') {
        res.end(`<!doctype html><html><body>
          <form id="app-form">
            <div id="captcha-host" class="cf-turnstile"></div>
            <button id="submit-btn" type="submit" disabled>Submit</button>
          </form>
          <script>
            const host = document.getElementById('captcha-host');
            const btn = document.getElementById('submit-btn');
            const directive = {
              captchaDetails: { captcha_api_key: '' },
              cdr: {
                detectChanges() {
                  btn.disabled = !directive.captchaDetails.captcha_api_key;
                }
              }
            };
            window.ng = {
              getDirectives(el) { return el === host ? [directive] : []; },
              getComponent() { return null; }
            };
          </script>
        </body></html>`);
        return;
      }

      if (url === '/component-only') {
        res.end(`<!doctype html><html><body>
          <form id="app-form">
            <div id="captcha-comp" data-sitekey="1x00000000000000000000AA"></div>
            <button id="submit-btn" type="submit" disabled>Submit</button>
          </form>
          <script>
            const compEl = document.getElementById('captcha-comp');
            const btn = document.getElementById('submit-btn');
            const component = {
              tokenState: { responseToken: null }
            };
            window.ng = {
              getDirectives() { return []; },
              getComponent(el) { return el === compEl ? component : null; },
              applyChanges(comp) {
                if (comp === component) {
                  btn.disabled = !component.tokenState.responseToken;
                }
              }
            };
          </script>
        </body></html>`);
        return;
      }

      if (url === '/callback-only') {
        res.end(`<!doctype html><html><body>
          <form id="app-form">
            <div id="turnstile-container"></div>
            <input type="hidden" name="cf-turnstile-response" value="" />
            <div id="status">idle</div>
            <button id="submit-btn" type="submit" disabled>Submit</button>
          </form>
          <script>
            const btn = document.getElementById('submit-btn');
            const statusEl = document.getElementById('status');
            window.turnstile.render('#turnstile-container', {
              sitekey: '1x00000000000000000000AA',
              callback: () => {
                btn.disabled = false;
                statusEl.textContent = 'verified';
              },
              'error-callback': (code) => {
                btn.disabled = true;
                statusEl.textContent = 'error:' + code;
              },
              'expired-callback': () => {
                btn.disabled = true;
                statusEl.textContent = 'expired';
              }
            });
          </script>
        </body></html>`);
        return;
      }

      if (url === '/declarative') {
        res.end(`<!doctype html><html><body>
          <form id="app-form">
            <div
              class="cf-turnstile"
              data-sitekey="1x00000000000000000000AA"
              data-callback="onSuccess"
              data-error-callback="onError"
              data-expired-callback="onExpired"
            ></div>
            <div id="status">waiting</div>
          </form>
          <script>
            window.onSuccess = (token) => {
              document.getElementById('status').textContent = 'ok:' + token;
            };
            window.onError = (code) => {
              document.getElementById('status').textContent = 'err:' + code;
            };
            window.onExpired = () => {
              document.getElementById('status').textContent = 'expired';
            };
          </script>
        </body></html>`);
        return;
      }

      res.end(`<!doctype html><html><body>
        <form id="app-form">
          <div id="turnstile-container" class="cf-turnstile"></div>
          <button id="submit-btn" type="submit" disabled>Submit</button>
        </form>
        <script>
          const container = document.getElementById('turnstile-container');
          const btn = document.getElementById('submit-btn');
          const directive = {
            captchaDetails: { captcha_api_key: '' },
            detectChanges() {
              btn.disabled = !directive.captchaDetails.captcha_api_key;
            }
          };
          window.ng = {
            getDirectives(el) { return el === container ? [directive] : []; },
            getComponent() { return null; }
          };
          window.__renderedWidgetId = window.turnstile.render(container, {
            sitekey: '1x00000000000000000000AA',
            callback: (token) => {
              directive.captchaDetails.captcha_api_key = token;
              directive.detectChanges();
            }
          });
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.close().catch(() => undefined);
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function newPageWithMock(widgetId?: string): Promise<Page> {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await installTurnstileMock(page, widgetId ? { widgetId } : undefined);
    return page;
  }

  it('stubs window.turnstile via addInitScript, invokes callback, and enables submit', async () => {
    const page = await newPageWithMock();
    await page.goto(`${baseUrl}/`);

    const widgetId = await page.evaluate(
      () => (window as unknown as { __renderedWidgetId?: string }).__renderedWidgetId,
    );
    expect(widgetId).toBe('mock-id');
    expect(await page.locator('#submit-btn').isDisabled()).toBe(true);

    const result = await applyVerificationToken(page, 'e2e-turnstile-token');
    expect(result).toEqual({
      callbackCalled: true,
      angularUpdated: false,
      detectChangesCalled: true,
    });
    expect(await page.locator('#submit-btn').isDisabled()).toBe(false);

    const responseToken = await page.evaluate(() =>
      (window as unknown as { turnstile: { getResponse: () => string } }).turnstile.getResponse(),
    );
    expect(responseToken).toBe('e2e-turnstile-token');
  });

  it('updates directive state via ng.getDirectives and calls cdr.detectChanges()', async () => {
    const page = await newPageWithMock();
    await page.goto(`${baseUrl}/directive-only`);

    expect(await page.locator('#submit-btn').isDisabled()).toBe(true);

    const result = await applyVerificationToken(page, 'directive-token-456');
    expect(result).toEqual({
      callbackCalled: false,
      angularUpdated: true,
      detectChangesCalled: true,
    });
    expect(await page.locator('#submit-btn').isDisabled()).toBe(false);
  });

  it('updates custom Angular component properties via ng.getComponent and ng.applyChanges()', async () => {
    const page = await newPageWithMock();
    await page.goto(`${baseUrl}/component-only`);

    expect(await page.locator('#submit-btn').isDisabled()).toBe(true);

    const result = await applyVerificationToken(page, 'component-token-789', {
      angularPropertyName: 'tokenState',
      angularTokenKey: 'responseToken',
    });
    expect(result).toEqual({
      callbackCalled: false,
      angularUpdated: true,
      detectChangesCalled: true,
    });
    expect(await page.locator('#submit-btn').isDisabled()).toBe(false);
  });

  it('supports plain callbacks, hidden response input, error, and expiry simulation without Angular', async () => {
    const page = await newPageWithMock('custom-widget');
    await page.goto(`${baseUrl}/callback-only`);

    const result = await applyVerificationToken(page, 'plain-callback-token');
    expect(result).toEqual({
      callbackCalled: true,
      angularUpdated: false,
      detectChangesCalled: false,
    });
    expect(await page.locator('#submit-btn').isDisabled()).toBe(false);
    expect(await page.locator('input[name="cf-turnstile-response"]').inputValue()).toBe(
      'plain-callback-token',
    );
    expect(await page.locator('#status').textContent()).toBe('verified');

    expect(await triggerTurnstileExpired(page)).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('expired');
    expect(await page.locator('#submit-btn').isDisabled()).toBe(true);
    expect(
      await page.evaluate(() =>
        (window as unknown as { turnstile: { getResponse: () => string } }).turnstile.getResponse(),
      ),
    ).toBe('');

    expect(await triggerTurnstileError(page, '600010')).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('error:600010');
  });

  it('invokes declarative data-callback, data-error-callback, and data-expired-callback handlers', async () => {
    const page = await newPageWithMock();
    await page.goto(`${baseUrl}/declarative`);

    const result = await applyVerificationToken(page, 'decl-token');
    expect(result.callbackCalled).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('ok:decl-token');

    expect(await triggerTurnstileError(page, '110200')).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('err:110200');

    expect(await triggerTurnstileExpired(page)).toBe(true);
    expect(await page.locator('#status').textContent()).toBe('expired');
  });
});
