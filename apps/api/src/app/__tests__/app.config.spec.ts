import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { getUniqueViolationField } from '../app.config';

function uniqueViolation(meta: Record<string, unknown>) {
  return new PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta,
  });
}

function adapterError(cause: Record<string, unknown>, modelName?: string) {
  return uniqueViolation({
    modelName,
    driverAdapterError: {
      cause: { kind: 'UniqueConstraintViolation', ...cause },
    },
  });
}

describe('getUniqueViolationField', () => {
  it('strips the table name from a "<table>_<column>_key" index', () => {
    const error = adapterError(
      { constraint: { index: 'user_email_key' }, table: 'user' },
      'User',
    );
    expect(getUniqueViolationField(error)).toBe('email');
  });

  it('strips a table name that has an underscore in it', () => {
    const error = adapterError(
      { constraint: { index: 'user_setting_name_key' }, table: 'user_setting' },
      'UserSetting',
    );
    expect(getUniqueViolationField(error)).toBe('name');
  });

  it('gives the joined column names for a unique index over several columns', () => {
    const error = adapterError(
      {
        constraint: { index: 'price_symbol_datetime_exchange_timeframe_key' },
        table: 'price',
      },
      'Price',
    );
    expect(getUniqueViolationField(error)).toBe(
      'symbol_datetime_exchange_timeframe',
    );
  });

  it('falls back to the model name, whatever its case, when the table is missing', () => {
    const error = adapterError(
      { constraint: { index: 'user_email_key' } },
      'User',
    );
    expect(getUniqueViolationField(error)).toBe('email');
  });

  it('keeps the column name in its own case', () => {
    const error = adapterError(
      { constraint: { index: 'order_orderId_key' } },
      'Order',
    );
    expect(getUniqueViolationField(error)).toBe('orderId');
  });

  it('names the column, not the user, for a unique index scoped by user', () => {
    const error = adapterError(
      { constraint: { index: 'order_userId_orderId_key' }, table: 'order' },
      'Order',
    );
    expect(getUniqueViolationField(error)).toBe('orderId');
  });

  it.each([
    ['of an exchange', 'order_userId_orderId_exchange_key'],
    ['entered by hand', 'order_userId_orderId_no_exchange_key'],
  ])('names orderId for the unique index of the orders %s', (_, index) => {
    expect(
      getUniqueViolationField(
        adapterError({ constraint: { index }, table: 'order' }, 'Order'),
      ),
    ).toBe('orderId');
    // Without a table or a model name too
    expect(
      getUniqueViolationField(adapterError({ constraint: { index } })),
    ).toBe('orderId');
  });

  it('names orderId when the constraint lists the fields of the unique index of the orders', () => {
    // Pins the order of the columns of Order's @@unique: orderId right after userId
    const error = adapterError(
      { constraint: { fields: ['userId', 'orderId', 'exchange'] } },
      'Order',
    );
    expect(getUniqueViolationField(error)).toBe('orderId');
  });

  it('names the column, not the user, when the constraint lists the fields of a user-scoped index', () => {
    const error = adapterError(
      { constraint: { fields: ['userId', 'orderId'] } },
      'Order',
    );
    expect(getUniqueViolationField(error)).toBe('orderId');
  });

  it('returns the first field when the constraint lists fields', () => {
    const error = adapterError({ constraint: { fields: ['email'] } }, 'User');
    expect(getUniqueViolationField(error)).toBe('email');
  });

  it('falls back to meta.target', () => {
    expect(
      getUniqueViolationField(uniqueViolation({ target: ['email'] })),
    ).toBe('email');
    expect(getUniqueViolationField(uniqueViolation({ target: 'email' }))).toBe(
      'email',
    );
  });

  it("returns 'unknown' when nothing names the field", () => {
    expect(getUniqueViolationField(uniqueViolation({}))).toBe('unknown');
  });
});
