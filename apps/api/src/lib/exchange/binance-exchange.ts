import { ExchangeNameEnum } from '@/generated/prisma/client';
import { binance, ExchangeNotAvailable } from 'ccxt';
import { Observable } from 'rxjs';
import { GetExchangeDto } from '@lib/exchange/dto';
import { BaseExchange } from '@lib/exchange/exchange.base';
import {
  classifyAndLog,
  KeyCheckResult,
  tryCall,
} from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

export class BinanceExchange extends BaseExchange {
  declare public exchange: binance;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
  public readonly orderSyncMissing = true;
  constructor(exchangeDto: GetExchangeDto) {
    super(exchangeDto);
    this.name = ExchangeNameEnum.BINANCE;
    // Respect the exchange's rate limits (https://binance-docs.github.io/apidocs/spot/en/#limits)
    this.rateLimit = 3000;
    this.fetchLimit = 500;
    this.fetchDirection = FetchDirection.ASC;
    this.exchange = new binance({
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
   * Send a sample request to ensure that the provided credentials are correct.
   */
  protected async checkKey(): Promise<KeyCheckResult> {
    const outcome = await tryCall(async () => {
      const { status } = await this.exchange.fetchStatus();
      // Binance reports maintenance as a normal answer, so ccxt does not throw. No status at
      // all means that the answer is not Binance's
      if (status !== 'ok') {
        throw new ExchangeNotAvailable('Binance does not report that it is up');
      }
    });
    if (outcome === 'unreachable') {
      return { status: 'unreachable' };
    }
    if (outcome !== 'success') {
      return { status: 'wrongKey' };
    }

    return this.validateCredentialLimitations();
  }

  /**
   * Ensure that the provided credentials do not have access to sensitive information.
   *
   * The `fetchBalance` fn should throw an error.
   */
  private async validateCredentialLimitations(): Promise<KeyCheckResult> {
    try {
      // It should throw an error
      // Actually the most strict API key permission in Binance (read-only), allows reading the balance of the user.
      // @todo: Pick another fn that is not allowed with read-only permissions.
      await this.exchange.fetchBalance();

      // These credentials should not be accepted
      return { status: 'tooBroad', permissions: [] };
    } catch (err) {
      const kind = classifyAndLog(err);
      if (kind === 'denied') {
        return { status: 'accepted' };
      }
      if (kind === 'unreachable') {
        return { status: 'unreachable' };
      }
      throw new Error(err, { cause: err });
    }
  }

  private _fetchClosedOrders(
    /* eslint-disable @typescript-eslint/no-unused-vars */
    _startDateObj: Date,
    _endDateObj: Date,
    _ofs: number,
  ) {
    throw new Error(`Implementation missing`);
  }

  /**
   * Sync the orders of a user with his exchange account
   */
  /* eslint-disable @typescript-eslint/no-unused-vars */
  syncOrders(_startDateObj: Date, _endDateObj: Date): Observable<any> {
    throw new Error(`Implementation missing`);
  }
}
