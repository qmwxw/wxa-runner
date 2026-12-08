export class CiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status = 500, details?: unknown) {
    super(message);
    this.name = 'CiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function asCiError(error: unknown, fallbackCode = 'E_CI'): CiError {
  if (error instanceof CiError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CiError(fallbackCode, message, 500);
}

export function badRequest(message: string, code = 'E_BAD_REQUEST'): CiError {
  return new CiError(code, message, 400);
}

export function unauthorized(message = '需要有效的 CI_RUNNER_TOKEN'): CiError {
  return new CiError('E_UNAUTHORIZED', message, 401);
}

export function forbidden(message: string, code = 'E_FORBIDDEN'): CiError {
  return new CiError(code, message, 403);
}

export function notFound(message: string, code = 'E_NOT_FOUND'): CiError {
  return new CiError(code, message, 404);
}

export function conflict(message: string, code = 'E_CONFLICT'): CiError {
  return new CiError(code, message, 409);
}
