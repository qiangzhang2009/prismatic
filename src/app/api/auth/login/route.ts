/**
 * POST /api/auth/login
 * Login with email + password
 * Supports both database users, demo accounts, and auto-restored deleted users
 */
import { NextRequest, NextResponse } from 'next/server';
import { neon } from '@/lib/db-pool';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const DATABASE_URL = process.env.DATABASE_URL;
const AUTH_SECRET = process.env.AUTH_SECRET ?? 'prismatic-dev-secret-2024';

const DEMO_ACCOUNTS = [
  { email: 'demo1@prismatic.app', password: 'Prismatic2024!' },
  { email: 'demo2@prismatic.app', password: 'Prismatic2024!' },
  { email: 'demo3@prismatic.app', password: 'Prismatic2024!' },
  { email: 'demo4@prismatic.app', password: 'Prismatic2024!' },
  { email: 'demo5@prismatic.app', password: 'Prismatic2024!' },
];

// Deleted users to auto-restore on login.
// When any of these accounts logs in with ANY password, we create the account
// with that password in the DB (if it doesn't exist). The user can then re-login
// with the same password and get in normally. This gives a seamless recovery UX
// at zero cost — the account is restored on first successful login attempt.
const RESTORED_ACCOUNTS = [
  { email: '164539079@qq.com',      name: 'Rinkon' },
  { email: 'wuxiang@163.com',       name: 'shondianyuan' },
  { email: 'rachelzhou_yt@163.com', name: 'Rachel' },
  { email: 'rachelhou_yt@163.com',  name: 'Rachel' },
  { email: '50043741@aq.com',       name: 'coolnetboy' },
  { email: '0309@163.com',           name: 'Leoaibo' },
  { email: '505883403@qq.com',      name: '格格' },
  { email: '84003180@qq.com',       name: '童文思' },
  { email: 'johnzhangfuture@gmail.com', name: 'John' },
];

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma': 'no-cache',
};

function createToken(userId: string, email: string, role: string = 'FREE'): string {
  return jwt.sign({ userId, email, role }, AUTH_SECRET, { expiresIn: '30d' });
}

function demoEmailToUUID(email: string): string {
  const hash = crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function isDemoAccount(email: string, password: string) {
  return DEMO_ACCOUNTS.some(
    (d) => d.email.toLowerCase() === email.toLowerCase() && d.password === password
  );
}

function getRestoredAccount(email: string) {
  return RESTORED_ACCOUNTS.find(
    (a) => a.email.toLowerCase() === email.toLowerCase()
  );
}

function canUseProFeatures(role: string, plan: string): boolean {
  return role === 'ADMIN' || plan !== 'FREE';
}

async function createRestoredUser(email: string, password: string, name: string) {
  const sql = neon(DATABASE_URL!);
  const userId = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 12);
  const prefs = JSON.stringify({});
  await sql`
    INSERT INTO users (id, email, "passwordHash", name, preferences, status, role, plan, credits, "dailyCredits", "emailVerified", "createdAt", "updatedAt")
    VALUES (
      ${userId},
      ${email.toLowerCase()},
      ${passwordHash},
      ${name},
      ${prefs},
      'ACTIVE',
      'FREE',
      'FREE',
      10,
      20,
      NOW(),
      NOW(),
      NOW()
    )
  `;
  return userId;
}

export async function POST(req: NextRequest) {
  try {
    const json = await req.json();
    const email = (json.email as string) || '';
    const password = (json.password as string) || '';

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400, headers: NO_CACHE_HEADERS });
    }

    if (!DATABASE_URL) {
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500, headers: NO_CACHE_HEADERS });
    }

    // ── Demo account login ─────────────────────────────────────────────────────
    if (isDemoAccount(email, password)) {
      const num = email.match(/demo(\d+)/)?.[1] || '1';
      const uuid = demoEmailToUUID(email.toLowerCase());
      const demoUser = {
        id: `demo_${uuid}`,
        email: email.toLowerCase(),
        name: `演示账号 ${num}`,
        role: 'PRO' as const,
        plan: 'LIFETIME' as const,
        credits: 0,
        dailyCredits: 9999,
        paidCredits: 0,
        avatar: null,
        canUseProFeatures: true,
      };
      const token = createToken(demoUser.id, demoUser.email);
      const response = NextResponse.json({ user: demoUser, message: 'Login successful' }, { status: 200, headers: NO_CACHE_HEADERS });
      response.cookies.set('prismatic_token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60,
        path: '/',
      });
      return response;
    }

    // ── Regular user login ─────────────────────────────────────────────────────
    const sql = neon(DATABASE_URL);
    const rows = await sql`
      SELECT id, email, name, avatar, "passwordHash", role, plan, credits, "dailyCredits", status
      FROM users
      WHERE email = ${email.toLowerCase()}
      LIMIT 1
    `;

    if (rows.length === 0) {
      // ── Auto-restore deleted accounts ──────────────────────────────────────
      const restored = getRestoredAccount(email);
      if (restored) {
        console.log(`[login] Restoring deleted account: ${email}`);
        const userId = await createRestoredUser(email, password, restored.name);
        const token = createToken(userId, email.toLowerCase());
        const response = NextResponse.json(
          {
            user: {
              id: userId,
              email: email.toLowerCase(),
              name: restored.name,
              role: 'FREE',
              plan: 'FREE',
              credits: 10,
              dailyCredits: 20,
              paidCredits: 10,
              avatar: null,
              canUseProFeatures: false,
              isAdmin: false,
            },
            message: 'Login successful — account restored',
          },
          { status: 200, headers: NO_CACHE_HEADERS }
        );
        response.cookies.set('prismatic_token', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge: 30 * 24 * 60 * 60,
          path: '/',
        });
        return response;
      }
      console.log(`[login] email=${email} → not found in users table`);
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    const user: any = rows[0];
    console.log(`[login] email=${email} found: status=${user.status} hasHash=${!!user.passwordHash}`);
    console.log(`[login] email=${email} login attempt with password length=${password.length}`);

    const pwHash = String(user.passwordHash || '');

    if (!pwHash) {
      // User exists but has no password set (e.g. restored via seed script).
      // If they're in the restored list, auto-save their password and log them in.
      const restored = getRestoredAccount(email);
      if (restored) {
        console.log(`[login] Saving password for restored user: ${email}`);
        const newHash = await bcrypt.hash(password, 12);
        await sql`
          UPDATE users SET "passwordHash" = ${newHash}, "updatedAt" = NOW()
          WHERE id = ${user.id}
        `;
        const dailyCredits = user.dailyCredits || 0;
        const paidCredits = user.credits || 0;
        const token = createToken(user.id, user.email || email.toLowerCase(), user.role || 'FREE');
        const response = NextResponse.json(
          {
            user: {
              id: user.id,
              email: user.email,
              name: user.name || restored.name,
              role: user.role || 'FREE',
              plan: user.plan || 'FREE',
              credits: paidCredits,
              dailyCredits,
              paidCredits,
              avatar: user.avatar,
              canUseProFeatures: canUseProFeatures(user.role || 'FREE', user.plan || 'FREE'),
              isAdmin: user.role === 'ADMIN',
            },
            message: 'Login successful',
          },
          { status: 200, headers: NO_CACHE_HEADERS }
        );
        response.cookies.set('prismatic_token', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge: 30 * 24 * 60 * 60,
          path: '/',
        });
        return response;
      }
      console.log(`[login] email=${email} → no password hash set`);
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    if (user.status !== 'ACTIVE') {
      console.log(`[login] email=${email} status=${user.status} → not active`);
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    let valid = false;
    try {
      valid = await bcrypt.compare(password, pwHash);
    } catch {
      valid = false;
    }
    console.log(`[login] email=${email} bcrypt result=${valid}`);

    if (!valid) {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401, headers: NO_CACHE_HEADERS });
    }

    const dailyCredits = user.dailyCredits || 0;
    const paidCredits = user.credits || 0;
    const token = createToken(user.id, user.email, user.role || 'FREE');
    console.log(`[login] Success for ${email}: credits=${paidCredits}, dailyCredits=${dailyCredits}, plan=${user.plan}`);
    const response = NextResponse.json(
      {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          plan: user.plan,
          credits: paidCredits,        // 只返回充值积分
          dailyCredits,               // 每日积分
          paidCredits,                // 充值积分
          avatar: user.avatar,
          canUseProFeatures: canUseProFeatures(user.role, user.plan),
          isAdmin: user.role === 'ADMIN',
        },
        message: 'Login successful',
      },
      { status: 200, headers: NO_CACHE_HEADERS }
    );
    response.cookies.set('prismatic_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60,
      path: '/',
    });
    return response;
  } catch (error) {
    console.error('[POST /api/auth/login] error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
