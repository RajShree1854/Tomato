import type { FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { AppError } from './errors.js';

export const userRoleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type UserRole = z.infer<typeof userRoleSchema>;

export interface AuthContext {
  sub: string;
  role: UserRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

const payloadSchema = z.object({
  sub: z.uuid(),
  role: userRoleSchema,
});

const encoder = new TextEncoder();

export async function signAuthToken(payload: AuthContext, secret: string): Promise<string> {
  return new SignJWT({ role: payload.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(encoder.encode(secret));
}

export async function verifyAuthToken(token: string, secret: string): Promise<AuthContext> {
  const { payload } = await jwtVerify(token, encoder.encode(secret), {
    algorithms: ['HS256'],
  });
  const parsed = payloadSchema.safeParse({ sub: payload.sub, role: payload['role'] });
  if (!parsed.success) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid token claims');
  }
  return parsed.data;
}

function extractBearer(header: string | undefined): string | null {
  if (!header) {
    return null;
  }
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return null;
  }
  return parts[1];
}

export interface AuthGuards {
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  authenticateStream: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireRoles: (...roles: UserRole[]) => (request: FastifyRequest) => Promise<void>;
  requireSelfRider: (request: FastifyRequest) => Promise<void>;
}

export function createAuthGuards(jwtSecret: string): AuthGuards {
  const verifyAndAttach = async (request: FastifyRequest, token: string | null): Promise<void> => {
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication token required');
    }
    try {
      request.auth = await verifyAuthToken(token, jwtSecret);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
    }
  };

  const authenticate = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    await verifyAndAttach(request, extractBearer(request.headers.authorization));
  };

  const authenticateStream = async (
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> => {
    const bearer = extractBearer(request.headers.authorization);
    if (bearer) {
      await verifyAndAttach(request, bearer);
      return;
    }
    const query = request.query as { token?: unknown } | undefined;
    const queryToken = typeof query?.token === 'string' && query.token.length > 0 ? query.token : null;
    await verifyAndAttach(request, queryToken);
  };

  const requireRoles = (...roles: UserRole[]) => {
    const allowed = new Set(roles);
    return async (request: FastifyRequest): Promise<void> => {
      if (!request.auth) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      if (!allowed.has(request.auth.role)) {
        throw new AppError(403, 'FORBIDDEN', 'Insufficient role permissions');
      }
    };
  };

  const requireSelfRider = async (request: FastifyRequest): Promise<void> => {
    if (!request.auth) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (request.auth.role !== 'rider') {
      throw new AppError(403, 'FORBIDDEN', 'Rider role required');
    }
    const params = request.params as { id?: string } | undefined;
    if (!params?.id || params.id !== request.auth.sub) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot act on behalf of another rider');
    }
  };

  return { authenticate, authenticateStream, requireRoles, requireSelfRider };
}
