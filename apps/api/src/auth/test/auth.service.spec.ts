import * as argon from 'argon2';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '@auth/auth.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { UserService } from '@user/user.service';

// Made-up settings for the tests, whatever the environment holds
const TEST_JWT_SECRET = 'auth-service-spec-secret';
const TEST_JWT_EXPIRES_IN = '1h';
const config = {
  get: (name: string) =>
    ({ JWT_SECRET: TEST_JWT_SECRET, JWT_EXPIRES_IN: TEST_JWT_EXPIRES_IN })[
      name
    ],
} as unknown as ConfigService;

describe('AuthService', () => {
  const jwt = new JwtService({});
  const findFirst = jest.fn();
  const createUser = jest.fn();
  const prisma = { user: { findFirst } } as unknown as PrismaService;
  const userService = { createUser } as unknown as UserService;
  const service = new AuthService(prisma, jwt, userService, config);

  const email = 'someone@example.com';
  const password = 'the-password-1!';
  const user = (hash: string) => ({
    id: 12,
    email,
    hash,
    role: 'USER',
  });

  // Read a token back with the test secret: fails if it was signed with another
  const readToken = (token: string) =>
    jwt.verifyAsync<{
      sub: number;
      email: string;
      role: string;
      iat: number;
      exp: number;
    }>(token, { secret: TEST_JWT_SECRET });

  beforeEach(() => {
    findFirst.mockReset();
    createUser.mockReset();
  });

  describe('jwtSignup()', () => {
    it('creates the user with a hash of the password, not the password', async () => {
      createUser.mockImplementation(async (dto: { hash: string }) =>
        user(dto.hash),
      );

      await service.jwtSignup({ email, password });

      expect(createUser).toHaveBeenCalledTimes(1);
      const [dto] = createUser.mock.calls[0];
      expect(dto).toEqual({ email, hash: expect.any(String) });
      expect(dto).not.toHaveProperty('password');
      expect(dto.hash).not.toEqual(password);
      expect(dto.hash).not.toContain(password);
      await expect(argon.verify(dto.hash, password)).resolves.toBe(true);
    });

    it("returns a token signed with JWT_SECRET that carries the new user's id, email and role", async () => {
      createUser.mockImplementation(async (dto: { hash: string }) =>
        user(dto.hash),
      );

      const res = await service.jwtSignup({ email, password });

      expect(Object.keys(res)).toEqual(['access_token']);
      const payload = await readToken(res.access_token);
      expect(payload).toMatchObject({ sub: 12, email, role: 'USER' });
      // JWT_EXPIRES_IN is 1h
      expect(payload.exp - payload.iat).toBe(60 * 60);
    });
  });

  describe('jwtSignin()', () => {
    let hash: string;

    beforeAll(async () => {
      hash = await argon.hash(password);
    });

    it('looks the user up by email', async () => {
      findFirst.mockResolvedValue(user(hash));

      await service.jwtSignin({ email, password });

      expect(findFirst).toHaveBeenCalledWith({ where: { email } });
    });

    it('returns a token for the user when the password is right', async () => {
      findFirst.mockResolvedValue(user(hash));

      const res = await service.jwtSignin({ email, password });

      const payload = await readToken(res.access_token);
      expect(payload).toMatchObject({ sub: 12, email, role: 'USER' });
    });

    it('refuses an unknown email with 403 and no token', async () => {
      findFirst.mockResolvedValue(null);

      await expect(service.jwtSignin({ email, password })).rejects.toThrow(
        new ForbiddenException('Credentials incorrect'),
      );
    });

    it('refuses a wrong password with 403 and no token', async () => {
      findFirst.mockResolvedValue(user(hash));

      await expect(
        service.jwtSignin({ email, password: 'not-the-password' }),
      ).rejects.toThrow(new ForbiddenException('Credentials incorrect'));
    });
  });
});
