import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { CreateAccessKeyDto } from 'src/access-key/dto';
import { PaginateDto, PaginateResultDto } from 'src/shared/dto';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import {
  preparePaginateResultDto,
  SEARCH_LIMIT,
} from 'src/shared/utils/search';
import { PrismaService } from 'src/prisma/prisma.service';
import { clearPVUserCache } from 'src/shared/cache';
import { ACCESS_KEY_ROUTE } from 'src/access-key/access-key.constants';
import { SecretCipherService } from 'src/access-key/secret-cipher.service';

@Injectable()
export class AccessKeyService {
  private readonly logger = new Logger(AccessKeyService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private cipher: SecretCipherService,
  ) {}

  /**
   * Clear the user's cached access key lists (GET /access-key, every page). A cache error is
   * logged, not thrown: the change in the database has already been made.
   *
   * @param userId - The ID of the user
   */
  async clearCachedApiKeys(userId: number): Promise<void> {
    try {
      await clearPVUserCache(this.cacheManager, userId, `/${ACCESS_KEY_ROUTE}`);
    } catch (err) {
      this.logger.error(
        `Could not clear the cached access key lists of user ${userId}`,
        err instanceof Error ? err.stack : err,
      );
    }
  }

  async getApiKeys(
    userId: number,
    paginate?: PaginateDto,
  ): Promise<PaginateResultDto> {
    if (!paginate) {
      paginate = {
        limit: SEARCH_LIMIT,
        offset: 0,
      };
    }

    const [accessKeys, count] = await Promise.all([
      this.prisma.accessKey.findMany({
        select: { id: true, name: true, key: true, exchange: true },
        where: {
          userId,
          isDeleted: false,
        },
        orderBy: {
          createdAt: 'desc',
        },
        take: paginate.limit,
        skip: paginate.offset,
      }),

      this.prisma.accessKey.count({
        where: {
          userId,
          isDeleted: false,
        },
      }),
    ]);

    return preparePaginateResultDto(accessKeys, count, paginate);
  }

  /**
   * Validate whether the API credentials are correct and do not provide broad permissions.
   *
   * @param dto CreateAccessKeyDto
   */
  async validateApiCredentials(userId: number, dto: CreateAccessKeyDto) {
    // Instantiate the right exchange instance
    const exchangeDto: GetExchangeDto = {
      key: dto.key,
      secret: dto.secret,
      exchange: ExchangeNameEnum[dto.exchange],
      userId,
      // The access key has not been created yet, pass a dummy ID
      accessKeyId: 1,
    };
    const exchange = ExchangeFactory.create(exchangeDto);

    // Ensure the provided API credentials are valid
    const areCredentialsValid = await exchange.validateCredentials();
    if (areCredentialsValid === false) {
      throw new ForbiddenException(
        'The provided API credentials are incorrect or you have not enabled websocket connections.',
      );
    }

    // Ensure the provided API credentials to not give access to sensitive user information
    const areApiCredentialsLimited =
      await exchange.validateCredentialLimitations();
    if (areApiCredentialsLimited === false) {
      throw new ForbiddenException(
        'The provided API credentials provide broad permissions.',
      );
    }
  }

  async createApiKey(
    userId: number,
    dto: CreateAccessKeyDto,
  ): Promise<AccessKey> {
    // The credential check uses the secret from the request; only the encrypted form is stored
    await this.validateApiCredentials(userId, dto);

    const accessKey = await this.prisma.accessKey.create({
      data: {
        ...dto,
        secret: this.cipher.encrypt(dto.secret),
        userId,
      },
    });
    delete accessKey.secret;
    delete accessKey.isDeleted;

    await this.clearCachedApiKeys(userId);

    return accessKey;
  }

  /**
   * Soft-delete one of the user's access keys. Returns nothing: the row holds the secret.
   *
   * @param userId - The ID of the user
   * @param id - The ID of the access key
   */
  async deleteApiKeyById(userId: number, id: number): Promise<void> {
    const accessKey = await this.prisma.accessKey.findFirst({
      where: { userId, id, isDeleted: false },
    });

    if (!accessKey) {
      throw new NotFoundException('Resource does not exist');
    }

    if (accessKey.userId !== userId) {
      throw new ForbiddenException('Access to resource unauthorized');
    }

    await this.prisma.accessKey.update({
      where: {
        id: id,
        userId,
      },
      data: {
        isDeleted: true,
      },
    });

    await this.clearCachedApiKeys(userId);
  }
}
