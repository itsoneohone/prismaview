import { ExchangeNameEnum } from '@/generated/prisma/client';
import {
  bitstamp,
  ExchangeError,
  ExchangeNotAvailable,
  PermissionDenied,
} from 'ccxt';
import { GetExchangeDto } from '@lib/exchange/dto';
import { BaseExchange } from '@lib/exchange/exchange.base';
import {
  KeyCheck,
  KeyCheckResult,
  runKeyCheck,
} from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

/**
 * The amount of every order, withdrawal and transfer that the key check sends. Never change
 * it, and never take it from a caller: that it is zero is what makes those calls safe (see
 * `checkKey`). A text, unlike the number 0, is never taken for an empty value and left out.
 */
const ZERO_AMOUNT = '0';

// A real market: an unknown one could be refused before the permission is looked at
const PAIR = 'btcusd';

/**
 * Sent to `cancel_order/` by the key check. Bitstamp's order ids are large positive numbers
 * (ccxt's sample is 1453282316578816), so 0 is never the id of an order.
 */
const IMPOSSIBLE_ORDER_ID = '0';

// The address of the all-zero public key hash. It is valid, but nobody has a key for it
const NOBODYS_BTC_ADDRESS = '1111111111111111111114oLvT2';

// The transfers need a sub-account. Like an order id, 0 is not the id of a real one
const NO_SUB_ACCOUNT = '0';

export class BitstampExchange extends BaseExchange {
  declare public exchange: bitstamp;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
  public readonly orderSyncMissing = true;
  constructor(exchangeDto: GetExchangeDto) {
    super(exchangeDto);
    this.name = ExchangeNameEnum.BITSTAMP;
    // Bitstamp rate limits: https://www.bitstamp.net/api/#section/Request-limits
    // 400 requests per second, capped at 10,000 requests every 10 mins
    this.rateLimit = 1500;
    this.fetchLimit = 1000;
    this.fetchDirection = FetchDirection.ASC;
    this.exchange = new bitstamp({
      apiKey: this.apiKey,
      secret: this.apiSecret,
      // Rate limit config
      enableRateLimit: true, // Enabled by default
      rateLimit: this.rateLimit,
    });

    // Enable debug mode to see the HTTP requests and responses in details
    // this.exchange.verbose = true;
  }

  /**
   * Check that the key can read trades and do nothing else (see `runKeyCheck`).
   *
   * Bitstamp has no call that lists what a key may do, and guides by others say that it sets
   * permissions per call. So each call that the key must not be able to make is tried. The
   * names are plain descriptions: the labels on Bitstamp's own page may differ.
   *
   * The nine calls with `ZERO_AMOUNT` are the only ones in the app that ask for an order, a
   * withdrawal or a transfer. They are safe because the amount is 0: an order, a withdrawal
   * or a transfer of nothing moves nothing, whatever Bitstamp checks first.
   * - They are ccxt's raw calls, which send the request as it is written here. `createOrder`
   *   refuses an amount of 0 itself, so the request would never reach Bitstamp, and its
   *   answer about the permission would never come back. `withdraw` and `transfer` do send a
   *   0 in ccxt 4.5.96, but load the markets first, and a later version may check it too.
   * - The limit orders carry no price. Safety must never rest on a price that is unlikely to
   *   be filled, and an order without one cannot be placed either.
   *
   * The cancel call is safe because it sends one fixed id that no order has (see
   * `IMPOSSIBLE_ORDER_ID`), so there is nothing to cancel. `cancel_all_orders/`, which needs
   * no id, must never be used.
   *
   * Only the BTC withdrawal is tried, though ccxt lists 101 withdrawal calls, one per coin.
   * This assumes that one permission ("Create crypto withdrawals" in guides by others) covers
   * all coins. That is still to be confirmed by hand, with real keys (see ROADMAP.md). So is
   * that Bitstamp looks at the permission before the request: if not, every key is refused.
   */
  protected async checkKey(): Promise<KeyCheckResult> {
    const mustFail: KeyCheck['mustFail'] = [
      {
        call: () => this.exchange.privatePostAccountBalances(),
        permissions: ['Account balance'],
      },
      {
        call: () =>
          this.exchange.privatePostCancelOrder({ id: IMPOSSIBLE_ORDER_ID }),
        permissions: ['Cancel orders'],
      },
      {
        call: () => this.exchange.privatePostOpenOrdersAll(),
        permissions: ['Open orders'],
      },
      {
        call: () => this.exchange.privatePostWithdrawalRequests(),
        permissions: ['Withdrawal requests'],
      },
      {
        call: () =>
          this.exchange.privatePostBuyPair({ pair: PAIR, amount: ZERO_AMOUNT }),
        permissions: ['Buy limit order'],
      },
      {
        call: () =>
          this.exchange.privatePostBuyMarketPair({
            pair: PAIR,
            amount: ZERO_AMOUNT,
          }),
        permissions: ['Buy market order'],
      },
      {
        call: () =>
          this.exchange.privatePostBuyInstantPair({
            pair: PAIR,
            amount: ZERO_AMOUNT,
          }),
        permissions: ['Buy instant order'],
      },
      {
        call: () =>
          this.exchange.privatePostSellPair({
            pair: PAIR,
            amount: ZERO_AMOUNT,
          }),
        permissions: ['Sell limit order'],
      },
      {
        call: () =>
          this.exchange.privatePostSellMarketPair({
            pair: PAIR,
            amount: ZERO_AMOUNT,
          }),
        permissions: ['Sell market order'],
      },
      {
        call: () =>
          this.exchange.privatePostSellInstantPair({
            pair: PAIR,
            amount: ZERO_AMOUNT,
          }),
        permissions: ['Sell instant order'],
      },
      {
        call: () =>
          this.exchange.privatePostBtcWithdrawal({
            amount: ZERO_AMOUNT,
            address: NOBODYS_BTC_ADDRESS,
          }),
        permissions: ['Create crypto withdrawals'],
      },
      {
        call: () =>
          this.exchange.privatePostTransferToMain({
            amount: ZERO_AMOUNT,
            currency: 'BTC',
            subAccount: NO_SUB_ACCOUNT,
          }),
        permissions: ['Transfer to main account'],
      },
      {
        call: () =>
          this.exchange.privatePostTransferFromMain({
            amount: ZERO_AMOUNT,
            currency: 'BTC',
            subAccount: NO_SUB_ACCOUNT,
          }),
        permissions: ['Transfer from main account'],
      },
    ];

    return runKeyCheck({
      liveness: {
        call: () =>
          this.onlyNoPermissionIsDenied(async () => {
            const transactions: unknown =
              await this.exchange.privatePostUserTransactions({ limit: 1 });
            // An empty list is fine: the user may have no trades yet
            if (
              !Array.isArray(transactions) ||
              !transactions.every(
                (transaction) =>
                  this.exchange.isDictionary(transaction) &&
                  'id' in transaction &&
                  'type' in transaction,
              )
            ) {
              throw new ExchangeNotAvailable('The answer is no transactions');
            }
          }),
        permission: 'User transactions',
      },
      mustFail: mustFail.map(({ call, permissions }) => ({
        call: () => this.onlyNoPermissionIsDenied(call),
        permissions,
      })),
    });
  }

  /**
   * Make a call, and let PermissionDenied through only for "No permission found" (API0003).
   *
   * ccxt gives that class to other answers too: an IP address that is not allowed, a frozen
   * account, missing tax data. They say nothing about the permission. A frozen account that
   * can still be read, say, would otherwise pass with a key that may trade once it is thawed.
   */
  private async onlyNoPermissionIsDenied(
    call: () => Promise<unknown>,
  ): Promise<unknown> {
    try {
      return await call();
    } catch (error) {
      if (
        error instanceof PermissionDenied &&
        !error.message.includes('No permission found')
      ) {
        throw new ExchangeError('Bitstamp refused the call for another reason');
      }
      throw error;
    }
  }
}
