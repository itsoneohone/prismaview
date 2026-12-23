import {
  CreateOrderDbDto,
  CreateOrderDto,
  UpdateOrderDto,
  UpdateOrderDbDto,
} from '@order/dto';
import {
  calculateOrderAmounts,
  getTickerSymbols,
  toOrderSide,
  toOrderStatus,
  toOrderType,
} from '@order/common/utils';
import {
  Order,
  OrderTypeEnum,
  OrderCreatedByEnum,
} from '@/generated/prisma/client';

/**
 * Converts a CreateOrderDto to CreateOrderDbDto by:
 * 1. Copying all properties from the input DTO
 * 2. Setting the user ID
 * 3. Converting timestamp to BigInt
 * 4. Calculating filled, price and cost values
 * 5. Extracting base, quote and currency from symbol
 *
 * @param userId - The ID of the user creating the order
 * @param dto - The input CreateOrderDto with order details
 * @returns A fully populated CreateOrderDbDto ready for database insertion
 */
export function toCreateOrderDbDto(
  userId: number,
  dto: CreateOrderDto,
): CreateOrderDbDto {
  const createOrderDbDto = new CreateOrderDbDto();
  Object.assign(createOrderDbDto, dto);

  createOrderDbDto.userId = userId;
  createOrderDbDto.timestamp = BigInt(new Date(dto.timestamp).getTime());
  ({
    filled: createOrderDbDto.filled,
    price: createOrderDbDto.price,
    cost: createOrderDbDto.cost,
  } = calculateOrderAmounts(dto.filled, dto.price));
  ({
    base: createOrderDbDto.base,
    quote: createOrderDbDto.quote,
    currency: createOrderDbDto.currency,
  } = getTickerSymbols(dto.symbol));

  return createOrderDbDto;
}

/**
 * Converts a UpdateOrderDto to UpdateOrderDbDto by:
 * 1. Copying all properties from the input DTO
 * 2. Updating the cost value if the filled or price values have changed
 * 3. Updating the base, quote and currency values if the symbol has changed
 * 4. Updating the timestamp if the datetime value has changed
 *
 * @param dto - The input UpdateOrderDto with order details
 * @param order - The existing order that is being updated
 * @returns A fully populated CreateOrderDbDto ready for database insertion
 */

export function toUpdateOrderDbDto(
  dto: UpdateOrderDto,
  order: Order,
): UpdateOrderDbDto {
  const updateOrderDbDto = new UpdateOrderDbDto();
  Object.assign(updateOrderDbDto, dto);

  if (dto.filled || dto.price) {
    const filled = dto.filled || order.filled;
    const price = dto.price || order.price;
    Object.assign(updateOrderDbDto, calculateOrderAmounts(filled, price));
  }

  // Update the base, quote and currency based on the new symbol
  if (dto.symbol) {
    Object.assign(updateOrderDbDto, getTickerSymbols(dto.symbol));
  }

  // @todo - convert amounts to user's base currency if needed
  // Get the unix timestamp based on the input date
  if (dto.datetime) {
    updateOrderDbDto.timestamp = BigInt(new Date(dto.datetime).getTime());
  }

  return updateOrderDbDto;
}

/**
 * An order of an exchange that cannot be stored. The message is the reason, which the order
 * sync logs: it is in our own words and holds nothing else of the order.
 */
export class UnmappableOrderError extends Error {}

// What the columns of the Order model can hold. A Decimal(20, 8) has 12 digits before the point
// and a Decimal(16, 8), the fee, has 8. The lengths are in characters
const AMOUNT_LIMIT = 1e12;
const FEE_LIMIT = 1e8;
const SYMBOL_LENGTH = 16;
const CURRENCY_LENGTH = 8;

/** Give an amount as it was reported, 0 included, or refuse the order if it has none */
const requireAmount = (amount: any, name: string, limit = AMOUNT_LIMIT) => {
  if (amount === undefined || amount === null) {
    throw new UnmappableOrderError(`it has no ${name}`);
  }
  // Also false for NaN
  if (!(Math.abs(Number(amount)) < limit)) {
    throw new UnmappableOrderError(`its ${name} cannot be stored`);
  }
  return amount;
};

const requireTickerSymbols = (symbol: unknown) => {
  // `getTickerSymbols` throws the symbol in its message, and takes an empty currency
  if (typeof symbol !== 'string' || !/^[^/]+\/[^/]+$/.test(symbol)) {
    throw new UnmappableOrderError(
      'its symbol is not a base and a quote currency',
    );
  }
  const tickerSymbols = getTickerSymbols(symbol);
  if (
    symbol.length > SYMBOL_LENGTH ||
    tickerSymbols.base.length > CURRENCY_LENGTH ||
    tickerSymbols.quote.length > CURRENCY_LENGTH
  ) {
    throw new UnmappableOrderError('its symbol is too long');
  }
  return tickerSymbols;
};

/**
 * Prepare an Order DTO using a ccxt order object
 *
 * - Amounts are stored as reported, and 0 is a reported amount: a cancelled order with no fill
 *   has `filled` 0.
 * - An order with no fee (no `fee`, or a `fee` without a `cost`) gets a `null` fee.
 * - A type with no matching OrderTypeEnum value becomes MARKET (see `toOrderType`).
 * - An order that lacks what the database requires, or whose values it cannot hold, is refused
 *   with an `UnmappableOrderError`. Examples are a status with no match (see `toOrderStatus`),
 *   an unknown symbol, and a cancelled market order with no fill, which has no price.
 *
 * @param userId
 * @param accessKey
 * @param ccxtOrder
 * @returns
 */
export const ccxtToCreateOrderDbDto = (
  userId: number,
  accessKeyId: number,
  ccxtOrder,
): CreateOrderDbDto => {
  const { base, quote, currency } = requireTickerSymbols(ccxtOrder.symbol);
  const status = toOrderStatus(ccxtOrder.status);
  if (!status) {
    throw new UnmappableOrderError(
      `its ccxt status "${ccxtOrder.status}" has no match`,
    );
  }
  const side = toOrderSide(ccxtOrder.side);
  if (!side) {
    throw new UnmappableOrderError('its side is not buy or sell');
  }
  if (!ccxtOrder.timestamp || !ccxtOrder.datetime) {
    throw new UnmappableOrderError('it has no date');
  }

  const type = toOrderType(ccxtOrder.type);
  const filled = requireAmount(ccxtOrder.filled, 'filled amount');
  // ccxt gives a filled market order its average as the price, but not a filled order of a
  // type it passes through: that one has no price, or the offset of a trailing stop. So the
  // average comes first for those, and for the others only if there is no price.
  const average = filled > 0 ? ccxtOrder.average : undefined;
  const price = type
    ? (ccxtOrder.price ?? average)
    : (average ?? ccxtOrder.price);
  const fee = ccxtOrder.fee?.cost ?? null;

  return {
    orderId: ccxtOrder.id,
    timestamp: ccxtOrder.timestamp,
    datetime: ccxtOrder.datetime,
    status,
    symbol: ccxtOrder.symbol,
    base,
    quote,
    currency,
    type: type ?? OrderTypeEnum.MARKET,
    side,
    price: requireAmount(price, 'price'),
    filled,
    cost: requireAmount(ccxtOrder.cost, 'cost'),
    fee: fee === null ? null : requireAmount(fee, 'fee', FEE_LIMIT),
    accessKeyId: accessKeyId,
    userId,
    createdBy: OrderCreatedByEnum.SCRIPT,
    rawData: ccxtOrder,
  };
};

export const OrderDtoMappers = {
  toCreateOrderDbDto,
  toUpdateOrderDbDto,
  ccxtToCreateOrderDbDto,
};
