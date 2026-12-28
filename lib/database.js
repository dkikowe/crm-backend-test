import { MongoClient, ObjectId } from 'mongodb';
import { ApiError, resources } from './validation.js';

export async function connectDatabase(uri, databaseName) {
  if (!uri) throw new ApiError(503, 'Администратору нужно настроить подключение к MongoDB.');
  const client = new MongoClient(uri, {
    maxPoolSize: 8,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });
  try {
    await client.connect();
    const db = client.db(databaseName);
    const hello = await db.command({ hello: 1 });
    const transactions = Boolean(hello.setName || hello.msg === 'isdbgrid');
    await Promise.all([
      db.collection('cars').createIndex({ clientId: 1 }),
      db.collection('orders').createIndex({ carId: 1 }),
      db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      ...Object.keys(resources).map((key) => db.collection(key).createIndex({ createdAt: -1, _id: -1 })),
    ]);
    // Один процесс для локальной standalone MongoDB. Каждый запрос меняет один документ.
    // В Atlas изменения связей защищены транзакцией между коллекциями.
    let pending = Promise.resolve();
    function write(fn) {
      if (transactions)
        return client.withSession((session) =>
          session.withTransaction(() => fn({ session }), {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          }),
        );
      const operation = pending.then(() => fn({}));
      pending = operation.catch(() => {});
      return operation;
    }
    return { db, write, close: () => client.close() };
  } catch (error) {
    await client.close();
    throw error;
  }
}

function serialize({ _id, _links, ...data }) {
  return { id: _id.toHexString(), ...data };
}

export function recordId(id) {
  if (!/^[0-9a-f]{24}$/i.test(id)) throw new ApiError(400, 'Неверный идентификатор записи.');
  return new ObjectId(id);
}

export function repository(store, key) {
  const { db, write } = store;
  const collection = db.collection(key);
  const { missing, parent, children } = resources[key];

  async function find(_id, options = {}) {
    const doc = await collection.findOne({ _id }, options);
    if (!doc) throw new ApiError(404, missing);
    return doc;
  }

  async function checkParent(data, options) {
    if (!parent) return;
    const [name, field, message] = parent;
    if (!data[field]) return;
    const filter = { _id: data[field] };
    // Изменение родительского документа предотвращает гонку с его удалением.
    const exists = options.session
      ? (await db.collection(name).updateOne(filter, { $inc: { _links: 1 } }, options)).matchedCount
      : await db.collection(name).findOne(filter, { projection: { _id: 1 } });
    if (!exists) throw new ApiError(400, message, { [field]: message });
  }

  return {
    async list() {
      const items = await collection.find().sort({ createdAt: -1, _id: -1 }).toArray();
      return items.map(serialize);
    },
    async get(id) {
      return serialize(await find(id));
    },
    create(data) {
      return write(async (options) => {
        await checkParent(data, options);
        const now = new Date();
        const doc = {
          ...(key === 'orders' ? { status: 'Новый' } : {}),
          ...data,
          createdAt: now,
          updatedAt: now,
        };
        const { insertedId } = await collection.insertOne(doc, options);
        return serialize({ ...doc, _id: insertedId });
      });
    },
    update(_id, data, replace) {
      return write(async (options) => {
        const current = await find(_id, options);
        await checkParent(data, options);
        const change = { ...data, updatedAt: new Date() };
        const next = replace
          ? await collection.findOneAndReplace(
              { _id },
              {
                ...(key === 'orders' ? { status: 'Новый' } : {}),
                ...change,
                createdAt: current.createdAt,
              },
              { ...options, returnDocument: 'after' },
            )
          : await collection.findOneAndUpdate(
              { _id },
              { $set: change },
              { ...options, returnDocument: 'after' },
            );
        if (!next) throw new ApiError(404, missing);
        return serialize(next);
      });
    },
    remove(_id) {
      return write(async (options) => {
        if (children) {
          const [name, field, message] = children;
          const child = await db
            .collection(name)
            .findOne({ [field]: _id }, { ...options, projection: { _id: 1 } });
          if (child) throw new ApiError(409, message);
        }
        const result = await collection.deleteOne({ _id }, options);
        if (!result.deletedCount) throw new ApiError(404, missing);
      });
    },
  };
}
