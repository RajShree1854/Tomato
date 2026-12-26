import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    request_id: string;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function formatError(code: string, message: string, requestId: string): ApiErrorBody {
  return {
    error: {
      code,
      message,
      request_id: requestId,
    },
  };
}

const badRequestCodes = new Set([
  'FST_ERR_CTP_INVALID_JSON_BODY',
  'FST_ERR_CTP_EMPTY_JSON_BODY',
  'FST_ERR_CTP_INVALID_CONTENT_LENGTH',
  'FST_ERR_VALIDATION',
]);

function extractValidationMessage(error: FastifyError): string {
  if (hasZodFastifySchemaValidationErrors(error)) {
    const first = error.validation[0];
    if (first) {
      const path = first.instancePath.replace(/^\//, '').replaceAll('/', '.');
      const message = first.message ?? 'Invalid value';
      return path.length > 0 ? `${path}: ${message}` : message;
    }
  }
  return error.message || 'Invalid request input';
}

export function errorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  if (error instanceof AppError) {
    void reply
      .status(error.statusCode)
      .send(formatError(error.code, error.message, request.id));
    return;
  }

  if (hasZodFastifySchemaValidationErrors(error) || error.validation) {
    void reply
      .status(400)
      .send(formatError('VALIDATION_ERROR', extractValidationMessage(error), request.id));
    return;
  }

  if (badRequestCodes.has(error.code)) {
    void reply
      .status(400)
      .send(formatError('BAD_REQUEST', error.message || 'Malformed request', request.id));
    return;
  }

  if (isResponseSerializationError(error)) {
    request.log.error({ err: error, request_id: request.id }, 'Response serialization failed');
    void reply
      .status(500)
      .send(formatError('INTERNAL_ERROR', 'Internal server error', request.id));
    return;
  }

  const statusCode = error.statusCode ?? 500;
  if (statusCode >= 400 && statusCode < 500) {
    const code = error.code ? error.code.replace(/[^A-Z0-9_]/gi, '_').toUpperCase() : 'REQUEST_ERROR';
    void reply.status(statusCode).send(formatError(code, error.message, request.id));
    return;
  }

  request.log.error({ err: error, request_id: request.id }, 'Unhandled request error');
  void reply
    .status(500)
    .send(formatError('INTERNAL_ERROR', 'Internal server error', request.id));
}

export function notFoundHandler(request: FastifyRequest, reply: FastifyReply): void {
  void reply
    .status(404)
    .send(formatError('NOT_FOUND', `Route ${request.method} ${request.url} not found`, request.id));
}
