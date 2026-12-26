import bcrypt from 'bcryptjs';
import type { Pool } from 'pg';
import { signAuthToken, type UserRole } from '../../shared/auth.js';
import { isUniqueViolation, withTransaction } from '../../shared/db.js';
import { AppError } from '../../shared/errors.js';

const BCRYPT_ROUNDS = 10;

export interface RegisterInput {
  email: string;
  password: string;
  role: Exclude<UserRole, 'admin'>;
  lat?: number | undefined;
  lng?: number | undefined;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface AuthResult {
  user: {
    id: string;
    role: UserRole;
    email: string;
  };
  token: string;
}

interface UserRow {
  id: string;
  role: UserRole;
  email: string;
  password_hash: string | null;
}

export class AuthService {
  constructor(
    private readonly pool: Pool,
    private readonly jwtSecret: string,
  ) {}

  async register(input: RegisterInput): Promise<AuthResult> {
    if (input.role === 'restaurant' && (input.lat === undefined || input.lng === undefined)) {
      throw new AppError(400, 'LOCATION_REQUIRED', 'Restaurants must provide lat and lng');
    }

    const email = input.email.trim().toLowerCase();
    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

    let created: { id: string; role: UserRole; email: string };
    try {
      created = await withTransaction(this.pool, async (client) => {
        const result = await client.query<{ id: string; role: UserRole; email: string }>(
          `INSERT INTO users (role, email, password_hash, lat, lng)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, role, email`,
          [input.role, email, passwordHash, input.lat ?? null, input.lng ?? null],
        );
        const user = result.rows[0]!;
        if (input.role === 'rider') {
          await client.query(
            `INSERT INTO riders (user_id, capacity) VALUES ($1, 2)`,
            [user.id],
          );
        }
        return user;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
      }
      throw error;
    }

    const token = await signAuthToken({ sub: created.id, role: created.role }, this.jwtSecret);
    return { user: created, token };
  }

  async login(input: LoginInput): Promise<AuthResult> {
    const email = input.email.trim().toLowerCase();
    const result = await this.pool.query<UserRow>(
      `SELECT id, role, email, password_hash FROM users WHERE email = $1`,
      [email],
    );
    const user = result.rows[0];
    if (!user || !user.password_hash) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const match = await bcrypt.compare(input.password, user.password_hash);
    if (!match) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = await signAuthToken({ sub: user.id, role: user.role }, this.jwtSecret);
    return {
      user: { id: user.id, role: user.role, email: user.email },
      token,
    };
  }

  async seedAdmin(email: string, password: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await this.pool.query(
      `INSERT INTO users (role, email, password_hash)
       VALUES ('admin', $1, $2)
       ON CONFLICT (email) DO NOTHING`,
      [normalizedEmail, passwordHash],
    );
  }
}
