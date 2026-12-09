export class AppError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (message, code = 'BAD_REQUEST', extra) => new AppError(400, code, message, extra);
export const unauthorized = (message = '请先登录', code = 'UNAUTHORIZED') => new AppError(401, code, message);
export const paymentRequired = (message, code = 'INSUFFICIENT_POINTS', extra) => new AppError(402, code, message, extra);
export const forbidden = (message = '没有权限', code = 'FORBIDDEN') => new AppError(403, code, message);
export const notFound = (message = '不存在', code = 'NOT_FOUND') => new AppError(404, code, message);
export const conflict = (message, code = 'CONFLICT', extra) => new AppError(409, code, message, extra);
export const tooManyRequests = (message = '操作太频繁，请稍后再试', code = 'RATE_LIMITED') => new AppError(429, code, message);
export const unavailable = (message, code = 'UNAVAILABLE') => new AppError(503, code, message);
export const badGateway = (message, code = 'BAD_GATEWAY') => new AppError(502, code, message);
