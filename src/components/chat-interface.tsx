'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { Send, Loader2, ChevronDown, Settings, Trash2, X, Download, FileText, Image, Zap, CheckSquare, Calendar, Bookmark } from 'lucide-react';
import Link from 'next/link';
import { cn } from '@/lib/utils';
import { PersonaCard } from '@/components/persona-card';
import { MessageContent } from '@/components/message-content';
import { ModeButtonBar } from '@/components/mode-button-bar';
import { ModePickerOverlay } from '@/components/mode-picker-overlay';
import { PERSONA_LIST, getPersonasByIds } from '@/lib/personas';
import { MODES } from '@/lib/constants';
import { useConversationSync, migrateUserConversations, useRegistryChat, loadRegistry } from '@/lib/use-conversation-sync';
import { useAuthStore, getFeatureLimit } from '@/lib/auth-store';
import type { Mode, Persona, AgentMessage } from '@/lib/types';
import { nanoid } from 'nanoid';
import { trackChatStart, trackChatMessage } from '@/lib/use-tracking';
import { LimitReachedModal, type LimitModalType } from '@/components/limit-reached-modal';
import { exportChatAsImage, generateChatText, downloadTextViaAPI, downloadImageViaAPI } from '@/lib/export-chat';
import { ExportPanel } from '@/components/export-panel';
import { useBookmarks } from '@/lib/use-bookmarks';

const STORAGE_KEY = 'prismatic-chat-state';
const DAILY_LIMIT_KEY = 'prismatic-daily-messages';
const DAILY_DATE_KEY = 'prismatic-daily-date';

function getDailyCount(): { count: number; date: string } {
  try {
    const date = new Date().toDateString();
    const savedDate = localStorage.getItem(DAILY_DATE_KEY);
    if (savedDate !== date) {
      // Reset for new day
      localStorage.setItem(DAILY_LIMIT_KEY, '0');
      localStorage.setItem(DAILY_DATE_KEY, date);
      return { count: 0, date };
    }
    const count = parseInt(localStorage.getItem(DAILY_LIMIT_KEY) ?? '0', 10);
    return { count, date };
  } catch {
    return { count: 0, date: new Date().toDateString() };
  }
}

function resetDailyCount(): void {
  try {
    localStorage.setItem(DAILY_LIMIT_KEY, '0');
    localStorage.setItem(DAILY_DATE_KEY, new Date().toDateString());
  } catch {
    // ignore
  }
}

function incrementDailyCount(): number {
  try {
    const { count } = getDailyCount();
    const newCount = count + 1;
    localStorage.setItem(DAILY_LIMIT_KEY, String(newCount));
    return newCount;
  } catch {
    return 1;
  }
}

function loadSavedState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return JSON.parse(saved);
  } catch {}
  return null;
}

function saveState(state: { selectedIds: string[]; mode: Mode; conversationId?: string }) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

interface ChatInterfaceProps {
  className?: string;
  /** Legacy single-persona prop. Prefer `initialPersonas` for multi-persona URLs. */
  initialPersona?: string;
  /** Multi-persona prop from URL `?personas=a,b,c`. Takes precedence over `initialPersona`. */
  initialPersonas?: string[];
  initialMode?: Mode;
}

export function ChatInterface({ className, initialPersona, initialPersonas, initialMode }: ChatInterfaceProps) {
  const router = useRouter();
  const pathname = usePathname();
  // FIXED: don't update dailyCredits from chat API to avoid incorrect reset logic
  const { user, init, isInitialized } = useAuthStore();

  const saved = loadSavedState();
  const { count: dailyCount } = getDailyCount();
  const plan = user?.plan ?? 'FREE';
  const limits = getFeatureLimit(plan);
  const isPaid = limits.dailyMessages >= 9999;
  const dailyLimit = limits.dailyMessages;
  // 每日积分（优先显示）
  const dailyCredits = user?.dailyCredits ?? 0;
  // 充值积分
  const paidCredits = user?.credits ?? 0;
  // 有任何积分（每日+充值）- 这是最重要的判断
  const hasAnyCredits = dailyCredits > 0 || paidCredits > 0;
  // 用户是否已登录且数据加载完成
  const userLoaded = isInitialized && user !== null;

  // DEBUG: Log credit values
  console.log('[ChatInterface] Credits debug:', { dailyCredits, paidCredits, userLoaded, isInitialized });
  // 真正的额度用完：用户数据已加载、没有付费计划且没有任何积分且 localStorage 计数已达上限
  // 注意：有积分的用户不受 localStorage 每日限制约束，应该使用真实积分数据
  const limitReached = userLoaded && !isPaid && !hasAnyCredits && dailyCount >= dailyLimit;
  // 积分已耗尽（用于显示和弹窗判断）
  const creditsExhausted = userLoaded && dailyCredits <= 0 && paidCredits <= 0;
  // 优先显示每日积分，每日积分用完则显示充值积分
  // CRITICAL: 只有用户数据加载完成后才显示 fallback 值，否则显示加载中状态
  const dailyRemaining = isPaid ? '∞' : dailyCredits > 0 ? String(dailyCredits) : paidCredits > 0 ? String(paidCredits) : userLoaded ? String(Math.max(0, dailyLimit - dailyCount)) : '...';

  // Priority: URL `?personas=a,b,c` > URL `?persona=a` > saved state > default
  const getInitialPersonaIds = (): string[] => {
    if (initialPersonas && initialPersonas.length > 0) return initialPersonas;
    if (initialPersona) return [initialPersona];
    if (saved?.selectedIds && saved.selectedIds.length > 0) return saved.selectedIds;
    return ['steve-jobs'];
  };

  const getInitialMode = () => {
    if (initialMode) return initialMode;
    if (saved?.mode) return saved.mode;
    return 'solo';
  };

  const [mode, setModeState] = useState<Mode>(getInitialMode);
  const [conversationId, setConversationId] = useState<string | undefined>(() => saved?.conversationId);
  const [selectedIds, setSelectedIds] = useState<string[]>(getInitialPersonaIds);
  const { messages, setMessages, clearHistory } = useRegistryChat(selectedIds, user?.id);
  const { pushSnapshot } = useConversationSync();
  const messagesRef = useRef(messages);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [showPersonaPicker, setShowPersonaPicker] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [showLimitModal, setShowLimitModal] = useState(false);
  const [limitModalType, setLimitModalType] = useState<LimitModalType>('daily_limit');
  const [showModePicker, setShowModePicker] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const isPickerOpenRef = useRef(false);
  const [turnCount, setTurnCount] = useState(0);
  // Reactive daily count — synced from server on every response.
  // CRITICAL: must be React state (not a local variable from getDailyCount())
  // so that updates trigger re-renders and the pre-check sees the correct count.
  const [dailyCountState, setDailyCountState] = useState(() => getDailyCount().count);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const initialized = useRef(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [showExportPanel, setShowExportPanel] = useState(false);

  // Persona picker filter state
  const [pickerTab, setPickerTab] = useState<string>('all');
  const [pickerSearch, setPickerSearch] = useState('');

  // Bookmark state
  const { isBookmarked, toggleBookmark, loading: bookmarkLoading } = useBookmarks();

  // DB personas — fetched once, merged with hardcoded PERSONA_LIST
  const [dbPersonas, setDbPersonas] = useState<any[]>([]);

  // ── Force sync user data on mount to ensure correct dailyCredits ─────────────────
  // This fixes the issue where the component renders with stale 0 dailyCredits
  // because AuthInitializer's init() hasn't completed yet.
  const syncRef = useRef(false);
  useEffect(() => {
    if (syncRef.current) return;
    if (!isInitialized) return;
    if (!user?.id) return;

    syncRef.current = true;
    // If user exists but dailyCredits is 0 (or undefined), force refresh from server
    if (user && (user.dailyCredits === 0 || user.dailyCredits === undefined)) {
      console.log('[ChatInterface] dailyCredits is 0/undefined, forcing sync from server');
      fetch('/api/auth/me', { credentials: 'include' })
        .then(r => r.json())
        .then(data => {
          if (data.user) {
            console.log('[ChatInterface] Synced from server: dailyCredits=', data.user.dailyCredits);
            useAuthStore.getState().updateUser(data.user);
          }
        })
        .catch(console.error);
    }
  }, [isInitialized, user]);

  // ── Migrate legacy conversation keys to user-isolated keys on login ──────────
  useEffect(() => {
    if (user?.id) {
      migrateUserConversations(user.id);
    }
  }, [user?.id]);

  // Fetch all DB personas on mount (for picker + initial lookup)
  useEffect(() => {
    let cancelled = false;
    fetch('/api/persona-library')
      .then(r => r.json())
      .then(data => {
        if (cancelled) return;
        const items: any[] = data.items || [];
        const parsed = items.map((row: any) => {
          const parseJson = (raw: unknown): any => {
            if (Array.isArray(raw)) return raw;
            if (typeof raw === 'string') {
              try { return JSON.parse(raw); } catch { return raw; }
            }
            return raw;
          };
          return {
            id: row.slug,
            slug: row.slug,
            name: row.name || row.nameen || row.nameEn || '',
            nameZh: row.nameZh || row.name || '',
            nameEn: row.nameEn || row.nameen || row.name || '',
            domain: row.domain ?? [],
            accentColor: row.accentcolor || row.accentColor || '#4d96ff',
            gradientFrom: row.gradientfrom || row.gradientFrom || '#4d96ff',
            gradientTo: row.gradientto || row.gradientTo || '#c77dff',
            tagline: row.tagline || '',
            taglineZh: row.taglineZh || row.taglinezh || row.tagline || '',
            brief: row.brief || '',
            briefZh: row.briefZh || row.briefzh || row.brief || '',
            systemPromptTemplate: parseJson(row.systemPromptTemplate) ?? '',
            identityPrompt: parseJson(row.identityPrompt) ?? '',
            strengths: parseJson(row.strengths) ?? [],
            blindspots: parseJson(row.blindspots) ?? [],
            mentalModels: parseJson(row.mentalModels) ?? [],
            decisionHeuristics: parseJson(row.decisionHeuristics) ?? [],
            expressionDNA: parseJson(row.expressionDNA) ?? {},
            values: parseJson(row.values) ?? [],
            tensions: parseJson(row.tensions) ?? [],
            honestBoundaries: parseJson(row.honestBoundaries) ?? [],
            reasoningStyle: typeof row.reasoningStyle === 'string' ? row.reasoningStyle : '',
            decisionFramework: parseJson(row.decisionFramework) ?? '',
            keyQuotes: parseJson(row.keyQuotes) ?? [],
            lifePhilosophy: typeof row.lifePhilosophy === 'string' ? row.lifePhilosophy : '',
            isDbPersona: true,
          };
        });
        setDbPersonas(parsed);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Re-validate selectedIds when dbPersonas loads (fixes stale IDs from URL/localStorage)
  useEffect(() => {
    if (dbPersonas.length === 0) return;
    const availableIds = new Set([...PERSONA_LIST.map(p => p.id), ...dbPersonas.map(p => p.id)]);
    const valid = selectedIds.filter(id => availableIds.has(id));
    if (valid.length !== selectedIds.length && valid.length > 0) {
      const modeConfig = MODES[mode];
      const max = modeConfig?.maxParticipants ?? 6;
      setSelectedIds(valid.slice(0, max));
    }
  }, [dbPersonas]);  // eslint-disable-line react-hooks/exhaustive-deps

  // selectedPersonas — resolve from both hardcoded and DB personas
  // DB personas override hardcoded ones with the same ID (deduplicate by id, DB wins)
  const allPersonas = (() => {
    const map = new Map<string, any>();
    // Hardcoded first so DB can override
    for (const p of PERSONA_LIST) map.set(p.id, p);
    for (const p of dbPersonas) map.set(p.id, p);
    return Array.from(map.values());
  })();
  const selectedPersonas = selectedIds
    .map(id => allPersonas.find(p => p.id === id))
    .filter((p): p is Persona => !!p);

  // Reset picker filters when picker closes
  useEffect(() => {
    if (!isPickerOpen) {
      setPickerTab('all');
      setPickerSearch('');
    }
  }, [isPickerOpen]);

  // Filtered persona list — both hardcoded and DB
  const filteredPersonas = allPersonas.filter((p: any) => {
    const matchTab = pickerTab === 'all' || p.domain?.includes(pickerTab);
    const matchSearch = pickerSearch.trim() === '' ||
      p.nameZh?.includes(pickerSearch) ||
      p.name?.toLowerCase().includes(pickerSearch.toLowerCase()) ||
      p.domain?.some((d: string) => d.toLowerCase().includes(pickerSearch.toLowerCase()));
    return matchTab && matchSearch;
  });

  // Sync state to localStorage & URL
  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true;
      return;
    }
    saveState({ selectedIds, mode, conversationId });

    // Sync to URL params (for shareability)
    const params = new URLSearchParams();
    if (selectedIds.length === 1) {
      params.set('persona', selectedIds[0]);
    } else {
      params.set('personas', selectedIds.join(','));
    }
    params.set('mode', mode);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }, [selectedIds, mode, pathname, router]);

  // React to URL param changes (navigating from persona page or graph → update selection)
  useEffect(() => {
    const wantList = getInitialPersonaIds();
    // Same set already selected — skip.
    if (
      wantList.length === selectedIds.length &&
      wantList.every((id, i) => id === selectedIds[i])
    ) {
      return;
    }
    if (hasActiveMessages()) {
      // Has active conversation — don't switch automatically
      return;
    }
    setSelectedIds(wantList);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPersonas?.join(','), initialPersona]);

  // Helper to check if current conversation has active messages
  function hasActiveMessages(): boolean {
    return messages.length > 0;
  }

  useEffect(() => {
    if (!initialMode) return;
    if (initialMode !== mode && initialMode !== saved?.mode) {
      setModeState(initialMode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMode]);

  // Close picker on outside click — use ref to avoid stale closure with isPickerOpen state
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (!isPickerOpenRef.current) return;
      const target = e.target as Node;
      if (
        pickerRef.current?.contains(target) ||
        toggleRef.current?.contains(target)
      ) {
        return;
      }
      isPickerOpenRef.current = false;
      setIsPickerOpen(false);
      setShowPersonaPicker(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Handle mode changes: adjust participant count if needed
  useEffect(() => {
    const modeConfig = MODES[mode];
    const min = modeConfig?.minParticipants ?? 2;
    const max = modeConfig?.maxParticipants ?? 6;

    setSelectedIds((prev) => {
      let next = [...prev];

      if (next.length < min) {
        const currentSet = new Set(next);
        // Auto-fill from allPersonas (includes DB personas, deduped)
        for (const p of allPersonas) {
          if (!currentSet.has(p.id)) {
            currentSet.add(p.id);
            if (currentSet.size >= min) break;
          }
        }
        next = Array.from(currentSet);
      }

      if (next.length > max) {
        next = next.slice(0, max);
      }

      return next;
    });
  }, [mode]);  // eslint-disable-line react-hooks/exhaustive-deps

  // Close export menu on outside click
  useEffect(() => {
    if (!showExportMenu) return;
    const handler = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showExportMenu]);

  const handleExportAsImage = async () => {
    setShowExportMenu(false);
    setIsExporting(true);
    try {
      const dataUrl = await exportChatAsImage(messages, selectedIds, mode);
      if (!dataUrl) throw new Error('Image generation returned empty');
      const filename = `棱镜对话_${new Date().toISOString().slice(0, 10)}.png`;
      const ua = navigator.userAgent.toLowerCase();
      const isAndroid = ua.includes('android');
      await downloadImageViaAPI(dataUrl, filename, isAndroid);
    } catch (error) {
      console.error('Export failed:', error);
      alert('图片导出失败，请重试');
    } finally {
      setIsExporting(false);
    }
  };

  const handleExportAsText = async () => {
    setShowExportMenu(false);
    setIsExporting(true);
    try {
      const content = await generateChatText(messages, selectedIds, mode);
      const filename = `棱镜对话_${new Date().toISOString().slice(0, 10)}.txt`;
      await downloadTextViaAPI(content, filename);
    } catch (error) {
      console.error('Export failed:', error);
    } finally {
      setIsExporting(false);
    }
  };

  const setMode = useCallback((newMode: Mode) => {
    setModeState(newMode);
  }, []);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  // ── Continue a truncated LLM response ─────────────────────────────────────
  // When /api/chat/stream ends with finishReason=length, the message is
  // marked `truncated`. Clicking "继续生成" re-calls the same streaming
  // endpoint with the existing partial answer prepended to the agent turn
  // (server treats it as part of the history; LLM continues from where it
  // left off).
  const handleContinue = (agentMessage: AgentMessage) => {
    if (isLoading) return;
    setIsLoading(true);

    // Build a "stub" history that includes the partial assistant turn, so
    // the model continues from where it stopped.
    const partialHistory: AgentMessage[] = [
      ...messages,
      // Replace the truncated message content with a clean version (strip the
      // [生成中断] suffix if it was injected by an error path).
      { ...agentMessage, content: agentMessage.content, truncated: false, streaming: true } as any,
    ];

    // Use the last user turn's content as the "message" — server doesn't
    // care, it's already in history.
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const apiMessage = lastUser?.content || '';

    // Re-use the streaming helper, but with `continue: true` flag so it knows
    // to append rather than start a fresh message.
    handleSendStream({
      apiMessage,
      history: partialHistory.slice(0, -1),  // drop the truncated agent turn — server will produce a continuation
      mode,
      participantIds: selectedIds,
      conversationType: 'CHAT',
      setMessages,
      setInput: () => {},
      continueFrom: { messageId: agentMessage.id, existingContent: agentMessage.content },
      onConversationId: (id) => setConversationId(id),
      onPoints: (p) => {
        const { updateUser } = useAuthStore.getState();
        updateUser({
          credits: p.paidPointsRemaining,
          dailyCredits: p.dailyPointsRemaining,
        });
      },
    });
    setIsLoading(false);
  };

  const handleSend = async () => {
    // 防重复点击：在任何检查之前先标记为加载中
    if (!input.trim()) return;
    if (isLoading) return;

    // 立即设置 isLoading，防止竞态条件导致的重复发送
    setIsLoading(true);

    // Read fresh auth state from store (handles restored accounts with server-synced credits)
    const { user } = useAuthStore.getState();
    const currentDailyCredits = user?.dailyCredits ?? 0;
    const currentPaidCredits = user?.credits ?? 0;
    const currentPlan = user?.plan ?? 'FREE';
    const currentIsPaid = currentPlan !== 'FREE';
    const currentHasAnyCredits = currentDailyCredits > 0 || currentPaidCredits > 0;

    // 有积分的用户：重置 localStorage 每日计数器（避免旧计数器阻止积分用户）
    if (currentHasAnyCredits) {
      resetDailyCount();
    }

    // 每日限制预检查：使用服务器端权威计数，避免 localStorage 不同步导致误拦截
    const limits = getFeatureLimit(currentPlan);
    if (!currentIsPaid && !currentHasAnyCredits) {
      try {
        const res = await fetch('/api/quota/check', { credentials: 'include' });
        if (res.ok) {
          const data = await res.json();
          // Sync server count to localStorage + React state
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          localStorage.setItem(DAILY_LIMIT_KEY, String(data.current));
          localStorage.setItem(DAILY_DATE_KEY, today.toDateString());
          setDailyCountState(data.current);
          if (!data.allowed) {
            setLimitModalType('daily_limit');
            setShowLimitModal(true);
            return;
          }
        }
      } catch {
        // Network error: fallback to localStorage pre-check
        if (dailyCountState >= limits.dailyMessages) {
          setLimitModalType('daily_limit');
          setShowLimitModal(true);
          return;
        }
      }
    }

    const userMessage: AgentMessage = {
      id: nanoid(),
      personaId: 'user',
      role: 'user',
      content: input.trim(),
      timestamp: new Date(),
    };

    setMessages((prev) => [...prev, userMessage]);
    setInput('');

    // Frontend guard: roundtable needs ≥2 personas. The backend also enforces
    // this and would otherwise surface a generic 500 error.
    if (mode === 'roundtable' && selectedIds.length < 2) {
      setMessages((prev) => [
        ...prev,
        {
          id: nanoid(),
          personaId: 'system',
          role: 'system',
          content: '⚠️ 圆桌模式需要至少 2 位思想家。请点击右上角的"选择人物"多选几位。',
          timestamp: new Date(),
        },
      ]);
      setShowPersonaPicker(true);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);

    // 追踪对话开始（首条消息）
    if (messages.length === 0) {
      const primaryPersona = selectedPersonas[0];
      if (primaryPersona) {
        trackChatStart(primaryPersona.id, primaryPersona.nameZh, mode, primaryPersona.domain?.[0]);
      }
    }

    try {
      // ── Solo: use streaming endpoint for typewriter effect ─────────────
      // Other modes (roundtable/mission/etc.) need full LLM output for
      // structured parsing, so they continue to use the JSON endpoint.
      if (mode === 'solo') {
        // dev-only debug knob: ?debugMaxTokens=N (used for verifying the
        // "继续生成" affordance in browser tests). Never set in production.
        let debugMaxTokens: number | undefined;
        if (typeof window !== 'undefined') {
          const url = new URL(window.location.href);
          const v = url.searchParams.get('debugMaxTokens');
          if (v) debugMaxTokens = Number(v);
        }
        handleSendStream({
          apiMessage: input.trim(),
          history: messages,
          mode,
          participantIds: selectedIds,
          conversationType: 'CHAT',
          setMessages,
          setInput: () => {},
          onConversationId: (id) => setConversationId(id),
          onPoints: (p) => {
            const { updateUser } = useAuthStore.getState();
            updateUser({
              credits: p.paidPointsRemaining,
              dailyCredits: p.dailyPointsRemaining,
            });
          },
        });
        setIsLoading(false);
        return;
      }

      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          participantIds: selectedIds,
          message: input.trim(),
          conversationId: conversationId || undefined,
          // Send full message history so all messages are persisted to DB
          // (previously only sent for solo mode)
          history: messages.map(m => ({
            id: m.id,
            content: m.content,
            role: m.role,
            personaId: m.personaId,
            timestamp: m.timestamp,
          })),
        }),
      });

      if (!response.ok) {
        let data: any = {};
        try { data = await response.json(); } catch {}
        const isDailyLimitReached = response.status === 429 || (data?.code === 'DAILY_LIMIT_REACHED');
        const isPointsExhausted = response.status === 429 && data?.code === 'POINTS_EXHAUSTED';
        if (isDailyLimitReached) {
          // Sync server count to React state before showing modal
          if (data.serverDailyCount !== undefined) {
            try {
              const today = new Date();
              today.setHours(0, 0, 0, 0);
              localStorage.setItem(DAILY_LIMIT_KEY, String(data.serverDailyCount));
              localStorage.setItem(DAILY_DATE_KEY, today.toDateString());
              setDailyCountState(data.serverDailyCount);
            } catch {}
          }
          // 根据错误码区分弹窗类型：POINTS_EXHAUSTED 是积分耗尽，否则是每日次数限制
          setLimitModalType(isPointsExhausted ? 'credits_exhausted' : 'daily_limit');
          setShowLimitModal(true);
        } else if (response.status === 401) {
          router.push('/auth/signin');
        } else if (response.status === 400 && data?.error) {
          // Server returned a user-actionable error (e.g. "roundtable needs ≥2 personas")
          console.warn('[handleSend] Client-facing error:', data.error);
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `⚠️ ${data.error}`,
              timestamp: new Date(),
            },
          ]);
        } else {
          console.error('[handleSend] Chat API error:', response.status, data);
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `抱歉，发生了错误 (${response.status})。请稍后重试。`,
              timestamp: new Date(),
            },
          ]);
        }
        setIsLoading(false);
        return;
      }

      const data = await response.json();

      // Sync server's authoritative daily count to React state + localStorage
      if (data.serverDailyCount !== undefined) {
        try {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          localStorage.setItem(DAILY_LIMIT_KEY, String(data.serverDailyCount));
          localStorage.setItem(DAILY_DATE_KEY, today.toDateString());
          setDailyCountState(data.serverDailyCount);
        } catch {}
      }
      // Update credits display after successful deduction
      // creditsDeducted flag tells us if credits were actually deducted this turn.
      // If creditsDeducted && creditsRemaining === 0, it means credits just ran out → show modal.
      // If creditsDeducted is false, credits weren't deducted (user had 0 or was on daily free) → no modal.
      // Note: API returns pointsRemaining/dailyPointsRemaining/paidPointsRemaining
      if (data.creditsDeducted !== undefined) {
        const remainingPoints = data.pointsRemaining ?? data.totalPoints;
        console.log(`[chat] creditsDeducted=${data.creditsDeducted}, pointsRemaining=${remainingPoints}`);
        if (data.creditsDeducted && remainingPoints === 0) {
          setLimitModalType('credits_exhausted');
          setShowLimitModal(true);
        }
      }
      // Update credits in Zustand store using the correct field names from API
      // The chat API returns the correct remaining daily credits after deduction,
      // so we should trust it for the dailyCredits value
      if (data.pointsRemaining !== undefined || data.dailyPointsRemaining !== undefined) {
        const { updateUser } = useAuthStore.getState();
        updateUser({
          credits: data.paidPointsRemaining ?? 0,  // 充值积分
          dailyCredits: data.dailyPointsRemaining ?? user?.dailyCredits ?? 0, // 每日积分
        });
      }

      // Store conversation ID for session continuity
      if (data.conversationId) {
        setConversationId(data.conversationId);
      }

      // 追踪 AI 响应延迟
      const aiLatencyMs = Date.now() - (window._lastMessageSentTime || Date.now());
      window._lastMessageSentTime = Date.now();
      const currentTurn = turnCount + 1;
      setTurnCount(currentTurn);

      // ── Push snapshot after UI update ────────────────────────────────────────
      // Build the final messages array from the response so pushSnapshot always
      // has complete, up-to-date data regardless of React state timing.
      const snapshotTitle = data.conversationId
        ? undefined  // conversation already has a title
        : (messages[0]?.content?.slice(0, 30) || undefined);
      const pushCurrentSnapshot = () => {
        if (selectedIds.length > 0) {
          // messagesRef.current is always fresh (updated via useEffect above)
          pushSnapshot(selectedIds, messagesRef.current, snapshotTitle, undefined, mode, user?.id).catch(() => {});
        }
      };

      // ── Roundtable: Multi-Agent Dialogue ──────────────────────────────────────
      if (data.debate) {
        for (const turn of data.debate.turns ?? []) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: turn.speakerId,
              role: 'agent',
              content: turn.content,
              round: turn.round,
              timestamp: new Date(turn.timestamp),
            },
          ]);
        }
        // Convergence: blind spots and key insights
        if (data.debate.convergence?.content) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `🔍 多元对话总结\n\n${data.debate.convergence.content}`,
              timestamp: new Date(data.debate.convergence.timestamp),
            },
          ]);
        }
        // 追踪回合消息
        const primaryPersona = selectedPersonas[0];
        if (primaryPersona) {
          trackChatMessage(primaryPersona.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        // Push after state update (setMessages is async, so schedule after it settles)
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Mission: Collaborative Output ──────────────────────────────────────────
      if (data.mission) {
        // Show task plan (who is doing what)
        if (data.mission.taskPlan?.length) {
          const planText = data.mission.taskPlan
            .map((t: any) => `• **${t.aspect ?? t.assignedTo}**: ${t.description} (${t.status === 'done' ? '✓' : '○'})`)
            .join('\n');
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `📋 协作任务分解\n\n${planText}`,
              timestamp: new Date(),
            },
          ]);
        }
        // Show individual contributions
        if (data.mission.results?.length) {
          for (const r of data.mission.results) {
            setMessages((prev) => [
              ...prev,
              {
                id: nanoid(),
                personaId: r.personaId,
                role: 'agent',
                content: `**【${r.aspect ?? r.personaId}】**\n\n${r.result}`,
                timestamp: new Date(),
              },
            ]);
          }
        }
        // Show final integrated output
        if (data.mission.output?.content) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `✨ 协作产出\n\n${data.mission.output.content}`,
              timestamp: new Date(data.mission.output.timestamp),
            },
          ]);
        }
        // 追踪回合消息
        const primaryPersona2 = selectedPersonas[0];
        if (primaryPersona2) {
          trackChatMessage(primaryPersona2.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Prism: Multi-Perspective + Synthesis ──────────────────────────────────
      if (data.messages) {
        for (const msg of data.messages) {
          setMessages((prev) => [
            ...prev,
            { ...msg, id: nanoid(), timestamp: new Date(msg.timestamp ?? Date.now()) },
          ]);
        }
        if (data.synthesis?.content) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `🔬 折射综合\n\n${data.synthesis.content}`,
              timestamp: new Date(data.synthesis.timestamp ?? Date.now()),
            },
          ]);
        }
        // 追踪回合消息
        const primaryPersona3 = selectedPersonas[0];
        if (primaryPersona3) {
          trackChatMessage(primaryPersona3.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Council: Advisory Board ───────────────────────────────────────────────
      // mode === 'council' returns data.advice (array of {advice, personaId, personaName})
      // and data.consensus (object with content)
      if (mode === 'council' && data.advice) {
        for (const item of data.advice) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: item.personaId ?? item.personaName ?? selectedPersonas[0]?.id,
              role: 'agent',
              content: item.advice,
              timestamp: new Date(item.timestamp ?? Date.now()),
            },
          ]);
        }
        if (data.consensus?.content) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: 'system',
              role: 'system',
              content: `🏛️ 顾问团共识\n\n${data.consensus.content}`,
              timestamp: new Date(data.consensus.timestamp ?? Date.now()),
            },
          ]);
        }
        const primaryPersona4 = selectedPersonas[0];
        if (primaryPersona4) {
          trackChatMessage(primaryPersona4.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Oracle: Future Prediction ─────────────────────────────────────────────
      // mode === 'oracle' returns data.diagnosis (initial diagnosis from oracle)
      // and the LLM response (raw content) embedded in diagnosis.content
      if (mode === 'oracle' && data.diagnosis) {
        setMessages((prev) => [
          ...prev,
          {
            id: nanoid(),
            personaId: data.diagnosis.personaId ?? selectedPersonas[0]?.id,
            role: 'agent',
            content: data.diagnosis.content,
            timestamp: new Date(data.diagnosis.timestamp ?? Date.now()),
          },
        ]);
        const primaryPersona5 = selectedPersonas[0];
        if (primaryPersona5) {
          trackChatMessage(primaryPersona5.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Fiction: Collaborative Storytelling ────────────────────────────────────
      // mode === 'fiction' returns data.turns (array of {speakerId, speakerName, content})
      // and data.meta (speakerCount, premise)
      if (mode === 'fiction' && data.turns) {
        for (const turn of data.turns) {
          setMessages((prev) => [
            ...prev,
            {
              id: nanoid(),
              personaId: turn.speakerId ?? selectedPersonas[0]?.id,
              role: 'agent',
              content: `【${turn.speakerName ?? ''}】\n\n${turn.content}`,
              timestamp: new Date(turn.timestamp ?? Date.now()),
            },
          ]);
        }
        const primaryPersona6 = selectedPersonas[0];
        if (primaryPersona6) {
          trackChatMessage(primaryPersona6.id, mode, currentTurn, aiLatencyMs, data.model || 'claude');
        }
        setTimeout(pushCurrentSnapshot, 0);
        return;
      }

      // ── Solo + fallback: push snapshot after UI update ──────────────────────
      setTimeout(pushCurrentSnapshot, 0);
    } catch (error) {
      console.error('Chat error:', error);
      const errMsg = error instanceof Error ? error.message : '';
      if (errMsg === '401' || errMsg.includes('请先登录')) {
        router.push('/auth/signin');
        return;
      }
      setMessages((prev) => [
        ...prev,
        {
          id: nanoid(),
          personaId: 'system',
          role: 'system',
          content: '抱歉，发生了错误。请稍后重试。',
          timestamp: new Date(),
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const togglePersona = (id: string) => {
    const modeConfig = MODES[mode];
    const min = modeConfig?.minParticipants ?? 2;
    const max = modeConfig?.maxParticipants ?? 6;

    if (selectedIds.includes(id)) {
      if (selectedIds.length > min) {
        setSelectedIds(selectedIds.filter((i) => i !== id));
      } else if (min === 1) {
        // Solo mode (or any single-person mode): clicking the already-selected persona
        // does nothing — user must click a different person to replace
      }
    } else {
      if (selectedIds.length < max) {
        setSelectedIds([...selectedIds, id]);
      } else {
        // At max capacity: replace the first selected (or the last added)
        setSelectedIds([...selectedIds.slice(1), id]);
      }
    }
  };

  return (
    <div className={cn('flex flex-col h-full', className)}>
      {/* ── Header ─────────────────────────────────────────── */}
      <ModeButtonBar
        mode={mode}
        onModeChange={(m) => {
          setModeState(m);
        }}
        selectedIds={selectedIds}
        onTogglePersona={togglePersona}
        pickerOpen={isPickerOpen}
        onPickerOpen={(open) => {
          setIsPickerOpen(open);
          setShowPersonaPicker(open);
        }}
        minParticipants={MODES[mode]?.minParticipants ?? 1}
      />

      {/* ── Toolbar row (settings / export / limits) ─────────── */}
      <div className="flex-shrink-0 px-4 py-1.5 flex items-center gap-3 border-b border-border-subtle bg-bg-surface/40">
        <Link
          href="/settings"
          className="text-text-secondary hover:text-text-primary transition-colors"
          title="设置"
        >
          <Settings className="w-4 h-4" />
        </Link>

        {messages.length > 0 && (
          <div className="relative" ref={exportMenuRef}>
            <button
              className="text-text-secondary hover:text-text-primary transition-colors flex items-center gap-1"
              onClick={() => setShowExportMenu(!showExportMenu)}
              disabled={isExporting}
            >
              {isExporting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
            </button>
            <AnimatePresence>
              {showExportMenu && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.92, y: -8 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.92, y: -8 }}
                  transition={{ duration: 0.15 }}
                  className="fixed inset-0 z-[200] flex items-center justify-center"
                  onClick={() => setShowExportMenu(false)}
                >
                  {/* Card — always centered, never clipped */}
                  <motion.div
                    initial={{ scale: 0.9, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.9, opacity: 0 }}
                    transition={{ duration: 0.15 }}
                    className="bg-bg-elevated border border-border-subtle rounded-2xl shadow-2xl w-72 overflow-hidden"
                    onClick={e => e.stopPropagation()}
                  >
                    <div className="px-5 py-4 border-b border-border-subtle">
                      <p className="text-sm font-semibold text-text-primary">导出对话记录</p>
                      <p className="text-xs text-text-muted mt-0.5">选择消息并导出</p>
                    </div>
                    <button
                      className="w-full flex items-center gap-3 px-5 py-4 text-sm text-text-primary hover:bg-bg-surface transition-colors"
                      onClick={() => { setShowExportMenu(false); setShowExportPanel(true); }}
                    >
                      <CheckSquare className="w-4 h-4 text-prism-blue" />
                      选择消息导出
                    </button>
                    <button
                      className="w-full flex items-center gap-3 px-5 py-4 text-sm text-text-primary hover:bg-bg-surface transition-colors"
                      onClick={() => { handleExportAsImage(); setShowExportMenu(false); }}
                    >
                      <Image className="w-4 h-4 text-prism-blue" />
                      导出全部为图片
                    </button>
                    <button
                      className="w-full flex items-center gap-3 px-5 py-4 text-sm text-text-primary hover:bg-bg-surface transition-colors"
                      onClick={() => { handleExportAsText(); setShowExportMenu(false); }}
                    >
                      <FileText className="w-4 h-4 text-prism-purple" />
                      导出全部为文本
                    </button>
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {/* 可见额度指示器 */}
        {limitReached ? (
          <Link
            href="/subscribe"
            className="text-xs text-red-400 font-medium hover:text-red-300 transition-colors bg-red-500/10 px-2 py-1 rounded-full"
            onClick={() => setShowLimitModal(true)}
          >
            额度已用完
          </Link>
        ) : isPaid ? (
          <span className="text-xs text-green-400 font-medium">无限制</span>
        ) : (
          /* 显示积分信息：同时显示每日额度和充值额度（如果有） */
          <div className="flex items-center gap-2">
            {dailyCredits > 0 && (
              <div className="flex items-center gap-1 bg-prism-blue/10 px-2 py-1 rounded-full">
                <Zap className="w-3 h-3 text-prism-blue" />
                <span className="text-xs text-prism-blue font-medium">{dailyCredits} 条免费</span>
              </div>
            )}
            {paidCredits > 0 && (
              <div className="flex items-center gap-1 bg-prism-amber/10 px-2 py-1 rounded-full">
                <Zap className="w-3 h-3 text-prism-amber" />
                <span className="text-xs text-prism-amber font-medium">{paidCredits} 条充值</span>
              </div>
            )}
            {dailyCredits <= 0 && paidCredits <= 0 && creditsExhausted && (
              <div className="flex items-center gap-1.5 bg-red-500/10 px-2 py-1 rounded-full">
                <div className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" />
                <span className="text-xs text-red-400 font-medium">额度已用完</span>
              </div>
            )}
          </div>
        )}

        {messages.length > 0 && (
          <button
            className="text-text-muted hover:text-red-400 transition-colors"
            onClick={() => {
              if (window.confirm('确定清空当前对话历史？此操作不可撤销。')) {
                clearHistory();
                setConversationId(undefined);
              }
            }}
            title="清空对话历史"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* ── Persona Picker Overlay ─────────────────────────────── */}
      <AnimatePresence>
        {showPersonaPicker && isPickerOpen && (
          <motion.div
            ref={pickerRef}
            className="fixed inset-0 z-[200] flex items-end sm:items-center justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            {/* Backdrop */}
            <motion.div
              className="absolute inset-0 bg-black/50"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => { isPickerOpenRef.current = false; setIsPickerOpen(false); setShowPersonaPicker(false); }}
            />

            {/* Picker panel */}
            <motion.div
              className="relative w-full max-w-lg max-h-[85vh] sm:max-h-[75vh] bg-bg-elevated border border-border-subtle sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden"
              initial={{ y: '100%', opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: '100%', opacity: 0 }}
              transition={{ type: 'spring', stiffness: 400, damping: 35 }}
            >
              {/* Drag handle (mobile) */}
              <div className="flex items-center justify-center pt-3 pb-2 sm:hidden">
                <div className="w-9 h-1 rounded-full bg-border-subtle" />
              </div>

              {/* Header */}
              <div className="px-5 py-3 border-b border-border-subtle flex items-center justify-between flex-shrink-0">
                <div>
                  <h3 className="text-sm font-semibold text-text-primary">选择人物</h3>
                  <p className="text-xs text-text-muted mt-0.5">
                    {selectedIds.length}人已选 · {MODES[mode]?.label ?? mode}
                  </p>
                </div>
                <button
                  onClick={() => { isPickerOpenRef.current = false; setIsPickerOpen(false); setShowPersonaPicker(false); }}
                  className="w-8 h-8 rounded-full bg-bg-surface hover:bg-bg-base flex items-center justify-center text-text-muted hover:text-text-primary transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Search */}
              <div className="px-4 py-2 border-b border-border-subtle flex-shrink-0">
                <div className="relative">
                  <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                  <input
                    type="text"
                    placeholder="搜索姓名或领域..."
                    value={pickerSearch}
                    onChange={(e) => { setPickerSearch(e.target.value); setPickerTab('all'); }}
                    className="w-full pl-8 pr-3 py-2 text-xs bg-bg-base border border-border-subtle rounded-lg text-text-primary placeholder:text-text-muted focus:outline-none focus:border-prism-purple"
                  />
                  {pickerSearch && (
                    <button
                      onClick={() => setPickerSearch('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Domain tabs */}
              <div className="flex-shrink-0 border-b border-border-subtle overflow-x-auto scrollbar-none">
                <div className="flex gap-1 px-4 py-1.5 min-w-max">
                  {/* Compute domain counts from real data (hardcoded counts excluded DB personas) */}
                  {(() => {
                    const domainCount: Record<string, number> = { all: allPersonas.length };
                    for (const p of allPersonas) {
                      for (const d of (p.domain ?? [])) {
                        domainCount[d] = (domainCount[d] ?? 0) + 1;
                      }
                    }
                    const tabs: [string, string, number][] = [['all', '全部', domainCount.all]];
                    for (const [key, label] of [
                      ['strategy', '策略'], ['philosophy', '哲学'],
                      ['leadership', '领导力'], ['creativity', '创造力'],
                      ['technology', '科技'], ['science', '科学'],
                      ['education', '教育'], ['investment', '投资'],
                      ['product', '产品'],
                    ] as [string, string][]) {
                      if (domainCount[key] > 0) {
                        tabs.push([key, label, domainCount[key]]);
                      }
                    }
                    return tabs;
                  })().map(([key, label, count]) => (
                    <button
                      key={key}
                      onClick={() => { setPickerTab(key); setPickerSearch(''); }}
                      className={cn(
                        'flex items-center gap-1 px-2.5 py-1 rounded-full text-xs transition-colors whitespace-nowrap',
                        pickerTab === key && key === 'all' ? 'bg-prism-purple text-white' :
                        pickerTab === key ? 'bg-bg-surface text-text-primary' :
                        'text-text-muted hover:text-text-primary hover:bg-bg-surface'
                      )}
                    >
                      {label}
                      <span className={cn(
                        'text-[10px]',
                        pickerTab === key && key === 'all' ? 'text-white/70' :
                        pickerTab === key ? 'text-text-muted' :
                        'text-text-muted'
                      )}>{count}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Cards grid */}
              <div className="flex-1 overflow-y-auto p-4">
                {filteredPersonas.length === 0 ? (
                  <div className="flex flex-col items-center justify-center h-32 text-center">
                    <svg className="w-8 h-8 text-text-muted mb-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    <p className="text-xs text-text-muted">没有找到匹配的人物</p>
                    <button
                      onClick={() => { setPickerSearch(''); setPickerTab('all'); }}
                      className="mt-2 text-xs text-prism-purple hover:underline"
                    >
                      清除筛选
                    </button>
                  </div>
                ) : (
                  <>
                    <p className="text-[11px] text-text-muted mb-3">
                      {pickerSearch ? `搜索「${pickerSearch}」找到 ${filteredPersonas.length} 人` :
                       pickerTab !== 'all' ? `共 ${filteredPersonas.length} 人` : null}
                    </p>
                    <div className="grid grid-cols-4 gap-3">
                      {filteredPersonas.map((persona) => {
                        const isSelected = selectedIds.includes(persona.id);
                        const bm = isBookmarked(persona.id);
                        return (
                          <button
                            key={persona.id}
                            onClick={() => togglePersona(persona.id)}
                            className={cn(
                              'flex flex-col items-center gap-1.5 p-2 rounded-xl transition-all duration-150',
                              isSelected
                                ? 'bg-bg-surface border-2'
                                : 'bg-bg-base border border-border-subtle hover:border-border-medium'
                            )}
                            style={isSelected ? { borderColor: persona.accentColor } : undefined}
                          >
                            <div className="relative">
                              <div
                                className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white flex-shrink-0"
                                style={{ background: `linear-gradient(135deg, ${persona.gradientFrom}, ${persona.gradientTo})` }}
                              >
                                {persona.nameZh.slice(0, 1)}
                              </div>
                              {/* Selected checkmark */}
                              {isSelected && (
                                <div
                                  className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full flex items-center justify-center"
                                  style={{ backgroundColor: persona.accentColor }}
                                >
                                  <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                                  </svg>
                                </div>
                              )}
                              {/* Bookmark toggle */}
                              <button
                                onClick={(e) => { e.stopPropagation(); toggleBookmark(persona.id); }}
                                className={cn(
                                  'absolute -top-0.5 -right-0.5 w-5 h-5 rounded flex items-center justify-center transition-all text-[10px]',
                                  bm
                                    ? 'text-amber-400 bg-amber-400/25 hover:bg-amber-400/35'
                                    : 'text-text-muted/50 bg-bg-base/80 hover:text-amber-400 hover:bg-amber-400/15'
                                )}
                                title={bm ? '取消收藏' : '收藏'}
                              >
                                <Bookmark className={cn('w-3 h-3', bm && 'fill-current')} />
                              </button>
                            </div>
                            <span className="text-[11px] text-text-secondary text-center leading-tight">
                              {persona.nameZh}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* Footer hint */}
              <div className="px-5 py-3 border-t border-border-subtle flex-shrink-0 sm:hidden">
                <p className="text-xs text-text-muted text-center">点击头像添加/移除人物，上滑关闭</p>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Messages ─────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto px-4 py-6 space-y-4">
        {/* Not logged in notice */}
        {!user && (
          <div className="flex flex-col items-center justify-center h-full text-center px-4 pb-8">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-prism-blue/20 to-prism-purple/20 flex items-center justify-center mb-4">
              <span className="text-2xl">🔒</span>
            </div>
            <h3 className="text-lg font-medium mb-2">登录后即可开启对话</h3>
            <p className="text-sm text-text-muted max-w-sm mb-6">
              与顶尖思想家对话，限时体验中
            </p>
            <div className="flex gap-3">
              <button
                className="px-5 py-2 rounded-xl bg-prism-gradient text-white text-sm font-medium hover:opacity-90 transition-opacity"
                onClick={() => router.push('/auth/signin')}
              >
                登录
              </button>
              <button
                className="px-5 py-2 rounded-xl border border-border-subtle text-text-secondary text-sm hover:bg-bg-surface transition-colors"
                onClick={() => router.push('/auth/signup')}
              >
                注册
              </button>
            </div>
          </div>
        )}

        {messages.length === 0 && user && (
          <div className="flex flex-col items-center justify-center h-full text-center px-4">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-prism-blue/20 to-prism-purple/20 flex items-center justify-center mb-4">
              <span className="text-2xl">
                {selectedPersonas[0]?.nameZh?.slice(0, 1) ?? 'P'}
              </span>
            </div>
            <h3 className="text-lg font-medium mb-2">
              {selectedPersonas.map((p) => p.nameZh).join(' × ')}
            </h3>
            <p className="text-sm text-text-muted max-w-sm">
              {mode === 'solo'
                ? `向${selectedPersonas[0]?.nameZh}提出你的问题`
                : mode === 'prism'
                ? `${selectedIds.length}个视角折射出完整认知地图`
                : mode === 'roundtable'
                ? `${selectedIds.length}位思想家正在激烈碰撞`
                : mode === 'epoch'
                ? `跨越时空的正面对决，即将上演`
                : mode === 'mission'
                ? `任务特攻队开始协作，目标：完整产出`
                : mode === 'council'
                ? `${selectedIds.length}位顾问正在为您出谋划策`
                : mode === 'oracle'
                ? `预言家正在审视未来...`
                : mode === 'fiction'
                ? `${selectedIds.length}位角色正在演绎故事...`
                : `多角色协作完成复杂任务`}
            </p>
          </div>
        )}

        {messages.map((message, index) => {
          if (message.role === 'user') {
            return (
              <motion.div
                key={message.id}
                className="flex justify-end"
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.3 }}
              >
                <div className="chat-bubble chat-bubble-user max-w-[80%]">
                  <MessageContent content={message.content} role="user" />
                </div>
              </motion.div>
            );
          }

          if (message.role === 'system') {
            return (
              <motion.div
                key={message.id}
                className="flex justify-center"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
              >
                <div className="max-w-[90%] px-4 py-3 rounded-xl bg-gradient-to-r from-prism-blue/8 to-prism-purple/8 border border-prism-blue/15 text-sm">
                  <MessageContent content={message.content} role="system" />
                </div>
              </motion.div>
            );
          }

          const persona = selectedPersonas.find((p) => p.id === message.personaId);
          if (!persona) return null;

          return (
            <motion.div
              key={message.id}
              className="flex gap-3"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, delay: index * 0.05 }}
            >
              {/* Persona avatar */}
              <div
                className="w-8 h-8 rounded-full flex-shrink-0 flex items-center justify-center text-sm font-bold text-white mt-1"
                style={{
                  background: `linear-gradient(135deg, ${persona.gradientFrom}, ${persona.gradientTo})`,
                }}
              >
                {persona.nameZh.slice(0, 1)}
              </div>

              {/* Content */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-sm font-semibold text-text-primary">{persona.nameZh}</span>
                  {message.confidence !== undefined && (
                    <div className="flex items-center gap-1">
                      <div className="w-16 h-1 rounded-full bg-bg-elevated overflow-hidden">
                        <motion.div
                          className="h-full rounded-full"
                          style={{ backgroundColor: persona.accentColor }}
                          initial={{ width: '0%' }}
                          animate={{ width: `${message.confidence * 100}%` }}
                          transition={{ duration: 0.5, delay: 0.2 }}
                        />
                      </div>
                      <span className="text-[10px] text-text-muted">
                        {Math.round(message.confidence * 100)}%
                      </span>
                    </div>
                  )}
                </div>
                <div className="chat-bubble chat-bubble-agent">
                  <MessageContent content={message.content} role="agent" />
                  {(message as any).streaming && (
                    <span
                      className="inline-block ml-0.5 animate-pulse"
                      style={{ color: persona.accentColor }}
                    >
                      ▍
                    </span>
                  )}
                  {(message as any).truncated && (
                    <div className="mt-3 pt-3 border-t border-border-subtle">
                      <button
                        type="button"
                        className="text-sm text-prism-blue hover:text-prism-purple transition-colors flex items-center gap-1"
                        onClick={() => handleContinue(message)}
                      >
                        ↻ 继续生成
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </motion.div>
          );
        })}

        {/* Loading indicator */}
        {isLoading && (
          <motion.div
            className="flex gap-3"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
          >
            <div
              className="w-8 h-8 rounded-full flex-shrink-0 flex items-center justify-center text-sm font-bold text-white"
              style={{ background: `linear-gradient(135deg, #4d96ff, #c77dff)` }}
            >
              P
            </div>
            <div className="chat-bubble chat-bubble-agent">
              <div className="flex items-center gap-2 text-text-muted">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span className="text-sm">思考中...</span>
              </div>
            </div>
          </motion.div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* ── Input ────────────────────────────────────────────── */}
      <div className="flex-shrink-0 px-4 py-4 border-t border-border-subtle bg-bg-surface/80 backdrop-blur-sm">
        <div className="flex items-end gap-3">
          <div className="flex-1 relative">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder={
                mode === 'solo'
                  ? `向${selectedPersonas[0]?.nameZh}提问...`
                  : `提出你的问题，让${selectedIds.length}个人物为你思考...`
              }
              className="input-prismatic resize-none pr-12"
              rows={1}
              style={{ minHeight: '48px', maxHeight: '200px' }}
            />
            <span className="absolute bottom-3 right-3 text-xs text-text-muted">
              Enter 发送 / Shift+Enter 换行
            </span>
          </div>
          <motion.button
            className="btn-primary flex-shrink-0 px-5 py-2.5 flex items-center gap-2"
            onClick={handleSend}
            disabled={!input.trim() || isLoading}
            whileTap={{ scale: 0.97 }}
          >
            <Send className="w-4 h-4" />
            <span className="hidden sm:inline">发送</span>
          </motion.button>
        </div>

        {/* Quick suggestions */}
        <div className="flex items-center gap-2 mt-3 overflow-x-auto pb-1">
          {[
            '帮我分析这个创业方向',
            '用第一性原理拆解这个问题',
            '多元思维模型怎么看这件事',
            '评估一下这个投资机会',
          ].map((suggestion) => (
            <button
              key={suggestion}
              className="text-xs px-3 py-1.5 rounded-full border border-border-subtle text-text-muted hover:text-text-primary hover:border-border-medium transition-colors whitespace-nowrap"
              onClick={() => setInput(suggestion)}
            >
              {suggestion}
            </button>
          ))}
        </div>
      </div>

      {/* ── Mode Picker Overlay ─────────────────────────────── */}
      <ModePickerOverlay
        isOpen={showModePicker}
        currentMode={mode}
        onSelect={setModeState}
        onClose={() => setShowModePicker(false)}
      />

      {/* ── Limit Reached Modal ─────────────────────────────── */}
      <LimitReachedModal
        isOpen={showLimitModal}
        type={limitModalType}
        onClose={() => setShowLimitModal(false)}
        onSetApiKey={() => { setShowLimitModal(false); router.push('/settings'); }}
      />

      {/* ── Export Panel ───────────────────────────────────── */}
      <ExportPanel
        open={showExportPanel}
        onClose={() => setShowExportPanel(false)}
        messages={messages}
        mode={mode}
        selectedPersonaIds={selectedIds}
        personaNames={selectedPersonas.map((p) => p.nameZh).join('、')}
        personas={selectedPersonas}
      />
    </div>
  );
}

// ─── Streaming send helper for solo mode ─────────────────────────────────────
// Reads Server-Sent Events from /api/chat/stream. Each "delta" event appends
// to a placeholder message in-place, giving a typewriter UX. When "done"
// arrives we sync (a) server conversationId (b) remaining credits, and if
// the response was truncated we mark the message with `truncated: true` so
// the UI can render a "Continue" affordance.

interface HandleSendStreamArgs {
  apiMessage: string;
  history: AgentMessage[];
  mode: Mode;
  participantIds: string[];
  conversationType: 'CHAT' | 'MISSION' | 'DEBATE' | 'GUARDIAN';
  setMessages: (updater: (prev: AgentMessage[]) => AgentMessage[]) => void;
  setInput: (v: string) => void;
  onConversationId: (id: string) => void;
  onPoints: (p: { pointsRemaining: number; dailyPointsRemaining: number; paidPointsRemaining: number }) => void;
  continueFrom?: { messageId: string; existingContent: string };
}

function handleSendStream(args: HandleSendStreamArgs) {
  const { apiMessage, history, mode, participantIds, conversationType, setMessages, onConversationId, onPoints, continueFrom } = args;

  // Insert placeholder agent message BEFORE we receive any deltas so the
  // bubble appears immediately. We update the SAME message in-place on each
  // delta event by matching on `placeholderId`. If continuing, seed with the
  // truncated content and clear its `truncated` flag.
  const placeholderId = continueFrom ? continueFrom.messageId : `streaming-${nanoid()}`;
  const personaId = participantIds[0];

  const updatePlaceholder = (mutator: (m: AgentMessage) => AgentMessage) => {
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === placeholderId);
      if (idx === -1) {
        console.warn('[Stream] placeholder not found, expected id=', placeholderId, 'have ids=', prev.map(m => m.id.slice(0, 20)));
        return prev;
      }
      const next = [...prev];
      next[idx] = mutator(next[idx]);
      return next;
    });
  };

  const appendPlaceholder = (delta: string) => {
    updatePlaceholder((m) => ({ ...m, content: m.content + delta }));
  };

  if (!continueFrom) {
    setMessages((prev) => [
      ...prev,
      {
        id: placeholderId,
        personaId,
        role: 'agent',
        content: '',
        timestamp: new Date(),
        streaming: true,
      } as AgentMessage,
    ]);
  } else {
    updatePlaceholder((m) => ({ ...m, streaming: true, truncated: false, content: continueFrom.existingContent }));
  }

  (async () => {
    let response: Response;
    try {
      // Allow dev/QA to cap output via a window global set by the test
      // driver. This must NEVER be triggered by user input — only the test
      // harness or a developer console can set it.
      const debugCap = (typeof window !== 'undefined' && (window as any).__prismaticDebugMaxTokens) || undefined;
      response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          participantIds,
          message: apiMessage,
          history: history.map((m) => ({
            id: m.id,
            content: m.content,
            role: m.role,
            personaId: m.personaId,
            timestamp: m.timestamp instanceof Date ? m.timestamp.toISOString() : m.timestamp,
          })),
          conversationType,
          ...(continueFrom ? { continueFrom } : {}),
          ...(debugCap ? { maxTokensOverride: debugCap } : {}),
        }),
      });
    } catch (err) {
      console.error('[Stream] fetch failed:', err);
      updatePlaceholder((m) => ({
        ...m,
        content: (m.content || '') + '\n\n[连接中断] ' + (err instanceof Error ? err.message : String(err)),
        streaming: false,
        truncated: true,
      }));
      return;
    }

    if (!response.ok || !response.body) {
      let errorText = `HTTP ${response.status}`;
      try {
        const errText = await response.text();
        try {
          const data = JSON.parse(errText);
          errorText = data.error || errorText;
        } catch {
          if (errText) errorText = errText.slice(0, 200);
        }
      } catch {}
      console.error('[Stream] non-OK response:', response.status, errorText);
      updatePlaceholder((m) => ({
        ...m,
        content: (m.content || '') + `\n\n[生成中断] ${errorText}`,
        streaming: false,
        truncated: true,
      }));
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishedReasonFromServer: 'stop' | 'length' | 'content_filter' | undefined;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let frameEnd: number;
        while ((frameEnd = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, frameEnd);
          buffer = buffer.slice(frameEnd + 2);
          const ev = parseSseFrame(frame);
          if (!ev) continue;

          if (ev.event === 'meta') {
            const d = ev.data as { conversationId?: string; personaId?: string };
            if (d.conversationId) onConversationId(d.conversationId);
            if (d.personaId) updatePlaceholder((m) => ({ ...m, personaId: d.personaId! }));
          } else if (ev.event === 'delta') {
            const d = ev.data as { content?: string };
            if (d.content) appendPlaceholder(d.content);
          } else if (ev.event === 'done') {
            const d = ev.data as {
              conversationId?: string;
              finishReason?: 'stop' | 'length' | 'content_filter';
              pointsRemaining?: number;
              dailyPointsRemaining?: number;
              paidPointsRemaining?: number;
            };
            finishedReasonFromServer = d.finishReason;
            if (d.conversationId) onConversationId(d.conversationId);
            if (d.pointsRemaining !== undefined) {
              onPoints({
                pointsRemaining: d.pointsRemaining,
                dailyPointsRemaining: d.dailyPointsRemaining ?? 0,
                paidPointsRemaining: d.paidPointsRemaining ?? 0,
              });
            }
          } else if (ev.event === 'error') {
            const d = ev.data as { error?: string };
            console.error('[Stream] server error event:', d.error);
            updatePlaceholder((m) => ({
              ...m,
              content: (m.content || '') + (d.error ? `\n\n[生成中断] ${d.error}` : '\n\n[生成中断]'),
              streaming: false,
              truncated: true,
            }));
            return;
          }
        }
      }
    } catch (err) {
      console.error('[Stream] reader error:', err);
      updatePlaceholder((m) => ({
        ...m,
        content: (m.content || '') + '\n\n[连接中断]',
        streaming: false,
        truncated: true,
      }));
      return;
    }

    // Finalize: streaming=false; mark truncated if LLM hit the cap.
    updatePlaceholder((m) => ({
      ...m,
      streaming: false,
      truncated: finishedReasonFromServer === 'length',
    }));
  })();
}

// ─── Tiny SSE frame parser ────────────────────────────────────────────────────

function parseSseFrame(frame: string): { event: string; data: any } | null {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
  }
  if (!data) return null;
  try {
    return { event, data: JSON.parse(data) };
  } catch {
    return null;
  }
}
