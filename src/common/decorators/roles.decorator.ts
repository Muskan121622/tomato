import { SetMetadata } from '@nestjs/common';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export const ROLES_KEY = 'roles';
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);
