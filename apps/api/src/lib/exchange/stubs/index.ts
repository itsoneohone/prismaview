import { Exchange } from 'ccxt';
import { SyncPartEnum } from '@/generated/prisma/client';
import {
  BaseExchange,
  LedgerValue,
  Period,
  SyncRow,
  SyncSession,
  TradeValue,
} from '@lib/exchange/exchange.base';

/**
 * What a faked exchange does with one request: it answers, or rejects as the network would.
 * It may look at the `params` of the request (see `FakeRequest`)
 */
export type FakeAnswer = (params?: Record<string, string>) => Promise<Response>;

/** A request as it reached the faked network */
export interface FakeRequest {
  // The last part of the path, such as "ClosedOrders"
  endpoint: string;
  method: string;
  headers: Record<string, string>;
  // The form fields of the body, without the nonce, which is never the same
  params: Record<string, string>;
  // `performance.now()` when it was sent, which jest's fake timers control
  sentAt: number;
}

export const jsonAnswer =
  (body: unknown, status = 200): FakeAnswer =>
  async () =>
    new Response(JSON.stringify(body), { status });

/** A connection that is lost while the body is read, as undici reports it */
export const droppedAnswer =
  (error: Error): FakeAnswer =>
  async () =>
    new Response(
      new ReadableStream({ start: (controller) => controller.error(error) }),
    );

/**
 * Fake only the function that ccxt sends its requests with: everything above it is ccxt's and
 * ours. ccxt's throttle is turned off, so that no test waits.
 *
 * @param exchange The ccxt client
 * @param answers By endpoint: the answer to every request, or a list with one for each request.
 * A request that has no answer fails
 * @returns The requests made, a list that grows with each one
 */
export function fakeNetwork(
  exchange: Exchange,
  answers: Record<string, FakeAnswer | FakeAnswer[]>,
): FakeRequest[] {
  const requests: FakeRequest[] = [];
  Object.assign(exchange, {
    enableRateLimit: false,
    fetchImplementation: async (
      url: string,
      { method, headers, body }: any,
    ) => {
      const endpoint = new URL(url).pathname.split('/').filter(Boolean).pop();
      const params = Object.fromEntries(new URLSearchParams(body ?? ''));
      delete params.nonce;
      const earlier = requests.filter((r) => r.endpoint === endpoint).length;
      requests.push({
        endpoint,
        method,
        headers,
        params,
        sentAt: performance.now(),
      });

      const given = answers[endpoint];
      const answer = Array.isArray(given) ? given[earlier] : given;
      if (!answer) {
        throw new Error(`No answer for request ${earlier + 1} to ${endpoint}`);
      }
      return answer(params);
    },
  });
  return requests;
}

/** Kraken's answers to the two requests that load its markets, with only BTC/USD */
export const krakenMarketAnswers = {
  Assets: jsonAnswer({
    error: [],
    result: {
      XXBT: { aclass: 'currency', altname: 'XBT', decimals: 10 },
      ZUSD: { aclass: 'currency', altname: 'USD', decimals: 4 },
    },
  }),
  AssetPairs: jsonAnswer({
    error: [],
    result: {
      XXBTZUSD: {
        altname: 'XBTUSD',
        wsname: 'XBT/USD',
        base: 'XXBT',
        quote: 'ZUSD',
        pair_decimals: 1,
        lot_decimals: 8,
        ordermin: '0.0001',
        status: 'online',
      },
    },
  }),
};

/** What Kraken's answer to `GetApiKeyInfo` holds besides the permissions. The app may read none */
export const krakenKeyPrivateFields = {
  api_key: 'KEY-IN-THE-ANSWER',
  api_key_name: 'NAME-OF-THE-KEY',
  iban: 'IBAN-OF-THE-ACCOUNT',
  ip_allowlist: ['203.0.113.77'],
};

/**
 * Kraken's answer to `GetApiKeyInfo`.
 *
 * @param permissions The names of those that are on; as given, so that a test can send nonsense
 */
export const krakenKeyInfo = (
  permissions: unknown = ['query-closed-trades'],
) => ({
  error: [],
  result: { ...krakenKeyPrivateFields, permissions },
});

/** A closed order as Kraken's API gives it. Its id is the key it is listed under */
export const krakenOrder = (opentm = 1700000000, closetm = opentm + 60) => ({
  refid: null,
  userref: null,
  status: 'closed',
  opentm,
  closetm,
  descr: {
    pair: 'XBTUSD',
    type: 'buy',
    ordertype: 'limit',
    price: '100.0',
    price2: '0',
    leverage: 'none',
    order: 'buy 1.00000000 XBTUSD @ limit 100.0',
    close: '',
  },
  vol: '1.00000000',
  vol_exec: '1.00000000',
  cost: '100.00000',
  fee: '0.10000',
  price: '100.0',
  misc: '',
  oflags: 'fciq',
  trades: ['TAAAAA-BBBBB-CCCCCC'],
});

/**
 * Kraken's answer to `ClosedOrders`.
 *
 * @param orders Order id => open time
 * @param rest Other fields of `result`, such as `cursor`
 */
export const krakenOrdersPage = (
  orders: Record<string, number>,
  rest: object = {},
) => ({
  error: [],
  result: {
    closed: Object.fromEntries(
      Object.entries(orders).map(([id, opentm]) => [id, krakenOrder(opentm)]),
    ),
    ...rest,
  },
});

/**
 * Kraken's `ClosedOrders` for an account with these orders. It gives only those in the period
 * asked for, by the rules of Kraken's docs, most recent first and with a cursor to the next page:
 * - `start` is exclusive and `end` inclusive;
 * - `closetime` says which times they are compared with. Without it, that is `both`.
 *
 * @param orders Order id => its open and close times, in seconds, and other fields to change
 */
export const krakenAccount =
  (
    orders: Record<
      string,
      { opentm: number; closetm: number } & Record<string, unknown>
    >,
    pageSize = 50,
  ): FakeAnswer =>
  async ({ start, end, closetime = 'both', cursor }) => {
    const found = Object.entries(orders)
      .filter(([, { opentm, closetm }]) => {
        const from = closetime === 'close' ? closetm : opentm;
        const to = closetime === 'open' ? opentm : closetm;
        return Number(start) < from && to <= Number(end);
      })
      .sort(([, a], [, b]) => b.closetm - a.closetm);
    const first = Number(cursor?.replace('after-', '') ?? 0);
    const next = first + pageSize;
    return jsonAnswer({
      error: [],
      result: {
        closed: Object.fromEntries(
          found
            .slice(first, next)
            .map(([id, { opentm, closetm, ...changes }]) => [
              id,
              { ...krakenOrder(opentm, closetm), ...changes },
            ]),
        ),
        count: found.length,
        ...(next < found.length && { cursor: { next: `after-${next}` } }),
      },
    })();
  };

/** A trade as Kraken's API gives it, for spot unless `changes` make it one on margin */
export const krakenTrade = (
  ordertxid: string,
  time: number,
  changes: object = {},
) => ({
  ordertxid,
  postxid: 'TKH2SE-M7IF5-CFI7LT',
  pair: 'XXBTZUSD',
  time,
  type: 'buy',
  ordertype: 'limit',
  price: '100.0',
  cost: '50.00000',
  fee: '0.05000',
  vol: '0.50000000',
  margin: '0.00000',
  leverage: '0',
  misc: '',
  trade_id: 1,
  maker: true,
  ...changes,
});

/**
 * Kraken's `TradesHistory` and `QueryTrades` for an account with these trades. The first gives those
 * in the period asked for as `krakenAccount` does, the second those that are asked for by id.
 */
export const krakenTradesAccount = (
  trades: Record<string, ReturnType<typeof krakenTrade>>,
  pageSize = 100,
): Record<'TradesHistory' | 'QueryTrades', FakeAnswer> => ({
  TradesHistory: async ({ start, end, cursor }) => {
    const found = Object.entries(trades)
      .filter(([, { time }]) => Number(start) < time && time <= Number(end))
      .sort(([, a], [, b]) => b.time - a.time);
    const first = Number(cursor?.replace('after-', '') ?? 0);
    const next = first + pageSize;
    return jsonAnswer({
      error: [],
      result: {
        trades: Object.fromEntries(found.slice(first, next)),
        count: found.length,
        ...(next < found.length && { cursor: { next: `after-${next}` } }),
      },
    })();
  },
  QueryTrades: async ({ txid }) =>
    jsonAnswer({
      error: [],
      result: Object.fromEntries(
        txid
          .split(',')
          .filter((id) => id in trades)
          .map((id) => [id, trades[id]]),
      ),
    })(),
});

/** A row of the ledger as Kraken's API gives it: a deposit, unless `changes` say otherwise */
export const krakenLedgerRow = (time: number, changes: object = {}) => ({
  refid: 'RAAAAA-BBBBB-CCCCCC',
  time,
  type: 'deposit',
  subtype: '',
  aclass: 'currency',
  asset: 'ZUSD',
  amount: '100.0000',
  fee: '0.5000',
  balance: '99.5000',
  ...changes,
});

/** Kraken's `Ledgers` for an account with these rows, which it gives as `krakenAccount` does orders */
export const krakenLedgerAccount =
  (
    ledger: Record<string, ReturnType<typeof krakenLedgerRow>>,
    pageSize = 50,
  ): FakeAnswer =>
  async ({ start, end, cursor }) => {
    const found = Object.entries(ledger)
      .filter(([, { time }]) => Number(start) < time && time <= Number(end))
      .sort(([, a], [, b]) => b.time - a.time);
    const first = Number(cursor?.replace('after-', '') ?? 0);
    const next = first + pageSize;
    return jsonAnswer({
      error: [],
      result: {
        ledger: Object.fromEntries(found.slice(first, next)),
        count: found.length,
        ...(next < found.length && { cursor: { next: `after-${next}` } }),
      },
    })();
  };

/** Orders of ccxt as rows of a sync, each at the time it was opened */
export const orderRows = (
  orders: { id: string; timestamp?: number }[],
): SyncRow[] =>
  orders.map((order) => ({
    id: order.id,
    time: order.timestamp ?? 1700000000000,
    value: order,
  }));

/**
 * What `withSyncSession` of an exchange's class can be replaced by. It has nothing to set up, and
 * reads the pages of the orders with this function.
 *
 * @param others What the account has of trades and of the ledger; without it, none
 */
export const syncSession =
  (
    readOrderPages: SyncSession['readPages'],
    {
      readTradePages = async function* () {},
      readLedgerPages = async function* () {},
      tradeIdsOf = () => [],
      readTradesById = async function* () {},
    }: {
      readTradePages?: (period: Period) => AsyncIterable<SyncRow<TradeValue>[]>;
      readLedgerPages?: (
        period: Period,
      ) => AsyncIterable<SyncRow<LedgerValue>[]>;
    } & Partial<Omit<SyncSession, 'readPages'>> = {},
  ) =>
  (sync: (session: SyncSession) => Promise<void>) =>
    sync({
      readPages: (part, period) => {
        switch (part) {
          case SyncPartEnum.ORDERS:
            return readOrderPages(part, period);
          case SyncPartEnum.TRADES:
            return readTradePages(period);
          case SyncPartEnum.LEDGER:
            return readLedgerPages(period);
        }
      },
      tradeIdsOf,
      readTradesById,
    });

/** The same, giving these pages of ccxt orders for every period */
export const syncSessionOf = (
  ...pages: { id: string; timestamp?: number }[][]
) =>
  syncSession(async function* () {
    for (const page of pages) {
      yield orderRows(page);
    }
  });

/**
 * Read the orders of a period in one session.
 *
 * @param onPage Awaited before the next page is asked for
 */
export async function readOrders(
  client: Pick<BaseExchange, 'withSyncSession'>,
  [from, to]: [Date, Date],
  onPage: (rows: SyncRow[]) => unknown = () => {},
): Promise<SyncRow[]> {
  const rows: SyncRow[] = [];
  await client.withSyncSession(async ({ readPages }) => {
    const period = { start: from.getTime(), end: to.getTime() };
    for await (const page of readPages(SyncPartEnum.ORDERS, period)) {
      rows.push(...page);
      await onPage(page);
    }
  });
  return rows;
}
