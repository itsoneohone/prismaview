import { join } from 'path';
import morgan from 'morgan';
import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import hbs from 'hbs';
import { ValidationError } from 'class-validator';
import type { Request } from 'express';
import { GlobalExceptionFilter } from '@/shared/filters/global-exception.filter';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';

/**
 * Set up Morgan HTTP request logging
 *
 * @param app NestExpressApplication
 */
export function setupMorgan(app: NestExpressApplication) {
  app.use(
    morgan('dev', {
      skip: (req: Request) => req.path === '/status',
    }),
  );
}

// Column that scopes a unique index to its owner (e.g. @@unique([userId, orderId, exchange]))
const OWNER_COLUMN = 'userId';

// The two unique indexes on the orders' ids: one for the orders of an exchange, and one, written
// by hand in the migration, for those entered by hand. The client sent only the order id
const ORDER_ID_INDEXES = [
  'order_userId_orderId_exchange_key',
  'order_userId_orderId_no_exchange_key',
];

/**
 * Get the name of the field behind a Prisma unique constraint violation (P2002).
 *
 * With a driver adapter (Prisma 7 + @prisma/adapter-pg), the error meta holds
 * `driverAdapterError.cause.constraint` instead of `target`. On PostgreSQL the
 * constraint is usually `{ index: "<table>_<column>_key" }` (Postgres names
 * the index after the table, e.g. "user_email_key"), and only
 * `{ fields: [...] }` when Postgres does not name the constraint. For a unique
 * index over several columns the result is the joined column names (e.g.
 * "symbol_datetime_exchange_timeframe"), except that a leading owner column
 * (`userId`) is left out: it only scopes the other columns by user, and the
 * client sent those, not the user. The two unique indexes on the orders' ids
 * (`ORDER_ID_INDEXES`) always give "orderId". `meta.target` is kept as a
 * fallback for errors that still carry it.
 *
 * @param exception PrismaClientKnownRequestError with code P2002
 * @returns the field name, or 'unknown' when it cannot be found
 */
export function getUniqueViolationField(
  exception: PrismaClientKnownRequestError,
): string {
  const meta = exception.meta as Record<string, any> | undefined;
  const constraint = meta?.driverAdapterError?.cause?.constraint;

  if (Array.isArray(constraint?.fields) && constraint.fields.length > 0) {
    const fields: unknown[] = constraint.fields;
    const field =
      fields.length > 1 && fields[0] === OWNER_COLUMN ? fields[1] : fields[0];
    return String(field);
  }

  if (ORDER_ID_INDEXES.includes(constraint?.index)) {
    return 'orderId';
  }

  if (typeof constraint?.index === 'string' && constraint.index) {
    let name: string = constraint.index;
    // The index is named after the database table (e.g. "user" for model User
    // with @@map("user")), so try the table name first, then the model name
    // without regard to case (model User -> table "user")
    const prefixes = [meta?.driverAdapterError?.cause?.table, meta?.modelName];
    const prefix = prefixes.find(
      (p) =>
        typeof p === 'string' &&
        p &&
        name.toLowerCase().startsWith(`${p.toLowerCase()}_`),
    );
    if (prefix) {
      name = name.slice(prefix.length + 1);
    }
    if (name.endsWith('_key')) {
      name = name.slice(0, -'_key'.length);
    }
    if (name.startsWith(`${OWNER_COLUMN}_`)) {
      name = name.slice(OWNER_COLUMN.length + 1);
    }
    if (name) {
      return name;
    }
  }

  const target = meta?.target;
  if (Array.isArray(target) && target.length > 0) {
    return String(target[0]);
  }
  if (typeof target === 'string' && target) {
    return target;
  }

  return 'unknown';
}

/**
 * Set up NestJs pipes
 *
 * @param app NestExpressApplication
 */
export function setupPipes(app: NestExpressApplication | INestApplication) {
  // Global param validator
  // - Transform param to the expected type as defined by TS
  // - Apply validation rules to our DTOs
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      // Delete any values from the body which does not have a decorator
      whitelist: true,
      // Customize the structure of the returned error messages
      exceptionFactory: (validationErrors: ValidationError[] = []) => {
        return new BadRequestException(
          validationErrors.map((error) => ({
            field: error.property,
            error: Object.values(error.constraints),
          })),
        );
      },
    }),
  );

  // Global exception filter to handle Prisma unique constraint violations
  // This filter transforms database-specific exceptions (like P2002 unique constraint errors)
  // into standardized HTTP responses that match the validation pipe's error format.
  // Without this filter, Prisma errors would return raw database error objects,
  // but with it, we get consistent BadRequestException responses with the same
  // structure as validation errors: { field: string, error: string[] }[]
  app.useGlobalFilters(
    new GlobalExceptionFilter((exception: any) => {
      // Check if it's a Prisma unique constraint violation
      if (
        exception instanceof PrismaClientKnownRequestError &&
        exception.code === 'P2002'
      ) {
        const field = getUniqueViolationField(exception);
        return new BadRequestException([
          {
            field,
            error: [`${field} already exists`],
          },
        ]);
      }
      return exception;
    }),
  );
}

/**
 * Set up the Handlebars view engine
 *
 * @param app NestExpressApplication
 */
export function setupHandlebars(app: NestExpressApplication) {
  app.useStaticAssets(join(__dirname, '..', 'public'));
  app.setBaseViewsDir(join(__dirname, '..', 'views'));
  hbs.registerPartials(join(__dirname, '..', 'views/partials'));
  app.setViewEngine('hbs');
  app.set('view options', { layout: 'layouts/index' });
}

/**
 * JSON.stringify() doesn't know how to serialize a BigInt.
 * Monkey patch the BigInt serialization as per the MDN recommendation (https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/BigInt#use_within_json)
 * The solution is described here: https://github.com/GoogleChromeLabs/jsbi/issues/30#issuecomment-1006088574
 */

export interface BigInt {
  /** Convert to BigInt to string form in JSON.stringify */
  toJSON: () => string;
}

// @ts-expect-error - Extending BigInt prototype to add JSON serialization
BigInt.prototype.toJSON = function () {
  return this.toString();
};
