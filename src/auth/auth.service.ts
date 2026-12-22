import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../database/database.service';
import { UserRole } from '../common/decorators/roles.decorator';
import { LoginDto, RegisterDto } from './dto/auth.dto';

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const email = dto.email.toLowerCase().trim();
    const passwordHash = await bcrypt.hash(dto.password, 10);

    return this.db.withTransaction(async (client) => {
      const existing = await client.query(
        'SELECT id FROM users WHERE email = $1',
        [email],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        throw new ConflictException({
          code: 'EMAIL_EXISTS',
          message: 'An account with this email already exists',
        });
      }

      const userId = randomUUID();
      await client.query(
        `INSERT INTO users (id, name, email, password_hash, role)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, dto.name.trim(), email, passwordHash, dto.role],
      );

      let riderId: string | undefined;
      let restaurantId: string | undefined;

      if (dto.role === 'rider') {
        riderId = randomUUID();
        const capacity = dto.rider_capacity ?? 2;
        await client.query(
          `INSERT INTO riders (id, user_id, capacity, is_online)
           VALUES ($1, $2, $3, false)`,
          [riderId, userId, capacity],
        );
      } else if (dto.role === 'restaurant') {
        restaurantId = randomUUID();
        const name = dto.restaurant_name?.trim() || `${dto.name.trim()}'s Kitchen`;
        const lat = dto.lat ?? 22.5726;
        const lng = dto.lng ?? 88.3639;
        await client.query(
          `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4, $5)`,
          [restaurantId, userId, name, lat, lng],
        );
      }

      const token = this.signToken({
        userId,
        email,
        role: dto.role,
        riderId,
        restaurantId,
      });

      return {
        user: {
          id: userId,
          name: dto.name.trim(),
          email,
          role: dto.role,
          ...(riderId ? { rider_id: riderId } : {}),
          ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        },
        access_token: token,
      };
    });
  }

  async login(dto: LoginDto) {
    const email = dto.email.toLowerCase().trim();
    const res = await this.db.query<{
      id: string;
      name: string;
      email: string;
      password_hash: string;
      role: UserRole;
    }>('SELECT id, name, email, password_hash, role FROM users WHERE email = $1', [
      email,
    ]);

    if (!res.rowCount || res.rowCount === 0) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      });
    }

    const user = res.rows[0];
    const valid = await bcrypt.compare(dto.password, user.password_hash);
    if (!valid) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
      });
    }

    let riderId: string | undefined;
    let restaurantId: string | undefined;

    if (user.role === 'rider') {
      const r = await this.db.query<{ id: string }>(
        'SELECT id FROM riders WHERE user_id = $1',
        [user.id],
      );
      riderId = r.rows[0]?.id;
    } else if (user.role === 'restaurant') {
      const rest = await this.db.query<{ id: string }>(
        'SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1',
        [user.id],
      );
      restaurantId = rest.rows[0]?.id;
    }

    const token = this.signToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      riderId,
      restaurantId,
    });

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        ...(riderId ? { rider_id: riderId } : {}),
        ...(restaurantId ? { restaurant_id: restaurantId } : {}),
      },
      access_token: token,
    };
  }

  signToken(params: {
    userId: string;
    email: string;
    role: UserRole;
    riderId?: string;
    restaurantId?: string;
  }): string {
    return this.jwtService.sign({
      sub: params.userId,
      email: params.email,
      role: params.role,
      ...(params.riderId ? { riderId: params.riderId } : {}),
      ...(params.restaurantId ? { restaurantId: params.restaurantId } : {}),
    });
  }
}
