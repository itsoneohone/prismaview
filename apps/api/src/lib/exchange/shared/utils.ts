import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import { CryptoExchange } from 'src/lib/exchange/types';

/**
 * Use an access key credentials to instantiate the right CryptoExchange class
 *
 * The stored secret is encrypted, so the caller decrypts it and passes the plain secret.
 *
 * @param accessKey AccessKey (its stored `secret` is not used)
 * @param secret The decrypted secret of the access key
 * @returns
 */
export function getCryptoExchange(
  accessKey: Pick<AccessKey, 'id' | 'userId' | 'key' | 'exchange'>,
  secret: string,
): CryptoExchange {
  const dto: GetExchangeDto = {
    accessKeyId: accessKey.id,
    userId: accessKey.userId,
    key: accessKey.key,
    secret,
    exchange: ExchangeNameEnum[accessKey.exchange],
  };
  return ExchangeFactory.create(dto);
}

/**
 * Use an exchange name to check if it's supported.
 *
 * @param exchangeName
 * @returns
 */
export function isSupportedExchange(exchangeName: string): boolean {
  return Object.keys(ExchangeNameEnum).indexOf(exchangeName) > -1;
}
