import { faker } from '@faker-js/faker';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { AuthenticationError, Dictionary, MarketInterface } from 'ccxt';
import { BitstampExchange } from 'src/lib/exchange/bitstamp-exchange';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import { KrakenExchange } from 'src/lib/exchange/kraken-exchange';

describe('Exchanges', () => {
  describe('ExchangeFactory', () => {
    it('should create a KrakenExchange when requesting KRAKEN', () => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.uuid(),
        secret: faker.string.uuid(),
      };
      const krakenExchange = ExchangeFactory.create(exchangeData);

      expect(krakenExchange.getName()).toEqual(exchangeData.exchange);
      expect(krakenExchange).toBeInstanceOf(KrakenExchange);
    });

    it('should throw a clear error naming an unknown exchange', () => {
      const exchangeData = {
        userId: 1,
        accessKeyId: 1,
        exchange: 'UNKNOWN_EXCHANGE' as ExchangeNameEnum,
        key: faker.string.uuid(),
        secret: faker.string.uuid(),
      } satisfies GetExchangeDto;

      expect(() => ExchangeFactory.create(exchangeData)).toThrow(
        'Unsupported exchange: UNKNOWN_EXCHANGE',
      );
    });
  });

  describe('BaseExchange.loadMarkets', () => {
    let krakenExchange: KrakenExchange;

    beforeEach(() => {
      krakenExchange = new KrakenExchange({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should not reload when the markets dictionary is already loaded', async () => {
      // ccxt types `markets` as `Dictionary<any> | undefined`: an object keyed by symbol.
      const loadedMarkets = {
        'BTC/USD': { id: 'XXBTZUSD', symbol: 'BTC/USD' },
      } as unknown as Dictionary<MarketInterface>;
      krakenExchange.exchange.markets = loadedMarkets;
      const loadSpy = jest
        .spyOn(krakenExchange.exchange, 'loadMarkets')
        .mockResolvedValue({});

      await expect(krakenExchange.loadMarkets()).resolves.toBe(loadedMarkets);
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('should load the markets when none are loaded yet', async () => {
      krakenExchange.exchange.markets = undefined;
      const fetchedMarkets = {
        'BTC/USD': { id: 'XXBTZUSD', symbol: 'BTC/USD' },
      } as unknown as Dictionary<MarketInterface>;
      const loadSpy = jest
        .spyOn(krakenExchange.exchange, 'loadMarkets')
        .mockResolvedValue(fetchedMarkets);

      await expect(krakenExchange.loadMarkets()).resolves.toBe(fetchedMarkets);
      expect(loadSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('KrakenExchange', () => {
    let krakenExchange: KrakenExchange;

    beforeEach(() => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      };
      krakenExchange = new KrakenExchange(exchangeData);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should return false if the credentials are invalid', async () => {
      // Stub the underlying ccxt call so no network request is made: the
      // exchange refuses the credentials with an authentication error.
      const tokenSpy = jest
        .spyOn(krakenExchange.exchange, 'privatePostGetWebSocketsToken')
        .mockRejectedValue(
          new AuthenticationError('kraken {"error":["EAPI:Invalid key"]}'),
        );

      await expect(krakenExchange.validateCredentials()).resolves.toBe(false);
      expect(tokenSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('BitstampExchange', () => {
    let bitstampExchange: BitstampExchange;

    beforeAll(() => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.BITSTAMP,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      };
      bitstampExchange = new BitstampExchange(exchangeData);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should return false if the credentials are invalid', async () => {
      // Stub the underlying ccxt call so no network request is made: the
      // exchange refuses the credentials with an authentication error.
      const tokenSpy = jest
        .spyOn(bitstampExchange.exchange, 'privatePostWebsocketsToken')
        .mockRejectedValue(
          new AuthenticationError(
            'bitstamp {"status":"error","code":"API0001"}',
          ),
        );

      await expect(bitstampExchange.validateCredentials()).resolves.toBe(false);
      expect(tokenSpy).toHaveBeenCalledTimes(1);
    });
  });
});
