import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { JwtService } from '@nestjs/jwt';
import { Observable, isObservable, lastValueFrom } from 'rxjs';
import { AdminRoute, PublicRoute } from '@auth/decorators';
import { JwtGuard } from '@auth/guards/jwt.guard';
import { JwtStrategy } from '@auth/strategy/jwt.strategy';
import { UserService } from '@user/user.service';

// A made-up secret for the tests, whatever the environment holds
const TEST_JWT_SECRET = 'jwt-guard-spec-secret';
const config = {
  get: (name: string) => (name === 'JWT_SECRET' ? TEST_JWT_SECRET : undefined),
} as unknown as ConfigService;

// Routes with the metadata the guard reads
class RoutesController {
  @PublicRoute()
  publicRoute() {}

  userRoute() {}

  @AdminRoute()
  adminRoute() {}
}

@AdminRoute()
class AdminController {
  anyRoute() {}
}

type Route = 'publicRoute' | 'userRoute' | 'adminRoute';

describe('JwtGuard', () => {
  const jwt = new JwtService({});
  const users = {
    1: { id: 1, email: 'user@example.com', role: 'USER' },
    2: { id: 2, email: 'admin@example.com', role: 'ADMIN' },
  };
  const getUserById = jest.fn(async (id: number) => users[id] ?? null);
  const guard = new JwtGuard(new Reflector());

  // Registers the 'jwt' strategy with passport, as the AuthModule does
  new JwtStrategy(config, { getUserById } as unknown as UserService);

  const tokenFor = (sub: number, secret = TEST_JWT_SECRET) =>
    jwt.signAsync({ sub }, { secret, expiresIn: 60 });

  const contextFor = (
    request: Record<string, unknown>,
    controller: new () => object,
    handler: (...args: unknown[]) => unknown,
  ) =>
    new ExecutionContextHost(
      [request, {}, () => undefined],
      controller as never,
      handler,
    );

  // Run the guard and always get a promise back
  const run = async (
    request: Record<string, unknown>,
    route: Route,
  ): Promise<boolean> => {
    const res = guard.canActivate(
      contextFor(request, RoutesController, RoutesController.prototype[route]),
    );
    return isObservable(res)
      ? lastValueFrom(res as Observable<boolean>)
      : await res;
  };

  const requestWith = (token?: string) => ({
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  beforeEach(() => {
    getUserById.mockClear();
  });

  it('lets anyone into a public route without a token', async () => {
    await expect(run(requestWith(), 'publicRoute')).resolves.toBe(true);
    expect(getUserById).not.toHaveBeenCalled();
  });

  it('refuses a request without a token with 401', async () => {
    await expect(run(requestWith(), 'userRoute')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses a token signed with another secret with 401', async () => {
    const token = await tokenFor(1, 'another-secret');

    await expect(run(requestWith(token), 'userRoute')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('lets a signed-in user in and puts the user on the request', async () => {
    const request: Record<string, unknown> = requestWith(await tokenFor(1));

    await expect(run(request, 'userRoute')).resolves.toBe(true);
    expect(request.user).toEqual(users[1]);
  });

  it('refuses a signed-in user who is not an admin on an admin route with 403', async () => {
    const token = await tokenFor(1);

    await expect(run(requestWith(token), 'adminRoute')).rejects.toThrow(
      new ForbiddenException('Reserved for admins.'),
    );
  });

  it('lets an admin into an admin route', async () => {
    const token = await tokenFor(2);

    await expect(run(requestWith(token), 'adminRoute')).resolves.toBe(true);
  });

  it('reads the admin-only setting from the controller too', async () => {
    const token = await tokenFor(1);
    const res = guard.canActivate(
      contextFor(
        requestWith(token),
        AdminController,
        AdminController.prototype.anyRoute,
      ),
    );

    await expect(
      lastValueFrom(res as Observable<boolean>),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
