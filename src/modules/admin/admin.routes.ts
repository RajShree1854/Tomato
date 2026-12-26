import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { AuthGuards } from '../../shared/auth.js';
import type { AdminService } from './admin.service.js';

export interface AdminRoutesDeps {
  adminService: AdminService;
  authGuards: AuthGuards;
}

export async function adminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const adminGuard = [deps.authGuards.authenticate, deps.authGuards.requireRoles('admin')];

  typed.get(
    '/api/admin/delays',
    {
      preHandler: adminGuard,
      schema: {
        tags: ['admin'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const report = await deps.adminService.getDelays();
      return reply.status(200).send(report);
    },
  );

  typed.get(
    '/api/admin/surge',
    {
      preHandler: adminGuard,
      schema: {
        tags: ['admin'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const surge = await deps.adminService.getSurge();
      return reply.status(200).send(surge);
    },
  );

  typed.get(
    '/api/admin/stats',
    {
      preHandler: adminGuard,
      schema: {
        tags: ['admin'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const stats = await deps.adminService.getStats();
      return reply.status(200).send(stats);
    },
  );
}
