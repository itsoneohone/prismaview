import { BadGatewayException, ForbiddenException } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { AccessKeyService } from '@access-key/access-key.service';
import { CreateAccessKeyDto } from '@access-key/dto';
import {
  TEST_ACCESS_KEY_ENCRYPTION_KEY,
  accessKeyStubStatic,
  createAccessKeyDtoStubStatic,
} from '@access-key/stubs';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import {
  ACCESS_KEY_ENCRYPTION_KEY,
  decryptSecret,
  parseEncryptionKey,
} from '@access-key/secret-cipher';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';
import { CryptoExchange } from '@lib/exchange/types';
import { PaginateDto, PaginateResultDto } from '@shared/dto';
import { PrismaService } from '@prismaModule/prisma.service';
import { userStubStatic } from '@user/stubs';
import { SEARCH_LIMIT, preparePaginateResultDto } from '@shared/utils/search';

jest.mock('../../prisma/prisma.service.ts');

describe('AccessKeyService', () => {
  const user = userStubStatic;
  let service: AccessKeyService;
  let prismaService: PrismaService;
  let validateApiCredentialsSpy;
  // The service clears the user's cached access key lists after a change
  const cacheManager = {
    get: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    mdel: jest.fn().mockResolvedValue(true),
  };
  // What a failing cache does (e.g. Redis answers READONLY): every call rejects
  const failCache = () => {
    const error = new Error(
      'READONLY You cannot write against a read only replica.',
    );
    cacheManager.get.mockRejectedValueOnce(error);
    cacheManager.set.mockRejectedValueOnce(error);
    cacheManager.mdel.mockRejectedValueOnce(error);
  };
  const resetCache = () => {
    cacheManager.get.mockReset().mockResolvedValue(undefined);
    cacheManager.set.mockReset().mockResolvedValue(undefined);
    cacheManager.mdel.mockReset().mockResolvedValue(true);
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        PrismaService,
        AccessKeyService,
        { provide: CACHE_MANAGER, useValue: cacheManager },
        // Built with the test key, whatever the environment holds
        {
          provide: SecretCipherService,
          useValue: new SecretCipherService({
            get: (name: string) =>
              name === ACCESS_KEY_ENCRYPTION_KEY
                ? TEST_ACCESS_KEY_ENCRYPTION_KEY
                : undefined,
          } as unknown as ConfigService),
        },
      ],
      imports: [ConfigModule.forRoot()],
    }).compile();

    service = module.get(AccessKeyService);
    prismaService = module.get(PrismaService);
  });

  it('bootstrap', () => {
    expect(service).toBeDefined();
  });

  describe('createApiKey() with a key the exchange check refuses', () => {
    const refuse = (result: KeyCheckResult) =>
      jest.spyOn(ExchangeFactory, 'create').mockReturnValue({
        validateCredentials: async () => result,
      } as unknown as CryptoExchange);

    beforeEach(() => {
      (prismaService.accessKey.create as jest.Mock).mockClear();
    });

    it.each<[string, KeyCheckResult, string]>([
      ['a wrong key', { status: 'wrongKey' }, 'did not accept'],
      [
        'a key that cannot read trades',
        { status: 'cannotReadTrades', permission: 'Query closed orders' },
        'Query closed orders',
      ],
      [
        'a key that can do more',
        { status: 'tooBroad', permissions: ['Query Funds', 'Withdraw'] },
        '"Query Funds", "Withdraw"',
      ],
    ])(
      'should answer 403 and store nothing for %s',
      async (_, result, text) => {
        const createSpy = refuse(result);

        const error = await service
          .createApiKey(user.id, { ...createAccessKeyDtoStubStatic })
          .catch((err) => err);
        createSpy.mockRestore();

        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.message).toContain(text);
        expect(error.message).toContain('"Exchange key permissions"');
        expect(error.message).not.toMatch(/websocket/i);
        expect(prismaService.accessKey.create).not.toHaveBeenCalled();
      },
    );

    it('should answer 502 and store nothing if the exchange cannot be reached', async () => {
      const createSpy = refuse({ status: 'unreachable' });

      const error = await service
        .createApiKey(user.id, { ...createAccessKeyDtoStubStatic })
        .catch((err) => err);
      createSpy.mockRestore();

      expect(error).toBeInstanceOf(BadGatewayException);

      expect(prismaService.accessKey.create).not.toHaveBeenCalled();
    });
  });

  describe('createApiKey()', () => {
    // Use the static stubs used for auto mocking the prisma service
    const accessKeyDto: CreateAccessKeyDto = createAccessKeyDtoStubStatic;
    const accessKeyStub = accessKeyStubStatic;
    let accessKey;

    // The secret of the request, kept before the call so a change to the DTO would show
    const plainSecret = accessKeyDto.secret;
    const dtoBefore = { ...accessKeyDto };

    beforeAll(async () => {
      resetCache();
      (prismaService.accessKey.create as jest.Mock).mockClear();
      validateApiCredentialsSpy = jest
        .spyOn(service, 'validateApiCredentials')
        .mockResolvedValue();

      accessKey = await service.createApiKey(user.id, accessKeyDto);
    });

    afterAll(() => {
      validateApiCredentialsSpy.mockRestore();
    });

    it('should call prismaService.accessKeys.create()', () => {
      expect(prismaService.accessKey.create).toHaveBeenCalled();
      expect(prismaService.accessKey.create).toHaveBeenCalledWith({
        data: {
          ...accessKeyDto,
          // Encrypted with a random IV: checked below
          secret: expect.any(String),
          userId: user.id,
        },
      });
      expect(prismaService.accessKey.create).toHaveReturnedWith(accessKeyStub);
    });
    it('should store the secret encrypted, not as given', () => {
      const stored: string = (prismaService.accessKey.create as jest.Mock).mock
        .calls[0][0].data.secret;

      expect(stored).not.toEqual(plainSecret);
      expect(stored).not.toContain(plainSecret);
      expect(
        decryptSecret(
          stored,
          parseEncryptionKey(TEST_ACCESS_KEY_ENCRYPTION_KEY),
        ),
      ).toEqual(plainSecret);
    });
    it('should check the credentials with the plain secret and leave the DTO as it was', () => {
      expect(validateApiCredentialsSpy).toHaveBeenCalledWith(
        user.id,
        expect.objectContaining({ secret: plainSecret }),
      );
      expect(accessKeyDto).toEqual(dtoBefore);
    });
    it('should not return the secret', () => {
      expect(accessKey).not.toHaveProperty('secret');
    });
    it('should create an API key', () => {
      expect(accessKey).toMatchObject(accessKeyStub);
    });
    it("should clear the user's cached access key lists", () => {
      expect(cacheManager.set).toHaveBeenCalledWith(
        `pv-cache-gen:user-${user.id}:/access-key`,
        expect.any(String),
      );
    });

    describe('when the cache fails', () => {
      afterAll(() => {
        resetCache();
      });

      it('should still return the created API key', async () => {
        failCache();
        const spy = jest
          .spyOn(service, 'validateApiCredentials')
          .mockResolvedValue();

        await expect(
          service.createApiKey(user.id, accessKeyDto),
        ).resolves.toMatchObject(accessKeyStub);

        spy.mockRestore();
      });
    });
  });

  describe('getApiKeys()', () => {
    let accessKeysRes: PaginateResultDto;
    let accessKeys;

    describe('when called without a PaginateDto', () => {
      const paginateDto: PaginateDto = {
        limit: SEARCH_LIMIT,
        offset: 0,
      };

      beforeAll(async () => {
        accessKeysRes = await service.getApiKeys(user.id);
        accessKeys = accessKeysRes.data;

        // Fn getApiKeys is expected to return the following result
        preparePaginateResultDto(accessKeys, accessKeys.length, paginateDto);
      });

      it('should call prismaService.accessKeys.findMany()', () => {
        const prismaFn = prismaService.accessKey.findMany;
        expect(prismaFn).toHaveBeenCalled();
        expect(prismaFn).toHaveBeenCalledWith({
          select: { id: true, name: true, key: true, exchange: true },
          where: {
            userId: user.id,
            isDeleted: false,
          },
          orderBy: {
            createdAt: 'desc',
          },
          take: SEARCH_LIMIT,
          skip: 0,
        });
        expect(prismaFn).toHaveReturnedWith(accessKeys);
      });

      it('should call prismaService.accessKeys.count()', () => {
        const prismaFn = prismaService.accessKey.count;
        expect(prismaFn).toHaveBeenCalled();
        expect(prismaFn).toHaveBeenCalledWith({
          where: {
            userId: user.id,
            isDeleted: false,
          },
        });
        expect(prismaFn).toHaveReturnedWith(accessKeys.length);
      });

      it('should return the Api keys of the user', () => {
        expect(accessKeysRes.data).toMatchObject(accessKeys);
        expect(accessKeysRes.count).toEqual(accessKeys.length);
        expect(accessKeysRes.hasMore).toEqual(false);
      });
    });

    describe('when called with a PaginateDto', () => {
      const paginateDto: PaginateDto = {
        limit: SEARCH_LIMIT,
        offset: 0,
      };

      beforeAll(async () => {
        accessKeysRes = await service.getApiKeys(user.id, paginateDto);
        accessKeys = accessKeysRes.data;
        // Fn getApiKeys is expected to return the following result
        preparePaginateResultDto(accessKeys, accessKeys.length, paginateDto);
      });

      it('should call prismaService.accessKeys.findMany()', () => {
        const prismaFn = prismaService.accessKey.findMany;
        expect(prismaFn).toHaveBeenCalled();
        expect(prismaFn).toHaveBeenCalledWith({
          select: { id: true, name: true, key: true, exchange: true },
          where: {
            userId: user.id,
            isDeleted: false,
          },
          orderBy: {
            createdAt: 'desc',
          },
          take: paginateDto.limit,
          skip: paginateDto.offset,
        });
        expect(prismaFn).toHaveReturnedWith(accessKeys);
      });

      it('should call prismaService.accessKeys.count()', () => {
        const prismaFn = prismaService.accessKey.count;
        expect(prismaFn).toHaveBeenCalled();
        expect(prismaFn).toHaveBeenCalledWith({
          where: {
            userId: user.id,
            isDeleted: false,
          },
        });
        expect(prismaFn).toHaveReturnedWith(accessKeys.length);
      });

      it('should return the Api keys of the user', () => {
        expect(accessKeysRes.data).toMatchObject(accessKeys);
        expect(accessKeysRes.count).toEqual(accessKeys.length);
        expect(accessKeysRes.hasMore).toEqual(false);
      });
    });
  });

  describe('deleteApiKeyById()', () => {
    // A random Id is used. It doesn't matter because everything is mocked
    const accessKeyId = 1;
    // Same as the deletedAccessKey, but with `isDeleted = false`
    const accessKey = accessKeyStubStatic;
    let deletedAccessKey;

    beforeAll(async () => {
      resetCache();
      deletedAccessKey = await service.deleteApiKeyById(user.id, accessKeyId);
    });

    it('should call prismaService.accessKeys.findFirst()', async () => {
      const prismaFn = prismaService.accessKey.findFirst;

      expect(prismaFn).toHaveBeenCalled();
      expect(prismaFn).toHaveBeenCalledWith({
        where: {
          userId: user.id,
          id: accessKeyId,
          isDeleted: false,
        },
      });
      expect(prismaFn).toHaveReturned();
      await expect(prismaFn).toHaveReturnedWith(accessKey);
    });

    it('should call prismaService.accessKeys.update()', () => {
      const prismaFn = prismaService.accessKey.update;

      expect(prismaFn).toHaveBeenCalled();
      expect(prismaFn).toHaveBeenCalledWith({
        where: {
          userId: user.id,
          id: accessKeyId,
        },
        data: {
          isDeleted: true,
        },
      });
      expect(prismaFn).toHaveReturnedWith(
        expect.objectContaining({ isDeleted: true }),
      );
    });

    it('should return nothing, so not the secret', () => {
      expect(deletedAccessKey).toBeUndefined();
    });

    it("should clear the user's cached access key lists", () => {
      expect(cacheManager.set).toHaveBeenCalledWith(
        `pv-cache-gen:user-${user.id}:/access-key`,
        expect.any(String),
      );
    });

    describe('when the cache fails', () => {
      afterAll(() => {
        resetCache();
      });

      it('should still delete the API key', async () => {
        failCache();
        (prismaService.accessKey.update as jest.Mock).mockClear();

        await expect(
          service.deleteApiKeyById(user.id, accessKeyId),
        ).resolves.toBeUndefined();
        expect(prismaService.accessKey.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { isDeleted: true } }),
        );
      });
    });
  });
});
