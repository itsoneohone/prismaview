import { Logger } from '@nestjs/common';
import { RateLimitExceeded } from 'ccxt';
import {
  KRAKEN_CALL_COSTS,
  KrakenPacer,
} from '@lib/exchange/shared/kraken-pacer';
import { sleep } from '@/shared/utils/time';

// Waiting moves the fake clock, so that no test really waits
jest.mock('@/shared/utils/time', () => ({
  ...jest.requireActual('@/shared/utils/time'),
  sleep: jest.fn(async (ms: number) => {
    jest.advanceTimersByTime(ms);
  }),
}));

// Kraken's numbers for a Starter key
const MAXIMUM = 15;
const DECAY = 0.33;

// The pacing of a whole sync is covered in kraken-sync.spec.ts
describe('KrakenPacer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(sleep).mockClear();
    for (const level of ['log', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockReturnValue();
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // Written out, so that a call paced at the cost of another one is seen
  it.each([
    ['ClosedOrders', 2],
    ['TradesHistory', 2],
    ['Ledgers', 2],
    ['QueryTrades', 1],
    ['GetApiKeyInfo', 1],
  ] as const)(
    'should pace %s at its own cost of %i, only after a refusal',
    async (name, cost) => {
      expect(KRAKEN_CALL_COSTS[name]).toBe(cost);
      const pacer = new KrakenPacer();
      const sentAt: number[] = [];
      const request = async () => {
        sentAt.push(performance.now());
      };

      for (let i = 0; i < 20; i += 1) {
        await pacer.call(name, request);
      }
      expect(sleep).not.toHaveBeenCalled();

      sentAt.length = 0;
      let refused = false;
      await pacer.call(name, async () => {
        await request();
        if (!refused) {
          refused = true;
          throw new RateLimitExceeded('x');
        }
      });
      await pacer.call(name, request);
      await pacer.call(name, request);

      const waits = sentAt.slice(1).map((at, i) => at - sentAt[i]);
      // From a full counter to 14 with the call, then what each call adds. Each wait is
      // rounded up to a millisecond
      const expected = [MAXIMUM + cost - 14, cost, cost].map(
        (points) => (points / DECAY) * 1000,
      );
      expect(waits).toHaveLength(expected.length);
      waits.forEach((wait, i) => {
        expect(Math.abs(wait - expected[i])).toBeLessThan(2);
      });
    },
  );
});
