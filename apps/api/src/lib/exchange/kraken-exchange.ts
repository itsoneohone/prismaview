import { ExchangeNameEnum, SyncPartEnum } from '@/generated/prisma/client';
import {
  ExchangeError,
  ExchangeNotAvailable,
  kraken,
  Market,
  Order,
} from 'ccxt';
import { KRAKEN_CALLS } from 'src/lib/exchange/allowed-calls';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import {
  BaseExchange,
  Period,
  SyncRow,
  SyncSession,
  TradeValue,
  UnreadableOrder,
} from 'src/lib/exchange/exchange.base';
import { guardClient } from 'src/lib/exchange/shared/guarded-client';
import {
  checkLiveness,
  describeError,
  KeyCheckResult,
  logCheck,
  logKeyCheckLine,
  tryCall,
  withExchangeAnswer,
  withStrictAnswers,
} from 'src/lib/exchange/shared/key-check';
import { toLedgerValue } from 'src/lib/exchange/shared/kraken-ledger';
import { KrakenPacer } from 'src/lib/exchange/shared/kraken-pacer';
import {
  checkIdLength,
  orUnreadable,
} from 'src/lib/exchange/shared/kraken-row';
import {
  isMarginOrder,
  toTradeValue,
} from 'src/lib/exchange/shared/kraken-trade';
import { resolveUnlistedPair } from 'src/lib/exchange/shared/kraken-unlisted-pair';
import { FetchDirection } from '@/shared/constants/price';

/**
 * The permissions of a Kraken key: the name in the list of `GetApiKeyInfo`, and Kraken's own
 * words for it. The key must have this one.
 */
const TRADES_PERMISSION = {
  name: 'query-closed-trades',
  words: 'Query closed orders & trades',
} as const;

/** Without this one, a sync leaves the ledger out */
const LEDGER_PERMISSION = {
  name: 'query-ledger',
  words: 'Query ledger entries',
} as const;

/** These only read, so the key may have them. Any name but these and the first one refuses it */
const MAY_BE_ON: ReadonlySet<string> = new Set([
  LEDGER_PERMISSION.name,
  'query-open-trades', // Query open orders & trades
  'export-data', // Export data
  'create-ws-token', // WebSocket interface
]);

/**
 * The known permissions that refuse the key, with Kraken's words for the answer and the log. This
 * list only gives the words: a name that is missing here refuses the key all the same.
 */
const MUST_BE_OFF: ReadonlyMap<string, string> = new Map([
  ['query-funds', 'Query Funds'],
  ['add-funds', 'Deposit'],
  ['withdraw-funds', 'Withdraw'],
  ['earn-funds', 'Earn'],
  ['modify-trades', 'Create & modify orders'],
  ['close-trades', 'Cancel & close orders'],
  ['add-withdraw-address', 'Add withdrawal addresses'],
  ['update-withdraw-address', 'Update withdrawal addresses'],
]);

/**
 * An unknown name is shown to the user and in the log only if it looks like the name of a
 * permission. `OTHER_PERMISSIONS` stands for any that do not, as an odd answer could hold
 * anything, such as the key itself.
 */
const PLAIN_NAME = /^[a-z0-9_-]{1,40}$/;
const OTHER_PERMISSIONS = 'permissions that this app does not know';

// The two calls, the permission that must be on, those that must be off, and any other name
const CHECKS = 2 + 1 + MUST_BE_OFF.size + 1;

/** Say whether a key with exactly these permissions is accepted, and log each check of them */
const judgePermissions = (permissions: ReadonlySet<string>): KeyCheckResult => {
  const known = [...MUST_BE_OFF].filter(([name]) => permissions.has(name));
  const unknown = [...permissions].filter(
    (name) =>
      name !== TRADES_PERMISSION.name &&
      !MAY_BE_ON.has(name) &&
      !MUST_BE_OFF.has(name),
  );
  const shown = unknown.filter((name) => PLAIN_NAME.test(name));
  if (shown.length < unknown.length) {
    shown.push(OTHER_PERMISSIONS);
  }
  const canReadTrades = permissions.has(TRADES_PERMISSION.name);

  const answer = (isListed: boolean) =>
    isListed ? 'Kraken lists it' : 'Kraken does not list it';
  logKeyCheckLine(
    `Check 3 of ${CHECKS}: "${TRADES_PERMISSION.words}" must be on`,
    answer(canReadTrades),
    canReadTrades,
  );
  [...MUST_BE_OFF].forEach(([name, words], index) => {
    const isListed = permissions.has(name);
    logKeyCheckLine(
      `Check ${index + 4} of ${CHECKS}: "${words}" must be off`,
      answer(isListed),
      !isListed,
    );
  });
  logKeyCheckLine(
    `Check ${CHECKS} of ${CHECKS}: any permission that this app does not know must be off`,
    shown.length > 0
      ? `Kraken lists ${shown.map((name) => `"${name}"`).join(', ')}`
      : 'Kraken lists none',
    shown.length === 0,
  );

  const mustBeTurnedOff = [...known.map(([, words]) => words), ...shown];
  if (mustBeTurnedOff.length > 0) {
    return { status: 'tooBroad', permissions: mustBeTurnedOff };
  }
  if (!canReadTrades) {
    return { status: 'cannotReadTrades', permission: TRADES_PERMISSION.words };
  }
  return permissions.has(LEDGER_PERMISSION.name)
    ? { status: 'accepted' }
    : { status: 'accepted', missingLedgerPermission: LEDGER_PERMISSION.words };
};

/**
 * No account has a row before this: Kraken opened in September 2013. It refuses a period in 2010
 * as invalid (see `checkKey`), so a period that ends before this is not asked for at all.
 */
const NOTHING_BEFORE = Date.UTC(2013, 0, 1);

/** The period to ask for, as Kraken's history calls take it: in seconds */
interface HistoryWindow {
  start: number;
  end: number;
}

/**
 * Give the parameters that make Kraken return every row of a period, by start < time <= end.
 *
 * Whole seconds are sent, as Kraken's docs do not say how it compares fractions. Both are rounded
 * outwards, so the window is longer than the period, never shorter: the rows outside the period are
 * dropped later.
 * - `start` is one second less, as Kraken leaves out the start itself. It is never below 0,
 *   which Kraken accepts (seen with a real key, 2026-12-25).
 * - `end` is the next whole second, also for a period that ends on one. Its last millisecond
 *   includes the rows that Kraken dates some microseconds later.
 */
const historyWindow = ({ start, end }: Period): HistoryWindow => ({
  start: Math.max(0, Math.floor(start / 1000) - 1),
  end: Math.floor(end / 1000) + 1,
});

// How many trades Kraken gives by id in one call
const TRADES_PER_CALL = 20;

/**
 * Give the time of a row in whole milliseconds, from Kraken's seconds with a fraction, or
 * `undefined` if it has none. The time is rounded down, but first to a microsecond, Kraken's own
 * precision: 1708443071.703 * 1000 is a little less than it should be.
 */
const toRowTime = (seconds: unknown): number | undefined => {
  const time = Math.floor(Math.round(Number(seconds) * 1e6) / 1000);
  return time > 0 ? time : undefined;
};

/** What the log calls the rows of a part */
const ROW_NAMES: Record<SyncPartEnum, string> = {
  ORDERS: 'orders',
  TRADES: 'trades',
  LEDGER: 'ledger rows',
};

/** The first and the last time of the rows of a page, for the log; nothing for an empty page */
const timesOf = (rows: SyncRow[]): string => {
  if (rows.length === 0) {
    return '';
  }
  const times = rows.map(({ time }) => time);
  const when = (time: number) => new Date(time).toISOString();
  return `, dated ${when(Math.min(...times))} to ${when(Math.max(...times))}`;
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
  public readonly tradesPermission = TRADES_PERMISSION.words;
  public readonly ledgerPermission = LEDGER_PERMISSION.words;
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
   * Check that the key can read trades, and that every permission it has is one of
   * `TRADES_PERMISSION` and `MAY_BE_ON`. Two calls, neither of which can change anything:
   * - `ClosedOrders` proves that the key works and can read trades. If it fails, there is no
   *   second call;
   * - `GetApiKeyInfo`, which needs no permission, lists the names of the permissions that are on.
   *
   * These are ccxt's raw calls: the unified ones load the markets first.
   */
  protected async checkKey(): Promise<KeyCheckResult> {
    const failure = await checkLiveness(
      {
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
      CHECKS,
    );
    if (failure) {
      return failure;
    }

    let permissions = new Set<string>();
    const outcome = await tryCall(async () => {
      permissions = this.permissionsOf(
        await this.exchange.privatePostGetApiKeyInfo(),
      );
    });
    // Also the only trace of a denied call, which `tryCall` does not log
    logCheck(
      `Check 2 of ${CHECKS}: Kraken must list the permissions of the key`,
      outcome,
      outcome === 'success',
    );
    switch (outcome) {
      case 'success':
        return judgePermissions(permissions);
      case 'unreachable':
        return { status: 'unreachable' };
      case 'badRequest':
        return { status: 'appError' };
      // 'denied' too. It does not say that the key cannot read trades: it has just read them
      default:
        return { status: 'wrongKey' };
    }
  }

  /**
   * Give the names of the permissions that are on, from an answer to `GetApiKeyInfo`. An empty
   * list is a real answer: a key with no permission.
   *
   * Nothing else in the answer may be read: it also holds the key, its name, the account's IBAN
   * and the IP allow-list.
   */
  private permissionsOf(response: {
    error?: unknown;
    result?: any;
  }): Set<string> {
    const permissions: unknown = this.resultOf(response).permissions;
    if (
      !Array.isArray(permissions) ||
      !permissions.every((name) => typeof name === 'string')
    ) {
      throw new ExchangeNotAvailable('The answer holds no list of permissions');
    }
    return new Set(permissions);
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

  /** Give the cursor to the page after this one, or `undefined` if this is the last */
  private nextCursorOf(result: { cursor?: any }): string | undefined {
    const nextCursor = result.cursor?.next ?? '';
    if (typeof nextCursor !== 'string') {
      // Not the last page, so ending here would leave rows out
      throw new ExchangeNotAvailable('The answer holds an unusable cursor');
    }
    return nextCursor || undefined;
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
   * An order goes by the time it was closed. `closetime: 'close'` makes Kraken compare only that
   * one. The default, `both`, also wants the order opened after `start`, so it leaves out an order
   * that was opened before the period and closed in it.
   *
   * @param period For the time of an order for which Kraken gives none
   * @returns The orders as ccxt's `fetchClosedOrders` gives them, those that it cannot parse
   * as `UnreadableOrder` (see `parsePage`), and no `nextCursor` if this is the last page
   */
  private async readClosedOrdersPage(
    window: HistoryWindow,
    period: Period,
    cursor?: string,
  ): Promise<{ rows: SyncRow[]; nextCursor?: string }> {
    // https://docs.kraken.com/api/docs/rest-api/get-closed-orders
    const response = await this.exchange.privatePostClosedOrders({
      trades: true,
      ...window,
      closetime: 'close',
      with_cursor: true,
      ...(cursor && { cursor }),
    });
    const result = this.closedOrdersResultOf(response);
    const { closed } = result;
    const rawOrders = Object.entries<object>(closed).map(([id, order]) => ({
      id,
      ...order,
    }));
    return {
      rows: this.parsePage(rawOrders).map((value) => ({
        id: value.id,
        // Kraken answered with it, so an order without a time is kept, at the end of the period.
        // There it never makes a sync claim that it has got further back than it has
        time: toRowTime(closed[value.id].closetm) ?? period.end,
        value,
      })),
      nextCursor: this.nextCursorOf(result),
    };
  }

  /** Map one of Kraken's trades to a row. `timeIfNone` is for one that has no time */
  private toTradeRow(
    id: string,
    trade: any,
    timeIfNone: number,
  ): SyncRow<TradeValue> {
    const time = toRowTime(trade?.time);
    return {
      id,
      time: time ?? timeIfNone,
      value: orUnreadable(() => {
        checkIdLength(id, 'id');
        return toTradeValue(this.exchange, trade, time);
      }),
    };
  }

  /**
   * Read one page of trades, as `readClosedOrdersPage` does for orders. ccxt's `fetchMyTrades` sends
   * no cursor, and Kraken's offset is deprecated.
   */
  private async readTradesPage(
    window: HistoryWindow,
    period: Period,
    cursor?: string,
  ): Promise<{ rows: SyncRow[]; nextCursor?: string }> {
    // https://docs.kraken.com/api/docs/rest-api/get-trade-history
    const result = this.resultOf(
      await this.exchange.privatePostTradesHistory({
        ...window,
        with_cursor: true,
        ...(cursor && { cursor }),
      }),
    );
    if (!this.exchange.isDictionary(result.trades)) {
      throw new ExchangeNotAvailable('The answer holds no trades');
    }
    return {
      rows: Object.entries(result.trades).map(([id, trade]) =>
        this.toTradeRow(id, trade, period.end),
      ),
      nextCursor: this.nextCursorOf(result),
    };
  }

  /**
   * Read one page of the ledger, as `readClosedOrdersPage` does for orders. ccxt's `fetchLedger` sends
   * no cursor. No type is asked for: Kraken's filters are loose, and every row is wanted.
   */
  private async readLedgerPage(
    window: HistoryWindow,
    period: Period,
    cursor?: string,
  ): Promise<{ rows: SyncRow[]; nextCursor?: string }> {
    // https://docs.kraken.com/api/docs/rest-api/get-ledgers
    const result = this.resultOf(
      await this.exchange.privatePostLedgers({
        ...window,
        with_cursor: true,
        ...(cursor && { cursor }),
      }),
    );
    if (!this.exchange.isDictionary(result.ledger)) {
      // It has happened, and is no empty page: the ledger was there a moment later
      throw new ExchangeNotAvailable('The answer holds no ledger');
    }
    return {
      rows: Object.entries<any>(result.ledger).map(([id, row]) => {
        const time = toRowTime(row?.time);
        return {
          id,
          time: time ?? period.end,
          value: orUnreadable(() => {
            checkIdLength(id, 'id');
            return toLedgerValue(this.exchange, row, time);
          }),
        };
      }),
      nextCursor: this.nextCursorOf(result),
    };
  }

  /** See `SyncSession.readTradesById` */
  private async *readTradesById(
    ids: string[],
    pacer: KrakenPacer,
  ): AsyncGenerator<SyncRow<TradeValue>[]> {
    for (let i = 0; i < ids.length; i += TRADES_PER_CALL) {
      const asked = ids.slice(i, i + TRADES_PER_CALL);
      let trades: Record<string, unknown>;
      try {
        // https://docs.kraken.com/api/docs/rest-api/get-trades-info
        trades = await pacer.call('QueryTrades', async () =>
          this.resultOf(
            await this.exchange.privatePostQueryTrades({
              txid: asked.join(','),
            }),
          ),
        );
      } catch (error) {
        this.logSyncFailure(error);
        throw error;
      }
      const isGiven = (id: string) => Object.hasOwn(trades, id);
      this.logger.log(
        `Fetched ${asked.filter(isGiven).length} of ${asked.length} trades by id`,
      );
      // The time of these rows is not used: they are no part of a period
      yield asked.map((id) =>
        isGiven(id)
          ? this.toTradeRow(id, trades[id], 0)
          : {
              id,
              time: 0,
              value: { unreadable: 'the exchange did not return it' },
            },
      );
    }
  }

  /** See `SyncSession.tradeIdsOf`. The order lists them because it was asked for with `trades` */
  private tradeIdsOf(order: any): string[] {
    const trades: unknown = order?.info?.trades;
    return Array.isArray(trades) && !isMarginOrder(order.info)
      ? trades.filter((id) => typeof id === 'string' && id !== '')
      : [];
  }

  /** Read one page of a part, paced. Only the call and its mapping differ from part to part */
  private readPage(
    part: SyncPartEnum,
    pacer: KrakenPacer,
    ...page: Parameters<KrakenExchange['readClosedOrdersPage']>
  ): Promise<{ rows: SyncRow[]; nextCursor?: string }> {
    switch (part) {
      case SyncPartEnum.ORDERS:
        return pacer.call('ClosedOrders', () =>
          this.readClosedOrdersPage(...page),
        );
      case SyncPartEnum.TRADES:
        return pacer.call('TradesHistory', () => this.readTradesPage(...page));
      case SyncPartEnum.LEDGER:
        return pacer.call('Ledgers', () => this.readLedgerPage(...page));
    }
  }

  /**
   * Read the rows of a part in a period, page by page, by Kraken's cursor (see
   * `SyncSession.readPages`). The window is the same for every page. The rows that are in the
   * window but not in the period are dropped.
   */
  private async *requestPages(
    part: SyncPartEnum,
    period: Period,
    pacer: KrakenPacer,
  ): AsyncGenerator<SyncRow[]> {
    if (period.end < NOTHING_BEFORE) {
      return;
    }
    const window = historyWindow(period);
    const usedCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;

    do {
      const { rows, nextCursor } = await this.readPage(
        part,
        pacer,
        window,
        period,
        cursor,
      );
      pages += 1;
      this.logger.log(
        `Fetched page ${pages}: ${rows.length} ${ROW_NAMES[part]}${timesOf(rows)}`,
      );
      // Before the page is given, so that nothing of a broken answer is saved
      if (usedCursors.has(nextCursor)) {
        throw new ExchangeNotAvailable('The answer repeats a cursor');
      }
      usedCursors.add(nextCursor);
      cursor = nextCursor;

      yield rows.filter(
        ({ time }) => period.start <= time && time <= period.end,
      );
    } while (cursor);
  }

  /** `requestPages`, with a line in the log if it fails. A failure to save a page is not one */
  private async *readPages(
    ...args: Parameters<KrakenExchange['requestPages']>
  ): AsyncGenerator<SyncRow[]> {
    try {
      yield* this.requestPages(...args);
    } catch (error) {
      this.logSyncFailure(error);
      throw error;
    }
  }

  private logSyncFailure(error: unknown) {
    // Never the error itself: it may carry what was sent or answered
    this.logger.error(
      `[FAILED] Sync from "${this.name}" using key #${this.accessKeyId}: ${describeError(error).description}`,
    );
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
   * Run a sync with a session that reads the user's history (see `BaseExchange`). A failure of a
   * request fails the sync, with ccxt's own error. Only a page that Kraken refuses for its rate
   * limit is asked for again, a limited number of times. One `KrakenPacer` counts for the whole
   * session: the pages are read with no wait between them until such a refusal; after it, the rest
   * of the sync takes about 6 seconds per page.
   *
   * The markets and every page are read with the strict handling of the key check (see
   * `withStrictAnswers`).
   */
  async withSyncSession(
    sync: (session: SyncSession) => Promise<void>,
  ): Promise<void> {
    const name = `Sync from "${this.name}" using key #${this.accessKeyId}`;
    this.logger.log(`[START] ${name}`);
    const pacer = new KrakenPacer();
    await this.withoutThrottle(() =>
      withStrictAnswers(this.exchange, async () => {
        try {
          // Public calls, which do not count for the key
          await this.loadMarketsOrThrow();
        } catch (error) {
          this.logSyncFailure(error);
          throw error;
        }
        await sync({
          readPages: (part, period) => this.readPages(part, period, pacer),
          tradeIdsOf: (order) => this.tradeIdsOf(order),
          readTradesById: (ids) => this.readTradesById(ids, pacer),
        });
      }),
    );
    this.logger.log(`[END] ${name}`);
  }
}
