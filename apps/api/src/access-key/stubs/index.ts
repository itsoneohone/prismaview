import { faker } from '@faker-js/faker';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { CreateAccessKeyDto } from 'src/access-key/dto';
import { userStubStatic } from 'src/user/stubs';

export const CreateAccessKeyDtoStub = (
  key?: string,
  secret?: string,
): CreateAccessKeyDto => {
  return {
    name: faker.hacker.abbreviation(),
    key: key || faker.string.alphanumeric({ length: 24 }),
    secret: secret || faker.string.alphanumeric({ length: 24 }),
    exchange: ExchangeNameEnum.KRAKEN,
  };
};
export const createAccessKeyDtoStubStatic = CreateAccessKeyDtoStub();
export const createAccessKeyDtoStubStatic2 = CreateAccessKeyDtoStub();

export const AccessKeyStub = (userId?: number, dto?: CreateAccessKeyDto) => {
  return {
    name: dto?.name || faker.hacker.abbreviation(),
    key: dto?.key || faker.string.alphanumeric({ length: 24 }),
    secret: dto?.secret || faker.string.alphanumeric({ length: 24 }),
    exchange: dto?.exchange || ExchangeNameEnum.KRAKEN,
    userId: userId || 1,
    isDeleted: false,
  };
};
const _user = userStubStatic;
export const accessKeyStubStatic = AccessKeyStub(
  _user.id,
  createAccessKeyDtoStubStatic,
);
export const accessKeyStubStatic2 = AccessKeyStub(
  _user.id,
  createAccessKeyDtoStubStatic2,
);
export const accessKeyStubs = [accessKeyStubStatic, accessKeyStubStatic2];

// A made-up encryption key for the tests (the base64 of 32 bytes). Unit tests get no
// environment in CI, so specs that need a SecretCipherService build it with this key.
export const TEST_ACCESS_KEY_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
  'base64',
);
