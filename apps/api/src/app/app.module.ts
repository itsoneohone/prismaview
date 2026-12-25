import {
  Logger,
  Module,
  ModuleMetadata,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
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
import { describeError } from '@lib/exchange/shared/key-check';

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
export class AppModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AppModule.name);
  private deadJobsTimer?: NodeJS.Timeout;

  constructor(private orderSyncJobs: OrderSyncJobService) {}

  /**
   * Check once for the order sync jobs that a stop of the API left running. Not at the start
   * itself: a job that died just before a quick restart is not old enough yet, and another copy
   * of the API may be running one.
   *
   * It is here and not in OrderModule, which the command line loads too.
   */
  onApplicationBootstrap(): void {
    this.deadJobsTimer = setTimeout(() => {
      this.orderSyncJobs.failDeadJobs().catch((error: unknown) => {
        // Only the class and code: a database error may quote the values of the query
        this.logger.error(
          `Could not check for dead order sync jobs: ${describeError(error).description}`,
        );
      });
    }, this.orderSyncJobs.timeoutMs);
    // It must not keep a process alive that has nothing else to do
    this.deadJobsTimer.unref();
  }

  onModuleDestroy(): void {
    clearTimeout(this.deadJobsTimer);
  }
}
