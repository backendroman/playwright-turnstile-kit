[English](./README.md) | [Русский](./README.ru.md)

# playwright-turnstile-kit

Изолированный от сети E2E-мок **Cloudflare Turnstile**, пассивная сетевая/DOM-диагностика ошибок виджета и локальный многорежимный тестовый стенд на Express для команд на Playwright и TypeScript.

> Инструмент создан для разработчиков и QA-инженеров, которые **внедряют и тестируют** Turnstile на своих проектах в CI и на staging-средах, а не для обхода сторонних систем защиты.

## Зачем это нужно?

Тестирование форм с Cloudflare Turnstile в CI/CD часто превращается в источник нестабильности:
- Внешние запросы к `challenges.cloudflare.com` не проходят в изолированном CI или упираются в лимиты.
- SPA-фреймворки (особенно **Angular**) хранят токен в состоянии директивы/компонента и требуют запуска change detection (`detectChanges()` / `applyChanges()`), поэтому простого заполнения скрытого `<input>` недостаточно.
- Когда виджет падает на staging (`110200` — неавторизованный домен, `200500` — не загрузился iframe, `300xxx`/`600xxx` — сбои челленджа), E2E-тесты зависают до таймаута без понятной причины.

`playwright-turnstile-kit` решает все три задачи в одном лёгком пакете.

## Возможности

- **Zero-Network мок виджета (`playwright-turnstile-kit/mock`)**:
  - Подменяет `window.turnstile` через `page.addInitScript`.
  - Поддерживает явный `window.turnstile.render()`, декларативные атрибуты `data-callback` / `data-error-callback` / `data-expired-callback`, скрытый `input[name="cf-turnstile-response"]` и отладочный API Angular (`window.ng`).
  - Позволяет проверять сценарии ошибок (`triggerTurnstileError`) и истечения токена (`triggerTurnstileExpired`).
  - Совместим с `esbuild` / `tsx` (`keepNames: true`) — без ошибок `__name()` в контексте браузера.
- **Пассивная сетевая и DOM-диагностика (`playwright-turnstile-kit/diagnostics`)**:
  - Отслеживает запросы `failure_retry`, статусы `300xxx`/`600xxx`, JSON/текст ошибок и ошибки в DOM, игнорируя статические `.js`/`.css`/картинки.
  - Расшифровывает коды ошибок Turnstile (`110100`, `110110`, `110200`, `110600`, `110620`, `200500`).
  - Поддерживает настраиваемый мониторинг критичных хостов (`criticalHostPattern` → `CRITICAL_SERVICE_FAILED` / `CRITICAL_SERVICE_5XX`).
- **Локальный тестовый стенд (`playwright-turnstile-kit/stand` / `npx turnstile-stand`)**:
  - Готовый сервер на Express 5 с переключением официальных тестовых ключей Cloudflare (`Always passes`, `Interactive challenge`, `Always blocks`) и опционального Live-ключа с серверной валидацией через `/turnstile/v0/siteverify`.

## Архитектура

```mermaid
flowchart LR
    Test["Playwright E2E тест"] --> Mock["installTurnstileMock()\nЗаглушка window.turnstile"]
    Test --> Apply["applyVerificationToken()\nCallback + Angular ng + hidden input"]
    Page["Страница браузера"] --> Diag["attachTurnstileDiagnostics()\nМонитор request / response / DOM"]
    Test --> Stand["startTurnstileStand()\nЛокальный Express + /siteverify"]
```

## Установка

```bash
npm install -D playwright-turnstile-kit playwright
```

## Быстрый старт

### 1. Мок Turnstile в Playwright E2E-тестах

```ts
import { test, expect } from '@playwright/test';
import {
  installTurnstileMock,
  applyVerificationToken,
  triggerTurnstileExpired,
} from 'playwright-turnstile-kit/mock';

test('отправка формы после прохождения Turnstile', async ({ page }) => {
  await page.route('https://challenges.cloudflare.com/**', (route) => route.abort());
  await installTurnstileMock(page);

  await page.goto('http://localhost:3000/login');
  await expect(page.locator('button[type="submit"]')).toBeDisabled();

  await applyVerificationToken(page, 'XXXX.DUMMY.TOKEN.XXXX');
  await expect(page.locator('button[type="submit"]')).toBeEnabled();

  // Проверка сценария истечения токена
  await triggerTurnstileExpired(page);
});
```

### 2. Пассивная диагностика Turnstile на staging

```ts
import { attachTurnstileDiagnostics } from 'playwright-turnstile-kit/diagnostics';

const diagnostics = attachTurnstileDiagnostics(page, {
  criticalHostPattern: /(?:cdn|api)\.example\.com/i,
  onFailure: (event) => {
    console.error(`Сбой Turnstile [${event.errorCode}]: ${event.errorDescription ?? 'неизвестно'}`);
  },
});

const domCode = await diagnostics.checkDomError();
diagnostics.dispose();
```

### 3. Запуск локального тестового стенда

```bash
npx turnstile-stand
# Или с боевым Managed-ключом:
LIVE_SITE_KEY=0x4AAAAAA... LIVE_SECRET_KEY=0x4AAAAAA... PORT=8000 npx turnstile-stand
```

Или программный запуск внутри тестов:

```ts
import { startTurnstileStand } from 'playwright-turnstile-kit/stand';

const stand = await startTurnstileStand({ port: 0 });
// Открываем stand.url в Playwright ...
await stand.close();
```

## Справочник API

| Экспорт | Подмодуль | Описание |
| :--- | :--- | :--- |
| `installTurnstileMock(page, options?)` | `/mock` | Внедряет заглушку `window.turnstile` через `addInitScript` |
| `applyVerificationToken(page, token, options?)` | `/mock` | Передаёт токен в callback, `cf-turnstile-response` и Angular `window.ng` |
| `triggerTurnstileError(page, code, selector?)` | `/mock` | Вызывает `error-callback` / `data-error-callback` и очищает токен |
| `triggerTurnstileExpired(page, selector?)` | `/mock` | Вызывает `expired-callback` / `data-expired-callback` и очищает токен |
| `attachTurnstileDiagnostics(page, options?)` | `/diagnostics` | Подключает сетевой и DOM-мониторинг (`checkDomError`, `reset`, `dispose`) |
| `describeTurnstileError(code)` | `/diagnostics` | Возвращает описание для известных кодов Turnstile (`110xxx`, `200500`) |
| `createTurnstileStandApp(options?)` | `/stand` | Создаёт Express-приложение с маршрутами `GET /` и `POST /submit` |
| `startTurnstileStand(options?)` | `/stand` | Запускает HTTP-сервер (поддерживает `port: 0` для тестов) |

## Проверка и сборка

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Лицензия

[MIT](./LICENSE)
