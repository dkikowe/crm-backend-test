import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createApp } from '../index.js';

// Тесты всегда работают в отдельной временной БД на этом компьютере.
const uri = 'mongodb://127.0.0.1:27017';
const password = randomUUID();
const origin = 'https://frontend.example.org';
async function start(t) {
  const databaseName = 'test_motor_' + randomUUID().replaceAll('-', '');
  const db = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
  await db.connect();
  const app = createApp({ uri, databaseName, password, origin });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/';
  t.after(async () => {
    server.close();
    await app.locals.close();
    await db.db(databaseName).dropDatabase();
    await db.close();
  });
  let token;
  async function request(path, method = 'GET', body, status = 200, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        origin,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json = res.status === 204 ? {} : await res.json();
    if (Array.isArray(status)) assert.ok(status.includes(res.status), JSON.stringify(json));
    else assert.equal(res.status, status, JSON.stringify(json));
    if (status >= 400) assert.match(json.message, /[а-яА-Я]/);
    return json;
  }
  const login = async () => {
    token = (await request('session', 'POST', { password })).token;
  };
  return { login, request };
}

test('Защита данных, вход, выход и запрет стороннего источника', async (t) => {
  const { request, login } = await start(t);
  await request('clients', 'GET', undefined, 401);
  await request('session', 'POST', { password: 'wrong' }, 401);
  await login();
  await request('clients', 'GET', undefined, 403, { origin: 'https://outside.example.org' });
  await request('session', 'DELETE', undefined, 204);
  await request('orders', 'GET', undefined, 401);
});

test('Ошибки полей и формата данных на русском', async (t) => {
  const { request, login } = await start(t);
  await login();
  const missing = await request('clients', 'POST', { name: '  ', phone: '' }, 400);
  assert.deepEqual(Object.keys(missing.fields), ['name', 'phone']);
  await request('clients', 'POST', { name: 'А', phone: '123ABC4567' }, 400);
  await request('clients', 'POST', { name: 'А', phone: '1234567', other: 1 }, 400);
  await request('clients', 'POST', '{', 400);
  await request('orders/invalid', 'GET', undefined, 400);
  await request('clients/0123456789abcdef01234567', 'GET', undefined, 404);
  await request('cars', 'POST', { make: 'А', model: 'Б', clientId: '0123456789abcdef01234567' }, 400);
  await request('orders', 'POST', { description: 'Работа', carId: '0123456789abcdef01234567' }, 400);
  await request('orders', 'POST', { description: 'Работа', amount: -1, status: '???' }, 400);
  await request('cars', 'POST', {}, 415, { 'Content-Type': 'text/plain' });
  await request('cars', 'POST', { make: 'а'.repeat(40000) }, 413);
  await request('missing', 'GET', undefined, 404);
});

test('Связанный CRUD, защита от удаления и сохранение значений при PATCH', async (t) => {
  const { request, login } = await start(t);
  await login();
  for (const key of ['clients', 'cars', 'orders']) assert.deepEqual(await request(key), []);
  const client = await request('clients', 'POST', { name: ' Имя ', phone: '+7 777 123 45 67' }, 201);
  assert.equal(client.name, 'Имя');
  const c = 'clients/' + client.id;
  await request(c, 'PATCH', { name: ' ' }, 400);
  await request(c, 'PATCH', { phone: '' }, 400);
  await request(c, 'PUT', { phone: '1234567' }, 400);
  const updated = await request(c, 'PATCH', { name: 'Новое имя' });
  assert.equal(updated.phone, client.phone);
  assert.equal((await request('clients'))[0].name, 'Новое имя');
  const car = await request('cars', 'POST', { clientId: client.id, make: 'А', model: 'Б' }, 201);
  const a = 'cars/' + car.id;
  await request(a, 'PATCH', { year: 100 }, 400);
  await request(a, 'PUT', { clientId: client.id, make: 'А', model: 'В', plate: 'abc' });
  assert.equal((await request('cars'))[0].plate, 'ABC');
  const order = await request(
    'orders',
    'POST',
    { carId: car.id, description: 'Работы', amount: 0 },
    201,
  );
  const o = 'orders/' + order.id;
  assert.equal(order.status, 'Новый');
  await request(o, 'PATCH', { status: 'В работе' });
  await request(o, 'PATCH', { amount: 12.5 });
  assert.equal((await request(o)).status, 'В работе');
  assert.equal((await request('orders'))[0].amount, 12.5);
  await request(c, 'DELETE', undefined, 409);
  await request(a, 'DELETE', undefined, 409);
  for (const path of [o, a, c]) {
    await request(path, 'DELETE', undefined, 204);
    await request(path, 'DELETE', undefined, 404);
    assert.deepEqual(await request(path.split('/')[0]), []);
  }
});

test('Ненастроенный сервер закрывает API и не отвечает пустыми списками', async (t) => {
  const server = createApp({}).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/clients');
  assert.equal(response.status, 503);
  assert.match((await response.json()).message, /базе данных/);
});

test('Конкурентное добавление машины и удаление владельца не оставляет потерянных связей', async (t) => {
  const { request, login } = await start(t);
  await login();
  const person = await request('clients', 'POST', { name: 'Имя', phone: '1234567' }, 201);
  const results = await Promise.all([
    request('cars', 'POST', { make: 'А', model: 'Б', clientId: person.id }, [201, 400]),
    request('clients/' + person.id, 'DELETE', undefined, [204, 409]),
  ]);
  assert.equal(results.filter((result) => result.message).length, 1);
  const [people, cars] = await Promise.all([request('clients'), request('cars')]);
  assert.equal(cars.length, people.length);
  assert.equal(cars[0]?.clientId, people[0]?.id);
});
