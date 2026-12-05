/**
 * Prismatic — Distilled Persona Library API
 * GET /api/persona-library
 *
 * Uses Pool from @neondatabase/serverless (WebSocket mode) to bypass both:
 * 1. Prisma engine binary incompatibility with Vercel Node.js runtime
 * 2. Neon HTTP API column-name normalization (lowercases identifiers)
 *
 * FIX v2: Explicit column selection + lowercase aliases for Neon HTTP API.
 * The Neon HTTP API lowercases ALL identifiers, so schema camelCase fields like
 * "taglineZh" become "taglinezh" in query results. We alias them explicitly to
 * both camelCase (for consumers expecting camelCase) and lowercase (for Neon).
 */

export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const domain = searchParams.get('domain');
    const published = searchParams.get('published');
    const search = searchParams.get('search');
    const sortBy = searchParams.get('sortBy') || 'distillDate';
    const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 100);

    const orderByMap: Record<string, string> = {
      score: 'finalScore:desc',
      name: 'nameZh:asc',
      default: 'distillDate:desc',
    };
    const orderBy = orderByMap[sortBy] ?? orderByMap.default;
    const [orderField, orderDir] = orderBy.split(':') as [string, 'asc' | 'desc'];

    const where: Record<string, unknown> = { isActive: true };
    if (domain) where.domain = domain;
    if (published === 'true') where.isPublished = true;
    if (search) {
      where.OR = [
        { nameZh: { contains: search, mode: 'insensitive' } },
        { nameEn: { contains: search, mode: 'insensitive' } },
        { name: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.distilledPersona.findMany({
        where,
        orderBy: { [orderField]: orderDir },
        take: limit,
      }),
      prisma.distilledPersona.count({ where }),
    ]);

    console.log('[PersonaLibrary GET] items=', items.length, 'total=', total, 'where=', JSON.stringify(where));

    return NextResponse.json({
      items: items.map((p) => {
        const normalized: Record<string, unknown> = { ...p };
        return normalized;
      }),
      total,
      domains: ['philosophy', 'science', 'technology', 'investment', 'strategy', 'history', 'literature', 'product'],
    });
  } catch (err: unknown) {
    console.error('[PersonaLibrary GET] CAUGHT:', err instanceof Error ? err.stack : String(err));
    return NextResponse.json({ items: [], total: 0, domains: [], error: String(err) }, { status: 500 });
  }
}
