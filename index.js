import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { MongoError } from 'mongodb';
import { connectDatabase, repository, recordId } from './lib/database.js';
import { ApiError, resources, validate } from './lib/validation.js';
import { installAuth } from './lib/auth.js';

export function createApp({ uri, databaseName, password, origin, local = false, frontend }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      strictTransportSecurity: local ? false : undefined,
      contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null } },
    }),
  );
  const api = express.Router();
  app.use('/api', api);
  let connection;
  app.locals.close = async () => (await connection)?.close();

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const site = req.get('origin');
    const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.get('host') || '');
    if (
      local &&
      (!localHost ||
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        req.get('x-forwarded-for') ||
        req.get('x-forwarded-host'))
    ) {
      throw new ApiError(403, 'Локальная CRM доступна только на этом компьютере.');
    }
    const same = (localHost ? 'http://' : 'https://') + req.get('host');
    if (site && site !== same && site !== origin)
      throw new ApiError(403, 'Для этого сайта доступ к CRM запрещён.');
    next();
  });
  api.use(cors({ origin: origin || false, allowedHeaders: ['Content-Type', 'Authorization'] }));
  api.use(express.json({ limit: '32kb' }));
  api.use(async (req, res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json'))
      throw new ApiError(415, 'Отправьте данные в формате JSON.');
    connection ??= connectDatabase(uri, databaseName).catch(() => {
      connection = undefined;
      throw new ApiError(503, 'Нет подключения к базе данных. Проверьте настройки MongoDB.');
    });
    req.store = await connection;
    next();
  });
  installAuth(api, { password, local });

  for (const [key, spec] of Object.entries(resources)) {
    const path = '/' + key;
    const item = path + '/:id';
    const repo = (req) => repository(req.store, key);
    api.get(path, async (req, res) => res.json(await repo(req).list()));
    api.get(item, async (req, res) => res.json(await repo(req).get(recordId(req.params.id))));
    api.post(path, async (req, res) => {
      const data = validate(spec.schema, req.body, false);
      const saved = await repo(req).create(data);
      res
        .status(201)
        .location('/api/' + key + '/' + saved.id)
        .json(saved);
    });
    for (const method of ['patch', 'put']) {
      api[method](item, async (req, res) => {
        const id = recordId(req.params.id);
        const data = validate(spec.schema, req.body, method === 'patch');
        res.json(await repo(req).update(id, data, method === 'put'));
      });
    }
    api.delete(item, async (req, res) => {
      await repo(req).remove(recordId(req.params.id));
      res.status(204).end();
    });
  }

  // Только локальный запуск с двумя соседними рабочими копиями.
  if (frontend) {
    app.use('/assets', express.static(frontend + '/assets'));
    app.use('/crm', express.static(frontend + '/crm'));
    app.get(['/', '/index.html', '/app.js', '/data.js', '/style.css'], (req, res) =>
      res.sendFile(req.path === '/' ? 'index.html' : req.path.slice(1), { root: frontend }),
    );
  }
  app.use((req, res) => res.status(404).json({ message: 'Маршрут не найден.' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError)
      return res.status(err.status).json({ message: err.message, fields: err.fields });
    if (err.type === 'entity.too.large')
      return res.status(413).json({ message: 'Слишком большой запрос. Сократите данные.' });
    if (err.status === 415) return res.status(415).json({ message: 'Проверьте кодировку запроса.' });
    if (err.status === 400 || err instanceof URIError)
      return res.status(400).json({ message: 'Проверьте адрес запроса и формат JSON.' });
    if (err.code === 11000) return res.status(409).json({ message: 'Такая запись уже существует.' });
    if (err instanceof MongoError)
      return res.status(503).json({ message: 'Ошибка базы данных. Повторите запрос позже.' });
    res.status(500).json({ message: 'Сервер не смог обработать запрос. Повторите позже.' });
  });
  return app;
}

export default createApp({
  uri: process.env.MONGODB_URI,
  databaseName: process.env.MONGODB_DB || undefined,
  password: process.env.CRM_PASSWORD,
  origin: process.env.FRONTEND_ORIGIN,
});
