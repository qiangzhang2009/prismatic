/**
 * Prismatic Chat Stream API
 * Node.js Runtime — Server-Sent Events (SSE) streaming for chat responses.
 *
 * Why a separate endpoint:
 * - The non-streaming /api/chat returns a complete payload, which is fine
 *   for parsed-mode responses (roundtable / mission / council — they require
 *   full LLM output before we can structure the result).
 * - But for solo, oracle, fiction, council-advice — the user is staring at a
 *   blank bubble for 4–15 seconds. SSE delivers each token as it arrives.
 *
 * Protocol:
 *   First chunk    : event: meta      — conversationId, mode, mode participants
 *   While streaming: event: delta    — { content: "<delta>" }
 *   On length cap  : event: truncate  — { content: "<partial>", usage }
 *   On completion  : event: done      — { finishReason, usage, conversationId }
 *   On error       : event: error     — { error: "<message>" }
 *   Always last    : event: end
 *
 * DB persistence + points deduction happen ONLY after the LLM stream finishes,
 * to keep error handling simple and avoid half-persisted state.
 */

import { NextRequest } from 'next/server';
import { nanoid } from 'nanoid';
import { authenticateRequest } from '@/lib/user-management';
import { buildConversationId } from '@/lib/sync-engine';
import { resolveBillingMode } from '@/lib/billing/engine';
import { checkUserPoints, deductPoints } from '@/lib/points-service';
import { getPersonasByIds } from '@/lib/personas';
import { persistConversation } from '@/app/api/chat/route';
import { safeLLMStream } from '@/lib/llm-safe';
import { getModelName, estimateTokenCost } from '@/app/api/chat/route';
import type { Mode } from '@/lib/types';

export const runtime = 'nodejs';

// ─── SSE helpers ────────────────────────────────────────────────────────────

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const encoder = new TextEncoder();

// ─── Mode → handler config ───────────────────────────────────────────────────
// Which modes can be streamed here. roundtable / mission / epoch require
// structured parsing of the FULL LLM output (e.g. `**Name**: ...` patterns),
// so streaming them would force the client to render half-formed markdown.
// Those modes continue to use the non-streaming /api/chat endpoint.
type StreamableMode = 'solo';

interface SupportedRequest {
  mode: StreamableMode;
  participantIds: string[];
  message: string;
  conversationId?: string;
  history?: any[];
  conversationType?: 'CHAT' | 'MISSION' | 'DEBATE' | 'GUARDIAN';
  continueFrom?: { conversationId: string; afterMessageId: string };
}

async function readBody(request: NextRequest): Promise<{ body: any; parsed: SupportedRequest | { error: string; status: number } }> {
  const body = await request.json().catch(() => ({}));
  const { mode, participantIds, message, conversationId, conversationType } = body as any;

  if (mode !== 'solo') {
    // For now, /api/chat/stream only supports solo. Other modes return a clear
    // error so the client can fall back to the non-streaming /api/chat.
    return { body, parsed: { error: `Streaming not supported for mode="${mode}". Use /api/chat instead.`, status: 400 } };
  }
  if (!message?.trim() || !participantIds?.length) {
    return { body, parsed: { error: 'Invalid request: message and participantIds are required', status: 400 } };
  }
  return {
    body,
    parsed: { mode, participantIds, message, conversationId, history: body.history ?? [], conversationType },
  };
}

// ─── Route handler ──────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  console.log('[Stream/POST] enter, content-type=', request.headers.get('content-type'));
  const userId = await authenticateRequest(request);
  if (!userId) {
    return new Response(
      sse('error', { error: '请先登录后再使用对话功能' }) + sse('end', {}),
      { status: 401, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } },
    );
  }

  const { body, parsed } = await readBody(request);
  if ('error' in parsed) {
    return new Response(
      sse('error', { error: parsed.error }) + sse('end', {}),
      { status: parsed.status, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } },
    );
  }

  // Optional override (testing): maxTokensOverride in body caps the LLM output
  // — useful for verifying the "continue" affordance. Strip it before doing
  // anything else so it doesn't leak into persistence.
  const maxTokensOverride = body?.maxTokensOverride as number | undefined;

  const { mode, participantIds, message, conversationId, history, conversationType: cType } = parsed;

  // Points check up-front (do not start streaming if user has none)
  const pointsCheck = await checkUserPoints(userId);
  if (!pointsCheck.allowed) {
    return new Response(
      sse('error', {
        error: `积分不足：${pointsCheck.reason}`,
        code: 'POINTS_EXHAUSTED',
        totalPoints: pointsCheck.totalPoints,
      }) + sse('end', {}),
      { status: 429, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } },
    );
  }

  // Resolve personas
  const personas = getPersonasByIds(participantIds);
  if (!personas.length) {
    return new Response(
      sse('error', { error: 'No valid personas' }) + sse('end', {}),
      { status: 400, headers: { 'Content-Type': 'text/event-stream' } },
    );
  }
  const persona = personas[0];

  // Resolve billing
  const billing = await resolveBillingMode(userId);
  const llmApiKey = billing.apiKey || billing.platformApiKey;
  const llmContext = { userId, userPlan: 'FREE', provider: billing.provider, apiKey: llmApiKey };

  // Conversation ID
  const convId = buildConversationId(userId, participantIds);
  const newMessageId = nanoid();

  // Build prompt (same as handleSolo)
  const systemPrompt = `${persona.systemPromptTemplate}
Identity: ${persona.identityPrompt}
Strengths: ${persona.strengths.map((s: any) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join(', ')}
Use "I" not "this persona would...".
回答长度：简短提问用 80–150 字；一般提问 200–400 字；用户明确要求"详细/系统/完整"时才写 600+ 字。宁可少而精，不要凑字。`;

  const msgs: any[] = [{ role: 'system', content: systemPrompt }];
  for (const h of (history ?? []).slice(-8)) {
    msgs.push({ role: 'user', content: h.content });
    if (h.response) msgs.push({ role: 'assistant', content: h.response });
  }
  msgs.push({ role: 'user', content: message });

  // If this is a continue request, fold the existing partial answer into the
  // conversation as the previous assistant turn, then re-pose the original
  // user question with a "continue from where you stopped" instruction.
  const isContinue = !!body?.continueFrom?.existingContent;
  console.log('[Stream] isContinue=', isContinue, 'body.continueFrom.messageId=', body?.continueFrom?.messageId);
  if (isContinue) {
    console.log('[Stream] continue path, existingContent.length=', body.continueFrom.existingContent?.length);
    const existingContent = body.continueFrom.existingContent as string;
    // Insert the partial assistant turn immediately before the user message
    msgs.splice(-1, 0, { role: 'assistant', content: existingContent });
    // Re-pose the user question so the model has a clear "go on" cue
    msgs[msgs.length - 1] = {
      role: 'user',
      content: `（接上文）请从上一段结尾继续写。原文结束于：「${existingContent.slice(-80)}」`,
    };
  }

  // ─── Build the streaming response ─────────────────────────────────────────
  const stream = new ReadableStream({
    async start(controller) {
let accumulated = '';
  let finalUsage: any = undefined;
  let finalProvider: string | undefined;
  let finalFinishReason: 'stop' | 'length' | 'content_filter' | undefined;
  let streamError: string | null = null;

  // 1. Send meta
  controller.enqueue(encoder.encode(sse('meta', {
    conversationId: convId,
    messageId: newMessageId,
    mode,
    personaId: persona.id,
    personaNameZh: persona.nameZh,
  })));

  console.log('[Stream] streamStart; isContinue=', isContinue, 'msgs.length=', msgs.length);

      // 2. Stream from LLM
      try {
        for await (const { delta, done, result } of safeLLMStream({
          userId,
          userPlan: llmContext.userPlan,
          messages: msgs,
          apiKey: llmApiKey,
          temperature: 0.7,
          maxTokens: maxTokensOverride ?? (Number(process.env.STREAM_MAX_TOKENS_OVERRIDE) || 2000),  // up from 500 — long answers no longer truncated mid-sentence
          timeoutMs: 55_000,
        })) {
          if (done) {
            if (result?.error) {
              streamError = result.error;
              controller.enqueue(encoder.encode(sse('error', { error: result.error })));
            } else {
              finalUsage = result?.usage;
              finalProvider = result?.provider;
              finalFinishReason = result?.finishReason;
            }
          } else if (delta) {
            accumulated += delta;
            controller.enqueue(encoder.encode(sse('delta', { content: delta })));
          }
        }
      } catch (err) {
        streamError = err instanceof Error ? err.message : String(err);
        controller.enqueue(encoder.encode(sse('error', { error: streamError })));
      }

      // 4. After streaming finishes (success OR error), persist + deduct
      if (!streamError && accumulated) {
        try {
          // Estimate cost if we have usage
          let totalTokens = 0;
          let cost = 0;
          if (finalUsage) {
            totalTokens = finalUsage.totalTokens || 0;
            const { cost: c } = estimateTokenCost(getModelName(billing.provider), finalUsage.promptTokens ?? 0, finalUsage.completionTokens ?? 0);
            cost = c;
          }

          let pointsDeducted = false;
          let pointsAfter = pointsCheck.totalPoints;
          let dailyPointsAfter = pointsCheck.dailyPoints;
          let paidPointsAfter = pointsCheck.paidPoints;

          if (isContinue) {
            // Continue path: don't re-insert user msg, don't re-deduct. Just
            // write the assistant turn with the SAME id as the truncated one
            // (so persistConversation's idempotent insert collapses onto the
            // existing row) and the FULL new content.
            //
            // We need to find the existing agent message id in history; for
            // simplicity we use a new id and rely on (personaId, role, content
            // prefix) for dedup. As a fallback we update by content-match
            // — which is implemented in persistConversation via Set<string>
            // of seen IDs.
            const existingId = body.continueFrom.messageId;
            const fullAgentContent = body.continueFrom.existingContent + accumulated;
            const continuationAgentMsg = {
              id: existingId,
              role: 'assistant' as const,
              content: fullAgentContent,
              personaId: persona.id,
              timestamp: new Date(),
              metadata: JSON.stringify({ mode, streamed: true, provider: finalProvider, continued: true }),
              _usage: finalUsage,
            };
            // Persist only the agent message; the user msg is already in DB.
            // We still pass history to keep the conversation's message list
            // self-consistent.
            const histMsgs = (history ?? []).map((h: any) => ({
              id: h.id || `hist-${nanoid()}`,
              role: h.role === 'agent' ? 'assistant' : (h.role === 'user' ? 'user' : 'user'),
              content: h.content || '',
              personaId: h.personaId || null,
              timestamp: h.timestamp ? new Date(h.timestamp) : new Date(),
              metadata: JSON.stringify({ mode }),
            }));
            const allMessages = [...histMsgs, continuationAgentMsg];
            const persistResult = await persistConversation(
              userId,
              convId,
              mode,
              cType || 'CHAT',
              participantIds,
              allMessages,
              totalTokens,
              cost,
              true,
            );
            if (!persistResult) {
              console.error('[Chat/Stream] continue persist failed', { convId });
            }
            // We do NOT deduct points for a continuation — the user already
            // paid for this turn when it was first requested.
          } else {
            // Normal path: build full message list (history + new user + new agent)
            const histMsgs = (history ?? []).map((h: any) => ({
              id: h.id || `hist-${nanoid()}`,
              role: h.role === 'agent' ? 'assistant' : (h.role === 'user' ? 'user' : 'user'),
              content: h.content || '',
              personaId: h.personaId || null,
              timestamp: h.timestamp ? new Date(h.timestamp) : new Date(),
              metadata: JSON.stringify({ mode }),
            }));
            const userNewMsg = {
              id: nanoid(),
              role: 'user' as const,
              content: message,
              timestamp: new Date(),
              metadata: JSON.stringify({ mode }),
            };
            const agentNewMsg = {
              id: newMessageId,
              role: 'assistant' as const,
              content: accumulated,
              personaId: persona.id,
              timestamp: new Date(),
              metadata: JSON.stringify({ mode, streamed: true, provider: finalProvider }),
              _usage: finalUsage,
            };
            const allMessages = [...histMsgs, userNewMsg, agentNewMsg];

            const persistResult = await persistConversation(
              userId,
              convId,
              mode,
              cType || 'CHAT',
              participantIds,
              allMessages,
              totalTokens,
              cost,
              true,
            );
            if (!persistResult) {
              console.error('[Chat/Stream] persistConversation returned null', { convId });
              controller.enqueue(encoder.encode(sse('error', { error: '消息已生成，但保存到数据库失败。' })));
            }

            // Deduct points AFTER persist
            const deductResult = await deductPoints(userId, 1, {
              description: '对话消耗',
              conversationId: convId,
            });
            pointsDeducted = deductResult.success;
            if (deductResult.success) {
              pointsAfter = deductResult.remainingPoints ?? pointsCheck.totalPoints;
              dailyPointsAfter = deductResult.dailyPointsRemaining ?? pointsCheck.dailyPoints;
              paidPointsAfter = deductResult.paidPointsRemaining ?? pointsCheck.paidPoints;
            }
          }

          controller.enqueue(encoder.encode(sse('done', {
            conversationId: convId,
            messageId: isContinue ? body.continueFrom.messageId : newMessageId,
            finishReason: finalFinishReason ?? 'stop',
            usage: finalUsage,
            content: isContinue ? body.continueFrom.existingContent + accumulated : accumulated,
            pointsRemaining: pointsAfter,
            dailyPointsRemaining: dailyPointsAfter,
            paidPointsRemaining: paidPointsAfter,
            creditsDeducted: pointsDeducted,
          })));
        } catch (persistErr) {
          console.error('[Chat/Stream] post-stream persistence failed:', persistErr);
          controller.enqueue(encoder.encode(sse('error', { error: '消息已生成，但保存失败。' })));
        }
      } else if (streamError) {
        // No content accumulated (auth/quota/etc) — done event already sent? No: error above. Close.
      }

      controller.enqueue(encoder.encode(sse('end', {})));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}