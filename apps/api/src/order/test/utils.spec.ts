import { DECIMAL_ROUNDING, Decimal } from 'src/shared/utils/amounts';
import {
  getTickerSymbols,
  calculateOrderAmounts,
  toOrderStatus,
  toSyncEndDate,
} from 'src/order/common/utils';
import { OrderStatusEnum } from '@/generated/prisma/client';

describe('calculateOrderAmounts()', () => {
  let inputFilled;
  let inputPrice;
  beforeAll(() => {
    inputFilled = new Decimal(Math.random() * 100);
    inputPrice = new Decimal(Math.random() * 100);
  });

  it('should return all order amounts', () => {
    const orderAmounts = calculateOrderAmounts(inputFilled, inputPrice);
    expect(Object.keys(orderAmounts)).toEqual(['filled', 'price', 'cost']);
  });

  it('should work when the filled amount and price are numbers', () => {
    const { filled, price, cost } = calculateOrderAmounts(
      inputFilled.toNumber(),
      inputPrice.toNumber(),
    );
    const expectedCost = filled.mul(price).toDecimalPlaces(DECIMAL_ROUNDING);

    expect(filled.toNumber()).toEqual(inputFilled.toNumber());
    expect(price.toNumber()).toEqual(inputPrice.toNumber());
    expect(cost.toNumber()).toEqual(expectedCost.toNumber());
  });

  it('should work when the filled amount and price are strings', () => {
    const { filled, price, cost } = calculateOrderAmounts(
      inputFilled.toString(),
      inputPrice.toString(),
    );
    const expectedCost = filled.mul(price).toDecimalPlaces(DECIMAL_ROUNDING);

    expect(filled.toNumber()).toEqual(inputFilled.toNumber());
    expect(price.toNumber()).toEqual(inputPrice.toNumber());
    expect(cost.toNumber()).toEqual(expectedCost.toNumber());
  });

  it('should work when the filled amount and price are Decimals', () => {
    const { filled, price, cost } = calculateOrderAmounts(
      inputFilled,
      inputPrice,
    );
    const expectedCost = filled.mul(price).toDecimalPlaces(DECIMAL_ROUNDING);

    expect(filled.toNumber()).toEqual(inputFilled.toNumber());
    expect(price.toNumber()).toEqual(inputPrice.toNumber());
    expect(cost.toNumber()).toEqual(expectedCost.toNumber());
  });
});

describe('getSymbolCurrencies', () => {
  const base = 'BTC';
  const quote = 'USD';
  // All order amounts are designated in the `currency` which is the same as the quote currency.
  const currency = quote;
  const symbol = [base, quote].join('/');
  const wrongSymbol = [base, quote].join('');

  it('should throw an error if the symbol does not separate the base and quote using a `/`', () => {
    expect(() => getTickerSymbols(wrongSymbol)).toThrow(
      `Invalid symbol '${wrongSymbol}'.`,
    );
  });

  it('should return the base, quote and currency values', () => {
    const {
      base: returnedBase,
      quote: returnedQuote,
      currency: returnedCurrency,
    } = getTickerSymbols(symbol);

    expect(returnedBase).toEqual(base);
    expect(returnedQuote).toEqual(quote);
    expect(returnedCurrency).toEqual(currency);
    expect(returnedCurrency).toEqual(returnedQuote);
  });
});

describe('toOrderStatus()', () => {
  it.each([
    ['open', OrderStatusEnum.OPEN],
    ['closed', OrderStatusEnum.CLOSED],
    ['canceled', OrderStatusEnum.CANCELED],
    ['expired', OrderStatusEnum.EXPIRED],
    ['pending', OrderStatusEnum.PENDING],
    ['CLOSED', OrderStatusEnum.CLOSED],
  ])('maps the ccxt status "%s" to %s', (ccxtStatus, expected) => {
    expect(toOrderStatus(ccxtStatus)).toEqual(expected);
  });

  it.each([
    'rejected',
    'cancelled',
    'partially_filled',
    '',
    undefined,
    null,
    5,
  ])('answers null for a ccxt status with no match (%s)', (ccxtStatus) => {
    expect(toOrderStatus(ccxtStatus)).toBeNull();
  });
});

describe('toSyncEndDate()', () => {
  it('should make a date without a time the last millisecond of that day, UTC', () => {
    expect(toSyncEndDate('2024-02-01')).toEqual(
      new Date('2024-02-01T23:59:59.999Z'),
    );
  });

  it.each(['2024-02-01T12:00:00.000Z', '2024-02-01T00:00:00Z'])(
    'should take a date with a time as given: %s',
    (value) => {
      expect(toSyncEndDate(value)).toEqual(new Date(value));
    },
  );
});
