import { Logger } from '@nestjs/common';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { toLedgerValue } from '@lib/exchange/shared/kraken-ledger';
import {
  fakeNetwork,
  krakenLedgerRow,
  krakenMarketAnswers,
} from '@lib/exchange/stubs';

describe('Kraken ledger rows', () => {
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
    fakeNetwork(exchange, krakenMarketAnswers);
    await client.loadMarkets();
    log.mockRestore();
  });

  const read = (changes: object = {}, time = 1700000000703) =>
    toLedgerValue(exchange, krakenLedgerRow(1700000000.703, changes), time);

  it('should be read as received, and no amount through a JavaScript number', () => {
    const changes = {
      type: 'trade',
      subtype: 'tradespot',
      asset: 'XXBT',
      amount: '-12345678901234.123456789012345678',
      fee: '0.000000000000000001',
    };
    const row = read(changes) as any;

    expect(row).toMatchObject({
      refid: 'RAAAAA-BBBBB-CCCCCC',
      datetime: new Date(1700000000703),
      type: 'trade',
      subtype: 'tradespot',
      currency: 'BTC',
      exchangeCurrency: 'XXBT',
    });
    expect(row.amount.toFixed()).toBe(changes.amount);
    expect(row.fee.toFixed()).toBe(changes.fee);
    expect(row.rawData).toEqual(krakenLedgerRow(1700000000.703, changes));
  });

  it.each<[string, object, object]>([
    ['an unknown type', { type: 'new type' }, { type: 'new type' }],
    [
      'a very long unknown subtype',
      { subtype: 'x'.repeat(1000) },
      { subtype: 'x'.repeat(1000) },
    ],
    [
      'an unknown coin',
      { asset: 'NEWCOIN.X' },
      { currency: 'NEWCOIN.X', exchangeCurrency: 'NEWCOIN.X' },
    ],
    [
      'a very long unknown coin',
      { asset: 'X'.repeat(100) },
      { currency: 'X'.repeat(100) },
    ],
    [
      'a coin in another wallet',
      { asset: 'XBT.M' },
      { currency: 'BTC', exchangeCurrency: 'XBT.M' },
    ],
    [
      'no type and no reference id',
      { type: undefined, subtype: undefined, refid: null },
      { type: null, subtype: null, refid: null },
    ],
    ['no fee', { fee: undefined }, { fee: null }],
  ])('should be read with %s', (_name, changes, expected) => {
    expect(read(changes)).toMatchObject(expected);
  });

  it('should hold no field that Kraken adds, as it could be a wallet address', () => {
    const { rawData } = read({ address: 'made-up-address' }) as any;

    expect(rawData).toEqual(krakenLedgerRow(1700000000.703));
  });

  it.each<[string, object, string]>([
    ['no coin', { asset: undefined }, 'it has no coin'],
    ['no amount', { amount: undefined }, 'its amount cannot be read'],
    ['an odd fee', { fee: '#5.0' }, 'its fee cannot be read'],
    ['too large an amount', { amount: '-1e18' }, 'its amount cannot be stored'],
    [
      'too long a reference id',
      { refid: 'R'.repeat(257) },
      'its reference id is too long',
    ],
  ])('should be unreadable with %s', (_name, changes, unreadable) => {
    expect(read(changes)).toEqual({ unreadable });
  });

  it('should be unreadable without a date, or if it is no row', () => {
    expect(toLedgerValue(exchange, krakenLedgerRow(0), undefined)).toEqual({
      unreadable: 'it has no date',
    });
    expect(toLedgerValue(exchange, 'text', 1)).toEqual({
      unreadable: 'it is not a ledger row',
    });
  });
});
