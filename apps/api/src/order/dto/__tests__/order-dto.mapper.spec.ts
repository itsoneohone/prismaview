import { DECIMAL_ROUNDING, getRandomAmount } from '@shared/utils/amounts';
import {
  ccxtToCreateOrderDbDto,
  toCreateOrderDbDto,
  toUpdateOrderDbDto,
  UnmappableOrderError,
} from '@order/dto';
import {
  createOrderDtoStubStatic,
  ccxtOrderStatic,
  orderStubStatic,
  updateOrderDtoStubStatic,
  updateOrderStubStatic,
  userId,
} from '@order/stubs';
import {
  ExchangeNameEnum,
  OrderCreatedByEnum,
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
} from '@/generated/prisma/client';

describe('toCreateOrderDbDto', () => {
  it('should convert a CreateOrderDto to CreateOrderDbDto', () => {
    const createOrderDtoFields = [
      'base',
      'quote',
      'currency',
      'cost',
      'accessKeyId',
      'userId',
      'rawData',
      'createdBy',
      'orderId',
      'timestamp',
      'datetime',
      'status',
      'symbol',
      'type',
      'side',
      'price',
      'filled',
      'fee',
    ];
    const orderStub = orderStubStatic;
    const createOrderDbDto = toCreateOrderDbDto(
      userId,
      createOrderDtoStubStatic,
    );

    expect(Object.keys(createOrderDbDto)).toEqual(
      expect.arrayContaining(createOrderDtoFields),
    );
    expect(createOrderDbDto.filled).toEqual(orderStub.filled);
    expect(createOrderDbDto.price).toEqual(orderStub.price);
    expect(createOrderDbDto.cost).toEqual(orderStub.cost);
    expect(createOrderDbDto.symbol).toEqual(orderStub.symbol);
    expect(createOrderDbDto.base).toEqual(orderStub.base);
    expect(createOrderDbDto.quote).toEqual(orderStub.quote);
    expect(createOrderDbDto.datetime).toEqual(orderStub.datetime);
    expect(createOrderDbDto.timestamp).toEqual(orderStub.timestamp);
    expect(createOrderDbDto.createdBy).toEqual(OrderCreatedByEnum.USER);
    expect(Object.values(OrderStatusEnum)).toContain(createOrderDbDto.status);
    expect(createOrderDbDto.status).toEqual(OrderStatusEnum.CLOSED);
    expect(Object.values(OrderTypeEnum)).toContain(OrderTypeEnum.MARKET);
    expect(createOrderDbDto.type).toEqual(OrderTypeEnum.MARKET);
    expect(Object.values(OrderSideEnum)).toContain(OrderSideEnum.BUY);
    expect(createOrderDbDto.side).toEqual(OrderSideEnum.BUY);
  });
});

describe('toUpdateOrderDbDto', () => {
  let updateOrderDto;
  let updateOrder;
  let updatedOrderData;
  let initialFilled;
  let initialPrice;
  let initialCost;

  beforeEach(() => {
    // Use the static stubs used for auto mocking the prisma service
    updateOrderDto = updateOrderDtoStubStatic;
    updateOrder = updateOrderStubStatic;
    initialFilled = updateOrderDto.filled;
    initialPrice = updateOrderDto.price;
    initialCost = updateOrderDto.cost;
  });

  afterEach(() => {
    // Restore the initial amount values
    updateOrderDto.price = initialPrice;
    updateOrderDto.filled = initialFilled;
  });

  it('update the dto "amount" fields when the "filled" and "price" fields change', async () => {
    updateOrderDto.filled = getRandomAmount(100);
    updateOrderDto.price = getRandomAmount(100);
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.price).not.toEqual(initialPrice);
    expect(updatedOrderData.filled).not.toEqual(initialFilled);
    expect(updatedOrderData.cost).not.toEqual(initialCost);
    expect(updatedOrderData.price).toEqual(updateOrderDto.price);
    expect(updatedOrderData.filled).toEqual(updateOrderDto.filled);
    expect(updatedOrderData.cost).toEqual(
      updateOrderDto.price
        .mul(updateOrderDto.filled)
        .toDecimalPlaces(DECIMAL_ROUNDING),
    );
  });

  it('update the dto "amount" fields when only the "amount" value changes', async () => {
    delete updateOrderDto.filled;
    updateOrderDto.price = getRandomAmount(100);
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.price).not.toEqual(initialPrice);
    expect(updatedOrderData.cost).not.toEqual(initialCost);
    // The filled field was not updated
    expect(updatedOrderData.filled).toEqual(initialFilled);
    expect(updatedOrderData.filled).toEqual(updateOrder.filled);
    expect(updatedOrderData.price).toEqual(updateOrderDto.price);
    expect(updatedOrderData.cost).toEqual(
      updateOrderDto.price
        .mul(updateOrder.filled)
        .toDecimalPlaces(DECIMAL_ROUNDING),
    );
  });

  it('update the dto "amount" fields when only the "filled" value changes', async () => {
    delete updateOrderDto.price;
    updateOrderDto.filled = getRandomAmount(100);
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.filled).not.toEqual(initialFilled);
    expect(updatedOrderData.cost).not.toEqual(initialCost);
    // The price value was not updated
    expect(updatedOrderData.price).toEqual(initialPrice);
    expect(updatedOrderData.price).toEqual(updateOrder.price);
    expect(updatedOrderData.filled).toEqual(updateOrderDto.filled);
    expect(updatedOrderData.cost).toEqual(
      updateOrder.price
        .mul(updateOrderDto.filled)
        .toDecimalPlaces(DECIMAL_ROUNDING),
    );
  });

  it('update the dto "currency" fields when the "symbol" field changes', async () => {
    const initialSymbol = updateOrderDto.symbol;
    const newBase = 'ETH';
    const newQuote = 'EUR';
    const newSymbol = [newBase, newQuote].join('/');

    updateOrderDto.symbol = newSymbol;
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.symbol).not.toEqual(initialSymbol);
    expect(updatedOrderData.symbol).toEqual(newSymbol);
    expect(updatedOrderData.base).toEqual(newBase);
    expect(updatedOrderData.quote).toEqual(newQuote);
    expect(updatedOrderData.currency).toEqual(newQuote);
  });

  it('update the "timestamp" when the datetime field change', async () => {
    const initialDatetime = updateOrderDto.datetime;
    const initialTimestamp = updateOrderDto.timestamp;
    const newDatetime = new Date();

    updateOrderDto.datetime = newDatetime;
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.datetime).not.toEqual(initialDatetime);
    expect(updatedOrderData.timestamp).not.toEqual(initialTimestamp);
    expect(updatedOrderData.datetime.toISOString()).toEqual(
      newDatetime.toISOString(),
    );
    // The timestamp is stored as BigInt
    expect(updatedOrderData.timestamp.toString()).toEqual(
      newDatetime.getTime().toString(),
    );
  });

  it('do not update the dto "amount" fields when NO new "filled" and price values are provided', async () => {
    delete updateOrderDto.filled;
    delete updateOrderDto.price;
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.price).toBeUndefined();
    expect(updatedOrderData.filled).toBeUndefined();
    expect(updatedOrderData.cost).toBeUndefined();
  });

  it('do not update the "timestamp" fields when NO new "datetime" value is provided', async () => {
    delete updateOrderDto.datetime;
    delete updateOrderDto.timestamp;
    updatedOrderData = toUpdateOrderDbDto(updateOrderDto, updateOrder);

    expect(updatedOrderData.datetime).toBeUndefined();
    expect(updatedOrderData.timestamp).toBeUndefined();
  });
});

describe('ccxtToCreateOrderDbDto', () => {
  it('should prepare an Order dto using a ccxt order', () => {
    const ccxtOrderFields = [
      'orderId',
      'timestamp',
      'datetime',
      'status',
      'symbol',
      'base',
      'quote',
      'currency',
      'type',
      'side',
      'price',
      'filled',
      'cost',
      'fee',
      'accessKeyId',
      'exchange',
      'userId',
      'createdBy',
      'rawData',
    ];
    const accessKey = { id: 1, exchange: ExchangeNameEnum.BITSTAMP };
    const ccxtOrder = ccxtOrderStatic;
    const createOrderDbDto = ccxtToCreateOrderDbDto(
      userId,
      accessKey,
      ccxtOrder,
    );
    const [base, quote] = ccxtOrder.symbol.split('/');
    const currency = quote;

    expect(Object.keys(createOrderDbDto)).toEqual(
      expect.arrayContaining(ccxtOrderFields),
    );
    expect(createOrderDbDto.accessKeyId).toEqual(accessKey.id);
    expect(createOrderDbDto.exchange).toEqual(accessKey.exchange);
    expect(createOrderDbDto.userId).toEqual(userId);
    expect(createOrderDbDto.orderId).toEqual(ccxtOrder.id);
    expect(Object.values(OrderStatusEnum)).toContain(createOrderDbDto.status);
    expect(createOrderDbDto.status).toEqual(OrderStatusEnum.CLOSED);
    expect(Object.values(OrderTypeEnum)).toContain(createOrderDbDto.type);
    expect(createOrderDbDto.type).toEqual(OrderTypeEnum.LIMIT);
    expect(Object.values(OrderSideEnum)).toContain(createOrderDbDto.side);
    expect(createOrderDbDto.side).toEqual(OrderSideEnum.BUY);
    expect(createOrderDbDto.filled).toEqual(ccxtOrder.filled);
    expect(createOrderDbDto.price).toEqual(ccxtOrder.price);
    expect(createOrderDbDto.cost).toEqual(ccxtOrder.cost);
    expect(createOrderDbDto.fee).toEqual(ccxtOrder.fee.cost);
    expect(createOrderDbDto.symbol).toEqual(ccxtOrder.symbol);
    expect(createOrderDbDto.base).toEqual(base);
    expect(createOrderDbDto.quote).toEqual(quote);
    expect(createOrderDbDto.currency).toEqual(currency);
    expect(createOrderDbDto.datetime).toEqual(ccxtOrder.datetime);
    expect(createOrderDbDto.timestamp).toEqual(ccxtOrder.timestamp);
    expect(createOrderDbDto.createdBy).toEqual(OrderCreatedByEnum.SCRIPT);
    expect(createOrderDbDto.rawData).toEqual(ccxtOrder);
  });
});

describe('ccxtToCreateOrderDbDto with odd ccxt orders', () => {
  const accessKey = { id: 1, exchange: ExchangeNameEnum.KRAKEN };

  it.each([
    ['no fee', undefined],
    ['a null fee', null],
    ['a fee without a cost', {}],
  ])('maps an order with %s to an order without a fee', (_, fee) => {
    const ccxtOrder = { ...ccxtOrderStatic, fee };

    const createOrderDbDto = ccxtToCreateOrderDbDto(
      userId,
      accessKey,
      ccxtOrder,
    );

    expect(createOrderDbDto.fee).toBeNull();
    expect(createOrderDbDto.orderId).toEqual(ccxtOrder.id);
  });

  it.each(['rejected', 'unknown', undefined, null])(
    'refuses to map an order whose ccxt status (%s) has no match',
    (status) => {
      const ccxtOrder = { ...ccxtOrderStatic, status };

      expect(() =>
        ccxtToCreateOrderDbDto(userId, accessKey, ccxtOrder),
      ).toThrow(/status/);
    },
  );

  const map = (fields: object) =>
    ccxtToCreateOrderDbDto(userId, accessKey, {
      ...ccxtOrderStatic,
      ...fields,
    });

  it('stores a reported 0 as 0, in every amount', () => {
    expect(
      map({ filled: 0, price: 0, cost: 0, fee: { cost: 0 } }),
    ).toMatchObject({ filled: 0, price: 0, cost: 0, fee: 0 });
  });

  it.each([
    ['a limit order without a price', 'limit', undefined, 1, 99.5],
    ['a limit order with a price', 'limit', 100, 1, 100],
    ['a type with no match', 'trailing-stop', 50, 1, 99.5],
    ['a type with no match and no fill', 'iceberg', 100, 0, 100],
  ])('takes the right price for %s', (_, type, price, filled, expected) => {
    expect(map({ type, price, filled, average: 99.5 }).price).toBe(expected);
  });

  it('does not take the average of an order with no fill as its price', () => {
    expect(() => map({ price: undefined, filled: 0, average: 0 })).toThrow(
      new UnmappableOrderError('it has no price'),
    );
  });

  it.each([
    ['no raw answer', undefined],
    [
      'a raw answer with no `descr`',
      { price: '+50', ordertype: 'trailing-stop' },
    ],
    ['a `descr` that is a text', { descr: 'trailing-stop +50' }],
  ])('keeps the price of an order with %s', (_, info) => {
    expect(map({ info, price: 50, average: 99.5 }).price).toBe(50);
  });

  it.each<[object, string]>([
    [{ filled: undefined }, 'it has no filled amount'],
    [{ cost: undefined }, 'it has no cost'],
    [{ price: undefined, average: undefined }, 'it has no price'],
    [{ price: NaN }, 'its price cannot be stored'],
    [{ cost: 1e12 }, 'its cost cannot be stored'],
    [{ fee: { cost: '100000000' } }, 'its fee cannot be stored'],
    [{ timestamp: undefined }, 'it has no date'],
    [{ datetime: undefined }, 'it has no date'],
    [{ side: undefined }, 'its side is not buy or sell'],
    [{ side: 'other' }, 'its side is not buy or sell'],
    [{ symbol: undefined }, 'its symbol is not a base and a quote currency'],
    [{ symbol: 'XBTEUR' }, 'its symbol is not a base and a quote currency'],
    [{ symbol: 'BTC/' }, 'its symbol is not a base and a quote currency'],
    [{ symbol: 'NINECHARS/EUR' }, 'its symbol is too long'],
    [{ symbol: 'EUR/NINECHARS' }, 'its symbol is too long'],
  ])('refuses an order with %j: %s', (fields, reason) => {
    expect(() => map(fields)).toThrow(new UnmappableOrderError(reason));
  });

  it('refuses an order whose id is longer than its column', () => {
    expect(map({ id: 'X'.repeat(256) }).orderId).toHaveLength(256);
    expect(() => map({ id: 'X'.repeat(257) })).toThrow(
      new UnmappableOrderError('its id is too long'),
    );
  });

  it.each(['trailing-stop', 'iceberg', 'settle-position', undefined])(
    'maps the type %s to MARKET',
    (type) => {
      expect(map({ type }).type).toBe(OrderTypeEnum.MARKET);
    },
  );
});
