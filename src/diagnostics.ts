import type { Page, Response } from 'playwright';
import type { Logger } from './types.js';

export interface WidgetFailureEvent {
  errorCode: string;
  errorDescription?: string;
  source: 'request' | 'response' | 'dom';
  url?: string;
  httpStatus?: number;
}

/** Known Cloudflare Turnstile client-side error codes. */
export const TURNSTILE_ERROR_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '110100': 'Invalid sitekey',
  '110110': 'Sitekey not found',
  '110200': 'Domain not authorized for this sitekey',
  '110600': 'Challenge timed out',
  '110620': 'Interaction timed out',
  '200500': 'Turnstile iframe failed to load',
};

/** Returns a human-readable description for known Turnstile error codes, if available. */
export function describeTurnstileError(code: string): string | undefined {
  return TURNSTILE_ERROR_DESCRIPTIONS[code];
}

export interface AttachTurnstileDiagnosticsOptions {
  /** Invoked once per failure cycle when a widget or critical upstream error is detected. */
  onFailure?: (event: WidgetFailureEvent) => void;
  /** Optional logger for diagnostic warnings. */
  log?: Logger;
  /**
   * Optional regex matching critical upstream hosts (CDN/API) whose repeated failures or 5xx
   * responses should emit `CRITICAL_SERVICE_FAILED` / `CRITICAL_SERVICE_5XX`.
   */
  criticalHostPattern?: RegExp;
  /** Number of consecutive failures on `criticalHostPattern` before firing an event. Defaults to `3`. */
  criticalFailureThreshold?: number;
  /** Optional regex for extracting widget error codes from `document.body.innerText`. */
  domErrorPattern?: RegExp;
}

export interface TurnstileDiagnosticsHandle {
  lastErrorCode: string | null;
  failedRequests: number;
  checkDomError: () => Promise<string | null>;
  reset: () => void;
  dispose: () => void;
}

const FAILURE_RETRY_RE = /failure_retry/i;
const WIDGET_HOST_OR_PATH_RE = /(?:challenges\.cloudflare\.com|turnstile|captcha|widget|challenge|failure_retry)/i;
const DEFAULT_CRITICAL_FAILURE_THRESHOLD = 3;
const WIDGET_CODE_RE = /(?:^|\D)((?:600|300|110)\d{3}|200500)(?:\D|$)/;
const WIDGET_STATUS_RE = /^(?:600|300)\d{3}$/;
const STATIC_ASSET_EXT_RE = /\.(?:m?js|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|wasm)$/i;
const STATIC_CONTENT_TYPE_RE = /(?:javascript|ecmascript|text\/css|image\/|font\/|application\/wasm)/i;
const BODY_READ_TIMEOUT_MS = 1_000;
const MAX_BODY_CHARS = 32 * 1024;
const DEFAULT_DOM_ERROR_RE = /(?:Error|Code|Ошибка|Код)[^0-9]*((?:[36]\d{5}|110\d{3}|200500))/i;

function isStaticAssetResponse(url: string, res: Response): boolean {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split(/[?#]/, 1)[0] ?? url;
  }
  if (STATIC_ASSET_EXT_RE.test(pathname)) return true;

  const headersFn = (res as { headers?: () => Record<string, string> }).headers;
  if (typeof headersFn === 'function') {
    const ct = headersFn.call(res)['content-type'];
    if (typeof ct === 'string' && STATIC_CONTENT_TYPE_RE.test(ct)) return true;
  }
  return false;
}

function extractWidgetCode(text: string): string | null {
  const match = WIDGET_CODE_RE.exec(text);
  return match?.[1] ?? null;
}

function extractCodeFromJson(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  for (const key of ['code', 'errorCode', 'error', 'status']) {
    const raw = rec[key];
    if (typeof raw === 'number' || typeof raw === 'string') {
      const code = extractWidgetCode(String(raw));
      if (code !== null) return code;
    }
  }
  return null;
}

function detachListener(page: Page, event: string, listener: (...args: unknown[]) => void): void {
  const emitter = page as unknown as {
    off?: (ev: string, fn: (...args: unknown[]) => void) => void;
    removeListener?: (ev: string, fn: (...args: unknown[]) => void) => void;
  };
  if (typeof emitter.off === 'function') {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, listener);
  }
}

function matchesPattern(pattern: RegExp | undefined, value: string): boolean {
  if (!pattern) return false;
  pattern.lastIndex = 0;
  return pattern.test(value);
}

/**
 * Passive network + DOM monitor for Cloudflare Turnstile widget failures (`failure_retry` requests,
 * `110xxx` / `200500` / `300xxx` / `600xxx` codes in network traffic or DOM, and optional critical host failures).
 */
export function attachTurnstileDiagnostics(
  page: Page,
  opts: AttachTurnstileDiagnosticsOptions = {},
): TurnstileDiagnosticsHandle {
  let notified = false;
  let disposed = false;
  let criticalFailures = 0;
  const threshold = Math.max(1, opts.criticalFailureThreshold ?? DEFAULT_CRITICAL_FAILURE_THRESHOLD);
  const domRegex = opts.domErrorPattern ?? DEFAULT_DOM_ERROR_RE;

  const notifyFailure = (event: WidgetFailureEvent): void => {
    if (disposed || notified) return;
    notified = true;
    const errorDescription = event.errorDescription ?? describeTurnstileError(event.errorCode);
    const enrichedEvent: WidgetFailureEvent =
      errorDescription !== undefined ? { ...event, errorDescription } : event;
    opts.log?.warn?.('Turnstile diagnostics triggered', {
      errorCode: enrichedEvent.errorCode,
      ...(enrichedEvent.errorDescription !== undefined
        ? { errorDescription: enrichedEvent.errorDescription }
        : {}),
      source: enrichedEvent.source,
      ...(enrichedEvent.httpStatus !== undefined ? { httpStatus: enrichedEvent.httpStatus } : {}),
      ...(enrichedEvent.url !== undefined ? { url: enrichedEvent.url } : {}),
    });
    opts.onFailure?.(enrichedEvent);
  };

  const recordCriticalFailure = (source: 'request' | 'response', url: string, httpStatus?: number): void => {
    if (!matchesPattern(opts.criticalHostPattern, url)) return;
    criticalFailures += 1;
    diagnostics.failedRequests += 1;
    if (criticalFailures < threshold) return;
    const errorCode = httpStatus !== undefined ? 'CRITICAL_SERVICE_5XX' : 'CRITICAL_SERVICE_FAILED';
    const errorDescription =
      httpStatus !== undefined
        ? 'Critical upstream service returned 5xx'
        : 'Critical upstream service request failed';
    diagnostics.lastErrorCode ??= errorCode;
    notifyFailure({
      errorCode,
      errorDescription,
      source,
      url,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  };

  const diagnostics: TurnstileDiagnosticsHandle = {
    lastErrorCode: null,
    failedRequests: 0,
    checkDomError: async () => {
      if (diagnostics.lastErrorCode) return diagnostics.lastErrorCode;

      const domError = await page
        .evaluate(
          ({ source, flags }) => {
            const text = document.body ? document.body.innerText : '';
            const re = new RegExp(source, flags);
            const match = text.match(re);
            return match ? (match[1] ?? match[0]) : null;
          },
          { source: domRegex.source, flags: domRegex.flags.replace('g', '') },
        )
        .catch(() => null);

      if (domError) {
        diagnostics.lastErrorCode = domError;
        notifyFailure({ errorCode: domError, source: 'dom' });
      }
      return diagnostics.lastErrorCode;
    },
    reset: () => {
      diagnostics.lastErrorCode = null;
      diagnostics.failedRequests = 0;
      criticalFailures = 0;
      notified = false;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      detachListener(page, 'request', onRequest as (...args: unknown[]) => void);
      detachListener(page, 'response', onResponse as (...args: unknown[]) => void);
      detachListener(page, 'requestfailed', onRequestFailed as (...args: unknown[]) => void);
    },
  };

  const onRequestFailed = (req: { url: () => string; failure?: () => { errorText?: string } | null }): void => {
    if (disposed) return;
    const url = req.url();
    if (STATIC_ASSET_EXT_RE.test(url.split(/[?#]/, 1)[0] ?? url)) return;
    if (!matchesPattern(opts.criticalHostPattern, url)) return;
    const errorText = typeof req.failure === 'function' ? req.failure()?.errorText : undefined;
    opts.log?.warn?.('Network request failed', {
      url: url.slice(0, 200),
      ...(errorText !== undefined ? { errorText } : {}),
    });
    if (errorText !== 'net::ERR_ABORTED') {
      recordCriticalFailure('request', url);
    }
  };

  const onRequest = (req: { url: () => string }): void => {
    if (disposed) return;
    const url = req.url();
    if (FAILURE_RETRY_RE.test(url)) {
      diagnostics.failedRequests += 1;
      const code = extractWidgetCode(url) ?? 'FAILURE_RETRY';
      diagnostics.lastErrorCode ??= code;
      notifyFailure({ errorCode: code, source: 'request', url });
      return;
    }

    if (url.includes('error') && WIDGET_HOST_OR_PATH_RE.test(url)) {
      diagnostics.failedRequests += 1;
      const code = extractWidgetCode(url);
      if (code !== null) {
        diagnostics.lastErrorCode ??= code;
        notifyFailure({ errorCode: code, source: 'request', url });
      }
    }
  };

  const onResponse = (res: Response): void => {
    if (disposed) return;
    const url = res.url();
    const status = typeof res.status === 'function' ? res.status() : 0;

    if (WIDGET_STATUS_RE.test(String(status))) {
      const code = String(status);
      diagnostics.failedRequests += 1;
      diagnostics.lastErrorCode ??= code;
      notifyFailure({ errorCode: code, source: 'response', url, httpStatus: status });
      return;
    }

    if (status >= 500 && status < 600 && !isStaticAssetResponse(url, res)) {
      recordCriticalFailure('response', url, status);
    }

    if (FAILURE_RETRY_RE.test(url)) {
      diagnostics.failedRequests += 1;
      const code = extractWidgetCode(url) ?? 'FAILURE_RETRY';
      diagnostics.lastErrorCode ??= code;
      notifyFailure({ errorCode: code, source: 'response', url, httpStatus: status });
      return;
    }

    if (!WIDGET_HOST_OR_PATH_RE.test(url)) return;

    const urlCode = extractWidgetCode(url);
    if (urlCode !== null) {
      diagnostics.failedRequests += 1;
      diagnostics.lastErrorCode ??= urlCode;
      notifyFailure({ errorCode: urlCode, source: 'response', url, httpStatus: status });
      return;
    }

    if (isStaticAssetResponse(url, res)) return;

    if (typeof res.text !== 'function') return;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([
      res.text().then(
        (t) => t.slice(0, MAX_BODY_CHARS),
        () => '',
      ),
      new Promise<string>((resolve) => {
        bodyTimer = setTimeout(() => resolve(''), BODY_READ_TIMEOUT_MS);
        bodyTimer.unref();
      }),
    ]).then((body) => {
      if (bodyTimer !== undefined) clearTimeout(bodyTimer);
      if (disposed || body.length === 0) return;
      let code: string | null = null;
      try {
        code = extractCodeFromJson(JSON.parse(body));
      } catch {
        code = null;
      }
      code ??= extractWidgetCode(body);
      if (code !== null) {
        diagnostics.failedRequests += 1;
        diagnostics.lastErrorCode ??= code;
        notifyFailure({ errorCode: code, source: 'response', url, httpStatus: status });
      }
    });
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  return diagnostics;
}
