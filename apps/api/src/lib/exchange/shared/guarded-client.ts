import { AsyncLocalStorage } from 'node:async_hooks';
import { Exchange } from 'ccxt';

/**
 * One request that the app may make to an exchange, as ccxt names it: the HTTP method, the
 * name of the API and the path template (see `ccxt/js/src/abstract`).
 */
export interface AllowedCall {
  method: 'GET' | 'POST';
  api: string;
  path: string;
  /**
   * If set, the call may be made only with exactly these parameters: the same keys, strictly
   * equal values and nothing else.
   */
  params?: Readonly<Record<string, string>>;
}

/**
 * The app tried to make a request that is not on the list of its exchange class. This is a
 * mistake in the app, and says nothing about the key or the exchange. So it is none of
 * ccxt's errors, and whoever handles those has to let it through: it must end as a 500.
 *
 * The message names the request, never its parameters.
 */
export class CallNotAllowedError extends Error {
  constructor(exchangeId: string, request: string, reason: string) {
    super(`The app may not call ${exchangeId} ${request}: ${reason}`);
    this.name = 'CallNotAllowedError';
  }
}

// The client whose approved request is being made, for the code that runs inside it
const approvedFor = new AsyncLocalStorage<object>();

// What follows a "?" could hold parameters, or a signature
const withoutQuery = (path: unknown) => String(path).split(/[?#]/)[0];

const hasExactly = (
  params: Record<string, unknown>,
  expected: Readonly<Record<string, string>>,
) =>
  Object.keys(params).length === Object.keys(expected).length &&
  Object.entries(expected).every(
    ([key, value]) => Object.hasOwn(params, key) && params[key] === value,
  );

/**
 * Make a subclass of a ccxt exchange class that can only make the requests on a list. Any
 * other one throws a CallNotAllowedError before it is signed or sent.
 *
 * In ccxt 4.5.96 every REST call, unified or raw, camelCase or snake_case, ends in `fetch2`,
 * which waits for the rate limit, signs the request and gives it to `fetch`. So the list is
 * checked in `fetch2`, before all of that: signing uses up a nonce, and without a key it
 * throws an error of ccxt, which would hide this one.
 */
export function guardClient<T extends new (...args: any[]) => Exchange>(
  Client: T,
  allowedCalls: readonly AllowedCall[],
): T {
  return class extends Client {
    async fetch2(
      path: string,
      api: string[] = ['public'],
      method = 'GET',
      params = {},
      config = {},
    ) {
      const apiName = [api].flat().join('/');
      // A copy, so that nobody can change them between this check and the signing
      const checkedParams = { ...params };
      const calls = allowedCalls.filter(
        (call) =>
          call.method === method && call.api === apiName && call.path === path,
      );
      if (
        !calls.some(
          (call) => !call.params || hasExactly(checkedParams, call.params),
        )
      ) {
        throw new CallNotAllowedError(
          this.id,
          `${method} ${apiName} ${withoutQuery(path)}`,
          calls.length > 0
            ? 'it is allowed only with other, fixed parameters'
            : 'it is not on the list of allowed calls',
        );
      }
      return approvedFor.run(this, () =>
        super.fetch2(path, [apiName], method, checkedParams, config),
      );
    }

    /**
     * A second gate: refuse a request that was signed by hand and did not come through
     * `fetch2`, where the list is checked.
     */
    async fetch(url: string, method = 'GET', headers?: any, body?: any) {
      if (approvedFor.getStore() !== this) {
        throw new CallNotAllowedError(
          this.id,
          `${method} ${withoutQuery(url)}`,
          'it did not go through the list of allowed calls',
        );
      }
      return super.fetch(url, method, headers, body);
    }
  };
}
