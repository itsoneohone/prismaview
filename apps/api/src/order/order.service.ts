import {
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BaseError } from 'ccxt';
import {
  CreateOrderDbDto,
  CreateOrderDto,
  UpdateOrderDto,
  OrderDtoMappers,
  UnmappableOrderError,
} from '@order/dto';
import { toOrderType } from '@order/common/utils';
import { PaginateDto, PaginateResultDto } from '@shared/dto';
import { PrismaService } from '@prismaModule/prisma.service';
import { AccessKey, Order, SyncPartEnum } from '@/generated/prisma/client';
import { SEARCH_LIMIT, preparePaginateResultDto } from '@shared/utils/search';
import {
  LedgerValue,
  SyncMode,
  SyncRow,
  TradeValue,
  UnreadableOrder,
} from '@lib/exchange/exchange.base';
import { describeError, KeyCheckResult } from '@lib/exchange/shared/key-check';
import { getCryptoExchange } from '@lib/exchange/shared/utils';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { throwSyncFailureAnswer } from '@order/sync-failure-answer';
import { buildFromLedger } from '@order/ledger-build';
import { ledgerSaver } from '@order/sync-ledger';
import {
  findUnreadPeriods,
  NotSavedRow,
  PageSaver,
  shownId,
  SyncJobEndedError,
  syncPart,
  whileRunning,
} from '@order/sync-part';
import { requestedPeriods } from '@order/sync-periods';
import { syncMissingTrades, tradeSaver } from '@order/sync-trades';

/** A failed fetch that is logged already, and that the user gets only a generic message for */
class OrderFetchError extends Error {}

/** The stack of an error without its text, which can quote the values that a query was to write */
function stackWithoutText({ message, stack = '' }: Error): string {
  const start = stack.indexOf(message);
  return start < 0
    ? ''
    : stack
        .slice(start + message.length)
        .split('\n')
        .filter((line) => /^\s+at /.test(line))
        .join('\n');
}

@Injectable()
export class OrderService {
  private logger = new Logger(OrderService.name);
  constructor(
    private prisma: PrismaService,
    private cipher: SecretCipherService,
  ) {}

  /**
   * Decrypt the stored secret of an access key. A secret that cannot be read (stored as plain
   * text before encryption, or under another key) is answered with an HTTP error that does not
   * include the stored value.
   *
   * @param accessKey
   * @returns the plain secret
   */
  private _decryptAccessKeySecret(accessKey: AccessKey): string {
    try {
      return this.cipher.decrypt(accessKey.secret);
    } catch {
      this.logger.error(
        `The secret of access key "#${accessKey.id}" cannot be decrypted`,
      );
      throw new InternalServerErrorException(
        'The secret of this access key cannot be read. Delete the access key and add it again.',
      );
    }
  }

  /**
   * Get the order of the user using its Id or throw an error
   *
   * @param userId
   * @param id
   * @returns
   */
  async _getOrderById(userId: number, id: number): Promise<Order> {
    const order = await this.prisma.order.findFirst({
      where: { userId, id },
    });

    if (!order) {
      throw new NotFoundException('Resource does not exist');
    }

    if (order.userId !== userId) {
      throw new ForbiddenException('Access to resource unauthorized');
    }

    return order;
  }

  /**
   * Create a new order for a user.
   *
   * Used for a manual creation of an order by the user.
   *
   * @param userId
   * @param dto
   * @returns
   */
  createOrder(userId: number, dto: CreateOrderDto): Promise<Order> {
    return this.prisma.order.create({
      data: OrderDtoMappers.toCreateOrderDbDto(userId, dto),
    });
  }

  /**
   * Update an existing user order.
   *
   * @param userId
   * @param id
   * @param dto
   * @returns
   */
  async updateOrderById(
    userId: number,
    id: number,
    dto: UpdateOrderDto,
  ): Promise<Order> {
    const order = await this._getOrderById(userId, id);

    return this.prisma.order.update({
      where: {
        id,
        userId,
      },
      data: OrderDtoMappers.toUpdateOrderDbDto(dto, order),
    });
  }

  /**
   * Delete a user order.
   *
   * @param userId
   * @param id
   * @returns
   */
  async deleteOrderById(userId: number, id: number) {
    const order = await this._getOrderById(userId, id);

    return await this.prisma.order.delete({
      where: {
        id: order.id,
        userId: order.userId,
      },
    });
  }

  /**
   * Get the orders of a user, the newest first by their own time, whenever they were stored.
   *
   * Returns paginated results.
   *
   * @param userId
   * @param paginate
   * @returns
   */
  async getOrders(
    userId: number,
    paginate?: PaginateDto,
  ): Promise<PaginateResultDto> {
    if (!paginate) {
      paginate = {
        limit: SEARCH_LIMIT,
        offset: 0,
      };
    }

    const [orders, count] = await Promise.all([
      this.prisma.order.findMany({
        where: {
          userId,
        },
        // By id too: several orders can have the same time, and paging needs one fixed order
        orderBy: [{ datetime: 'desc' }, { id: 'desc' }],
        take: paginate.limit,
        skip: paginate.offset,
      }),

      this.prisma.order.count({
        where: {
          userId,
        },
      }),
    ]);

    return preparePaginateResultDto(orders, count, paginate);
  }

  /**
   * Map the orders of an exchange to rows. An order that cannot be mapped, or that the exchange's
   * class could not read (an `UnreadableOrder`), is left out, logged and listed with the reason
   * in `notSaved`, so that it does not stop the others from being saved.
   *
   * An order left out is not remembered: a later sync that covers its period meets it again
   * and lists it again.
   *
   * @param userId
   * @param accessKey
   * @param ccxtOrders Orders of one page that are not stored yet
   * @returns
   */
  private _mapOrders(
    userId: number,
    accessKey: AccessKey,
    ccxtOrders: any[],
  ): { dtos: CreateOrderDbDto[]; notSaved: NotSavedRow[] } {
    const notSaved: NotSavedRow[] = [];
    const leaveOut = (id: string, reason: string) => {
      const orderId = shownId(id);
      this.logger.warn(`Order "${orderId}" is not saved: ${reason}`);
      notSaved.push({ orderId, reason });
      return [];
    };
    const dtos = ccxtOrders.flatMap((order) => {
      if (typeof order.unreadable === 'string') {
        return leaveOut(order.id, order.unreadable);
      }
      try {
        const dto = OrderDtoMappers.ccxtToCreateOrderDbDto(
          userId,
          accessKey,
          order,
        );
        if (!toOrderType(order.type)) {
          this.logger.warn(
            `Order "${order.id}" is stored as ${dto.type}: its type "${order.type}" has no match`,
          );
        }
        return [dto];
      } catch (error) {
        // Any other error is a fault of ours, and fails the sync
        if (!(error instanceof UnmappableOrderError)) {
          throw error;
        }
        return leaveOut(order.id, error.message);
      }
    });
    return { dtos, notSaved };
  }

  /**
   * Make the function that saves one page of orders of a user and key. It skips an order that the
   * user has already, from the same exchange or entered by hand with the exchange's order id.
   */
  private _orderSaver(
    userId: number,
    accessKey: AccessKey,
  ): PageSaver<Record<string, any> | UnreadableOrder> {
    return async (tx, rows) => {
      // An exchange order id is unique per user and exchange, so orders of other users or of
      // another exchange do not count
      const stored = await tx.order.findMany({
        select: { orderId: true },
        where: {
          userId,
          orderId: { in: rows.map(({ id }) => id) },
          OR: [{ exchange: accessKey.exchange }, { exchange: null }],
        },
      });
      const storedIds = new Set(stored.map(({ orderId }) => orderId));
      const { dtos, notSaved } = this._mapOrders(
        userId,
        accessKey,
        rows.filter(({ id }) => !storedIds.has(id)).map(({ value }) => value),
      );
      // An order stored since the check above, by the sync of another key, is left out as a
      // duplicate. `count` holds only those really inserted, so that one counts as skipped
      const { count } = await tx.order.createMany({
        data: dtos,
        skipDuplicates: true,
      });
      return {
        savedCount: count,
        skippedCount: rows.length - notSaved.length - count,
        notSaved,
      };
    };
  }

  /**
   * Throw what the job of a sync is to say about a failed call to the exchange. Only the class and
   * code are logged: a ccxt error may carry what was sent or answered. This goes for the new error
   * too.
   */
  private _throwFetchError(error: unknown, denied: KeyCheckResult): never {
    const message = `The order sync failed: ${describeError(error).description}`;
    this.logger.error(message);
    throwSyncFailureAnswer(error, denied);
    throw new OrderFetchError(message);
  }

  /** Pages of a session, with a failure to read one thrown by `_throwFetchError` */
  private async *_fromExchange<T>(
    pages: AsyncIterable<T>,
    denied: KeyCheckResult,
  ) {
    try {
      yield* pages;
    } catch (error) {
      this._throwFetchError(error, denied);
    }
  }

  /**
   * Prepare a sync of the user's history with an exchange, and return the function that runs it.
   * `OrderSyncJobService` calls that one in the background.
   *
   * The time that the job starts at is the end of everything that this sync reads. ALL reads all
   * until then, RECENT what no sync of this key has read yet, RANGE the period given.
   *
   * The checks are made before this returns. The user can change the key's permissions at the
   * exchange at any time, so the key is checked again first, as when it was added. A key that fails
   * gets the same 403 (or 502 if the exchange cannot be reached), and nothing is read.
   *
   * The returned function reads the orders, then the trades, then by id the trades that the orders of
   * this sync still lack (see `syncMissingTrades`), then the ledger. A key that may not read the ledger
   * still syncs: no call is made for it, nothing of it counts as read, and the function returns a
   * sentence that says so. Last, it builds trades and transfers from the stored rows of the ledger (see
   * `buildFromLedger`), as a part of the ledger. It saves each page as it is read (see `syncPart`), so
   * what was saved before a failure stays. A read that fails gets its message from `throwSyncFailureAnswer`; any other
   * failure is a plain Error; if the job has ended meanwhile, it is a `SyncJobEndedError`. An order
   * that cannot be stored is not a failure: it is left out, logged and listed in the job's
   * `notSaved` with the reason (see `_mapOrders`), as is one that the exchange's class cannot parse.
   *
   * @param userId
   * @param accessKey
   * @param syncMode One of SyncMode(ALL | RECENT | RANGE)
   * @param startDate Required only in case of SyncMode.RANGE
   * @param endDate Required only in case of SyncMode.RANGE
   * @param claimJob Makes the RUNNING job of this sync, with this start time, and gives its id.
   * Awaited after the checks that need no exchange, and before the first call to it
   * @returns
   */
  async syncOrders(
    userId: number,
    accessKey: AccessKey,
    syncMode: SyncMode,
    startDate: Date | undefined,
    endDate: Date | undefined,
    claimJob: (startedAt: Date) => Promise<number>,
  ): Promise<() => Promise<string | undefined>> {
    const exchange = getCryptoExchange(
      accessKey,
      this._decryptAccessKeySecret(accessKey),
    );
    const startedAt = new Date();
    const requested = requestedPeriods(syncMode, startedAt, startDate, endDate);

    if (exchange.orderSyncMissing) {
      throw new Error(`The order sync of ${accessKey.exchange} is not built`);
    }
    const jobId = await claimJob(startedAt);
    const when = (time: number) => new Date(time).toISOString();
    const periods = requested
      ? requested
          .map(({ start, end }) => `${when(start)} to ${when(end)}`)
          .join() || 'an empty period'
      : `what is not read yet, to ${startedAt.toISOString()}`;
    this.logger.log(
      `[START] Sync user's "#${userId}" orders from "${accessKey.exchange}", ${syncMode}: ${periods}`,
    );

    // The same client checks and fetches, so its nonces cover both. This check's calls count
    // toward the key's rate limit too, but the sync does not allow for them: it waits only
    // after Kraken refuses a call (see `KrakenPacer`).
    this.logger.log('Checking the key...');
    const keyCheck = await exchange.validateCredentials();
    assertKeyAccepted(keyCheck);
    const missingLedgerPermission =
      keyCheck.status === 'accepted'
        ? keyCheck.missingLedgerPermission
        : undefined;
    this.logger.log('Key accepted');

    const { tradesPermission, ledgerPermission } = exchange;
    const tradesDenied: KeyCheckResult = tradesPermission
      ? { status: 'cannotReadTrades', permission: tradesPermission }
      : { status: 'wrongKey' };
    const ledgerDenied: KeyCheckResult = ledgerPermission
      ? { status: 'cannotReadLedger', permission: ledgerPermission }
      : { status: 'wrongKey' };
    return async () => {
      let hasBegun = false;
      try {
        await exchange
          .withSyncSession(async (session) => {
            hasBegun = true;
            const readPart = async <T>(
              part: SyncPartEnum,
              savePage: PageSaver<T>,
            ) => {
              // First, so that a failure to find the periods is not put down to the part before
              await whileRunning(
                this.prisma,
                jobId,
                { part },
                async () => undefined,
              );
              const periods =
                requested ??
                (await findUnreadPeriods(
                  this.prisma,
                  accessKey,
                  part,
                  startedAt,
                ));
              await syncPart(this.prisma, {
                jobId,
                part,
                periods,
                readPages: (period) =>
                  this._fromExchange(
                    session.readPages(part, period) as AsyncIterable<
                      SyncRow<T>[]
                    >,
                    part === SyncPartEnum.LEDGER ? ledgerDenied : tradesDenied,
                  ),
                savePage,
              });
              return periods;
            };

            const orderPeriods = await readPart(
              SyncPartEnum.ORDERS,
              this._orderSaver(userId, accessKey),
            );
            const saveTrades = tradeSaver(accessKey);
            await readPart<TradeValue>(SyncPartEnum.TRADES, saveTrades);
            await syncMissingTrades(this.prisma, {
              jobId,
              accessKey,
              orderPeriods,
              tradeIdsOf: session.tradeIdsOf,
              readTradesById: (ids) =>
                this._fromExchange(session.readTradesById(ids), tradesDenied),
              savePage: saveTrades,
            });
            if (!missingLedgerPermission) {
              await readPart<LedgerValue>(
                SyncPartEnum.LEDGER,
                ledgerSaver(accessKey),
              );
            }
          })
          .catch((error: unknown) => {
            // Once it has begun, `_fromExchange` handles the failures of the exchange, and any other
            // is one of ours
            if (hasBegun) {
              throw error;
            }
            return this._throwFetchError(error, tradesDenied);
          });
        // Also if this key may not read the ledger: an earlier sync, or that of another key, can have
        // left rows
        await buildFromLedger(this.prisma, jobId, accessKey);
      } catch (error) {
        this._throwSyncError(error);
      }
      this.logger.log(
        `[END] Sync user's "#${userId}" orders from "${accessKey.exchange}"`,
      );
      if (!missingLedgerPermission) {
        return undefined;
      }
      this.logger.log(
        `The ledger was left out: "${missingLedgerPermission}" is off`,
      );
      return `The ledger was left out, because this access key does not have the permission "${missingLedgerPermission}". Turn it on, then sync with RECENT to read the ledger.`;
    };
  }

  /** Throw the failure of a sync as its job may show it, and log it if that is not done yet */
  private _throwSyncError(error: unknown): never {
    if (
      error instanceof HttpException ||
      error instanceof OrderFetchError ||
      error instanceof SyncJobEndedError
    ) {
      throw error;
    }
    const message = `The order sync failed: ${describeError(error).description}`;
    if (error instanceof Error && !(error instanceof BaseError)) {
      // A mapper or database error: where it arose is needed to find the fault
      this.logger.error(message, stackWithoutText(error));
    } else {
      this.logger.error(message);
    }
    // A new error, so that the text of this one goes nowhere
    throw new Error(message);
  }
}
