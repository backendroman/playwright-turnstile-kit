import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import type { Logger } from '../types.js';

export interface SitekeyOption {
  value: string;
  label: string;
}

export const DEFAULT_TEST_SECRET_KEY = '1x0000000000000000000000000000000AA';
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export const TEST_SITEKEYS: readonly SitekeyOption[] = [
  {
    value: '1x00000000000000000000AA',
    label: '1x00000000000000000000AA — Always passes',
  },
  {
    value: '3x00000000000000000000FF',
    label: '3x00000000000000000000FF — Interactive challenge (checkbox)',
  },
  {
    value: '2x00000000000000000000AB',
    label: '2x00000000000000000000AB — Always blocks',
  },
];

export interface TurnstileStandOptions {
  /** Optional real Turnstile sitekey enabled alongside Cloudflare dummy test keys. */
  liveSiteKey?: string;
  /** Secret key paired with `liveSiteKey` for `/turnstile/v0/siteverify`. */
  liveSecretKey?: string;
  /** Secret key used for dummy test sitekeys. Defaults to `DEFAULT_TEST_SECRET_KEY`. */
  testSecretKey?: string;
  /** Override siteverify endpoint URL (useful for integration tests). */
  siteverifyUrl?: string;
  /** Injectable `fetch` implementation for offline/unit testing. */
  fetchImpl?: typeof fetch;
  /** Optional logger. */
  log?: Logger;
}

export interface RunningTurnstileStand {
  app: Express;
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function extractToken(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    for (let i = raw.length - 1; i >= 0; i -= 1) {
      if (typeof raw[i] === 'string' && raw[i].trim() !== '') return raw[i];
    }
  }
  return '';
}

function renderStandHtml(liveSiteKey: string): string {
  const allOptions = [
    ...TEST_SITEKEYS.map(({ value, label }) => ({ value, label, disabled: false })),
    {
      value: liveSiteKey,
      label: 'Live Key (Managed)',
      disabled: liveSiteKey === '',
    },
  ];
  const optionsHtml = allOptions
    .map(
      ({ value, label, disabled }) =>
        `<option value="${escapeHtml(value)}"${disabled ? ' disabled' : ''}>${escapeHtml(label)}</option>`,
    )
    .join('\n          ');

  const defaultKey = TEST_SITEKEYS[0]!.value;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cloudflare Turnstile Test Stand</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f5f7fa;
      color: #1f2937;
      margin: 0;
      padding: 40px 16px;
      display: flex;
      justify-content: center;
    }
    .card {
      width: 100%;
      max-width: 560px;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      padding: 24px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.06);
    }
    h1 {
      margin: 0 0 20px;
      font-size: 22px;
    }
    .field {
      margin-bottom: 16px;
    }
    label {
      display: block;
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    input[type="text"],
    select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d1d5db;
      border-radius: 8px;
      font-size: 14px;
      background: #fff;
    }
    .widget-box {
      margin: 18px 0;
      min-height: 65px;
    }
    button[type="submit"] {
      width: 100%;
      padding: 11px 16px;
      border: none;
      border-radius: 8px;
      background: #2563eb;
      color: #ffffff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    button[type="submit"]:hover {
      background: #1d4ed8;
    }
    .token-block {
      margin-top: 20px;
      padding-top: 16px;
      border-top: 1px solid #e5e7eb;
    }
    pre#token-output {
      margin: 8px 0 0;
      padding: 12px;
      background: #111827;
      color: #10b981;
      border-radius: 8px;
      font-size: 13px;
      white-space: pre-wrap;
      word-break: break-all;
    }
  </style>
  <script>
    window.onTurnstileSuccess = function (token) {
      const output = document.getElementById('token-output');
      if (output) {
        output.textContent = token;
      }
      const form = document.getElementById('turnstile-form');
      if (form) {
        let hidden = form.querySelector('input[name="cf-turnstile-response"]');
        if (!hidden) {
          hidden = document.createElement('input');
          hidden.type = 'hidden';
          hidden.name = 'cf-turnstile-response';
          form.appendChild(hidden);
        }
        hidden.value = token;
      }
    };

    window.onTurnstileError = function (errorCode) {
      const output = document.getElementById('token-output');
      if (output) {
        output.textContent = 'Turnstile error' + (errorCode ? ': ' + errorCode : '');
      }
    };

    window.onTurnstileExpired = function () {
      const output = document.getElementById('token-output');
      if (output) {
        output.textContent = 'Token expired, please re-verify...';
      }
    };
  </script>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
</head>
<body>
  <main class="card">
    <h1>Cloudflare Turnstile — Test Stand</h1>

    <div class="field">
      <label for="sitekey-select">Challenge Mode (data-sitekey):</label>
      <select id="sitekey-select">
        ${optionsHtml}
      </select>
    </div>

    <form id="turnstile-form" method="POST" action="/submit">
      <input type="hidden" id="selected-sitekey" name="sitekey" value="${escapeHtml(defaultKey)}" />
      <div class="field">
        <label for="username">Username:</label>
        <input type="text" id="username" name="username" required placeholder="Enter username" />
      </div>

      <div class="widget-box">
        <div
          id="turnstile-widget"
          class="cf-turnstile"
          data-sitekey="${escapeHtml(defaultKey)}"
          data-callback="onTurnstileSuccess"
          data-error-callback="onTurnstileError"
          data-expired-callback="onTurnstileExpired"
        ></div>
      </div>

      <button type="submit">Submit</button>
    </form>

    <div class="token-block">
      <label for="token-output">Received Token (data-callback):</label>
      <pre id="token-output">Waiting for token...</pre>
    </div>
  </main>

  <script>
    const sitekeySelect = document.getElementById('sitekey-select');
    const selectedSitekeyInput = document.getElementById('selected-sitekey');
    const widget = document.getElementById('turnstile-widget');
    const tokenOutput = document.getElementById('token-output');
    let activeWidgetId = null;

    sitekeySelect.addEventListener('change', () => {
      const newKey = sitekeySelect.value;
      if (selectedSitekeyInput) {
        selectedSitekeyInput.value = newKey;
      }
      widget.setAttribute('data-sitekey', newKey);
      tokenOutput.textContent = 'Waiting for token...';

      if (window.turnstile) {
        try {
          window.turnstile.remove(activeWidgetId || '#turnstile-widget');
        } catch (e) {}
        widget.innerHTML = '';
        activeWidgetId = window.turnstile.render('#turnstile-widget', {
          sitekey: newKey,
          callback: window.onTurnstileSuccess,
          'error-callback': window.onTurnstileError,
          'expired-callback': window.onTurnstileExpired,
        });
      }
    });
  </script>
</body>
</html>`;
}

/**
 * Creates an Express app serving a multi-mode Cloudflare Turnstile test page (`GET /`)
 * and server-side token validation (`POST /submit` -> `/turnstile/v0/siteverify`).
 */
export function createTurnstileStandApp(options: TurnstileStandOptions = {}): Express {
  const liveSiteKey = (options.liveSiteKey ?? '').trim();
  const liveSecretKey = (options.liveSecretKey ?? '').trim();
  const testSecretKey = options.testSecretKey ?? DEFAULT_TEST_SECRET_KEY;
  const siteverifyUrl = options.siteverifyUrl ?? SITEVERIFY_URL;
  const fetchFn = options.fetchImpl ?? fetch;

  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  app.get('/', (_req, res) => {
    res.type('html').send(renderStandHtml(liveSiteKey));
  });

  app.post('/submit', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = typeof body.username === 'string' ? body.username : '';
    const selectedSitekey = typeof body.sitekey === 'string' ? body.sitekey.trim() : '';
    const token = extractToken(body['cf-turnstile-response']);

    const isLiveToken =
      token.length > 50 || (liveSiteKey !== '' && selectedSitekey === liveSiteKey);
    const secretKey = isLiveToken ? liveSecretKey : testSecretKey;

    if (isLiveToken && secretKey === '') {
      res.status(400).json({
        success: false,
        error: 'Live Turnstile token submitted without LIVE_SECRET_KEY configured',
      });
      return;
    }

    const formData = new URLSearchParams({
      secret: secretKey,
      response: token,
    });

    try {
      const cfResponse = await fetchFn(siteverifyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: formData.toString(),
      });

      const result = (await cfResponse.json()) as { success?: boolean } & Record<string, unknown>;
      options.log?.info?.('Turnstile siteverify completed', {
        username,
        tokenLength: token.length,
        isLiveToken,
        success: Boolean(result.success),
      });
      res.status(cfResponse.status).json(result);
    } catch (error) {
      res.status(502).json({
        success: false,
        error: 'Failed to reach Cloudflare siteverify API',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return app;
}

/**
 * Starts the Turnstile test stand HTTP server. Pass `port: 0` to bind an ephemeral port in tests.
 */
export async function startTurnstileStand(
  options: TurnstileStandOptions & { port?: number; host?: string } = {},
): Promise<RunningTurnstileStand> {
  const port = options.port ?? 8000;
  const host = options.host ?? '127.0.0.1';
  const app = createTurnstileStandApp(options);

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on('error', reject);
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    app,
    server,
    port: boundPort,
    url: `http://${displayHost}:${boundPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
