import { Logger } from '@nestjs/common';
import {
  ExchangeNameEnum,
  OrderSideEnum,
  Prisma,
  SyncPartEnum,
} from '@/generated/prisma/client';
import { GetExchangeDto } from '@lib/exchange/dto';
import { CallNotAllowedError } from '@lib/exchange/shared/guarded-client';
import {
  KeyCheckResult,
  withStrictAnswers,
} from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

export enum SyncMode {
  ALL = 'ALL',
  RECENT = 'RECENT',
  RANGE = 'RANGE',
}

/** A period of time, in whole milliseconds since the Unix epoch, both ends included */
export interface Period {
  start: number;
  end: number;
}

/** One row of the user's history at the exchange: an order, a trade or a ledger row */
export interface SyncRow<T = unknown> {
  id: string;
  // What the row is sorted into a period by, in whole milliseconds. For an order, when it closed;
  // for a trade, when it was made; for a ledger row, when the balance changed
  time: number;
  value: T;
}

/** Reads the history of one user during one sync (see `BaseExchange.withSyncSession`) */
export interface SyncSession {
  /**
   * Read the rows of a part that lie in a period: exactly those, whatever the exchange has to be
   * asked for to get them. A page is requested only when the one before it has been dealt with. A
   * page can be empty, and it is not promised that the pages come newest first.
   */
  readPages(part: SyncPartEnum, period: Period): AsyncIterable<SyncRow[]>;

  /**
   * Give the exchange's ids of the trades that filled an order, as `readPages` gave the order. None
   * for a margin order, whose trades the app leaves out.
   */
  tradeIdsOf(order: unknown): string[];

  /**
   * Read these trades, in batches of what the exchange gives in one call. A batch is requested only
   * when the one before it has been dealt with. Each id gets a row: one that the exchange does not
   * return is an `UnreadableRow`.
   */
  readTradesById(ids: string[]): AsyncIterable<SyncRow<TradeValue>[]>;
}

/**
 * An order, a trade or a ledger row that the exchange's class could not read. It is given among the others, so
 * that the sync reports it as not saved, with the reason.
 */
export interface UnreadableRow {
  unreadable: string;
}

/** An unreadable order. An order carries its own id, as those of ccxt do */
export interface UnreadableOrder extends UnreadableRow {
  id: string;
}

/** A trade on margin. The app does not store these, but counts them */
export interface MarginTrade {
  isMargin: true;
}

/** One execution, with the app's own names for the coins */
export interface ExchangeTrade {
  orderId: string | null;
  datetime: Date;
  symbol: string;
  base: string;
  quote: string;
  side: OrderSideEnum;
  price: Prisma.Decimal;
  amount: Prisma.Decimal;
  cost: Prisma.Decimal;
  fee: Prisma.Decimal | null;
  feeCurrency: string | null;
  rawData: Prisma.InputJsonObject;
}

/** What the rows of the trades hold */
export type TradeValue = ExchangeTrade | MarginTrade | UnreadableRow;

/** One row of the exchange's ledger. It changes the balance of its coin by amount - fee */
export interface ExchangeLedgerEntry {
  refid: string | null;
  datetime: Date;
  type: string | null;
  subtype: string | null;
  // The app's own name for the coin, and the exchange's
  currency: string;
  exchangeCurrency: string;
  amount: Prisma.Decimal;
  fee: Prisma.Decimal | null;
  // Must hold no wallet address
  rawData: Prisma.InputJsonObject;
}

/** What the rows of the ledger hold */
export type LedgerValue = ExchangeLedgerEntry | UnreadableRow;

export class BaseExchange {
  protected logger = new Logger(BaseExchange.name);
  protected name: ExchangeNameEnum;
  protected accessKeyId: number;
  // Limit the requests to the exchange - e.g. If set to 2000ms, it will allow one request every 2 secs.
  // Read more on rateLimit here: https://github.com/ccxt/ccxt/wiki/Manual#rate-limit
  public readonly rateLimit: number = 2000;
  public readonly exchange;
  public readonly fetchLimit: number = 500;
  public readonly fetchDirection: FetchDirection = FetchDirection.ASC;
  // True where `withSyncSession` is not built yet. OrderService then refuses the sync without
  // checking the key, so a sync cannot be switched on without its key check
  public readonly orderSyncMissing: boolean = false;
  // The exchange's name for the permission to read trades, where `withSyncSession` is built. The
  // message of a sync that is denied names it
  public readonly tradesPermission?: string;
  // The same for the ledger
  public readonly ledgerPermission?: string;
  protected readonly userId: number;
  protected readonly apiKey: string;
  protected readonly apiSecret: string;

  constructor(exchangeDto: GetExchangeDto) {
    const { userId, accessKeyId, key, secret } = exchangeDto;
    this.userId = userId;
    this.accessKeyId = accessKeyId;
    this.apiKey = key;
    this.apiSecret = secret;
  }

  getName() {
    return this.name;
  }

  async loadMarkets() {
    // ccxt types `markets` as `Dictionary<any> | undefined` (an object keyed by symbol).
    const loadedMarkets = this.exchange.markets;
    if (loadedMarkets && Object.keys(loadedMarkets).length > 0) {
      return loadedMarkets;
    }
    try {
      const markets = await this.exchange.loadMarkets();
      return markets;
    } catch (error) {
      if (error instanceof CallNotAllowedError) {
        throw error;
      }
      return {
        exception: error.name,
        description: error.toString(),
      };
    }
  }

  supports(lookFor?: string) {
    const exchange = this.exchange;

    if (!lookFor) {
      return exchange.has;
    }

    return Object.keys(exchange.has).reduce((_supports, key) => {
      if (exchange.has[key]) {
        if (
          (lookFor && key.toLowerCase().includes(lookFor.toLowerCase())) ||
          !lookFor
        ) {
          _supports[key] = exchange.has[key];
        }
      }
      return _supports;
    }, {});
  }

  /**
   * Prepare the client for one sync, run the sync, and put the client back as it was, also after a
   * failure. What the exchange or the network does wrong is thrown as it is, here if the sync has
   * not begun yet, else from the reading of a page.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  withSyncSession(_sync: (session: SyncSession) => Promise<void>) {
    return Promise.reject<void>(
      new Error('The child class must implement the fn "withSyncSession()",'),
    );
  }

  /**
   * Check that the key can read the user's trades, and has no permission that the class of the
   * exchange does not allow. The answer is a result, not an HTTP exception: `assertKeyAccepted`
   * turns it into one.
   */
  validateCredentials(): Promise<KeyCheckResult> {
    return withStrictAnswers(this.exchange, () => this.checkKey());
  }

  /**
   * The calls of `validateCredentials`, which are the exchange's own. A request that gets no
   * answer from the exchange's API throws a NetworkError here (see `withStrictAnswers`).
   */
  protected checkKey(): Promise<KeyCheckResult> {
    throw new Error('The child class must implement the fn "checkKey()",');
  }
}
