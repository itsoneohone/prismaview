import { Logger } from '@nestjs/common';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { toCoinName } from '@lib/exchange/shared/kraken-coin';
import { toTradeValue } from '@lib/exchange/shared/kraken-trade';
import {
  fakeNetwork,
  jsonAnswer,
  krakenMarketAnswers,
  krakenTrade,
} from '@lib/exchange/stubs';

const asset = (altname: string) => ({ altname, decimals: 8 });
const pair = (base: string, quote: string) => ({
  altname: `${base}${quote}`,
  wsname: `${base}/${quote}`,
  base,
  quote,
  pair_decimals: 1,
  lot_decimals: 8,
  status: 'online',
});

describe('Kraken trades', () => {
  let exchange: KrakenExchange['exchange'];

  beforeAll(async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockReturnValue();
    const client = new KrakenExchange({
      userId: 1,
      accessKeyId: 1,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'the-key',
      secret: 'thesecretoftheuser000000',
    });
    exchange = client.exchange;
    fakeNetwork(exchange, {
      Assets: jsonAnswer({
        error: [],
        result: {
          XXBT: asset('XBT'),
          XETH: asset('ETH'),
          ETH2: asset('ETH2'),
          'ETH2.S': asset('ETH2.S'),
          'XBT.M': asset('XBT.M'),
          ZEUR: asset('EUR'),
          ZUSD: asset('USD'),
          MATIC: asset('MATIC'),
          'MATIC04.S': asset('MATIC04.S'),
          C98: asset('C98'),
          LUNA: asset('LUNA'),
          LUNA2: asset('LUNA2'),
        },
      }),
      AssetPairs: jsonAnswer({
        error: [],
        result: {
          ...(await (await krakenMarketAnswers.AssetPairs()).json()).result,
          XETHZEUR: pair('XETH', 'ZEUR'),
          'ETH2.SETH': pair('ETH2.S', 'XETH'),
          LUNA2EUR: pair('LUNA2', 'ZEUR'),
        },
      }),
    });
    await client.loadMarkets();
    log.mockRestore();
  });

  it.each([
    ['XXBT', 'BTC'],
    ['XBT', 'BTC'],
    ['XBT.M', 'BTC'],
    ['XBT.F', 'BTC'],
    ['ZEUR', 'EUR'],
    ['EUR.M', 'EUR'],
    ['ETH2', 'ETH'],
    ['ETH2.S', 'ETH'],
    ['ETH.B', 'ETH'],
    ['MATIC04.S', 'MATIC'],
    ['DOT28.S', 'DOT'],
    ['SOL.P', 'SOL'],
    // The digits are part of the name
    ['C98', 'C98'],
    ['C98.S', 'C98'],
    ['LUNA2.S', 'LUNA'],
    // Two coins that must not be mixed up
    ['LUNA2', 'LUNA'],
    ['LUNA', 'LUNC'],
    // Not known
    ['NEWCOIN', 'NEWCOIN'],
    ['ABCx', 'ABCx'],
    ['NEW.X', 'NEW.X'],
    ['EUR.HOLD', 'EUR.HOLD'],
  ])('should name the coin %s as %s', (name, expected) => {
    expect(toCoinName(exchange, name)).toBe(expected);
  });

  const read = (changes: object = {}, time = 1700000000703) =>
    toTradeValue(exchange, krakenTrade('O-1', 1700000000, changes), time);

  it('should read every field, and no amount through a JavaScript number', () => {
    const changes = {
      price: '12345678901234.123456789012345678',
      vol: '0.000000000000000001',
      type: 'sell',
    };
    const trade = read(changes) as any;

    expect(trade).toMatchObject({
      orderId: 'O-1',
      datetime: new Date(1700000000703),
      symbol: 'BTC/USD',
      base: 'BTC',
      quote: 'USD',
      side: 'SELL',
      feeCurrency: 'USD',
      rawData: krakenTrade('O-1', 1700000000, changes),
    });
    expect(
      ['price', 'amount', 'cost', 'fee'].map((name) => trade[name].toFixed()),
    ).toEqual([changes.price, changes.vol, '50', '0.05']);
  });

  it.each([
    ['XETHZEUR', 'ETH/EUR'],
    ['ETH2.SETH', 'ETH/ETH'],
    ['LUNA2EUR', 'LUNA/EUR'],
    // Not in the list
    ['EOSEUR', 'EOS/EUR'],
  ])('should name the pair %s as %s', (name, symbol) => {
    expect(read({ pair: name })).toMatchObject({ symbol });
  });

  it.each<[string, object, object]>([
    ['no fee', { fee: undefined }, { fee: null, feeCurrency: null }],
    ['no order', { ordertxid: undefined }, { orderId: null }],
    // As in Kraken's own sample
    ['a leverage but no margin', { leverage: '5' }, { symbol: 'BTC/USD' }],
  ])('should read a trade with %s', (_name, changes, expected) => {
    expect(read(changes)).toMatchObject(expected);
  });

  it.each([
    ['has a margin', { margin: '10.5' }],
    ['closes a position', { misc: 'other,closing' }],
    ['opened a position', { posstatus: 'closed' }],
    ['settles a position', { ordertype: 'settle position' }],
    ['has a margin and cannot be read', { margin: '1', price: '#5.0' }],
  ])('should tell a margin trade by this: it %s', (_name, changes) => {
    expect(read(changes)).toEqual({ isMargin: true });
  });

  it.each<[string, object, string]>([
    ['no margin field', { margin: undefined }, 'its margin cannot be read'],
    ['an odd price', { price: '#5.0' }, 'its price cannot be read'],
    ['no amount', { vol: undefined }, 'its amount cannot be read'],
    ['a negative cost', { cost: '-1' }, 'its cost is negative'],
    ['too large a price', { price: '1e18' }, 'its price cannot be stored'],
    ['an absurd exponent', { cost: '1e-99999' }, 'its cost cannot be stored'],
    [
      'too long an order id',
      { ordertxid: 'O'.repeat(257) },
      'its order id is too long',
    ],
    ['an odd side', { type: 'x' }, 'its side is not buy or sell'],
    [
      'a pair in doubt',
      { pair: 'EOSPYUSD' },
      'its pair is not a base and a quote currency',
    ],
    [
      'no pair',
      { pair: undefined },
      'its pair is not a base and a quote currency',
    ],
  ])('should not read a trade with %s', (_name, changes, unreadable) => {
    expect(read(changes)).toEqual({ unreadable });
  });

  it('should not read a trade without a date, or what is no trade', () => {
    expect(toTradeValue(exchange, krakenTrade('O-1', 0), undefined)).toEqual({
      unreadable: 'it has no date',
    });
    expect(toTradeValue(exchange, null, undefined)).toEqual({
      unreadable: 'it is not a trade',
    });
  });
});
