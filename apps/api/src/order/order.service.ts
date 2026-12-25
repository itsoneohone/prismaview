import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BaseError } from 'ccxt';
import { catchError, from, mergeMap, of, tap, zip } from 'rxjs';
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
import { AccessKey, Order, Prisma } from '@/generated/prisma/client';
import { SEARCH_LIMIT, preparePaginateResultDto } from '@shared/utils/search';
import { SyncMode } from '@lib/exchange/exchange.base';
import { describeError } from '@lib/exchange/shared/key-check';
import { getCryptoExchange } from '@lib/exchange/shared/utils';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { throwSyncFailureAnswer } from '@order/sync-failure-answer';

/** A failed fetch that is logged already, and that the user gets only a generic message for */
class OrderFetchError extends Error {}

/** The job of a sync has ended before the sync did, so nothing of the sync may be saved */
export class SyncJobEndedError extends Error {}

/** An order of the exchange that a sync did not save, and why */
export interface NotSavedOrder {
  orderId: string;
  reason: string;
}

/** What a sync did with the orders of the exchange */
export interface SyncResult {
  saved: { orders: string[]; count: number };
  skipped: { orders: string[]; count: number };
  // To look into: each is a kind of order that the app does not handle yet
  notSaved: { orders: NotSavedOrder[]; count: number };
}

/** What the job of a sync adds to it (see `OrderSyncJobService`) */
export interface SyncHooks {
  /** Awaited after the checks that need no exchange, and before the first call to it */
  claim?: () => Promise<void>;
  /** Called for each page of orders read */
  onPage?: () => void;
  /**
   * Called once, for the last step. It calls `insert` with the client of a transaction, to save
   * the end of the job together with the orders. It throws a `SyncJobEndedError` if the job has
   * ended already
   */
  save?: (
    insert: (db: Prisma.TransactionClient) => Promise<SyncResult>,
  ) => Promise<SyncResult>;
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
   * Get the orders of a user.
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
        orderBy: {
          createdAt: 'desc',
        },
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
   * Determine a START and END date depending on the selected syncrhonization mode.
   *
   * The sync is to fetch the orders closed from START to END, both included. How an exchange
   * is asked for them is up to its class. ALL and RECENT ignore the dates of the user.
   *
   * @param userId
   * @param accessKey Needed in order to define the date range based on the orders already fetched using a given accessKey
   * @param syncMode One of SyncMode(ALL | RECENT | RANGE)
   * @param startDate Required only in case of SyncMode.RANGE
   * @param endDate Required only in case of SyncMode.RANGE
   * @returns
   */
  private async _getSyncDateRange(
    userId: number,
    accessKey: AccessKey,
    syncMode: SyncMode,
    startDate?: Date,
    endDate?: Date,
  ) {
    let startDateObj: Date;
    let endDateObj: Date;

    // Determine startDate and endDate based on the sync mode
    if (syncMode === SyncMode.ALL) {
      // The whole history, from the Unix epoch to now, on every run. The orders already stored
      // are skipped later, so this repairs any gap. A sync saves everything or nothing, so
      // there is never a half-done one to resume.
      // Limits: it brings back synced orders that the user has deleted, and it can take long on a
      // large account (see `syncOrders` of the exchange's class).
      startDateObj = new Date(0);
      endDateObj = new Date();
    } else if (syncMode === SyncMode.RECENT) {
      // From the open time of the newest order stored for this user and key (the epoch if there
      // is none) to now. An order not stored yet was closed after the last sync, so after the
      // newest stored order was opened.
      // Limit: older gaps stay. There can be one after a RANGE sync over a later period, for
      // orders that earlier versions of RECENT missed, or if the date of a stored order was
      // edited. One ALL sync repairs them, but an edited date that is in the future must first be
      // corrected: ALL leaves it as it is, and while it is in the future, RECENT finds nothing.
      const lastOrder = await this.prisma.order.findFirst({
        where: { userId, accessKeyId: accessKey.id },
        orderBy: {
          datetime: 'desc',
        },
      });

      startDateObj = lastOrder ? new Date(lastOrder.datetime) : new Date(0);
      endDateObj = new Date();
    } else if (syncMode === SyncMode.RANGE) {
      // The orders closed within the user's dates, which are taken as given: an end in the
      // future and a start equal to the end are fine.
      // Limits: an order opened in the range and closed after it is not included. A start date
      // without a time means midnight UTC at the start of that day; an end date without one is
      // made the end of that day by the controller (see `toSyncEndDate`).
      startDateObj = new Date(startDate);
      endDateObj = new Date(endDate);

      // Always expect a user defined start and end date in the case of a RANGE syncMode
      const validationErrors = [];
      if (isNaN(startDateObj.valueOf())) {
        validationErrors.push({
          field: 'startDate',
          error: 'Select the `Start date` of the synchronization window',
        });
      }
      if (isNaN(endDateObj.valueOf())) {
        validationErrors.push({
          field: 'endDate',
          error: 'Select the `End date` of the synchronization window',
        });
      }
      if (startDateObj.getTime() > endDateObj.getTime()) {
        validationErrors.push({
          field: 'startDate',
          error: 'Select a `Start date` smaller than the `End date`',
        });
      }

      if (validationErrors.length) {
        throw new BadRequestException(validationErrors);
      }
    } else {
      // Invalid sync option, throw a validation error
      throw new BadRequestException({
        field: 'syncMode',
        error: '`Sync mode` has to be one of (`ALL`, `RECENT` or `RANGE`)',
      });
    }

    return {
      startDateObj,
      endDateObj,
    };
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
   * @param ccxtOrders Orders that are not stored yet
   * @returns
   */
  private _mapOrders(
    userId: number,
    accessKey: AccessKey,
    ccxtOrders: any[],
  ): { dtos: CreateOrderDbDto[]; notSaved: NotSavedOrder[] } {
    const notSaved: NotSavedOrder[] = [];
    const leaveOut = (orderId: string, reason: string) => {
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
   * Sync orders with an exchange
   *
   * The checks are made before this returns, and the orders are fetched when the returned
   * Observable is subscribed to. `OrderSyncJobService` does that in the background.
   *
   * The user can change the key's permissions at the exchange at any time, so the key is
   * checked again first, as when it was added. A key that fails gets the same 403 (or 502 if
   * the exchange cannot be reached), and no order is fetched. A fetch that fails after the
   * check gets its message from `throwSyncFailureAnswer`; any other failure is a plain Error. An
   * order that cannot be stored is not a failure: it is left out, logged and listed in `notSaved`
   * with the reason (see `_mapOrders`), as is one that the exchange's class cannot parse.
   *
   * @param userId
   * @param accessKey Needed in order to define the date range based on the orders already fetched using a given accessKey
   * @param syncMode One of SyncMode(ALL | RECENT | RANGE)
   * @param startDate Required only in case of SyncMode.RANGE
   * @param endDate Required only in case of SyncMode.RANGE
   * @param hooks What the job of this sync adds
   * @returns
   */
  async syncOrders(
    userId: number,
    accessKey: AccessKey,
    syncMode: SyncMode,
    startDate?: Date,
    endDate?: Date,
    hooks: SyncHooks = {},
  ) {
    const exchange = getCryptoExchange(
      accessKey,
      this._decryptAccessKeySecret(accessKey),
    );
    const { startDateObj, endDateObj } = await this._getSyncDateRange(
      userId,
      accessKey,
      syncMode,
      startDate,
      endDate,
    );

    if (exchange.orderSyncMissing) {
      throw new Error(`The order sync of ${accessKey.exchange} is not built`);
    }
    await hooks.claim?.();
    this.logger.log(
      `[START] Sync user's "#${userId}" orders from "${accessKey.exchange}", ${syncMode}: ${startDateObj.toISOString()} to ${endDateObj.toISOString()}`,
    );

    // Outside the pipe below, which handles only the failures of the sync itself. The same
    // client checks and fetches, so its nonces cover both. This check's calls count
    // toward the key's rate limit too, but the sync does not allow for them: it waits only
    // after Kraken refuses a call (see `KrakenPacer`).
    this.logger.log('Checking the key, one call per check...');
    assertKeyAccepted(await exchange.validateCredentials());
    this.logger.log('Key accepted');

    return exchange
      .syncOrders(startDateObj, endDateObj, hooks.onPage)
      .pipe(
        // Before the steps of our own, whose errors are handled at the end
        catchError((error: unknown) => {
          // Only the class and code: a ccxt error may carry what was sent or answered. This
          // goes for the new error too
          const message = `The order sync failed: ${describeError(error).description}`;
          this.logger.error(message);
          throwSyncFailureAnswer(error, exchange.tradesPermission);
          throw new OrderFetchError(message);
        }),
        // Merge allOrders with the output of the Observable that checks the existing orders
        mergeMap((allOrders) => {
          this.logger.log('Fetching existing orders...');
          const allOrdersDict = {};
          const allOrderIds = [];
          allOrders.forEach((o) => {
            allOrderIds.push(o.id);
            allOrdersDict[o.id] = o;
          });

          return zip(
            of(allOrdersDict),
            from(
              // Find the orders this user already stored, from this exchange or
              // by hand. An exchange order id is unique per user and exchange, so
              // orders of other users or of another exchange do not count.
              this.prisma.order.findMany({
                select: { id: true, orderId: true },
                where: {
                  userId,
                  orderId: {
                    in: allOrderIds,
                  },
                  OR: [{ exchange: accessKey.exchange }, { exchange: null }],
                },
              }),
            ),
          );
        }),
        mergeMap(([allOrdersDict, allOrderIds]) => {
          this.logger.log(
            'Skipping existing orders and creating new orders...',
          );
          // Delete from the fetched orders those that are already saved in the DB
          // An id can be stored twice, from the exchange and by hand: list it once
          const skippedOrders = [
            ...new Set(allOrderIds.map((order) => order.orderId)),
          ];
          skippedOrders.forEach((orderId) => {
            delete allOrdersDict[orderId];
          });

          // Prepare the order DTOs
          const { dtos, notSaved } = this._mapOrders(
            userId,
            accessKey,
            Object.values(allOrdersDict),
          );

          const insert = async (
            db: Prisma.TransactionClient,
          ): Promise<SyncResult> => {
            // Insert the orders and get back the ones really inserted: an
            // order stored since the check above (by a sync running at the
            // same time) is skipped as a duplicate, not saved
            const createdOrders = await db.order.createManyAndReturn({
              data: dtos,
              skipDuplicates: true,
              select: { orderId: true },
            });
            // The saved list and count describe the same orders: those inserted
            const savedOrders = createdOrders.map((o) => o.orderId);
            const saved = new Set(savedOrders);
            // The orders tried but not inserted were already stored: skipped
            const skipped = [
              ...skippedOrders,
              ...dtos
                .map((dto) => dto.orderId)
                .filter((orderId) => !saved.has(orderId)),
            ];

            return {
              saved: { orders: savedOrders, count: savedOrders.length },
              skipped: { orders: skipped, count: skipped.length },
              notSaved: { orders: notSaved, count: notSaved.length },
            };
          };
          return hooks.save ? hooks.save(insert) : insert(this.prisma);
        }),
        tap(() =>
          this.logger.log(
            `[END] Sync user's "#${userId}" orders from "${accessKey.exchange}"`,
          ),
        ),
      )
      .pipe(
        catchError((error: unknown) => {
          if (
            error instanceof HttpException ||
            error instanceof OrderFetchError ||
            error instanceof SyncJobEndedError
          ) {
            throw error;
          }
          const message = `The order sync failed: ${describeError(error).description}`;
          if (error instanceof Error && !(error instanceof BaseError)) {
            // A mapper or database error: its text and stack are needed to find the fault
            this.logger.error(
              `The order sync failed: ${error.name}: ${error.message}`,
              error.stack,
            );
          } else {
            this.logger.error(message);
          }
          // A new error, so that the text of this one goes no further than the log
          throw new Error(message);
        }),
      );
  }
}
