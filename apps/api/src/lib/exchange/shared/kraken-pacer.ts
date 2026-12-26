import { Logger } from '@nestjs/common';
import { DDoSProtection, RateLimitExceeded } from 'ccxt';
import { sleep } from '@/shared/utils/time';

/**
 * Kraken keeps a counter for each API key. Each call adds to it, and it falls with time. A call
 * that takes it over the maximum is refused.
 *
 * The numbers are those of Starter, the lowest tier: the app cannot see the tier of a key, and
 * the higher ones allow more. So they are used only after Kraken has refused a call.
 * https://support.kraken.com/articles/206548367-what-are-the-api-rate-limits-#2
 */
const MAXIMUM = 15;
const DECAY_PER_SECOND = 0.33;

/**
 * What each private call that the app makes adds to a key's counter. Kraken sets it per call, so
 * it is the same for every key; only the maximum and the decay depend on the tier. Every private
 * call in `KRAKEN_CALLS` must be here (a test checks it).
 */
export const KRAKEN_CALL_COSTS = {
  // Kraken's guide does not say whether it counts 1, as most calls do, or 2, as those for the
  // history of an account do. This assumes the worse
  ClosedOrders: 2,
  TradesHistory: 2,
  Ledgers: 2,
  QueryTrades: 1,
  // Kraken's docs do not state the cost of this call. This assumes 1, as most calls count
  GetApiKeyInfo: 1,
} as const;

// One point is left as a margin, as the counter is only estimated: a call reaches Kraken some
// time after it is sent
const CEILING = MAXIMUM - 1;

// How often a refused call is repeated, for one page and for one sync. After a refusal the
// pacing waits long enough for one key, so more refusals suggest that something else uses it
const MAX_RETRIES_PER_PAGE = 2;
const MAX_RETRIES_PER_SYNC = 4;

// Neither class extends the other. Kraken's texts map to both, and HTTP 429 to the second
export const isRateLimitError = (error: unknown) =>
  error instanceof DDoSProtection || error instanceof RateLimitExceeded;

/**
 * Makes the private history calls of one sync, with no wait until Kraken refuses one for its rate
 * limit. It repeats a refused call, and from the first refusal it keeps an estimate of the key's
 * counter and waits before a call that would take it too high. Create one for each sync.
 *
 * ccxt's `maxRetriesOnFailure` is no use here: it cannot see an error in an HTTP 200 answer.
 */
export class KrakenPacer {
  private readonly logger = new Logger(KrakenPacer.name);
  // The estimate; none until Kraken refuses a call
  private counter?: number;
  // From the monotonic clock: a change of the system's time must not count as decay
  private updatedAt: number;
  private syncRetries = 0;

  /**
   * Make a call for one page, paced at the cost of the endpoint `name`. If the retries run out,
   * the last error is thrown as it is; any error but a rate limit is thrown at once.
   */
  async call<T>(
    name: keyof typeof KRAKEN_CALL_COSTS,
    readPage: () => Promise<T>,
  ): Promise<T> {
    for (let pageRetries = 0; ; pageRetries += 1) {
      await this.makeRoom(KRAKEN_CALL_COSTS[name]);
      try {
        return await readPage();
      } catch (error) {
        if (
          !isRateLimitError(error) ||
          pageRetries >= MAX_RETRIES_PER_PAGE ||
          this.syncRetries >= MAX_RETRIES_PER_SYNC
        ) {
          throw error;
        }
        this.syncRetries += 1;
        // Take the counter as full. This makes the next wait about 9 seconds
        this.counter = MAXIMUM;
        this.updatedAt = performance.now();
        this.logger.warn(
          `Kraken's rate limit is reached. Retry ${this.syncRetries} of at most ${MAX_RETRIES_PER_SYNC} in this sync`,
        );
      }
    }
  }

  /**
   * Wait until a call of this cost fits under the ceiling, then count it. Does nothing until
   * Kraken has refused a call. The wait is always before a call, so nothing waits after the
   * last one.
   */
  private async makeRoom(cost: number) {
    if (this.counter === undefined) {
      return;
    }
    this.decay();
    const excess = this.counter + cost - CEILING;
    if (excess > 0) {
      const wait = Math.ceil((excess / DECAY_PER_SECOND) * 1000);
      this.logger.log(
        `Waiting ${(wait / 1000).toFixed(1)} s for Kraken's rate limit before the next page`,
      );
      await sleep(wait);
      this.decay();
    }
    this.counter += cost;
  }

  /** Let the estimate fall for the time since it was last updated */
  private decay() {
    const now = performance.now();
    const seconds = (now - this.updatedAt) / 1000;
    this.counter = Math.max(0, this.counter - DECAY_PER_SECOND * seconds);
    this.updatedAt = now;
  }
}
