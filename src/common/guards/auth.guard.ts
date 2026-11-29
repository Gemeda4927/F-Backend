import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { AuthRequest, Role } from '../types.js';
import type { Permission } from '../../modules/roles/permissions.js';
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: PrismaService,
  ) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AuthRequest>();
    if (
      this.reflector.getAllAndOverride<boolean>('public', [
        context.getHandler(),
        context.getClass(),
      ])
    )
      return true;
    let grants: string[] = [];
    try {
      const header = req.headers.authorization;
      const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
      const payload = jwt.verify(
        token ?? '',
        process.env.JWT_ACCESS_SECRET!,
        { algorithms: ['HS256'], issuer: 'freshman', audience: 'freshman-web' },
      ) as jwt.JwtPayload;
      const user = await this.db.user.findUnique({
        where: { id: payload.sub },
        include: { roleDefinition: { include: { permissions: true } } },
      });
      if (!user || !user.active || user.auth_version !== Number(payload.av))
        throw Error('Access token revoked');
      if (!user.roleDefinition || user.roleDefinition.name !== user.role)
        throw Error('Role configuration missing');
      grants = user.roleDefinition.permissions.map((p) => p.permission_code);
      req.user = {
        permissions: grants,
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.roleDefinition.name as Role,
        preferred_language: user.preferred_language,
        sessionId: String(payload.sid ?? ''),
      };
    } catch {
      throw new UnauthorizedException(
        'Your session has expired. Please sign in again.',
      );
    }
    const permissions =
      this.reflector.getAllAndOverride<Permission[]>('permissions', [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    if (permissions.some((p) => !grants.includes(p)))
      throw new ForbiddenException(
        'You do not have permission for this action',
      );
    return true;
  }
}
