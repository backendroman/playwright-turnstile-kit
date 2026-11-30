import type { Page } from 'playwright';

export interface TurnstileMockOptions {
  /** Widget ID returned by `window.turnstile.render(...)`. Defaults to `'mock-id'`. */
  widgetId?: string;
}

export interface ApplyVerificationTokenOptions {
  /**
   * CSS selector used to locate the widget host or Angular directive element.
   * Defaults to `'.cf-turnstile, [data-sitekey], [appcloudflarerecaptcha], appcloudflarerecaptcha, [appCloudflareRecaptcha]'`.
   */
  selector?: string;
  /** Property name on an Angular directive/component holding the token object. Defaults to `'captchaDetails'`. */
  angularPropertyName?: string;
  /** Key inside `angularPropertyName` holding the Turnstile token string. Defaults to `'captcha_api_key'`. */
  angularTokenKey?: string;
}

export interface ApplyVerificationTokenResult {
  callbackCalled: boolean;
  angularUpdated: boolean;
  detectChangesCalled: boolean;
}

export const DEFAULT_WIDGET_SELECTOR =
  '.cf-turnstile, [data-sitekey], [appcloudflarerecaptcha], appcloudflarerecaptcha, [appCloudflareRecaptcha]';

/**
 * Registers a `page.addInitScript` stub for `window.turnstile` so forms and SPAs
 * can initialize the widget in CI without hitting external Cloudflare scripts.
 * Captures `callback`, `error-callback`, and `expired-callback` on `window`.
 */
export async function installTurnstileMock(
  page: Page,
  options: TurnstileMockOptions = {},
): Promise<void> {
  const widgetId = options.widgetId ?? 'mock-id';
  await page.addInitScript(`(() => {
    const mockWidgetId = ${JSON.stringify(widgetId)};
    window.turnstile = {
      render: function (container, params) {
        window.__widgetCallback = params && params.callback;
        window.__widgetErrorCallback = params && params['error-callback'];
        window.__widgetExpiredCallback = params && params['expired-callback'];
        window.__widgetContainer = container;
        window.__widgetToken = undefined;
        return mockWidgetId;
      },
      reset: function () {
        window.__widgetToken = undefined;
      },
      remove: function () {
        window.__widgetCallback = undefined;
        window.__widgetErrorCallback = undefined;
        window.__widgetExpiredCallback = undefined;
        window.__widgetContainer = undefined;
        window.__widgetToken = undefined;
      },
      getResponse: function () {
        return window.__widgetToken || '';
      },
    };
  })();`);
}

/**
 * Programmatically delivers a verification token to the mocked Turnstile widget:
 * 1. Stores the token so `window.turnstile.getResponse()` returns it.
 * 2. Invokes the registered `render()` callback or declarative `data-callback` handler.
 * 3. Updates matching `input[name="cf-turnstile-response"]` fields if present.
 * 4. Optionally updates Angular component/directive state via `window.ng` debug APIs and triggers change detection.
 */
export async function applyVerificationToken(
  page: Page,
  token: string,
  options: ApplyVerificationTokenOptions = {},
): Promise<ApplyVerificationTokenResult> {
  const selector = options.selector ?? DEFAULT_WIDGET_SELECTOR;
  const angularPropertyName = options.angularPropertyName ?? 'captchaDetails';
  const angularTokenKey = options.angularTokenKey ?? 'captcha_api_key';

  return page.evaluate(
    ({ verificationToken, targetSelector, propName, tokenKey }) => {
      type AngularInstance = Record<string, unknown> & {
        detectChanges?: () => void;
        cdr?: { detectChanges?: () => void };
        changeDetectorRef?: { detectChanges?: () => void };
      };
      type NgDebugApi = {
        getComponent?: (el: Element) => AngularInstance | null | undefined;
        getOwningComponent?: (el: Element) => AngularInstance | null | undefined;
        getDirectives?: (el: Element) => AngularInstance[] | null | undefined;
        applyChanges?: (comp: AngularInstance) => void;
      };

      const win = window as unknown as Record<string, unknown> & {
        __widgetCallback?: (token: string) => void;
        __widgetContainer?: unknown;
        __widgetToken?: string;
        ng?: NgDebugApi;
      };

      let callbackCalled = false;
      let angularUpdated = false;
      let detectChangesCalled = false;

      win.__widgetToken = verificationToken;

      const responseInputs = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[name="cf-turnstile-response"]'),
      );
      for (const input of responseInputs) {
        input.value = verificationToken;
      }

      if (typeof win.__widgetCallback === 'function') {
        win.__widgetCallback(verificationToken);
        callbackCalled = true;
      } else {
        const declarative = document.querySelectorAll(targetSelector);
        for (const el of Array.from(declarative)) {
          const cbName = el.getAttribute('data-callback');
          if (cbName && typeof win[cbName] === 'function') {
            (win[cbName] as (token: string) => void)(verificationToken);
            callbackCalled = true;
            break;
          }
        }
      }

      const ng = win.ng;
      if (ng) {
        const candidates: Element[] = Array.from(document.querySelectorAll(targetSelector));
        if (win.__widgetContainer instanceof Element) {
          if (!candidates.includes(win.__widgetContainer)) {
            candidates.push(win.__widgetContainer);
          }
        } else if (typeof win.__widgetContainer === 'string') {
          const el = document.querySelector(win.__widgetContainer);
          if (el && !candidates.includes(el)) {
            candidates.push(el);
          }
        }

        const targets: AngularInstance[] = [];
        for (const el of candidates) {
          const directives = ng.getDirectives?.(el) ?? [];
          for (const dir of directives) {
            if (dir && !targets.includes(dir)) targets.push(dir);
          }
          const comp = ng.getComponent?.(el);
          if (comp && !targets.includes(comp)) targets.push(comp);
          const owner = ng.getOwningComponent?.(el);
          if (owner && !targets.includes(owner)) targets.push(owner);
        }

        for (const instance of targets) {
          const propObj = instance[propName];
          if (propObj && typeof propObj === 'object' && !Array.isArray(propObj)) {
            const record = propObj as Record<string, unknown>;
            if (record[tokenKey] !== verificationToken) {
              record[tokenKey] = verificationToken;
              angularUpdated = true;
            }
          }
          if (typeof instance.detectChanges === 'function') {
            instance.detectChanges();
            detectChangesCalled = true;
          } else if (typeof instance.cdr?.detectChanges === 'function') {
            instance.cdr.detectChanges();
            detectChangesCalled = true;
          } else if (typeof instance.changeDetectorRef?.detectChanges === 'function') {
            instance.changeDetectorRef.detectChanges();
            detectChangesCalled = true;
          }
          if (typeof ng.applyChanges === 'function') {
            ng.applyChanges(instance);
            detectChangesCalled = true;
          }
        }
      }

      return { callbackCalled, angularUpdated, detectChangesCalled };
    },
    {
      verificationToken: token,
      targetSelector: selector,
      propName: angularPropertyName,
      tokenKey: angularTokenKey,
    },
  );
}

/**
 * Triggers the registered `error-callback` (or `data-error-callback`) with `errorCode`
 * and clears the current response token. Returns `true` if a handler was invoked.
 */
export async function triggerTurnstileError(
  page: Page,
  errorCode: string,
  selector: string = DEFAULT_WIDGET_SELECTOR,
): Promise<boolean> {
  return page.evaluate(
    ({ code, targetSelector }) => {
      const win = window as unknown as Record<string, unknown> & {
        __widgetErrorCallback?: (errorCode: string) => void;
        __widgetToken?: string;
      };
      win.__widgetToken = undefined;
      if (typeof win.__widgetErrorCallback === 'function') {
        win.__widgetErrorCallback(code);
        return true;
      }
      const els = document.querySelectorAll(targetSelector);
      for (const el of Array.from(els)) {
        const cbName = el.getAttribute('data-error-callback');
        if (cbName && typeof win[cbName] === 'function') {
          (win[cbName] as (errorCode: string) => void)(code);
          return true;
        }
      }
      return false;
    },
    { code: errorCode, targetSelector: selector },
  );
}

/**
 * Triggers the registered `expired-callback` (or `data-expired-callback`)
 * and clears the current response token. Returns `true` if a handler was invoked.
 */
export async function triggerTurnstileExpired(
  page: Page,
  selector: string = DEFAULT_WIDGET_SELECTOR,
): Promise<boolean> {
  return page.evaluate(
    ({ targetSelector }) => {
      const win = window as unknown as Record<string, unknown> & {
        __widgetExpiredCallback?: () => void;
        __widgetToken?: string;
      };
      win.__widgetToken = undefined;
      if (typeof win.__widgetExpiredCallback === 'function') {
        win.__widgetExpiredCallback();
        return true;
      }
      const els = document.querySelectorAll(targetSelector);
      for (const el of Array.from(els)) {
        const cbName = el.getAttribute('data-expired-callback');
        if (cbName && typeof win[cbName] === 'function') {
          (win[cbName] as () => void)();
          return true;
        }
      }
      return false;
    },
    { targetSelector: selector },
  );
}
