import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';

/**
 * Global exception filter that catches all unhandled exceptions across the application.
 *
 * This filter provides a centralized way to handle exceptions and transform them into
 * consistent HTTP responses. It can optionally use an ExceptionTransformer function
 * to convert specific exceptions (like Prisma errors) into standardized HttpException
 * objects before sending the response to the client.
 *
 * The filter ensures all exceptions are properly formatted with appropriate HTTP status
 * codes and response structures, maintaining consistency across the API.
 *
 * Anything that is still not an HttpException after the transformer (a plain Error,
 * a Prisma error other than the ones transformed, ...) is logged with its stack and
 * answered with a generic 500, so no internal detail reaches the client.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  constructor(
    private readonly ExceptionTransformer?: (exception: any) => HttpException,
  ) {}
  catch(exception: any, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();

    // Transform exception if transformer is provided, otherwise use as-is
    const transformedException = this.ExceptionTransformer
      ? this.ExceptionTransformer(exception)
      : exception;

    if (!(transformedException instanceof HttpException)) {
      this.logger.error(
        `Unhandled exception: ${describe(exception)}`,
        exception instanceof Error ? exception.stack : undefined,
      );
      response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Internal server error',
      });
      return;
    }

    const status = transformedException.getStatus();

    response.status(status).json({
      ...(transformedException.getResponse() as object),
    });
  }
}

function describe(exception: unknown): string {
  if (exception instanceof Error) {
    return `${exception.name}: ${exception.message}`;
  }
  try {
    return JSON.stringify(exception);
  } catch {
    return String(exception);
  }
}
