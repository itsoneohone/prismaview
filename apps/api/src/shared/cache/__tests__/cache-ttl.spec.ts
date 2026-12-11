import { parsePVCacheTtl } from '../cache-ttl';

describe('parsePVCacheTtl', () => {
  const DEFAULT_TTL = 30000;
  let logger: { warn: jest.Mock };

  beforeEach(() => {
    logger = { warn: jest.fn() };
  });

  it('turns a number as text into that number', () => {
    expect(parsePVCacheTtl('45000', DEFAULT_TTL, logger)).toBe(45000);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps a number that is already a number', () => {
    expect(parsePVCacheTtl(12000, DEFAULT_TTL, logger)).toBe(12000);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses the default without a warning when the setting is unset', () => {
    expect(parsePVCacheTtl(undefined, DEFAULT_TTL, logger)).toBe(DEFAULT_TTL);
    expect(parsePVCacheTtl(null, 8000, logger)).toBe(8000);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses the default without a warning when the setting is empty', () => {
    expect(parsePVCacheTtl('', DEFAULT_TTL, logger)).toBe(DEFAULT_TTL);
    expect(parsePVCacheTtl('   ', DEFAULT_TTL, logger)).toBe(DEFAULT_TTL);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['not a number', 'abc'],
    ['a number followed by text', '30s'],
    ['zero', '0'],
    ['a negative number', '-5000'],
    ['infinity', 'Infinity'],
  ])(
    'uses the default and logs one warning when the setting is %s',
    (_label, value) => {
      expect(parsePVCacheTtl(value, DEFAULT_TTL, logger)).toBe(DEFAULT_TTL);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message: string = logger.warn.mock.calls[0][0];
      expect(message).toContain('CACHE_TTL');
      expect(message).toContain(String(DEFAULT_TTL));
    },
  );

  it('names the default of the caller in the warning', () => {
    expect(parsePVCacheTtl('0', 8000, logger)).toBe(8000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('8000');
  });
});
