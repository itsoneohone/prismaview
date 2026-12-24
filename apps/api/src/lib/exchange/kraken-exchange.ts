import { ExchangeNameEnum } from '@/generated/prisma/client';
import { ExchangeError, ExchangeNotAvailable, kraken } from 'ccxt';
import { EMPTY, catchError, delay, expand, from, reduce, tap } from 'rxjs';
import {
  KRAKEN_CALLS,
  KRAKEN_IMPOSSIBLE_ORDER_ID,
} from 'src/lib/exchange/allowed-calls';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { BaseExchange } from 'src/lib/exchange/exchange.base';
import { guardClient } from 'src/lib/exchange/shared/guarded-client';
import {
  KeyCheckResult,
  runKeyCheck,
  withExchangeAnswer,
} from 'src/lib/exchange/shared/key-check';
import { FetchDirection } from '@/shared/constants/price';

const GuardedKraken = guardClient(kraken, KRAKEN_CALLS);

export class KrakenExchange extends BaseExchange {
  declare public readonly exchange: kraken;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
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
          const response = await this.exchange.privatePostClosedOrders();
          this.throwIfRefused(response);
          // Kraken sends an empty object when there are no orders
          const closed = response.result?.closed;
          if (!this.exchange.isDictionary(closed)) {
            throw new ExchangeNotAvailable('The answer holds no closed orders');
          }
        },
        permission: 'Query closed orders & trades',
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
   * Kraken answers HTTP 200 with `{"error": ["EGeneral:Permission denied"]}`. ccxt should
   * throw on that, but 4.5.96 returns it as if the call had succeeded: its Kraken
   * `handleErrors` looks for the opening brace with `safeString(body, 0)`, which is always
   * undefined for a string. So ccxt's own table of errors is applied here.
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

  private _fetchClosedOrders(
    startDateObj: Date,
    endDateObj: Date,
    ofs: number,
  ) {
    this.logger.log(
      `Fetching orders: startDate ${startDateObj.toISOString()} (${
        startDateObj.getTime() / 1000
      }), endDate ${endDateObj.toISOString()} (${
        endDateObj.getTime() / 1000
      }), offset ${ofs}`,
    );
    const symbol = undefined;
    const since = undefined;
    const limit = undefined;
    // See API endpoint details here: https://docs.kraken.com/rest/#tag/Account-Data/operation/getClosedOrders
    return this.exchange.fetchClosedOrders(symbol, since, limit, {
      trades: true,
      start: startDateObj.getTime() / 1000,
      end: endDateObj.getTime() / 1000,
      ofs,
    });
  }

  /**
   * Sync the orders of a user with his exchange account
   *
   *
   */
  syncOrders(startDateObj: Date, endDateObj: Date) {
    // Default kraken API page size
    const pageSize = 50;

    this.logger.log(
      `[START] Sync orders from "${this.name}" using key #${this.accessKeyId}`,
    );

    let page = 1;
    let ofs = 0;
    // Request the first page
    const paginationObs = from(
      this._fetchClosedOrders(startDateObj, endDateObj, ofs),
    )
      .pipe(
        tap(() => {
          this.logger.log(`Fetched page: ${page}, ofs: ${ofs}`);
          this.logger.log(`Sleeping for ${this.rateLimit / 1000}secs...`);
        }),
        // Delay the next request to respect the exchange rate limits
        delay(this.rateLimit),
        // Use expand to recursively request the next pages
        expand((res) => {
          if (res.length < pageSize) {
            return EMPTY;
          }

          // Adjust pagination params to fetch the next page
          page += 1;
          ofs += res.length;

          return from(
            // Use ofset pagination for a given date window
            this._fetchClosedOrders(startDateObj, endDateObj, ofs),
          ).pipe(
            tap(() => {
              this.logger.log(`Fetched page: ${page}, ofs: ${ofs}`);
              this.logger.log(`Sleeping for ${this.rateLimit / 1000}secs...`);
            }),
            delay(this.rateLimit),
          );
        }),
        reduce((allOrders, orderPage) => allOrders.concat(orderPage), []),
        tap(() => {
          this.logger.log(
            `[END] Sync orders from "${this.name}" using key #${this.accessKeyId}`,
          );
        }),
      )
      .pipe(
        catchError((error: any) => {
          this.logger.error(error);
          throw new Error(`An ${error.name} error occurred (${error})`);
        }),
      );

    return paginationObs;
  }
}
