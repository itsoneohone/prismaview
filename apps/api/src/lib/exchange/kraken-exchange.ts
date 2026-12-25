import { ExchangeNameEnum } from '@/generated/prisma/client';
import {
  ExchangeError,
  ExchangeNotAvailable,
  kraken,
  Market,
  Order,
} from 'ccxt';
import { defer, Observable } from 'rxjs';
import {
  KRAKEN_CALLS,
  KRAKEN_IMPOSSIBLE_ORDER_ID,
} from 'src/lib/exchange/allowed-calls';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { BaseExchange, UnreadableOrder } from 'src/lib/exchange/exchange.base';
import { guardClient } from 'src/lib/exchange/shared/guarded-client';
import {
  describeError,
  KeyCheckResult,
  runKeyCheck,
  withExchangeAnswer,
  withStrictAnswers,
} from 'src/lib/exchange/shared/key-check';
import { KrakenPacer } from 'src/lib/exchange/shared/kraken-pacer';
import { resolveUnlistedPair } from 'src/lib/exchange/shared/kraken-unlisted-pair';
import { FetchDirection } from '@/shared/constants/price';

/** The period of a sync, as `ClosedOrders` takes it */
interface ClosedOrdersWindow {
  start: number;
  end: number;
  closetime: 'close';
}

/**
 * Give the parameters that make Kraken return every order closed from one time to another, both
 * included.
 *
 * - `closetime: 'close'` compares only the close time: start < closetm <= end. The default,
 *   `both`, also wants the order opened after `start`, so it leaves out an order that was opened
 *   before the period and closed in it.
 * - Whole seconds are sent, as Kraken's docs do not say how it compares fractions. Both are
 *   rounded outwards, so the period can be up to a second longer at each end, never shorter.
 * - `start` is one second less, as Kraken leaves out the start itself. It is never below 0.
 * - `start` is never after `end`. It would be if a stored order, where a RECENT sync starts, was
 *   given a date in the future.
 */
const closedOrdersWindow = (from: Date, to: Date): ClosedOrdersWindow => {
  const end = Math.max(0, Math.ceil(to.getTime() / 1000));
  const start = Math.max(0, Math.floor(from.getTime() / 1000) - 1);
  return { start: Math.min(start, end), end, closetime: 'close' };
};

/**
 * When the orders of a page were closed, for the log: ", closed <first> to <last>", or nothing
 * for a page without a close time. ccxt puts Kraken's `closetm` in `lastUpdateTimestamp`.
 */
const closedBetween = (orders: (Order | UnreadableOrder)[]): string => {
  const times = orders
    .map((order) =>
      'lastUpdateTimestamp' in order ? order.lastUpdateTimestamp : undefined,
    )
    .filter((time): time is number => typeof time === 'number');
  if (times.length === 0) {
    return '';
  }
  const when = (time: number) => new Date(time).toISOString();
  return `, closed ${when(Math.min(...times))} to ${when(Math.max(...times))}`;
};

class GuardedKraken extends guardClient(kraken, KRAKEN_CALLS) {
  /**
   * Leave Kraken's list of errors to `throwIfRefused`. From 4.5.98, ccxt reads that list itself
   * and throws with Kraken's whole answer in the message, and without Kraken's outage codes
   * (such as "EService:Timeout", which it would report as a refused key). Only the check on the
   * HTTP status stays, as in ccxt's own Kraken client.
   */
  handleErrors(...args: Parameters<kraken['handleErrors']>) {
    const [code, reason] = args;
    if (code === 520) {
      throw new ExchangeNotAvailable(`${this.id} ${code} ${reason}`);
    }
    return undefined;
  }

  /**
   * Find the market of an order. For a pair that is not in Kraken's list, ccxt gives a market
   * with the pair's name as the symbol and no currencies, so those are worked out here if the
   * name leaves no doubt (see `resolveUnlistedPair`).
   */
  resolveMarketByAltnameOrId(
    ...args: Parameters<kraken['resolveMarketByAltnameOrId']>
  ): Market {
    const market = super.resolveMarketByAltnameOrId(...args);
    const [pair] = args;
    if (pair === undefined || market?.base !== undefined) {
      return market;
    }
    return resolveUnlistedPair(this, pair) ?? market;
  }
}

export class KrakenExchange extends BaseExchange {
  declare public readonly exchange: kraken;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
  public readonly tradesPermission = 'Query closed orders & trades';
  constructor(exchangeDto: GetExchangeDto) {
    super(exchangeDto);
    this.name = ExchangeNameEnum.KRAKEN;
    // Respect the exchange's rate limits (https://support.kraken.com/articles/206548367-what-are-the-api-rate-limits-#2)
    this.rateLimit = 1000;
    this.fetchLimit = 720;
    this.fetchDirection = FetchDirection.DESC;
    this.exchange = new GuardedKraken({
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
   * Permission names are Kraken's. What each endpoint needs is in its docs, under "API Key
   * Permissions Required". These are ccxt's raw calls: the unified ones load the markets first.
   *
   * None of these calls can change anything on the account. The cancel call is safe because:
   * - it sends one fixed id that is not an order (see `KRAKEN_IMPOSSIBLE_ORDER_ID`), so a key
   *   that may cancel gets "unknown order" and nothing is cancelled;
   * - the id is not a number. Kraken reads a number as a user reference and cancels every
   *   order that carries it, so never send one here;
   * - `CancelAll` and `CancelAllOrdersAfter`, which need no id, must never be used.
   */
  protected async checkKey(): Promise<KeyCheckResult> {
    return runKeyCheck({
      liveness: {
        call: async () => {
          // No window: Kraken answers "EGeneral:Invalid arguments" to one in 2010, before it
          // existed (seen with a real key, December 2026). Without one it sends the latest 50
          // closed orders at most, for the same cost
          this.closedOrdersResultOf(
            await this.exchange.privatePostClosedOrders(),
          );
        },
        permission: this.tradesPermission,
      },
      mustFail: [
        {
          call: async () =>
            this.throwIfRefused(await this.exchange.privatePostBalance()),
          permissions: ['Query Funds'],
        },
        {
          // Either permission is enough for this call, so both have to be off
          call: async () =>
            this.throwIfRefused(
              await this.exchange.privatePostCancelOrder({
                txid: KRAKEN_IMPOSSIBLE_ORDER_ID,
              }),
            ),
          permissions: ['Create & modify orders', 'Cancel & close orders'],
        },
        {
          call: async () =>
            this.throwIfRefused(await this.exchange.privatePostLedgers()),
          permissions: ['Query ledger entries'],
        },
        {
          // "Query ledger entries" lets this call through as well. If that one is on, this
          // call cannot tell whether Withdraw is, so the answer asks for both to be off.
          // `WithdrawInfo` and `WithdrawMethods` are no use: they also need Query Funds.
          call: async () =>
            this.throwIfRefused(
              await this.exchange.privatePostWithdrawStatus(),
            ),
          permissions: ['Withdraw'],
        },
      ],
    });
  }

  /**
   * Throw the ccxt error that a Kraken response stands for, if it holds one.
   *
   * Kraken answers HTTP 200 with `{"error": ["EGeneral:Permission denied"]}`. ccxt 4.5.96
   * returned that as if the call had succeeded (its check for the opening brace never
   * matched); 4.5.98 throws, but with Kraken's whole answer in the message. `GuardedKraken`
   * keeps ccxt out of it (see its `handleErrors`), and ccxt's own table of errors is applied
   * here.
   *
   * Every answer of Kraken's API has a list of errors, empty on success. Without one, the
   * answer is not Kraken's (a proxy's, say) and says nothing about the key.
   */
  private throwIfRefused(response: { error?: unknown }) {
    const errors = response?.error;
    if (
      !Array.isArray(errors) ||
      !errors.every((error) => typeof error === 'string')
    ) {
      throw new ExchangeNotAvailable('The answer is not from the Kraken API');
    }
    // Kraken's text stays out of the message. It goes with the error for the log instead
    // (see `withExchangeAnswer`)
    const message = 'Kraken answered with an error';
    for (const error of errors) {
      const { exact, broad } = this.exchange.exceptions;
      try {
        this.exchange.throwExactlyMatchedException(exact, error, message);
        this.exchange.throwBroadlyMatchedException(broad, error, message);
      } catch (thrown) {
        throw withExchangeAnswer(thrown as Error, error);
      }
    }
    // "EService" is Kraken's category for its own outages. ccxt's table lacks some of them,
    // such as "EService:Timeout"
    const outage = errors.find((error) => error.startsWith('EService:'));
    if (outage !== undefined) {
      throw withExchangeAnswer(new ExchangeNotAvailable(message), outage);
    }
    if (errors.length > 0) {
      throw withExchangeAnswer(new ExchangeError(message), errors.join(', '));
    }
  }

  /**
   * Give the result of a Kraken answer, or throw if it is an error (see `throwIfRefused`) or
   * holds no result.
   */
  private resultOf(response: { error?: unknown; result?: any }) {
    this.throwIfRefused(response);
    if (!this.exchange.isDictionary(response.result)) {
      throw new ExchangeNotAvailable('The answer holds no result');
    }
    return response.result;
  }

  /** Give the result of a `ClosedOrders` answer. Its `closed` is empty if there are no orders */
  private closedOrdersResultOf(response: { error?: unknown; result?: any }) {
    const result = this.resultOf(response);
    if (!this.exchange.isDictionary(result.closed)) {
      throw new ExchangeNotAvailable('The answer holds no closed orders');
    }
    return result;
  }

  /**
   * Load the markets, which ccxt's parser needs to name an order's symbol. Unlike
   * `BaseExchange.loadMarkets`, this throws if it fails.
   *
   * ccxt keeps the answers to itself, and makes an empty list of an answer with an error or
   * without a result. So each answer is checked on its way to ccxt.
   */
  private async loadMarketsOrThrow() {
    const { exchange } = this;
    const { fetch } = exchange;
    exchange.fetch = async (...args: Parameters<kraken['fetch']>) => {
      const response = await fetch.apply(exchange, args);
      this.resultOf(response);
      return response;
    };
    try {
      await exchange.loadMarkets();
    } finally {
      exchange.fetch = fetch;
    }
  }

  /**
   * Parse the orders of one page, oldest first, as ccxt's `parseOrders` gives them. That one
   * fails on the whole page if it cannot read one order, such as one with the price "#5.0". Here
   * such an order is given after the others as an `UnreadableOrder`, with the reason, and
   * `OrderService` reports it as not saved, like one that cannot be stored.
   *
   * Only a SyntaxError means that. ccxt's parser does its sums with `BigInt`, which throws one
   * for a text that is not a number, such as a price or an amount; nothing else that runs here
   * is known to throw one. Any other error, such as a TypeError, can be a fault in the code, for
   * which every order would be left out as if there were none. So it fails the sync.
   */
  private parsePage(rawOrders: { id: string }[]): (Order | UnreadableOrder)[] {
    const orders: Order[] = [];
    const unreadable: UnreadableOrder[] = [];
    for (const rawOrder of rawOrders) {
      try {
        orders.push(this.exchange.parseOrder(rawOrder));
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        // Not the text of the error, which can quote the order. OrderService logs it
        unreadable.push({
          id: rawOrder.id,
          unreadable: `ccxt cannot parse it (${describeError(error).description})`,
        });
      }
    }
    return [...this.exchange.sortBy(orders, 'timestamp'), ...unreadable];
  }

  /**
   * Read one page of closed orders: one request, with no waiting (see `KrakenPacer`).
   *
   * @param window The same for every page of a sync
   * @param cursor The `nextCursor` of the page before; none for the first page
   * @returns The orders as ccxt's `fetchClosedOrders` gives them, those that it cannot parse
   * as `UnreadableOrder` (see `parsePage`), and no `nextCursor` if this is the last page
   */
  private async readClosedOrdersPage(
    window: ClosedOrdersWindow,
    cursor?: string,
  ): Promise<{ orders: (Order | UnreadableOrder)[]; nextCursor?: string }> {
    // https://docs.kraken.com/api/docs/rest-api/get-closed-orders
    const response = await this.exchange.privatePostClosedOrders({
      trades: true,
      ...window,
      with_cursor: true,
      ...(cursor && { cursor }),
    });
    const { closed, cursor: cursors } = this.closedOrdersResultOf(response);

    const nextCursor = cursors?.next ?? '';
    if (typeof nextCursor !== 'string') {
      // Not the last page, so ending here would leave orders out
      throw new ExchangeNotAvailable('The answer holds an unusable cursor');
    }
    const rawOrders = Object.entries<object>(closed).map(([id, order]) => ({
      id,
      ...order,
    }));
    return {
      orders: this.parsePage(rawOrders),
      nextCursor: nextCursor || undefined,
    };
  }

  /** Read every page of closed orders. If one fails, all fail: a part is never returned */
  private async readClosedOrders(
    startDateObj: Date,
    endDateObj: Date,
    pacer: KrakenPacer,
    onPage?: () => void,
  ) {
    const window = closedOrdersWindow(startDateObj, endDateObj);
    const orders: (Order | UnreadableOrder)[] = [];
    const usedCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = await pacer.call('ClosedOrders', () =>
        this.readClosedOrdersPage(window, cursor),
      );
      pages += 1;
      onPage?.();
      this.logger.log(
        `Fetched page ${pages}: ${page.orders.length} orders${closedBetween(page.orders)}`,
      );
      orders.push(...page.orders);

      cursor = page.nextCursor;
      if (usedCursors.has(cursor)) {
        throw new ExchangeNotAvailable('The answer repeats a cursor');
      }
      usedCursors.add(cursor);
    } while (cursor);

    return orders;
  }

  /**
   * Run a sync without ccxt's own throttle, which waits between calls: `KrakenPacer` paces them.
   * It is put back as it was at the end, for the key check and the price calls.
   */
  private async withoutThrottle<T>(sync: () => Promise<T>): Promise<T> {
    const { exchange } = this;
    const { enableRateLimit } = exchange;
    exchange.enableRateLimit = false;
    try {
      return await sync();
    } finally {
      exchange.enableRateLimit = enableRateLimit;
    }
  }

  /**
   * Fetch the orders of a user that were closed in a window of time (see `closedOrdersWindow`),
   * all of them or none: a failure of a request fails the sync, with ccxt's own error. An order
   * that ccxt cannot parse is given as an `UnreadableOrder` (see `parsePage`). Only a
   * page that Kraken refuses for its rate limit is asked for again, a limited number of times
   * (see `KrakenPacer`). The pages are read with no wait between them until then; after such a
   * refusal, the rest of the sync takes about 6 seconds per page of 50 orders.
   *
   * The requests are made when the Observable is subscribed to. The markets and every page are
   * read with the strict handling of the key check (see `withStrictAnswers`).
   *
   * @param onPage Called once for each page that Kraken has answered
   */
  syncOrders(
    startDateObj: Date,
    endDateObj: Date,
    onPage?: () => void,
  ): Observable<any> {
    return defer(async () => {
      const sync = `Sync orders from "${this.name}" using key #${this.accessKeyId}`;
      this.logger.log(
        `[START] ${sync}: startDate ${startDateObj.toISOString()}, endDate ${endDateObj.toISOString()}`,
      );
      try {
        const pacer = new KrakenPacer();
        const orders = await this.withoutThrottle(() =>
          withStrictAnswers(this.exchange, async () => {
            // Public calls, which do not count for the key
            await this.loadMarketsOrThrow();
            return this.readClosedOrders(
              startDateObj,
              endDateObj,
              pacer,
              onPage,
            );
          }),
        );
        this.logger.log(`[END] ${sync}`);
        return orders;
      } catch (error) {
        // Never the error itself: it may carry what was sent or answered
        this.logger.error(
          `[FAILED] ${sync}: ${describeError(error).description}`,
        );
        throw error;
      }
    });
  }
}
