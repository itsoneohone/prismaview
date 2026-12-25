# Shared Components

This directory contains shared components used across the PrismaView API application, including filters and interceptors.

## Filters

### GlobalExceptionFilter

**Location**: `filters/global-exception.filter.ts`

A global exception filter that catches all unhandled exceptions across the application and provides centralized error handling.

#### Features

- **Universal Exception Catching**: Uses `@Catch()` to catch all types of exceptions
- **Exception Transformation**: Supports an optional `ExceptionTransformer` function to convert specific exceptions (like Prisma errors) into standardized `HttpException` objects
- **Consistent Response Format**: Ensures all exceptions are properly formatted with appropriate HTTP status codes
- **Centralized Error Handling**: Provides a single point for managing exception responses across the API

#### Usage

```typescript
// In app.config.ts
import { GlobalExceptionFilter } from '@/shared/filters/global-exception.filter';
// getUniqueViolationField is defined and exported in src/app/app.config.ts;
// from elsewhere in the app import it with
// import { getUniqueViolationField } from '@app/app.config';

// Basic usage
app.useGlobalFilters(new GlobalExceptionFilter());

// With custom transformer for Prisma errors
app.useGlobalFilters(
  new GlobalExceptionFilter((exception: any) => {
    if (exception.code === 'P2002') {
      // With the pg driver adapter (Prisma 7) the field is not in meta.target:
      // getUniqueViolationField reads meta.driverAdapterError.cause.constraint
      // (index "<table>_<column>_key" or fields[]), then falls back to meta.target.
      // For a unique index over several columns it gives the joined column
      // names, e.g. "symbol_datetime_exchange_timeframe" for
      // "price_symbol_datetime_exchange_timeframe_key"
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
```

#### Response Format

The filter returns the body of the transformed exception. For a duplicate value
(Prisma P2002) that is:

```json
{
  "message": [
    {
      "field": "email",
      "error": ["email already exists"]
    }
  ],
  "error": "Bad Request",
  "statusCode": 400
}
```

`field` comes from `getUniqueViolationField` (exported from `src/app/app.config.ts`).
Postgres names a unique index `<table>_<column>_key` (for example `user_email_key`
on table `user`); the helper strips the table name (or, when the error has no
table, the model name compared without regard to case) and the `_key` suffix. For
a unique index over several columns it returns the joined column names, for
example `symbol_datetime_exchange_timeframe` for
`price_symbol_datetime_exchange_timeframe_key`. The two unique indexes on the orders' ids,
`order_userId_orderId_exchange_key` and `order_userId_orderId_no_exchange_key`, both give `orderId`.

#### Best Practices

1. **Use the GlobalExceptionFilter**: Always use the global exception filter to ensure consistent error responses
2. **Custom Transformers**: Implement custom transformers for domain-specific exceptions (like Prisma errors)
3. **Validation Errors**: Ensure validation errors follow the same format as other exceptions

#### Complete Exception Handling Setup Example

```typescript
// app.config.ts
export function setupPipes(app: NestExpressApplication) {
  // Validation pipe setup
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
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

  // Global exception filter with Prisma error handling
  app.useGlobalFilters(
    new GlobalExceptionFilter((exception: any) => {
      if (exception.code === 'P2002') {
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
```

## Interceptors

### PVCacheInterceptor

**Location**: `interceptors/pv-cache.interceptor.ts`

A cache interceptor that extends NestJS's `CacheInterceptor` and puts the user ID in front of the cache key, so one user's cached response is never served to another. It is the only cache interceptor in the app.

#### Where It Is Applied

Only on the access-key list, `GET /access-key` (`access-key/access-key.controller.ts`):

```typescript
@UseInterceptors(PVCacheInterceptor)
@Get()
getApiKeys(@GetUserFromJwt('id') userId: number, @Query() paginate: PaginateDto) {
  return this.service.getApiKeys(userId, paginate);
}
```

It is not applied globally, and no other route is cached.

#### Cache Key Format

The key is built by `buildPVCacheKey` in `cache/pv-cache.ts`, from the default key of `CacheInterceptor` (the request URL with its query string):

- **With User ID**: `user-123:g<generation>:/access-key?limit=10&offset=0`
- **Without User ID**: `/access-key?limit=10&offset=0`
- **No default key** (the library declines the request, e.g. anything but a GET): no key, so the request is not cached, with a user and without one

`<generation>` is a random token kept per user and route path in the entry `pv-cache-gen:user-123:/access-key`. The path is that of the route that matched, not the URL as the client spelled it, so `/access-key/` and `/Access-Key` share the generation of `/access-key` and are cleared with it. The interceptor reads it (and starts one if there is none) before the route handler runs, so a response cached under a generation is never older than that generation. If the generation cannot be read, the request is not cached.

### Clearing Cached Entries

**Location**: `cache/pv-cache.ts`

`clearPVUserCache(cache, userId, path)` replaces the generation of one user's route path with a new random token. Every cached entry of that user for that path, whatever the query string, is then no longer read, and it expires with its TTL. A request that was in flight during the clear stores its response under the old generation, so that response is not served either. Entries of other users and of other routes are not touched.

`AccessKeyService` calls it (through `clearCachedApiKeys`) after a user creates or deletes an access key, with the path `/access-key`: that user's cached access-key list, every page of it, is cleared at once, and other users' cached lists stay as they are. A cache error while clearing is logged and does not fail the create or delete, which the database has already done.
