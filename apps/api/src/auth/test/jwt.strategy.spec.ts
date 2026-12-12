import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { JwtStrategy } from '@auth/strategy/jwt.strategy';
import { UserService } from '@user/user.service';

// A made-up secret for the tests, whatever the environment holds
const TEST_JWT_SECRET = 'jwt-strategy-spec-secret';
const config = {
  get: (name: string) => (name === 'JWT_SECRET' ? TEST_JWT_SECRET : undefined),
} as unknown as ConfigService;

type Outcome =
  | { result: 'success'; user: unknown }
  | { result: 'fail' }
  | { result: 'error'; err: unknown };

describe('JwtStrategy', () => {
  const jwt = new JwtService({});
  const serializedUser = { id: 12, email: 'someone@example.com', role: 'USER' };
  const getUserById = jest.fn();
  const userService = { getUserById } as unknown as UserService;
  let strategy: JwtStrategy;

  // Run the strategy as passport does, and report what it decided
  const authenticate = (headers: Record<string, string>) =>
    new Promise<Outcome>((resolve) => {
      const s = strategy as unknown as {
        success: (user: unknown) => void;
        fail: () => void;
        error: (err: unknown) => void;
        authenticate: (req: unknown, options: unknown) => void;
      };
      s.success = (user) => resolve({ result: 'success', user });
      s.fail = () => resolve({ result: 'fail' });
      s.error = (err) => resolve({ result: 'error', err });
      s.authenticate({ headers }, {});
    });

  const tokenFor = (sub: number, secret = TEST_JWT_SECRET, expiresIn = 60) =>
    jwt.signAsync(
      { sub, email: serializedUser.email, role: 'USER' },
      { secret, expiresIn },
    );

  beforeEach(() => {
    getUserById.mockReset();
    strategy = new JwtStrategy(config, userService);
  });

  describe('validate()', () => {
    it('returns the user of the id in the token', async () => {
      getUserById.mockResolvedValue(serializedUser);

      await expect(
        strategy.validate({ sub: 12, email: serializedUser.email }),
      ).resolves.toEqual(serializedUser);
      expect(getUserById).toHaveBeenCalledWith(12);
    });
  });

  describe('authenticate()', () => {
    it('accepts a bearer token signed with JWT_SECRET and sets the user from the database', async () => {
      getUserById.mockResolvedValue(serializedUser);
      const token = await tokenFor(12);

      await expect(
        authenticate({ authorization: `Bearer ${token}` }),
      ).resolves.toEqual({ result: 'success', user: serializedUser });
      expect(getUserById).toHaveBeenCalledWith(12);
    });

    it('refuses a request without a token', async () => {
      await expect(authenticate({})).resolves.toEqual({ result: 'fail' });
      expect(getUserById).not.toHaveBeenCalled();
    });

    it('refuses a token signed with another secret', async () => {
      const token = await tokenFor(12, 'another-secret');

      await expect(
        authenticate({ authorization: `Bearer ${token}` }),
      ).resolves.toEqual({ result: 'fail' });
      expect(getUserById).not.toHaveBeenCalled();
    });

    it('refuses an expired token', async () => {
      const token = await tokenFor(12, TEST_JWT_SECRET, -10);

      await expect(
        authenticate({ authorization: `Bearer ${token}` }),
      ).resolves.toEqual({ result: 'fail' });
      expect(getUserById).not.toHaveBeenCalled();
    });

    it('refuses a token whose user no longer exists', async () => {
      getUserById.mockResolvedValue(null);
      const token = await tokenFor(99);

      await expect(
        authenticate({ authorization: `Bearer ${token}` }),
      ).resolves.toEqual({ result: 'fail' });
      expect(getUserById).toHaveBeenCalledWith(99);
    });
  });
});
