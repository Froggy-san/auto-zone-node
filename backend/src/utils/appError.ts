export enum HttpCode {
  OK = 200,
  BAD_REQUEST = 400,
  UNAUTHORIZED = 401,
  NOT_FOUND = 404,
  FORBIDDEN = 403,
  // The route exists but does not accept this verb - a document kind that
  // deliberately has no DELETE, for instance. Distinct from 403: nobody is
  // allowed to do this, whoever they are.
  METHOD_NOT_ALLOWED = 405,
  // Lost a race: the document changed between being read and being written.
  CONFLICT = 409,
  INTERNAL_SERVER_ERROR = 500,
}

export class AppError extends Error {
  public readonly statusCode: HttpCode;
  public readonly isOperational: boolean;
  public readonly status: string;
  public readonly errorCode?: string; // e.g. 'CAR_NOT_FOUND'

  constructor(
    message: string,
    statusCode: HttpCode,
    errorCode?: string,
    isOperational = true,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);

    this.statusCode = statusCode;
    this.status = `${statusCode}`.startsWith("4") ? "fail" : "error";
    this.isOperational = isOperational;
    this.errorCode = errorCode;

    Error.captureStackTrace(this, this.constructor);
  }
}
