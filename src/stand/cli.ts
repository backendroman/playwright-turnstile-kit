#!/usr/bin/env node
import { startTurnstileStand } from './server.js';

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? '127.0.0.1';
const liveSiteKey = process.env.LIVE_SITE_KEY ?? '';
const liveSecretKey = process.env.LIVE_SECRET_KEY ?? '';

startTurnstileStand({
  port: Number.isFinite(port) && port >= 0 ? port : 8000,
  host,
  liveSiteKey,
  liveSecretKey,
})
  .then((stand) => {
    console.log(`Turnstile test stand listening on ${stand.url}`);
  })
  .catch((err) => {
    console.error('Failed to start Turnstile test stand:', err);
    process.exitCode = 1;
  });
