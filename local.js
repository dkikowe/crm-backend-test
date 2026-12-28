import { fileURLToPath } from 'node:url';
import { createApp } from './index.js';

const env = process.env;
const port = Number(env.PORT || 3030);
const local =
  env.NODE_ENV !== 'production' &&
  !env.VERCEL &&
  !env.CRM_PASSWORD &&
  /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[a-zA-Z0-9_-]+$/.test(env.MONGODB_URI || '');

const app = createApp({
  uri: env.MONGODB_URI,
  databaseName: env.MONGODB_DB || undefined,
  password: env.CRM_PASSWORD,
  origin: env.FRONTEND_ORIGIN,
  local,
  frontend: fileURLToPath(new URL('../test-front/', import.meta.url)),
});
const server = app.listen(port, '127.0.0.1', () =>
  console.log('CRM запущена на http://127.0.0.1:' + port + '/crm/'),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    server.close(async () => {
      await app.locals.close();
    });
  });
