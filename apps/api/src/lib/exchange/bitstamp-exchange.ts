import { ExchangeNameEnum } from '@/generated/prisma/client';
import { bitstamp, ExchangeNotAvailable } from 'ccxt';
import { GetExchangeDto } from '@lib/exchange/dto';
import { BaseExchange } from '@lib/exchange/exchange.base';
import {
  classifyAndLog,
  KeyCheckResult,
  tryCall,
} from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

export class BitstampExchange extends BaseExchange {
  declare public exchange: bitstamp;
  declare public readonly rateLimit: number;
  declare public readonly fetchLimit: number;
  declare public readonly fetchDirection: FetchDirection;
  public readonly orderSyncMissing = true;
  constructor(exchangeDto: GetExchangeDto) {
    super(exchangeDto);
    this.name = ExchangeNameEnum.BITSTAMP;
    // Bitstamp rate limits: https://www.bitstamp.net/api/#section/Request-limits
    // 400 requests per second, capped at 10,000 requests every 10 mins
    this.rateLimit = 1500;
    this.fetchLimit = 1000;
    this.fetchDirection = FetchDirection.ASC;
    this.exchange = new bitstamp({
      apiKey: this.apiKey,
      secret: this.apiSecret,
      // Rate limit config
      enableRateLimit: true, // Enabled by default
      rateLimit: this.rateLimit,
    });

    // Enable debug mode to see the HTTP requests and responses in details
    // this.exchange.verbose = true;
  }

  protected async checkKey(): Promise<KeyCheckResult> {
    const outcome = await tryCall(async () => {
      const answer = await this.exchange.privatePostWebsocketsToken();
      if (!answer?.token) {
        throw new ExchangeNotAvailable('The answer holds no token');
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
}
