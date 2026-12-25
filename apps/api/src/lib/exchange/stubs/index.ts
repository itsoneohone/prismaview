import { Exchange } from 'ccxt';
import { SyncPartEnum } from '@/generated/prisma/client';
import {
  BaseExchange,
  SyncRow,
  SyncSession,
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
 * @param orders Order id => its open and close times, in seconds
 */
export const krakenAccount =
  (
    orders: Record<string, { opentm: number; closetm: number }>,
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
            .map(([id, { opentm, closetm }]) => [
              id,
              krakenOrder(opentm, closetm),
            ]),
        ),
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
 * reads the pages with this function.
 */
export const syncSession =
  (readPages: SyncSession['readPages']) =>
  (sync: (session: SyncSession) => Promise<void>) =>
    sync({ readPages });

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
