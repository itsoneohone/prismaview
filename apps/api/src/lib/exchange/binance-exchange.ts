import { ExchangeNameEnum } from '@/generated/prisma/client';
import { binance, ExchangeNotAvailable } from 'ccxt';
import { Observable } from 'rxjs';
import { BINANCE_CALLS } from '@lib/exchange/allowed-calls';
import { GetExchangeDto } from '@lib/exchange/dto';
import { BaseExchange } from '@lib/exchange/exchange.base';
import { guardClient } from '@lib/exchange/shared/guarded-client';
import {
  KeyCheckResult,
  logKeyCheckLine,
  tryCall,
} from '@lib/exchange/shared/key-check';
import { FetchDirection } from '@shared/constants/price';

/**
 * The permissions of a Binance key that must be off, by their field in Binance's answer
 * (developers.binance.com/docs/wallet/account/api-key-permission, read 2026-12-23).
 *
 * The names are not from those docs, and may differ from the labels of Binance's API
 * management page. So the field is shown next to each name, to leave no doubt.
 */
/** The one permission that must be on */
const READING = { field: 'enableReading', name: 'Enable Reading' } as const;

const MUST_BE_OFF = {
  enableWithdrawals: 'Enable Withdrawals',
  enableInternalTransfer: 'Enable Internal Transfer',
  permitsUniversalTransfer: 'Permits Universal Transfer',
  enableSpotAndMarginTrading: 'Enable Spot & Margin Trading',
  enableMargin: 'Enable Margin Loan, Repay & Transfer',
  enableFutures: 'Enable Futures',
  enableVanillaOptions: 'Enable European Options',
  enablePortfolioMarginTrading: 'Enable Portfolio Margin Trading',
  enableFixApiTrade: 'Enable FIX API Trading',
};

/**
 * Log each permission that the key check reads, with what Binance says of it, so that the log
 * explains a refused key as it does for the exchanges checked with trial calls. Only true or
 * false is shown, never another value.
 */
const logPermissions = (restrictions: Record<string, unknown>) => {
  const checks: [field: string, name: string, mustBeOn: boolean][] = [
    [READING.field, READING.name, true],
    ...Object.entries(MUST_BE_OFF).map(
      ([field, name]): [string, string, boolean] => [field, name, false],
    ),
  ];
  checks.forEach(([field, name, mustBeOn], index) => {
    const value = restrictions[field];
    let answer: string;
    if (typeof value === 'boolean') {
      answer = `Binance says ${value}`;
    } else if (field in restrictions) {
      answer = 'Binance gives neither true nor false';
    } else {
      answer = 'Binance does not give it';
    }
    logKeyCheckLine(
      `Check ${index + 1} of ${checks.length}: "${name} (${field})" must be ${mustBeOn ? 'on' : 'off'}`,
      answer,
      value === mustBeOn,
    );
  });
};

const GuardedBinance = guardClient(binance, BINANCE_CALLS);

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
    this.exchange = new GuardedBinance({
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
   * Check that the key can read and do nothing else. Binance says so itself, in one call that
   * needs a valid key and signature, so the call also proves that the key works.
   *
   * Only the boolean `false` counts as off, and only `true` as on for reading: a field that
   * is missing or odd refuses the key. `enableFixReadOnly` only reads, so it may be either.
   */
  protected async checkKey(): Promise<KeyCheckResult> {
    let restrictions: Record<string, unknown> = {};
    const outcome = await tryCall(async () => {
      // A raw call of ccxt: it does not load the markets first
      restrictions = await this.exchange.sapiGetAccountApiRestrictions();
      // Without a single permission in it, the answer says nothing about the key
      if (
        !this.exchange.isDictionary(restrictions) ||
        ![READING.field, ...Object.keys(MUST_BE_OFF)].some(
          (field) => field in restrictions,
        )
      ) {
        throw new ExchangeNotAvailable('The answer holds no permissions');
      }
    });
    if (outcome === 'unreachable') {
      return { status: 'unreachable' };
    }
    if (outcome === 'badRequest') {
      return { status: 'appError' };
    }
    if (outcome !== 'success') {
      return { status: 'wrongKey' };
    }
    logPermissions(restrictions);

    const permissions = Object.entries(MUST_BE_OFF)
      .filter(([field]) => restrictions[field] !== false)
      .map(([field, name]) => `${name} (${field})`);
    if (permissions.length > 0) {
      return { status: 'tooBroad', permissions };
    }
    if (restrictions[READING.field] !== true) {
      return {
        status: 'cannotReadTrades',
        permission: `${READING.name} (${READING.field})`,
      };
    }
    return { status: 'accepted' };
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
  syncOrders(
    _startDateObj: Date,
    _endDateObj: Date,
    _onPage?: () => void,
  ): Observable<any> {
    throw new Error(`Implementation missing`);
  }
}
