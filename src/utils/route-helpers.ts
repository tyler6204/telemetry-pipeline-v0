import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

// wraps route handlers so we don't need try/catch in every single one
export function asyncHandler(fn: RouteHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = fn(req, res);
      if (result instanceof Promise) {
        result.catch(next);
      }
    } catch (err) {
      next(err);
    }
  };
}

// turns zod errors into something readable: "field: message; field2: message"
export function formatZodError(err: ZodError): string {
  return err.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
}
