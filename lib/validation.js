import { z } from 'zod';
import { ObjectId } from 'mongodb';

export class ApiError extends Error {
  constructor(status, message, fields) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

const text = (label, max = 100) =>
  z
    .string({ error: 'Заполните поле «' + label + '».' })
    .trim()
    .min(1, 'Заполните поле «' + label + '».')
    .max(max, 'Поле «' + label + '» должно содержать не больше ' + max + ' символов.');
const relation = (message) =>
  z
    .string({ error: message })
    .regex(/^[a-f0-9]{24}$/i, message)
    .transform((value) => new ObjectId(value));
const phone = text('Телефон', 32).refine(
  (value) => /^\+?[\d ()-]+$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, '')),
  'Введите телефон из 7–15 цифр. Допустимы пробелы, скобки, дефисы и плюс в начале.',
);
const year = z
  .number({ error: 'Год должен быть числом.' })
  .int('Укажите год целым числом.')
  .min(1886, 'Год не может быть раньше 1886.')
  .max(new Date().getFullYear() + 1, 'Проверьте год выпуска.')
  .nullable();
const amount = z
  .number({ error: 'Укажите стоимость числом.' })
  .min(0, 'Стоимость не может быть отрицательной.')
  .max(1e10, 'Проверьте стоимость заказа.')
  .multipleOf(0.01, 'Укажите не более двух знаков после запятой.')
  .nullable();

export const resources = {
  clients: {
    missing: 'Клиент не найден.',
    schema: z.strictObject({
      name: text('Имя'),
      phone,
      notes: z
        .string({ error: 'Комментарий должен быть текстом.' })
        .trim()
        .max(1500, 'Сократите комментарий до 1500 символов.')
        .optional(),
    }),
    children: ['cars', 'clientId', 'У клиента есть машины. Сначала удалите их или смените владельца.'],
  },
  cars: {
    missing: 'Машина не найдена.',
    schema: z.strictObject({
      clientId: relation('Выберите клиента из списка.'),
      make: text('Марка', 60),
      model: text('Модель', 80),
      plate: z
        .string({ error: 'Проверьте госномер.' })
        .trim()
        .max(20, 'Госномер слишком длинный.')
        .toUpperCase()
        .optional(),
      year: year.optional(),
    }),
    parent: ['clients', 'clientId', 'Такого клиента нет. Выберите другого владельца.'],
    children: ['orders', 'carId', 'У машины есть заказы. Сначала удалите или перенесите их.'],
  },
  orders: {
    missing: 'Заказ не найден.',
    schema: z.strictObject({
      carId: relation('Выберите машину из списка.'),
      description: text('Работы', 1500),
      status: z
        .enum(['Новый', 'В работе', 'Готов', 'Выдан', 'Отменён'], {
          error: 'Выберите статус заказа из списка.',
        })
        .optional(),
      amount: amount.optional(),
    }),
    parent: ['cars', 'carId', 'Машина не найдена. Выберите другую машину.'],
  },
};

export function validate(schema, body, patch) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ApiError(400, 'Передайте данные в виде объекта JSON.');
  if (patch && !Object.keys(body).length)
    throw new ApiError(400, 'Укажите поля, которые нужно изменить.');
  const result = (patch ? schema.partial() : schema).safeParse(body);
  if (!result.success) {
    const fields = {};
    for (const issue of result.error.issues) {
      if (issue.code === 'unrecognized_keys')
        throw new ApiError(400, 'В запросе есть неизвестные поля.');
      const field = issue.path[0];
      fields[field] ??= issue.message;
    }
    throw new ApiError(400, Object.values(fields).join(' '), fields);
  }
  return result.data;
}
