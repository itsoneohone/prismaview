import { parseOrderSyncTimeout } from '@order/order-sync-timeout';

describe('parseOrderSyncTimeout', () => {
  const logger = { warn: jest.fn() };

  beforeEach(() => {
    logger.warn.mockReset();
  });

  it.each<[unknown, number]>([
    ['60', 60],
    [' 300 ', 300],
    [90, 90],
    // The longest delay that a timer can take
    ['2147483', 2147483],
  ])('takes %p as %d seconds', (value, seconds) => {
    expect(parseOrderSyncTimeout(value, logger)).toBe(seconds);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([undefined, null, '', '   '])(
    'uses 120 without a warning when the setting is %p',
    (value) => {
      expect(parseOrderSyncTimeout(value, logger)).toBe(120);
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    'abc',
    '90s',
    '90.5',
    '59',
    '0',
    '-90',
    'NaN',
    'Infinity',
    '2147484',
  ])('uses 120 and logs one warning when the setting is "%s"', (value) => {
    expect(parseOrderSyncTimeout(value, logger)).toBe(120);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/^ORDER_SYNC_TIMEOUT .* 120 seconds$/),
    );
  });
});
