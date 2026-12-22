import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '@prismaModule/prisma.module';
import { PrismaService } from '@prismaModule/prisma.service';
import { AuthModule } from '@auth/auth.module';
import { AuthService } from '@auth/auth.service';
import { JwtStrategy } from '@auth/strategy/jwt.strategy';
import { UserModule } from '@user/user.module';
import { UserService } from '@user/user.service';
import { CommandsModule } from '@commands/commands.module';
import { PriceCommand } from '@commands/price.command';
import { PriceModule } from '@price/price.module';
import { PriceService } from '@price/price.service';
import { CommandRunnerModule } from 'nest-commander';

// Each service is provided by the module that owns it only: a module that uses
// it imports the owning module and gets that module's instance, not a second
// one of its own. The database is never reached: PrismaService is replaced.
describe('Module providers', () => {
  const compile = (imports: unknown[]) =>
    Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_SECRET: 'module-providers-test-secret' })],
        }),
        PrismaModule,
        ...(imports as never[]),
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();

  describe('UserService', () => {
    let moduleRef: TestingModule;

    beforeAll(async () => {
      moduleRef = await compile([UserModule, AuthModule]);
    });
    afterAll(() => moduleRef?.close());

    it('should have a single instance', () => {
      expect(
        moduleRef.get(UserService, { strict: false, each: true }),
      ).toHaveLength(1);
    });

    it('should give AuthModule the instance of UserModule', () => {
      const owned = moduleRef
        .select(UserModule)
        .get(UserService, { strict: true });
      expect(moduleRef.get(AuthService)['userService']).toBe(owned);
      expect(moduleRef.get(JwtStrategy)['userService']).toBe(owned);
    });
  });

  describe('PriceService', () => {
    let moduleRef: TestingModule;

    beforeAll(async () => {
      moduleRef = await compile([
        // Provides the InquirerService PriceCommand needs, as CommandFactory does
        CommandRunnerModule.forModule(),
        PriceModule,
        CommandsModule,
      ]);
    });
    afterAll(() => moduleRef?.close());

    it('should have a single instance', () => {
      expect(
        moduleRef.get(PriceService, { strict: false, each: true }),
      ).toHaveLength(1);
    });

    it('should give CommandsModule the instance of PriceModule', () => {
      const owned = moduleRef
        .select(PriceModule)
        .get(PriceService, { strict: true });
      expect(moduleRef.get(PriceCommand)['priceService']).toBe(owned);
    });
  });
});
