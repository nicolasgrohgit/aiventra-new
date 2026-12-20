// Sentry for the API server. Imported FIRST by server.ts (before express, mongoose, pino…) so the
// Node SDK can hook those modules as they load — that's what gives request traces and lets
// pino's logs flow into Sentry. Completely inert (no init, no network calls) until SENTRY_DSN is
// set: Cloud Run has it; a local dev server only if you add it to .env.
import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import path from 'path';
import * as Sentry from '@sentry/node';

dotenv.config({ quiet: true });

if (process.env.SENTRY_DSN) {
  // Cloud Run always sets K_SERVICE; anywhere else is a dev machine.
  const onCloudRun = !!process.env.K_SERVICE;
  let version = 'unknown';
  try {
    version = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
  } catch { /* release just reads "unknown" */ }

  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: onCloudRun ? 'production' : 'development',
    // Same version as the app, so a server error can be lined up with the APK that was out.
    release: `odysai-server@${version}`,
    // Every trace locally so a test shows up at once; 10% in production to stay in the free plan.
    tracesSampleRate: onCloudRun ? 0.1 : 1.0,
    // pino is the server's logger: warnings and errors go to Sentry Logs, linked to the request
    // and error they came from. Info lines (one per request from pino-http) stay in Cloud Run's
    // own logs only, so they don't eat the free plan's log quota.
    enableLogs: true,
    integrations: [Sentry.pinoIntegration({ log: { levels: ['warn', 'error', 'fatal'] } })],
    // No IP addresses, cookies or request bodies.
    sendDefaultPii: false,
  });
}
