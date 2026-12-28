import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { ApiError } from './validation.js';

const digest = (value) => createHash('sha256').update(value).digest();
const lifetime = 8 * 60 * 60 * 1000;

export function installAuth(api, { password, local }) {
  const attempts = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    message: { message: 'Слишком много попыток входа. Повторите через 15 минут.' },
  });

  api.use((req, res, next) => {
    if (local) return next();
    if (!password || password.length < 12)
      throw new ApiError(503, 'Доступ к CRM закрыт. Администратору нужно настроить пароль.');
    next();
  });

  api.post('/session', attempts, async (req, res) => {
    if (local) return res.json({ local: true });
    const input = req.body?.password;
    if (typeof input !== 'string' || !timingSafeEqual(digest(input), digest(password)))
      throw new ApiError(401, 'Неверный пароль.');
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + lifetime);
    await req.store.db
      .collection('sessions')
      .insertOne({ _id: digest(token + password).toString('hex'), expiresAt });
    res.json({ token, expiresAt });
  });

  api.use(async (req, res, next) => {
    if (local) return next();
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.get('authorization') || '')?.[1];
    if (!token) throw new ApiError(401, 'Войдите в CRM.');
    req.sessionId = digest(token + password).toString('hex');
    const active = await req.store.db
      .collection('sessions')
      .findOne({ _id: req.sessionId, expiresAt: { $gt: new Date() } });
    if (!active) throw new ApiError(401, 'Срок сеанса истёк. Войдите снова.');
    next();
  });
  api.get('/session', (req, res) => res.json({ local }));
  api.delete('/session', async (req, res) => {
    if (!local) await req.store.db.collection('sessions').deleteOne({ _id: req.sessionId });
    res.status(204).end();
  });
}
