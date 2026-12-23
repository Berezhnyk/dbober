export class DbError extends Error {
  readonly code?: string;
  readonly sqlState?: string;
  readonly status: number;
  /** With code "protected": what the query may not use. */
  readonly protectedTargets?: string[];
  constructor(message: string, options: { code?: string; sqlState?: string; status?: number; protectedTargets?: string[]; /** The error this one explains, for the log. */ cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = options.code;
    this.sqlState = options.sqlState;
    this.status = options.status ?? 400;
    this.protectedTargets = options.protectedTargets;
  }
}
