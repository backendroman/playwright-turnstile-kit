[English](./README.md) | [Русский](./README.ru.md)

# playwright-turnstile-kit

Zero-network **Cloudflare Turnstile** E2E testing mock, passive network/DOM error diagnostics, and a local multi-mode Express test stand for Playwright & TypeScript teams.

> Designed for frontend engineers and QA teams **integrating and testing** Turnstile widgets in CI/staging — not for bypassing third-party protections.

## Why?

Testing forms protected by Cloudflare Turnstile in CI/CD is notoriously flaky:
- External requests to `challenges.cloudflare.com` fail in air-gapped CI or get rate-limited.
- SPA frameworks (especially **Angular**) bind verification tokens into directive/component state and require change detection (`detectChanges()` / `applyChanges()`), so filling a hidden input isn't enough.
- When Turnstile *does* fail on staging (`110200` unauthorized domain, `200500` iframe blocked, `300xxx`/`600xxx` challenge failures), Playwright tests time out with opaque errors instead of explaining why.

`playwright-turnstile-kit` solves all three in one lightweight toolkit.

## Features

- **Zero-Network Widget Mock (`playwright-turnstile-kit/mock`)**:
  - Intercepts `window.turnstile` via `page.addInitScript`.
  - Supports explicit `window.turnstile.render()` callbacks, declarative `data-callback` / `data-error-callback` / `data-expired-callback` attributes, hidden `cf-turnstile-response` inputs, and Angular debug API (`window.ng`) change detection.
  - Simulates failure (`triggerTurnstileError`) and token expiration (`triggerTurnstileExpired`) flows.
  - Safe under `esbuild` / `tsx` `keepNames: true` (no `__name()` runtime errors inside browser callbacks).
- **Passive Network & DOM Diagnostics (`playwright-turnstile-kit/diagnostics`)**:
  - Monitors `failure_retry` requests, `300xxx`/`600xxx` statuses, JSON/text error payloads, and DOM text errors while skipping static `.js`/`.css`/image assets.
  - Maps Turnstile client codes (`110100`, `110110`, `110200`, `110600`, `110620`, `200500`) to human-readable descriptions.
  - Optional configurable `criticalHostPattern` threshold tracking (`CRITICAL_SERVICE_FAILED` / `CRITICAL_SERVICE_5XX`).
- **Local Test Stand (`playwright-turnstile-kit/stand` / `npx turnstile-stand`)**:
  - Ready-to-run Express 5 server switching between Cloudflare's official test sitekeys (`Always passes`, `Interactive challenge`, `Always blocks`) and an optional Live Managed key, with server-side `/turnstile/v0/siteverify` verification.

## Architecture

```mermaid
flowchart LR
    Test["Playwright E2E Test"] --> Mock["installTurnstileMock()\nwindow.turnstile stub"]
    Test --> Apply["applyVerificationToken()\nCallback + Angular ng + hidden input"]
    Page["Browser Page"] --> Diag["attachTurnstileDiagnostics()\nrequest / response / DOM monitor"]
    Test --> Stand["startTurnstileStand()\nLocal Express + /siteverify"]
```

## Installation

```bash
npm install -D playwright-turnstile-kit playwright
```

## Quick Start

### 1. Mock Turnstile in Playwright E2E Tests

```ts
import { test, expect } from '@playwright/test';
import {
  installTurnstileMock,
  applyVerificationToken,
  triggerTurnstileExpired,
} from 'playwright-turnstile-kit/mock';

test('submits form after Turnstile verification', async ({ page }) => {
  await page.route('https://challenges.cloudflare.com/**', (route) => route.abort());
  await installTurnstileMock(page);

  await page.goto('http://localhost:3000/login');
  await expect(page.locator('button[type="submit"]')).toBeDisabled();

  await applyVerificationToken(page, 'XXXX.DUMMY.TOKEN.XXXX');
  await expect(page.locator('button[type="submit"]')).toBeEnabled();

  // Test expiration handling
  await triggerTurnstileExpired(page);
});
```

### 2. Attach Passive Turnstile Diagnostics on Staging

```ts
import { attachTurnstileDiagnostics } from 'playwright-turnstile-kit/diagnostics';

const diagnostics = attachTurnstileDiagnostics(page, {
  criticalHostPattern: /(?:cdn|api)\.example\.com/i,
  onFailure: (event) => {
    console.error(`Turnstile failed [${event.errorCode}]: ${event.errorDescription ?? 'unknown'}`);
  },
});

// After waiting on a protected form:
const domCode = await diagnostics.checkDomError();
diagnostics.dispose();
```

### 3. Run the Local Multi-Mode Test Stand

```bash
npx turnstile-stand
# Or with a live managed key:
LIVE_SITE_KEY=0x4AAAAAA... LIVE_SECRET_KEY=0x4AAAAAA... PORT=8000 npx turnstile-stand
```

Or embed it directly inside Vitest / Playwright tests:

```ts
import { startTurnstileStand } from 'playwright-turnstile-kit/stand';

const stand = await startTurnstileStand({ port: 0 });
// Navigate Playwright to stand.url ...
await stand.close();
```

## API Reference

| Export | Module | Description |
| :--- | :--- | :--- |
| `installTurnstileMock(page, options?)` | `/mock` | Injects `window.turnstile` stub via `addInitScript` |
| `applyVerificationToken(page, token, options?)` | `/mock` | Delivers token to callback, `cf-turnstile-response` input, and Angular `window.ng` |
| `triggerTurnstileError(page, code, selector?)` | `/mock` | Invokes `error-callback` / `data-error-callback` and clears token |
| `triggerTurnstileExpired(page, selector?)` | `/mock` | Invokes `expired-callback` / `data-expired-callback` and clears token |
| `attachTurnstileDiagnostics(page, options?)` | `/diagnostics` | Attaches network & DOM failure listeners, returns `{ checkDomError, reset, dispose }` |
| `describeTurnstileError(code)` | `/diagnostics` | Returns human-readable message for known Turnstile codes (`110xxx`, `200500`) |
| `createTurnstileStandApp(options?)` | `/stand` | Builds the Express app with `GET /` and `POST /submit` |
| `startTurnstileStand(options?)` | `/stand` | Starts the HTTP server (supports `port: 0` for tests) |

## Testing & Build

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)
