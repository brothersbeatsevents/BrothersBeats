import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../store';
import { User, UserRole } from '../types';
import {
  verifyCognitoToken,
  isConfigured as cognitoConfigured,
} from '../services/cognito';

const JWT_SECRET = process.env.JWT_SECRET || 'brothers-beats-local-dev-secret';
const USE_COGNITO = !!process.env.COGNITO_USER_POOL_ID;
const ADMIN_GROUP = process.env.COGNITO_ADMIN_GROUP_NAME || 'ADMIN';
const SUPER_ADMIN_GROUP =
  process.env.COGNITO_SUPER_ADMIN_GROUP_NAME || 'SUPER_ADMIN';

// Fail-fast in production: if Cognito is not configured and no JWT_SECRET is provided, tokens are forgeable
if (
  process.env.USE_DYNAMODB &&
  !process.env.COGNITO_USER_POOL_ID &&
  !process.env.JWT_SECRET
) {
  throw new Error(
    '[Auth] JWT_SECRET must be set in production when Cognito is not configured',
  );
}

export interface AuthRequest extends Request {
  user?: User;
  verifiedEmail?: string;
}

// Generate a mock JWT for local dev (only used when Cognito is not configured)
export function generateToken(user: User): string {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: '24h' },
  );
}

function isFederatedCognitoUsername(username?: string): boolean {
  if (!username) return false;
  return /^(google|facebook|apple|signinwithapple|loginwithamazon|oidc|saml)_/i.test(username);
}

// ── Resolve user from token payload ──
async function resolveUser(decoded: {
  sub: string;
  email?: string;
  emailVerified: boolean;
  groups?: string[];
  username?: string;
}): Promise<User | null> {
  // Try by cognito_sub first (for Cognito users)
  if (USE_COGNITO) {
    const bySub = await db.findBy<User>('users', 'cognito_sub', decoded.sub);
    if (bySub) return bySub;
  }

  // Try by ID (for local dev mock tokens)
  if (!USE_COGNITO) {
    const byId = await db.get<User>('users', decoded.sub);
    if (byId) return byId;
  }

  // Email fallback: require verified email, and never cross-link a different
  // Cognito identity or allow a federated identity to resolve a privileged admin record.
  if (decoded.email && decoded.emailVerified) {
    const byEmail = await db.findBy<User>('users', 'email', decoded.email);
    if (byEmail) {
      if (USE_COGNITO) {
        if (byEmail.cognito_sub && byEmail.cognito_sub !== decoded.sub) {
          return null;
        }
        const isPrivilegedRecord =
          byEmail.role === 'ADMIN' || byEmail.role === 'SUPER_ADMIN';
        if (isPrivilegedRecord) {
          const tokenHasAdminGroup =
            decoded.groups?.includes(SUPER_ADMIN_GROUP) ||
            decoded.groups?.includes(ADMIN_GROUP);
          if (isFederatedCognitoUsername(decoded.username) || !tokenHasAdminGroup) {
            return null;
          }
        }
      }
      return byEmail;
    }
  }

  return null;
}

// ── Token verification (Cognito or local JWT) ──
async function verifyToken(token: string): Promise<{
  sub: string;
  email?: string;
  emailVerified: boolean;
  groups?: string[];
  username?: string;
}> {
  if (USE_COGNITO && cognitoConfigured()) {
    const payload = await verifyCognitoToken(token);
    return {
      sub: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === true,
      groups: payload['cognito:groups'],
      username: payload['cognito:username'],
    };
  }

  // Local dev: verify with JWT_SECRET
  const decoded = jwt.verify(token, JWT_SECRET) as {
    sub: string;
    email: string;
    role: string;
  };
  return {
    sub: decoded.sub,
    email: decoded.email,
    emailVerified: true,
    groups: [decoded.role],
  };
}

// Derive the application role from Cognito group membership (source of truth
// when Cognito is enabled). Never fall back to a stale DynamoDB admin role
// when Cognito groups are absent or do not grant admin access.
export function resolveRoleFromGroups(
  groups: string[] | undefined,
  fallback: UserRole,
  cognitoActive: boolean = USE_COGNITO,
): UserRole {
  if (groups?.includes(SUPER_ADMIN_GROUP)) return 'SUPER_ADMIN';
  if (groups?.includes(ADMIN_GROUP)) return 'ADMIN';
  if (groups?.includes('CUSTOMER')) return 'CUSTOMER';
  return cognitoActive ? 'CUSTOMER' : fallback;
}

// Verify token and attach user to request
export async function authenticate(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }

  try {
    const token = authHeader.substring(7);
    const decoded = await verifyToken(token);
    const user = await resolveUser(decoded);
    if (!user) {
      res.status(401).json({ success: false, error: 'User not found' });
      return;
    }
    if (user.disabled) {
      res.status(403).json({ success: false, error: 'Account disabled' });
      return;
    }
    const effectiveRole = resolveRoleFromGroups(decoded.groups, user.role);
    req.user = effectiveRole === user.role ? user : { ...user, role: effectiveRole };
    if (decoded.emailVerified && decoded.email?.trim().toLowerCase() === user.email.trim().toLowerCase()) {
      req.verifiedEmail = user.email.trim().toLowerCase();
    }
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Invalid token' });
  }
}

// Optional auth - sets user if token present but doesn't require it
export async function optionalAuth(
  req: AuthRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const token = authHeader.substring(7);
      const decoded = await verifyToken(token);
      const user = await resolveUser(decoded);
      if (user && !user.disabled) {
        const effectiveRole = resolveRoleFromGroups(decoded.groups, user.role);
        req.user = effectiveRole === user.role ? user : { ...user, role: effectiveRole };
        if (decoded.emailVerified && decoded.email?.trim().toLowerCase() === user.email.trim().toLowerCase()) {
          req.verifiedEmail = user.email.trim().toLowerCase();
        }
      }
    } catch {
      // silently continue without auth
    }
  }
  next();
}

// Role-based authorization
export function authorize(...roles: UserRole[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res
        .status(401)
        .json({ success: false, error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res
        .status(403)
        .json({ success: false, error: 'Insufficient permissions' });
      return;
    }
    next();
  };
}

// Admin check (ADMIN or SUPER_ADMIN)
export const ADMIN_ROLES: UserRole[] = ['ADMIN', 'SUPER_ADMIN'];

export function requireAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }
  if (!ADMIN_ROLES.includes(req.user.role)) {
    res.status(403).json({ success: false, error: 'Admin access required' });
    return;
  }
  next();
}

export function requireSuperAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }
  if (req.user.role !== 'SUPER_ADMIN') {
    res
      .status(403)
      .json({ success: false, error: 'Super admin access required' });
    return;
  }
  next();
}
