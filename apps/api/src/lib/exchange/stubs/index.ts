import { Exchange } from 'ccxt';

/** What a faked exchange does with one request: it answers, or rejects as the network would */
export type FakeAnswer = () => Promise<Response>;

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
      return answer();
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

/** A closed order as Kraken's API gives it. Its id is the key it is listed under */
export const krakenOrder = (opentm = 1700000000) => ({
  refid: null,
  userref: null,
  status: 'closed',
  opentm,
  closetm: opentm + 60,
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
