import { Module, ModuleMetadata, OnApplicationBootstrap } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { AuthModule } from '@auth/auth.module';
import { PrismaModule } from '@prismaModule/prisma.module';
import { UserModule } from '@user/user.module';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { SchedulerModule } from '@scheduler/scheduler.module';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from '@app//app.controller';
import { OrderModule } from '@order/order.module';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import { EventsModule } from '@events/events.module';
import { JwtGuard } from '@auth/guards/jwt.guard';
import { HttpModule } from '@nestjs/axios';
import { AccessKeyModule } from '@access-key/access-key.module';
import { PriceModule } from '@price/price.module';
import { createKeyv } from '@keyv/redis';
import { Keyv } from 'keyv';
import { CacheableMemory } from 'cacheable';
import { parsePVCacheTtl } from '@/shared/cache';

export const appMetadata: ModuleMetadata = {
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    HttpModule,
    AuthModule,
    PrismaModule,
    UserModule,
    SchedulerModule,
    ScheduleModule.forRoot(),

    CacheModule.registerAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => {
        const ttl = parsePVCacheTtl(config.get('CACHE_TTL'), 30000);
        return {
          ttl,
          stores: [
            createKeyv(config.getOrThrow('REDIS_URL')),
            new Keyv({
              store: new CacheableMemory({ ttl, lruSize: 5000 }),
            }),
          ],
        };
      },
    }),
    OrderModule,
    EventsModule,
    AccessKeyModule,
    PriceModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtGuard,
    },
  ],
};

@Module(appMetadata)
export class AppModule implements OnApplicationBootstrap {
  constructor(private orderSyncJobs: OrderSyncJobService) {}

  /**
   * Nest waits for this before the HTTP server listens. It is here and not in OrderModule, which
   * the command line loads too: a command may run while the API runs a sync.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.orderSyncJobs.failInterruptedJobs();
  }
}
