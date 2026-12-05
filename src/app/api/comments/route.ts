/**
 * GET /api/comments — List comments
 * POST /api/comments — Create a comment (open to everyone)
 */
import { NextRequest, NextResponse } from 'next/server';
import { neon, NeonQueryFunction } from '@/lib/db-pool';
import { prisma } from '@/lib/prisma';
import { cookies } from 'next/headers';
import { processCommentInteractions } from '@/lib/guardian-engine';
import { verifyJWTToken } from '@/lib/user-management';
import { lookupIP, generateAvatarSeed, getAvatarUrl, COUNTRY_NAMES } from '@/lib/geo';
import { extractGuardianMention } from '@/lib/guardian-mention';
import { PERSONAS } from '@/lib/personas';
import { RateLimiter, getClientIP } from '@/lib/rate-limit';
import { summarizeReactions } from '@/lib/comment-reactions';
import { formatDbTimestamp } from '@/lib/db-timestamp';

// Node.js runtime: enables 60s timeout (vs Edge's ~10s limit).
// This is critical for guardian LLM replies which can take 5-15s.
export const runtime = 'nodejs';

const RATE_LIMIT = 10;
const RATE_WINDOW = 60 * 1000;
const commentRateLimiter = new RateLimiter({ limit: RATE_LIMIT, windowMs: RATE_WINDOW });

function checkRateLimit(ip: string): boolean {
  return commentRateLimiter.check(ip);
}

const ADJECTIVES = [
  '好奇的', '安静的', '热情的', '浪漫的', '理性的', '忧郁的', '乐观的', '深思的',
  '勇敢的', '温柔的', '神秘的', '幽默的', '冷静的', '活泼的', '文艺的', '务实的',
  '悠闲的', '奔放的', '内敛的', '洒脱的',
];
const ANIMALS = [
  '松鼠', '小鹿', '飞鸟', '游鱼', '萤火虫', '蝴蝶', '小猫', '小兔',
  '海豚', '企鹅', '熊猫', '狐狸', '狼', '豹', '鹤', '龟',
  '鹰', '鸽', '鲸', '熊',
];

function randomNickname(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
  return `${adj}${animal}`;
}

/**
 * Return the YYYY-MM-DD day *after* the given day.
 *
 * Used to build a half-open date range `[day 00:00:00, nextDay 00:00:00)` so
 * that the whole day is covered without relying on sub-second precision.
 */
function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// GET - List comments
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const limit = Math.min(parseInt(searchParams.get('limit') || '20') || 20, 50);
  const offset = Math.max(parseInt(searchParams.get('offset') || '0') || 0, 0);
  const sort = searchParams.get('sort') || 'latest';
  // authorType filter: "user" | "guardian" | "all"
  const authorType = searchParams.get('authorType') || 'all';
  // Date filter: a single YYYY-MM-DD day (the date picker's granularity)
  const date = searchParams.get('date');
  // Inclusive lower bound / exclusive upper bound for a date range
  const from = searchParams.get('from');
  const to = searchParams.get('to');

  try {
    const cookieStore = await cookies();
    const visitorId = cookieStore.get('prismatic-visitor')?.value || 'anonymous';

    // Use Neon directly to bypass any Prisma model proxy issues
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      return NextResponse.json({ error: 'DATABASE_URL not set' }, { status: 500 });
    }
    // eslint-disable-next-line
    const sql = neon(connectionString) as NeonQueryFunction<false, false>;

    // ── Build the WHERE clause ───────────────────────────────────────────────
    // `sql` is a tagged template, so a raw fragment cannot be interpolated into
    // the middle of it. We build a plain SQL condition string and pass the
    // values as bound parameters ($1, $2, ...) via sql.unsafe().
    const conditions: string[] = [
      `c."status" = 'published'`,
      `c."parentId" IS NULL`,
    ];
    const params: any[] = [];

    if (authorType === 'user' || authorType === 'guardian') {
      conditions.push(`c."authorType" = $${params.length + 1}`);
      params.push(authorType);
    }

    // Date filtering: `date` = single day, `from`/`to` = inclusive range.
    // Bounds are half-open: [start, end) with the end being the *next* day's
    // midnight. Using `< 23:59:59.999` instead would silently drop rows in
    // the final millisecond of the day.
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      conditions.push(`c."createdAt" >= $${params.length + 1}::timestamp`);
      params.push(`${date} 00:00:00`);
      conditions.push(`c."createdAt" < $${params.length + 1}::timestamp`);
      params.push(nextDay(date));
    } else {
      if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        conditions.push(`c."createdAt" >= $${params.length + 1}::timestamp`);
        params.push(`${from} 00:00:00`);
      }
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        conditions.push(`c."createdAt" < $${params.length + 1}::timestamp`);
        params.push(nextDay(to));
      }
    }

    const whereClause = conditions.join(' AND ');

    // ── Ordering ─────────────────────────────────────────────────────────────
    // "popular" must be sorted in SQL. Sorting in memory after LIMIT/OFFSET
    // yields a wrong page (it sorts only the current page, not the full set).
    //
    // `reactions` is JSONB and may hold either an array of {emoji,visitorId}
    // entries or an object mapping emoji -> count, so the reaction total is
    // computed defensively to avoid jsonb_array_length() on a scalar.
    const orderBy =
      sort === 'popular'
        ? `ORDER BY (
             SELECT COALESCE(SUM(
               CASE
                 WHEN jsonb_typeof(r.reactions) = 'array' THEN jsonb_array_length(r.reactions)
                 WHEN jsonb_typeof(r.reactions) = 'object' THEN (
                   SELECT COALESCE(SUM(e.v::numeric), 0)
                   FROM jsonb_each_text(r.reactions) AS e(k, v)
                   WHERE e.v ~ '^[0-9]+$'
                 )
                 ELSE 0
               END
             ), 0) FROM comments r WHERE r.id = c.id
           ) DESC, c."createdAt" DESC`
        : `ORDER BY c."createdAt" DESC`;

    const rows = await sql.unsafe(
      `
      SELECT
        c.id,
        c.content,
        c.nickname,
        c."avatarSeed",
        c.gender,
        c."geoCountryCode",
        c."geoCountry",
        c."geoRegion",
        c."geoCity",
        c."createdAt",
        c."updatedAt",
        c.reactions,
        c."personaSlug",
        c."authorType",
        c."mentionedGuardianId",
        c."mentionedGuardianReply",
        c."mentionedGuardianRepliedAt",
        (
          SELECT COUNT(*)
          FROM comments r
          WHERE r."parentId" = c.id AND r.status = 'published'
        ) AS reply_count
      FROM comments c
      WHERE ${whereClause}
      ${orderBy}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `,
      [...params, limit, offset]
    );

    const countRows = await sql.unsafe(
      `SELECT COUNT(*) as total FROM comments c WHERE ${whereClause}`,
      params
    );

    const total = Number((countRows[0] as any)?.total ?? 0);

    const processedComments = [];
    for (let i = 0; i < rows.length; i++) {
      const c = rows[i] as any;
      const { counts, userReaction, total: reactionTotal } = summarizeReactions(
        c.reactions,
        visitorId
      );

      const geoCountry = COUNTRY_NAMES[c.geoCountryCode || ''] || c.geoCountry || '';
      const location = [geoCountry, c.geoRegion, c.geoCity].filter(Boolean).join(' · ') || null;

      processedComments.push({
        id: c.id,
        content: c.content,
        author_name: c.nickname,
        author_avatar: null,
        avatar_url: c.avatarSeed ? getAvatarUrl(c.avatarSeed, c.gender || undefined) : null,
        display_name: c.nickname,
        gender: c.gender || null,
        location,
        // Raw SQL path: the driver already applies the Postgres session
        // timezone, so these values are correct UTC instants. Do NOT re-anchor
        // them — that would shift them by the UTC offset a second time.
        created_at: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
        updated_at: c.updatedAt ? new Date(c.updatedAt).toISOString() : new Date().toISOString(),
        is_pinned: false,
        is_edited: false,
        likes: 0,
        reactions: counts,
        reactionCount: reactionTotal,
        userReaction,
        view_count: 0,
        report_count: 0,
        replyCount: Number(c.reply_count ?? 0),
        personaSlug: c.personaSlug,
        authorType: c.authorType || 'user',
        mentionedGuardianId: c.mentionedGuardianId ?? null,
        mentionedGuardianReply: c.mentionedGuardianReply ?? null,
        mentionedGuardianRepliedAt: c.mentionedGuardianRepliedAt
          ? new Date(c.mentionedGuardianRepliedAt).toISOString()
          : null,
        mentionedGuardianName: c.mentionedGuardianId
          ? PERSONAS[c.mentionedGuardianId]?.nameZh ?? null
          : null,
        ipHash: (c.ipHash as string) || null,
        userId: (c.userId as string) || null,
      });
    }

    // NOTE: "popular" ordering is handled in SQL (see orderBy above). Sorting
    // here would only reorder the current page, producing incorrect pagination.

    return NextResponse.json({
      comments: processedComments,
      total,
      hasMore: offset + limit < total,
      authorType,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('Failed to fetch comments:', msg);
    return NextResponse.json({ error: 'Failed to fetch comments', detail: msg }, { status: 500 });
  }
}

// POST - Create comment
export async function POST(req: NextRequest) {
  const ip = getClientIP(req.headers);

  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment.' },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const { content, parentId, gender, personaSlug, mentionedGuardianId: incomingGuardianId } = body;
    const visitorIdFromHeader = req.headers.get('x-visitor-id');

    if (!content || typeof content !== 'string' || content.trim().length === 0) {
      return NextResponse.json({ error: 'Content is required' }, { status: 400 });
    }

    if (content.length > 1000) {
      return NextResponse.json({ error: 'Content must be 1000 characters or less' }, { status: 400 });
    }

    const cookieStore = await cookies();
    const token = cookieStore.get('prismatic_token')?.value;

    let nickname: string;
    let avatarSeed: string | null = null;
    let ipHash: string | null = null;
    let userId: string | null = null;

    if (token) {
      const payload = verifyJWTToken(token);
      if (payload) {
        const { getUserById } = await import('@/lib/user-management');
        const user = await getUserById(payload.userId);
        if (user) {
          nickname = (user.name || user.email.split('@')[0]).slice(0, 30);
          userId = user.id;
        } else {
          nickname = randomNickname();
          avatarSeed = generateAvatarSeed(ip, gender);
          ipHash = visitorIdFromHeader || ip.slice(0, 64);
        }
      } else {
        nickname = randomNickname();
        avatarSeed = generateAvatarSeed(ip, gender);
        ipHash = visitorIdFromHeader || ip.slice(0, 64);
      }
    } else {
      nickname = randomNickname();
      avatarSeed = generateAvatarSeed(ip, gender);
      ipHash = ip.slice(0, 64);
    }

    // ── Parallel: geo lookup (with 500ms timeout) ────────────────────────────
    let geoCountryCode: string | null = null;
    let geoCountry: string | null = null;
    let geoRegion: string | null = null;
    let geoCity: string | null = null;
    let mentionedGuardianId: string | null = null;

    const geoPromiseTimed = Promise.race([
      lookupIP(ip),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]).catch(() => null);

    const [geo] = await Promise.all([geoPromiseTimed]);

    if (geo) {
      geoCountryCode = geo.countryCode;
      geoCountry = geo.country;
      geoRegion = geo.region;
      geoCity = geo.city;
    }

    // Resolve mentioned guardian:
    // 1. Explicit incomingGuardianId (from "继续追问") → use directly
    // 2. Otherwise → parse @mentions from content via the full persona list (no schedule dependency)
    if (incomingGuardianId) {
      mentionedGuardianId = incomingGuardianId;
    } else {
      const mentionResult = extractGuardianMention(content, []);
      if (mentionResult.mentionedPersonaId) {
        mentionedGuardianId = mentionResult.mentionedPersonaId;
      }
    }

    const newComment = await prisma.comment.create({
      data: {
        content: content.trim(),
        userId,
        nickname,
        avatarSeed,
        ipHash,
        gender: gender || null,
        geoCountryCode,
        geoCountry,
        geoRegion,
        geoCity,
        parentId: parentId || null,
        type: parentId ? 'reply' : 'comment',
        personaSlug: personaSlug || null,
        status: 'published',
        // Real visitor posts are always "user"; the guardian engine writes
        // "guardian" rows into its own path.
        authorType: 'user',
        reactions: [],
        mentionedGuardianId,
      },
    });

    const avatarUrl = avatarSeed ? getAvatarUrl(avatarSeed, gender || undefined) : null;
    const location = [geoCountry, geoRegion, geoCity].filter(Boolean).join(' · ') || null;

    // ── Fire-and-forget: guardian LLM reply ─────────────────────────────────
    // Rules:
    // 1. Root comments with @mention → SYNCHRONOUS LLM reply (persona responds before API returns)
    // 2. Replies with mentionedGuardianId (继续追问) → SYNCHRONOUS LLM reply
    // 3. Root comments without @mention → organic probabilistic engagement (fire-and-forget)
    // 4. Replies without mention → never trigger guardian engine
    const isRootComment = !parentId;
    if (isRootComment) {
      if (mentionedGuardianId) {
        // SYNCHRONOUS: await the LLM reply so DB is updated before response
        const result = await processCommentInteractions(newComment.id, content.trim(), nickname, mentionedGuardianId);
        if (result.reply) {
          return NextResponse.json({
            success: true,
            comment: {
              id: newComment.id,
              content: newComment.content,
              author_name: nickname,
              author_avatar: null,
              avatar_url: avatarUrl,
              display_name: nickname,
              gender: gender || null,
              location,
              created_at: formatDbTimestamp(newComment.createdAt),
              updated_at: new Date().toISOString(),
              is_pinned: false,
              is_edited: false,
              likes: 0,
              reactions: [],
              reactionCount: 0,
              userReaction: null,
              view_count: 0,
              report_count: 0,
              replyCount: 0,
              personaSlug: newComment.personaSlug,
              authorType: 'user',
              mentionedGuardianId,
              mentionedGuardianReply: result.reply,
              mentionedGuardianRepliedAt: new Date().toISOString(),
              mentionedGuardianName: PERSONAS[mentionedGuardianId]?.nameZh || null,
              ipHash: ipHash,
            }
          });
        } else {
          // LLM failed — return the comment with pending hint so frontend polls for reply
          return NextResponse.json({
            success: true,
            comment: {
              id: newComment.id,
              content: newComment.content,
              author_name: nickname,
              author_avatar: null,
              avatar_url: avatarUrl,
              display_name: nickname,
              gender: gender || null,
              location,
              created_at: formatDbTimestamp(newComment.createdAt),
              updated_at: new Date().toISOString(),
              is_pinned: false,
              is_edited: false,
              likes: 0,
              reactions: [],
              reactionCount: 0,
              userReaction: null,
              view_count: 0,
              report_count: 0,
              replyCount: 0,
              personaSlug: newComment.personaSlug,
              authorType: 'user',
              mentionedGuardianId,
              mentionedGuardianReply: null,
              mentionedGuardianRepliedAt: null,
              mentionHint: `${PERSONAS[mentionedGuardianId]?.nameZh || '守望者'}正在思考中...`,
              mentionedGuardianName: PERSONAS[mentionedGuardianId]?.nameZh || null,
              ipHash: ipHash,
            }
          });
        }
      } else {
        processCommentInteractions(newComment.id, content.trim(), nickname, null)
          .catch((e) => console.error('[Comments] Organic reply failed:', e));
      }
    } else if (mentionedGuardianId) {
      // SYNCHRONOUS: await the LLM reply for 继续追问
      const result = await processCommentInteractions(newComment.id, content.trim(), nickname, mentionedGuardianId);
      if (result.reply) {
        return NextResponse.json({
          success: true,
          comment: {
            id: newComment.id,
            content: newComment.content,
            author_name: nickname,
            author_avatar: null,
            avatar_url: avatarUrl,
            display_name: nickname,
            gender: gender || null,
            location,
            created_at: formatDbTimestamp(newComment.createdAt),
            updated_at: new Date().toISOString(),
            is_pinned: false,
            is_edited: false,
            likes: 0,
            reactions: [],
            reactionCount: 0,
            userReaction: null,
            view_count: 0,
            report_count: 0,
            replyCount: 0,
            personaSlug: newComment.personaSlug,
            authorType: 'user',
            mentionedGuardianId,
            mentionedGuardianReply: result.reply,
            mentionedGuardianRepliedAt: new Date().toISOString(),
            mentionedGuardianName: PERSONAS[mentionedGuardianId]?.nameZh || null,
            ipHash: ipHash,
          }
        });
      } else {
        // LLM failed — return the reply with pending hint
        return NextResponse.json({
          success: true,
          comment: {
            id: newComment.id,
            content: newComment.content,
            author_name: nickname,
            author_avatar: null,
            avatar_url: avatarUrl,
            display_name: nickname,
            gender: gender || null,
            location,
            created_at: formatDbTimestamp(newComment.createdAt),
            updated_at: new Date().toISOString(),
            is_pinned: false,
            is_edited: false,
            likes: 0,
            reactions: [],
            reactionCount: 0,
            userReaction: null,
            view_count: 0,
            report_count: 0,
            replyCount: 0,
            personaSlug: newComment.personaSlug,
            authorType: 'user',
            mentionedGuardianId,
            mentionedGuardianReply: null,
            mentionedGuardianRepliedAt: null,
            mentionHint: `${PERSONAS[mentionedGuardianId]?.nameZh || '守望者'}正在思考中...`,
            mentionedGuardianName: PERSONAS[mentionedGuardianId]?.nameZh || null,
            ipHash: ipHash,
          }
        });
      }
    }

    return NextResponse.json({
      success: true,
      comment: {
        id: newComment.id,
        content: newComment.content,
        author_name: nickname,
        author_avatar: null,
        avatar_url: avatarUrl,
        display_name: nickname,
        gender: gender || null,
        location,
        created_at: formatDbTimestamp(newComment.createdAt),
        updated_at: formatDbTimestamp(newComment.updatedAt),
        is_pinned: false,
        is_edited: false,
        likes: 0,
        reactions: [],
        reactionCount: 0,
        userReaction: null,
        view_count: 0,
        report_count: 0,
        replyCount: 0,
        personaSlug: newComment.personaSlug,
        authorType: 'user',
        mentionedGuardianId,
        mentionedGuardianReply: null,   // will be picked up by frontend polling
        mentionedGuardianRepliedAt: null,
        mentionHint: mentionedGuardianId
          ? `${PERSONAS[mentionedGuardianId]?.nameZh || '守望者'}正在思考中...`
          : null,
        ipHash: ipHash,
      }
    });
  } catch (error) {
    console.error('Failed to create comment:', error);
    return NextResponse.json({ error: 'Failed to create comment' }, { status: 500 });
  }
}
