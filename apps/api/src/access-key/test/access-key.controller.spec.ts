import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { AccessKeyController } from '@access-key/access-key.controller';
import { AccessKeyService } from '@access-key/access-key.service';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { CryptoExchange } from '@lib/exchange/types';
import { PrismaService } from '@prismaModule/prisma.service';

type Row = Record<string, unknown>;

describe('AccessKeyController', () => {
  const userId = 42;
  const plainSecret = 'controller-spec-plain-secret';

  // A stand-in for Prisma that keeps rows and, like Prisma, returns only the
  // selected fields when a query has a `select`
  const rows: Row[] = [];
  const pick = (row: Row, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(Object.entries(row).filter(([f]) => select[f]))
      : { ...row };
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([f, v]) => row[f] === v);
  const prisma = {
    accessKey: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = {
          id: rows.length + 1,
          isDeleted: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        rows.push(row);
        return { ...row };
      }),
      findMany: jest.fn(
        async (args: { where: Row; select?: Record<string, boolean> }) =>
          rows
            .filter((r) => matches(r, args.where))
            .map((r) => pick(r, args.select)),
      ),
      count: jest.fn(
        async (args: { where: Row }) =>
          rows.filter((r) => matches(r, args.where)).length,
      ),
      findFirst: jest.fn(async (args: { where: Row }) => {
        const row = rows.find((r) => matches(r, args.where));
        return row ? { ...row } : null;
      }),
      update: jest.fn(async (args: { where: Row; data: Row }) => {
        const row = rows.find((r) => matches(r, args.where));
        Object.assign(row, args.data);
        return { ...row };
      }),
    },
  };
  const cacheManager = {
    get: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    mdel: jest.fn().mockResolvedValue(true),
  };
  let controller: AccessKeyController;
  let createSpy: jest.SpyInstance;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AccessKeyController],
      providers: [
        AccessKeyService,
        { provide: PrismaService, useValue: prisma },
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
    }).compile();

    controller = module.get(AccessKeyController);
    // No exchange is reached: the credentials check gets a stub client
    createSpy = jest.spyOn(ExchangeFactory, 'create').mockReturnValue({
      validateCredentials: async () => true,
      validateCredentialLimitations: async () => true,
    } as unknown as CryptoExchange);
  });

  afterAll(() => {
    createSpy.mockRestore();
  });

  it('returns the secret in no response: create, list and delete', async () => {
    const created = await controller.createApiKey(userId, {
      name: 'my key',
      key: 'the-exchange-key',
      secret: plainSecret,
      exchange: ExchangeNameEnum.KRAKEN,
    });
    const listed = await controller.getApiKeys(userId, {
      limit: 10,
      offset: 0,
    });
    const deleted = await controller.deleteApiKeyById(userId, created.id);

    // The key was stored, with its secret encrypted
    expect(rows).toHaveLength(1);
    const storedSecret = rows[0].secret as string;
    expect(storedSecret).toEqual(expect.any(String));
    expect(storedSecret).not.toEqual(plainSecret);

    expect(created).not.toHaveProperty('secret');
    expect(listed.data).toHaveLength(1);
    for (const key of listed.data) {
      expect(key).not.toHaveProperty('secret');
    }
    for (const response of [created, listed, deleted]) {
      const body = JSON.stringify(response ?? null);
      expect(body).not.toContain(plainSecret);
      expect(body).not.toContain(storedSecret);
    }
  });
});
