export class OperatorError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "OperatorError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function operatorError(status, code, message, extra = {}) {
  return new OperatorError(status, code, message, extra);
}
