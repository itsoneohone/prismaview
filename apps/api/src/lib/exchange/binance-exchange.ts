import { ForbiddenException } from '@nestjs/common';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { binance } from 'ccxt';
import { Observable } from 'rxjs';
import { GetExchangeDto } from '@lib/exchange/dto';
import { BaseExchange } from '@lib/exchange/exchange.base';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

export class BinanceExchange extends BaseExchange {
  declare public exchange: binance;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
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
  async validateCredentials(): Promise<KeyCheckResult> {
    try {
      await this.exchange.fetchStatus();
    } catch (err) {
      // A PermissionDenied will be thrown if websockets are not enabled on the API credentials
      if (['AuthenticationError', 'PermissionDenied'].includes(err.name)) {
        return { status: 'wrongKey' };
      }
      throw new ForbiddenException(err);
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
      if (err.name === 'PermissionDenied') {
        return { status: 'accepted' };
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
