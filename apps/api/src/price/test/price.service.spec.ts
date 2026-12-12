import { Test } from '@nestjs/testing';
import { Decimal } from '@prisma/client/runtime/client';
import { CreatePriceDto } from '@price/dto';
import { PriceService } from '@price/price.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { ExchangeNameEnum, PrismaClient } from '@/generated/prisma/client';
import { DeepMockProxy, mockDeep } from 'jest-mock-extended';

describe('PriceService', () => {
  let service: PriceService;
  // Type only the price delegate methods the tests use: deep-mocking the
  // whole PrismaClient type makes TypeScript hit a circular reference in
  // Prisma's groupBy types (jest-mock-extended >= 4.0.2).
  let prisma: {
    price: DeepMockProxy<Pick<PrismaClient['price'], 'create'>>;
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
});
