import type { FastifyInstance } from 'fastify';
import type { PaymentService } from './payments.service.js';

export interface PaymentsRoutesDeps {
  paymentService: PaymentService;
}

export async function paymentsRoutes(
  app: FastifyInstance,
  deps: PaymentsRoutesDeps,
): Promise<void> {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
      },
    },
    async (request, reply) => {
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === 'string' ? request.body : '');
      const header = request.headers['x-signature'];
      const signature = typeof header === 'string' ? header : undefined;
      const result = await deps.paymentService.handleEvent(rawBody, signature);
      return reply.status(result.statusCode).send(result.body);
    },
  );
}
