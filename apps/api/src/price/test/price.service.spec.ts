import { Test } from '@nestjs/testing';
import { Decimal } from '@prisma/client/runtime/client';
import { CreatePriceDto } from '@price/dto';
import { PriceService } from '@price/price.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { ExchangeNameEnum, PrismaClient } from '@/generated/prisma/client';
import { DeepMockProxy, mockDeep } from 'jest-mock-extended';
import { sleep } from '@/shared/utils/time';

// Replace only the sleep helper, so the fetch loop does not wait and the tests
// can see that PriceService waits through it.
jest.mock('@/shared/utils/time', () => ({
  ...jest.requireActual('@/shared/utils/time'),
  sleep: jest.fn().mockResolvedValue(undefined),
}));

describe('PriceService', () => {
  let service: PriceService;
  // Type only the delegate methods the tests use: deep-mocking the
  // whole PrismaClient type makes TypeScript hit a circular reference in
  // Prisma's groupBy types (jest-mock-extended >= 4.0.2).
  let prisma: {
    price: DeepMockProxy<Pick<PrismaClient['price'], 'create' | 'createMany'>>;
    order: DeepMockProxy<Pick<PrismaClient['order'], 'findMany'>>;
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      // No ConfigService and no exchange credentials: market data is public.
      providers: [PriceService, PrismaService],
    })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaClient>())
      .compile();

    service = module.get(PriceService);
    prisma = module.get(PrismaService);
  });

  describe('constructor', () => {
    it.each(['binanceExchange', 'bitstampExchange', 'krakenExchange'])(
      'builds the %s client without credentials',
      (client) => {
        const exchange = service[client].exchange;
        expect(exchange).toBeDefined();
        expect(exchange.apiKey).toBeFalsy();
        expect(exchange.secret).toBeFalsy();
      },
    );
  });

  describe('createPrice()', () => {
    const createPriceDto: CreatePriceDto = {
      symbol: 'BTC/USDT',
      base: undefined,
      quote: undefined,
      open: new Decimal('100'),
      high: new Decimal('110'),
      low: new Decimal('90'),
      close: new Decimal('105'),
      volume: new Decimal('12.5'),
      timestamp: BigInt(1700000000000),
      datetime: undefined,
      exchange: ExchangeNameEnum.BINANCE,
      timeframe: '1m',
    };

    const createdPrice = {
      id: 1,
      symbol: 'BTC/USDT',
      base: 'BTC',
      quote: 'USDT',
      open: new Decimal('100'),
      high: new Decimal('110'),
      low: new Decimal('90'),
      close: new Decimal('105'),
      volume: new Decimal('12.5'),
      timestamp: BigInt(1700000000000),
      datetime: new Date(1700000000000),
      exchange: ExchangeNameEnum.BINANCE,
      timeframe: '1m',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    beforeEach(() => {
      prisma.price.create.mockResolvedValue(createdPrice as any);
    });

    it('calls prisma.price.create() with the prepared data', async () => {
      await service.createPrice(createPriceDto);
      expect(prisma.price.create).toHaveBeenCalledTimes(1);
      expect(prisma.price.create).toHaveBeenCalledWith({
        data: {
          ...createPriceDto,
          base: 'BTC',
          quote: 'USDT',
          datetime: new Date(1700000000000),
        },
      });
    });

    it('returns the created price row', async () => {
      await expect(service.createPrice(createPriceDto)).resolves.toEqual(
        createdPrice,
      );
    });
  });

  // Stub an exchange client so no test reaches a real exchange.
  const stubMarkets = (client: string, markets: Record<string, unknown>) => {
    const exchange = service[client].exchange;
    exchange.markets = markets;
    jest.spyOn(exchange, 'loadMarkets').mockResolvedValue(markets);
    return exchange;
  };

  describe('findTickerSymbolToMarkets()', () => {
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
      errorSpy = jest
        .spyOn(service['logger'], 'error')
        .mockImplementation(() => undefined);
      stubMarkets('krakenExchange', {});
    });

    it('lists an unsupported BTC market by its name', async () => {
      prisma.order.findMany.mockResolvedValue([{ symbol: 'ABC/XYZ' }] as any);
      stubMarkets('binanceExchange', {});
      stubMarkets('bitstampExchange', {});

      const res = await service['findTickerSymbolToMarkets']();

      expect(res.unsupportedBtcMarkets).toEqual(['XYZ/BTC']);
    });

    it('logs the failed markets, not the unsupported BTC markets', async () => {
      prisma.order.findMany.mockResolvedValue([{ symbol: 'ABC/XYZ' }] as any);
      // XYZ has a BTC market, so no BTC market is unsupported, but no XYZ
      // fiat market or XYZ/USD proxy exists, so its fiat markets fail.
      stubMarkets('binanceExchange', { 'XYZ/BTC': {} });
      stubMarkets('bitstampExchange', {});

      const res = await service['findTickerSymbolToMarkets']();

      expect(res.unsupportedBtcMarkets).toEqual([]);
      expect(res.failedMarkets.length).toBeGreaterThan(0);
      expect(errorSpy).toHaveBeenCalledWith({
        failedMarkets: res.failedMarkets,
      });
      expect(errorSpy).not.toHaveBeenCalledWith({ unsupportedBtcMarkets: [] });
    });
  });

  describe('fetchOhlcv()', () => {
    it('works when the optional params are left out', async () => {
      jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
      const exchange = stubMarkets('binanceExchange', { 'BTC/USDT': {} });
      jest
        .spyOn(exchange, 'fetchOHLCV')
        .mockResolvedValue([[1700000000000, 1, 2, 0.5, 1.5, 10]]);

      const res = await service.fetchOhlcv(
        ExchangeNameEnum.BINANCE,
        'BTC/USDT',
      );

      expect(exchange.fetchOHLCV).toHaveBeenCalledWith(
        'BTC/USDT',
        '1m',
        undefined,
        undefined,
      );
      expect(res).toEqual([
        [1700000000000, 1, 2, 0.5, 1.5, 10, '2023-11-14T22:13:20.000Z'],
      ]);
    });
  });

  describe('saveOhlcv()', () => {
    it('stores the candles as 1-minute ones', async () => {
      prisma.price.createMany.mockResolvedValue({ count: 1 });

      await service.saveOhlcv(ExchangeNameEnum.BINANCE, 'BTC/USDT', [
        [1700000000000, 1, 2, 0.5, 1.5, 10],
      ]);

      expect(prisma.price.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            symbol: 'BTC/USDT',
            exchange: ExchangeNameEnum.BINANCE,
            timeframe: '1m',
          }),
        ],
        skipDuplicates: true,
      });
    });
  });

  describe('_fetchAndSaveOhlcvData()', () => {
    beforeEach(() => {
      jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
      jest.mocked(sleep).mockClear();
    });

    it('works when the optional params are left out', async () => {
      jest.spyOn(service, 'fetchOhlcv').mockResolvedValue([]);

      await expect(
        service['_fetchAndSaveOhlcvData'](
          service['binanceExchange'],
          'BTC/USDT',
        ),
      ).resolves.toEqual({ totalFetched: 0, totalSaved: 0 });
      expect(service.fetchOhlcv).toHaveBeenCalledTimes(1);
    });

    it('waits between pages with the shared sleep helper', async () => {
      const cryptoExchange = service['binanceExchange'];
      jest
        .spyOn(service, 'fetchOhlcv')
        .mockResolvedValue([[1700000000000, 1, 2, 0.5, 1.5, 10]]);
      prisma.price.createMany.mockResolvedValue({ count: 1 });

      await service['_fetchAndSaveOhlcvData'](cryptoExchange, 'BTC/USDT', {
        targetPages: 2,
      });

      expect(service.fetchOhlcv).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(cryptoExchange.rateLimit);
    });
  });
});
