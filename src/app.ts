import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { adminRoutes, type AdminRoutesDeps } from './modules/admin/admin.routes.js';
import { authRoutes, type AuthRoutesDeps } from './modules/auth/auth.routes.js';
import { offersRoutes, type OffersRoutesDeps } from './modules/dispatch/offers.routes.js';
import { evalRoutes, type EvalRoutesDeps } from './modules/eval/eval.routes.js';
import { ordersRoutes, type OrdersRoutesDeps } from './modules/orders/orders.routes.js';
import { paymentsRoutes, type PaymentsRoutesDeps } from './modules/payments/payments.routes.js';
import { ridersRoutes, type RidersRoutesDeps } from './modules/riders/riders.routes.js';
import { supportRoutes, type SupportRoutesDeps } from './modules/support/support.routes.js';
import { trackingRoutes, type TrackingRoutesDeps } from './modules/tracking/tracking.routes.js';
import type { AppConfig } from './shared/config.js';
import { errorHandler, notFoundHandler } from './shared/errors.js';

export interface AppModules {
  auth: AuthRoutesDeps;
  orders: OrdersRoutesDeps;
  payments: PaymentsRoutesDeps;
  riders: RidersRoutesDeps;
  offers: OffersRoutesDeps;
  tracking: TrackingRoutesDeps;
  support: SupportRoutesDeps;
  admin: AdminRoutesDeps;
  eval?: EvalRoutesDeps | undefined;
}

export interface AppDependencies {
  config: AppConfig;
  checkPostgres: () => Promise<void>;
  checkRedis: () => Promise<void>;
  modules?: AppModules | undefined;
}

const requestIdPattern = /^[A-Za-z0-9._-]{1,64}$/;

const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  checks: z.object({
    postgres: z.enum(['ok', 'error']),
    redis: z.enum(['ok', 'error']),
  }),
});

function sanitizeUrl(url: string): string {
  const index = url.indexOf('?');
  if (index === -1) {
    return url;
  }
  const path = url.slice(0, index);
  const params = new URLSearchParams(url.slice(index + 1));
  if (params.has('token')) {
    params.set('token', '[REDACTED]');
  }
  const query = params.toString();
  return query.length > 0 ? `${path}?${query}` : path;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: deps.config.LOG_LEVEL,
      serializers: {
        req(request: FastifyRequest) {
          return {
            method: request.method,
            url: sanitizeUrl(request.url),
            remoteAddress: request.ip,
          };
        },
      },
    },
    trustProxy: true,
    genReqId(req) {
      const header = req.headers['x-request-id'];
      if (typeof header === 'string' && requestIdPattern.test(header)) {
        return header;
      }
      return randomUUID();
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  await app.register(cors, {
    origin: deps.config.CORS_ORIGIN,
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description: 'Order dispatch and live tracking backend',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['system'],
        response: {
          200: healthResponseSchema,
          503: healthResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const [postgresResult, redisResult] = await Promise.allSettled([
        deps.checkPostgres(),
        deps.checkRedis(),
      ]);

      const postgresOk = postgresResult.status === 'fulfilled';
      const redisOk = redisResult.status === 'fulfilled';

      if (!postgresOk) {
        request.log.error({ err: postgresResult.reason }, 'Postgres health check failed');
      }
      if (!redisOk) {
        request.log.error({ err: redisResult.reason }, 'Redis health check failed');
      }

      const healthy = postgresOk && redisOk;
      return reply.status(healthy ? 200 : 503).send({
        status: healthy ? 'ok' : 'degraded',
        checks: {
          postgres: postgresOk ? 'ok' : 'error',
          redis: redisOk ? 'ok' : 'error',
        },
      });
    },
  );

  if (deps.modules) {
    const modules = deps.modules;
    await app.register(authRoutes, modules.auth);
    await app.register(ordersRoutes, modules.orders);
    await app.register(paymentsRoutes, modules.payments);
    await app.register(ridersRoutes, modules.riders);
    await app.register(offersRoutes, modules.offers);
    await app.register(trackingRoutes, modules.tracking);
    await app.register(supportRoutes, modules.support);
    await app.register(adminRoutes, modules.admin);
    if (deps.config.ENABLE_EVAL_HOOKS && modules.eval) {
      await app.register(evalRoutes, modules.eval);
    }
  }

  return app;
}
