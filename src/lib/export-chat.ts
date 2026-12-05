'use client';

/**
 * 导出聊天记录工具函数
 */
import QRCode from 'qrcode';
import { getPersonasByIds } from '@/lib/personas';
import type { AgentMessage, Mode } from '@/lib/types';

/**
 * Minimal persona metadata needed for canvas rendering.
 * Works for both main personas and TCM personas.
 */
export interface PersonaMeta {
  id: string;
  nameZh: string;
  accentColor?: string;
  gradientFrom?: string;
  gradientTo?: string;
}

// 网站链接
const WEBSITE_URL = 'https://prismatic.zxqconsulting.com';

/**
 * 格式化时间为中文格式
 */
function formatDate(date: Date): string {
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * 获取模式中文名称
 */
function getModeName(mode: Mode): string {
  const names: Record<Mode, string> = {
    solo: '导师对话',
    prism: '折射视图',
    roundtable: '圆桌辩论',
    mission: '任务特攻队',
    epoch: '关公战秦琼',
    council: '顾问团',
    oracle: '预言家',
    fiction: '共创故事',
  };
  return names[mode] || mode;
}

// ─── Canvas Layout Constants ────────────────────────────────────────────────────
// All sizes are derived from BASE_PX so we can re-target resolution by
// changing one number. BASE_PX=1 → 720×1680 (original low-res). Bumping
// to 1.5 → 1080×2520 (Retina-friendly, still mobile-portrait).
const BASE_PX = 1.5;

const CANVAS_WIDTH       = Math.round(720  * BASE_PX);   // 1080
const PADDING            = Math.round(50   * BASE_PX);   // 75
const CONTENT_WIDTH      = CANVAS_WIDTH - PADDING * 2;    // 930

const HEADER_HEIGHT         = Math.round(140 * BASE_PX);   // 210
const FOOTER_CONTENT_HEIGHT = Math.round(95  * BASE_PX);   // 143
const FOOTER_BG_HEIGHT      = FOOTER_CONTENT_HEIGHT + Math.round(30 * BASE_PX); // 188
const MESSAGE_SPACING       = Math.round(24  * BASE_PX);   // 36
const LINE_HEIGHT           = Math.round(26  * BASE_PX);   // 39
const AVATAR_SIZE           = Math.round(36  * BASE_PX);   // 54
const CANVAS_MIN_HEIGHT     = Math.round(700 * BASE_PX);   // 1050

// Base font size for body text (also scaled by fontScale when content
// is too long for 9:21).
const BASE_FONT_PX = Math.round(15 * BASE_PX);  // 23

/** Max height to keep aspect ratio ≤ 9:21 (mobile long-image friendly). */
const MAX_ASPECT_HEIGHT = Math.round(1680 * BASE_PX); // 2520

/** Text widths (single column, full width). */
const USER_TEXT_W  = CONTENT_WIDTH - Math.round(40 * BASE_PX);              // 870 — bubble padding
const AGENT_TEXT_W = CONTENT_WIDTH - AVATAR_SIZE - Math.round(24 * BASE_PX); // 840 — avatar + padding

// ─── Message height measurement (pixel-accurate via canvas) ──────────────────

/**
 * Compute total content height at a given font scale. Spacing between
 * messages stays constant — only message heights scale. This means
 * scaling actually compresses content, unlike the naive approach
 * (which also scales wrap widths).
 */
function scaledContentHeight(
  messages: AgentMessage[],
  fontFamily: string,
  fontScale: number
): number {
  const heights = measureMessageHeights(messages, fontFamily, fontScale);
  return heights.reduce((a, b) => a + b, 0)
    + Math.max(messages.length - 1, 0) * MESSAGE_SPACING;
}

function measureMessageHeights(messages: AgentMessage[], fontFamily: string, fontScale: number = 1): number[] {
  const measureCanvas = document.createElement('canvas');
  const ctx = measureCanvas.getContext('2d')!;
  ctx.font = `${BASE_FONT_PX * fontScale}px ${fontFamily}`;

  // Keep wrap widths fixed regardless of fontScale. Smaller font just
  // makes each rendered char smaller; wrap is by glyph width. This way
  // fontScale actually reduces content height.
  const userW = USER_TEXT_W;
  const agentW = AGENT_TEXT_W;
  const lineH = LINE_HEIGHT * fontScale;
  const bs = fontScale * BASE_PX; // base-px scaled by font scale

  return messages.map(msg => {
    if (msg.role === 'user') {
      const lines = wrapTextToLines(ctx, msg.content, userW);
      return Math.max(lines.length * lineH + 50 * bs, 70 * bs);
    } else if (msg.role === 'system') {
      const contentLines = msg.content.split('\n').filter(l => l.trim());
      return Math.max(contentLines.length * lineH, 20 * bs) + 50 * bs;
    } else {
      const lines = wrapTextToLines(ctx, msg.content, agentW);
      return Math.max(lines.length * lineH + 50 * bs, 70 * bs);
    }
  });
}

// ─── Image Export ─────────────────────────────────────────────────────────────

/**
 * Export chat to a single image.
 *
 * Strategy:
 *  1. Compute natural height with default font size.
 *  2. If natural height > MAX_ASPECT_HEIGHT (9:21 = 1680px at 720 width),
 *     compute a fontScale so the natural height fits exactly. All heights,
 *     spacings and draw operations use this scale.
 *  3. Render everything in order (Q&A, top-to-bottom) onto one canvas.
 *  4. Return a single dataURL.
 */
export async function exportChatAsImage(
  messages: AgentMessage[],
  selectedPersonaIds: string[],
  mode: Mode,
  _conversationTitle?: string,
  /**
   * Explicit persona metadata — bypasses getPersonasByIds lookup.
   * Use this for TCM personas and any persona not in the main PERSONA_LIST.
   * When provided, this takes precedence over getPersonasByIds(selectedPersonaIds).
   */
  personas?: PersonaMeta[]
): Promise<string> {
  console.log('[exportChatAsImage] START', { messageCount: messages.length, personaCount: selectedPersonaIds.length });
  // Use passed personas if available; otherwise fall back to getPersonasByIds lookup
  const resolved = personas && personas.length > 0
    ? personas
    : getPersonasByIds(selectedPersonaIds);
  const modeName = getModeName(mode);
  const personaNames = resolved.map(p => p.nameZh).join('、');
  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

  const chatMessages = messages.filter(m => m.content && m.content.trim());
  console.log('[exportChatAsImage] filtered messages:', chatMessages.length);

  if (chatMessages.length === 0) {
    throw new Error('没有可导出的消息');
  }

  // ── Step 1: natural layout at default font size ─────────────────────
  const naturalHeights = measureMessageHeights(chatMessages, fontFamily, 1);
  const naturalContent = naturalHeights.reduce((a, b) => a + b, 0)
    + Math.max(chatMessages.length - 1, 0) * MESSAGE_SPACING;
  const naturalHeight = HEADER_HEIGHT + 25 + naturalContent + MESSAGE_SPACING + FOOTER_BG_HEIGHT + PADDING;

  // ── Step 2: font scaling — never truncate content ─────────────
  // Goal: fit in 9:21 (MAX_ASPECT_HEIGHT = 1680) when possible. If
  // natural content is too long, scale font down (clamped to readable
  // MIN_SCALE=0.7). If still overflow at MIN_SCALE, accept the taller
  // canvas — completeness over aspect ratio.
  const FIXED_OVERHEAD = HEADER_HEIGHT + 25 + MESSAGE_SPACING + FOOTER_BG_HEIGHT + PADDING;
  const availableForContent = MAX_ASPECT_HEIGHT - FIXED_OVERHEAD;
  const MIN_SCALE = 0.7;     // ~10.5px — still readable
  const STEP = 0.025;

  let fontScale = 1;
  if (naturalContent > availableForContent) {
    // Find largest s ∈ [MIN_SCALE, 1.0] that fits. We already know s=1.0
    // doesn't fit, so search from MIN_SCALE upward.
    fontScale = MIN_SCALE;
    for (let s = MIN_SCALE; s <= 1.001; s += STEP) {
      if (scaledContentHeight(chatMessages, fontFamily, s) <= availableForContent) {
        fontScale = s;
        break;
      }
    }
    console.log(`[exportChatAsImage] fontScale=${fontScale.toFixed(3)} (natural=${naturalContent}px, target≤${availableForContent}px)`);
  }

  // Measure at chosen scale
  const messageHeights = fontScale === 1
    ? naturalHeights
    : measureMessageHeights(chatMessages, fontFamily, fontScale);
  // Spacing stays constant — only font scales. This is what makes
  // scaling actually compress content height.
  const contentHeight = messageHeights.reduce((a, b) => a + b, 0)
    + Math.max(chatMessages.length - 1, 0) * MESSAGE_SPACING;

  // Canvas height = actual content height. NO HARD CAP. For very long
  // conversations the image grows, but all content is preserved.
  const canvasHeight = Math.max(CANVAS_MIN_HEIGHT, FIXED_OVERHEAD + contentHeight);
  const finalHeight = canvasHeight;
  console.log(`[exportChatAsImage] canvas: ${CANVAS_WIDTH}x${finalHeight} (fontScale=${fontScale.toFixed(3)})`);

  // ── Create canvas ───────────────────────────────────────────────────
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_WIDTH;
  canvas.height = finalHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.font = `${BASE_FONT_PX * fontScale}px ${fontFamily}`;
  // bs = effective pixel scale: BASE_PX (resolution) × fontScale (shrink
  // for very long content). All non-font sizes in the layout multiply
  // by this so they stay visually consistent across resolution targets.
  const bs = BASE_PX * fontScale;

  // Background
  ctx.fillStyle = '#0a0a1a';
  ctx.fillRect(0, 0, CANVAS_WIDTH, finalHeight);

  // Top gradient bar
  const gradient = ctx.createLinearGradient(0, 0, CANVAS_WIDTH, 0);
  gradient.addColorStop(0, '#4d96ff');
  gradient.addColorStop(0.5, '#9b6dff');
  gradient.addColorStop(1, '#c77dff');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, CANVAS_WIDTH, 7 * bs);

  // ── Header ──────────────────────────────────────────────────────────
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${32 * bs}px ${fontFamily}`;
  ctx.fillText('棱镜对话记录', PADDING, 60 * bs + (1 - fontScale) * 30 * bs);

  ctx.fillStyle = '#1a1a30';
  roundRect(ctx, PADDING, 75 * bs, CANVAS_WIDTH - PADDING * 2, 55 * bs, 10 * bs);
  ctx.fill();

  ctx.font = `${15 * bs}px ${fontFamily}`;
  ctx.fillStyle = '#a0a0c0';
  ctx.fillText(`📌 ${modeName}`, PADDING + 15 * bs, 100 * bs);
  ctx.fillText(`👥 ${personaNames}`, PADDING + 200 * bs, 100 * bs);
  ctx.fillText(`💬 ${chatMessages.length} 条消息`, PADDING + 420 * bs, 100 * bs);

  ctx.strokeStyle = '#2a2a4a';
  ctx.lineWidth = 1 * bs;
  ctx.beginPath();
  ctx.moveTo(PADDING, HEADER_HEIGHT);
  ctx.lineTo(CANVAS_WIDTH - PADDING, HEADER_HEIGHT);
  ctx.stroke();

  // ── Draw messages (single column, Q&A order, top-to-bottom) ────────
  let yPos = HEADER_HEIGHT + 25 * bs;
  for (let i = 0; i < chatMessages.length; i++) {
    const msg = chatMessages[i];
    const msgHeight = messageHeights[i];
    if (msg.role === 'user') {
      drawUserMessage(ctx, msg.content, yPos, msgHeight, fontScale);
    } else if (msg.role === 'system') {
      drawSystemMessage(ctx, msg.content, yPos, msgHeight, fontScale);
    } else {
      const persona = resolved.find(p => p.id === msg.personaId);
      drawAgentMessage(ctx, msg.content, yPos, msgHeight, persona, fontScale);
    }
    yPos += msgHeight + MESSAGE_SPACING;
  }

  // ── Footer ──────────────────────────────────────────────────────────
  await drawFooter(ctx, finalHeight, fontFamily, fontScale);

  return canvas.toDataURL('image/png');
}

async function drawFooter(
  ctx: CanvasRenderingContext2D,
  canvasHeight: number,
  fontFamily: string,
  fontScale: number
): Promise<void> {
  const footerY = canvasHeight - FOOTER_BG_HEIGHT;
  const bs = BASE_PX * fontScale;

  // Footer background
  ctx.fillStyle = '#0d0d20';
  ctx.fillRect(0, footerY, CANVAS_WIDTH, FOOTER_BG_HEIGHT);

  // Top border
  ctx.strokeStyle = '#2a2a4a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, footerY);
  ctx.lineTo(CANVAS_WIDTH, footerY);
  ctx.stroke();

  // Gradient line
  const grad = ctx.createLinearGradient(0, footerY, CANVAS_WIDTH, footerY);
  grad.addColorStop(0, '#4d96ff');
  grad.addColorStop(0.5, '#9b6dff');
  grad.addColorStop(1, '#c77dff');
  ctx.fillStyle = grad;
  ctx.fillRect(0, footerY, CANVAS_WIDTH, 3);

  // Brand info
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${16 * bs}px ${fontFamily}`;
  ctx.fillText('✨ 由「棱镜」导出', PADDING, footerY + 28 * bs);

  ctx.fillStyle = '#6060a0';
  ctx.font = `${13 * bs}px ${fontFamily}`;
  ctx.fillText(WEBSITE_URL, PADDING, footerY + 48 * bs);

  ctx.fillStyle = '#404060';
  ctx.font = `${12 * bs}px ${fontFamily}`;
  ctx.fillText(`导出时间：${formatDate(new Date())}`, PADDING, footerY + 68 * bs);

  // QR Code — generated locally via the `qrcode` npm library.
  const qrSize = 100 * bs;
  const qrX = CANVAS_WIDTH - PADDING - qrSize;
  const qrY = footerY + (FOOTER_BG_HEIGHT - 3 - qrSize) / 2;

  ctx.fillStyle = '#ffffff';
  roundRect(ctx, qrX - 5 * bs, qrY - 5 * bs, qrSize + 10 * bs, qrSize + 10 * bs, 6 * bs);
  ctx.fill();

  try {
    const qrDataUrl = await QRCode.toDataURL(WEBSITE_URL, {
      width: Math.round(qrSize),
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0a0a1a', light: '#ffffff' },
    });
    const qrImg = new Image();
    await new Promise<void>((resolve, reject) => {
      qrImg.onload = () => resolve();
      qrImg.onerror = () => reject(new Error('QR dataURL decode failed'));
      qrImg.src = qrDataUrl;
    });
    ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);
  } catch (e) {
    console.warn('[drawFooter] QR generation failed:', e);
    ctx.fillStyle = '#0a0a1a';
    roundRect(ctx, qrX, qrY, qrSize, qrSize, 4 * bs);
    ctx.fill();
    ctx.fillStyle = '#404060';
    ctx.font = `${11 * bs}px ${fontFamily}`;
    ctx.fillText('扫码', qrX + qrSize / 2 - 15 * bs, qrY + qrSize / 2 - 5 * bs);
    ctx.fillText('访问', qrX + qrSize / 2 - 15 * bs, qrY + qrSize / 2 + 10 * bs);
  }
}

function drawUserMessage(
  ctx: CanvasRenderingContext2D,
  content: string,
  yPos: number,
  msgHeight: number,
  fontScale: number
) {
  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const bs = BASE_PX * fontScale;

  ctx.fillStyle = '#1e3a5f';
  roundRect(ctx, PADDING, yPos, CONTENT_WIDTH, msgHeight - 10 * bs, 12 * bs);
  ctx.fill();

  ctx.fillStyle = '#60a5fa';
  ctx.font = `bold ${13 * bs}px ${fontFamily}`;
  ctx.fillText('👤 你', PADDING + CONTENT_WIDTH - 40 * bs, yPos + 22 * bs);

  ctx.fillStyle = '#e0e8f0';
  ctx.font = `${15 * bs}px ${fontFamily}`;
  // Use the SAME wrap width as measureMessageHeights (constant).
  const lines = wrapTextToLines(ctx, content, USER_TEXT_W);
  for (let j = 0; j < lines.length; j++) {
    ctx.fillText(lines[j], PADDING + 20 * bs, yPos + 48 * bs + j * LINE_HEIGHT * fontScale);
  }
}

function drawSystemMessage(
  ctx: CanvasRenderingContext2D,
  content: string,
  yPos: number,
  msgHeight: number,
  fontScale: number
) {
  const contentLines = content.split('\n').filter(l => l.trim());
  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const bs = BASE_PX * fontScale;

  ctx.fillStyle = '#2a1f4a';
  roundRect(ctx, PADDING, yPos, CONTENT_WIDTH, msgHeight, 12 * bs);
  ctx.fill();

  ctx.fillStyle = '#c77dff';
  ctx.font = `bold ${14 * bs}px ${fontFamily}`;
  ctx.fillText(contentLines[0]?.slice(0, 40) || '系统', PADDING + 15 * bs, yPos + 24 * bs);

  ctx.fillStyle = '#c0b0d8';
  ctx.font = `${14 * bs}px ${fontFamily}`;
  for (let j = 1; j < contentLines.length; j++) {
    // Same constant wrap width as measureMessageHeights.
    const lines = wrapTextToLines(ctx, contentLines[j], CONTENT_WIDTH - 40);
    for (let k = 0; k < lines.length; k++) {
      ctx.fillText(lines[k], PADDING + 15 * bs, yPos + 48 * bs + (j - 1) * LINE_HEIGHT * fontScale + k * LINE_HEIGHT * fontScale);
    }
  }
}

function drawAgentMessage(
  ctx: CanvasRenderingContext2D,
  content: string,
  yPos: number,
  msgHeight: number,
  persona: any,
  fontScale: number
) {
  const speakerName = persona?.nameZh || 'AI';
  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const bs = BASE_PX * fontScale;
  const avatarS = AVATAR_SIZE * fontScale;

  // Avatar
  ctx.fillStyle = persona?.gradientFrom || '#4d96ff';
  ctx.beginPath();
  ctx.arc(PADDING + avatarS / 2, yPos + avatarS / 2, avatarS / 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${16 * bs}px ${fontFamily}`;
  ctx.fillText(speakerName.charAt(0), PADDING + avatarS / 2 - 6 * bs, yPos + avatarS / 2 + 5 * bs);

  // Speaker name
  ctx.fillStyle = persona?.accentColor || '#4d96ff';
  ctx.font = `bold ${14 * bs}px ${fontFamily}`;
  ctx.fillText(speakerName, PADDING + avatarS + 12 * bs, yPos + 16 * bs);

  // Content
  ctx.fillStyle = '#e8e8f0';
  ctx.font = `${15 * bs}px ${fontFamily}`;
  // Same constant wrap width as measureMessageHeights.
  const lines = wrapTextToLines(ctx, content, AGENT_TEXT_W);
  for (let j = 0; j < lines.length; j++) {
    ctx.fillText(lines[j], PADDING + avatarS + 12 * bs, yPos + 40 * bs + j * LINE_HEIGHT * fontScale);
  }
}

/**
 * Cross-platform download:
 * - Image: POST dataUrl → get server URL → location.href navigation (WeChat allows this)
 * - Text: link.click() with blob URL
 */
function triggerDownload(href: string, filename: string, isImage: boolean): void {
  if (isImage) {
    // POST to server → get download URL → navigate (location.href works in WeChat)
    fetch('/api/export/image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl: href, filename }),
    })
      .then((res) => {
        if (!res.ok) throw new Error('Server error');
        return res.json() as Promise<{ downloadUrl: string }>;
      })
      .then(({ downloadUrl }) => {
        // location.href navigates to the server URL; server responds with
        // Content-Disposition: attachment → triggers download in WeChat WebView
        location.href = downloadUrl;
      })
      .catch((e) => {
        console.warn('[Export] Server download failed, falling back:', e);
        triggerDownloadDirect(href, filename);
      });
  } else {
    triggerDownloadDirect(href, filename);
  }
}

function triggerDownloadDirect(href: string, filename: string): void {
  // Strategy 1: link.click() with data/blob URL
  try {
    const link = document.createElement('a');
    link.download = filename;
    link.href = href;
    link.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => document.body.removeChild(link), 100);
    return;
  } catch (e) {
    console.warn('[Export] click failed:', e);
  }

  // Strategy 2: dispatchEvent
  try {
    const link = document.createElement('a');
    link.download = filename;
    link.href = href;
    document.body.appendChild(link);
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    setTimeout(() => document.body.removeChild(link), 100);
    return;
  } catch (e) {
    console.warn('[Export] dispatchEvent failed:', e);
  }

  // Strategy 3: window.open
  try {
    const win = window.open(href, '_blank');
    if (win) setTimeout(() => win.close(), 300);
  } catch (e) {
    console.warn('[Export] window.open failed:', e);
  }
}

function downloadCanvas(canvas: HTMLCanvasElement): void {
  const filename = `棱镜对话_${formatDateForFile(new Date())}.png`;
  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  triggerDownload(dataUrl, filename, true);
}


// ─── Text Export (unlimited) ─────────────────────────────────────────────────

// Returns text content string for caller to handle (enables server-API download on Android)
export async function generateChatText(
  messages: AgentMessage[],
  selectedPersonaIds: string[],
  mode: Mode,
  /**
   * Explicit persona metadata — works for both main personas and TCM personas.
   */
  personas?: PersonaMeta[]
): Promise<string> {
  const resolved = personas && personas.length > 0
    ? personas
    : getPersonasByIds(selectedPersonaIds);
  const modeName = getModeName(mode);
  const personaNames = resolved.map(p => p.nameZh).join('、');

  let content = `═══════════════════════════════════════\n`;
  content += `         棱镜对话记录\n`;
  content += `═══════════════════════════════════════\n\n`;
  content += `📌 对话模式：${modeName}\n`;
  content += `👥 参与人物：${personaNames}\n`;
  content += `💬 消息数量：${messages.length} 条\n`;
  content += `📅 导出时间：${formatDate(new Date())}\n\n`;
  content += `═══════════════════════════════════════\n\n`;

  for (const msg of messages) {
    if (msg.role === 'user') {
      content += `┌──────────────────────────────┐\n`;
      content += `│ 👤 你\n`;
      content += `│ ${msg.content.split('\n').join('\n│ ')}\n`;
      content += `└──────────────────────────────┘\n\n`;
    } else if (msg.role === 'system') {
      content += `═══════════════════════════════════════\n`;
      content += `${msg.content}\n`;
      content += `═══════════════════════════════════════\n\n`;
    } else {
      const persona = resolved.find(p => p.id === msg.personaId);
      const speakerName = persona?.nameZh || 'AI';
      content += `┌──────────────────────────────┐\n`;
      content += `│ 💬 ${speakerName}\n`;
      content += `│ ${msg.content.split('\n').join('\n│ ')}\n`;
      content += `└──────────────────────────────┘\n\n`;
    }
  }

  content += `═══════════════════════════════════════\n`;
  content += `✨ 由「棱镜」导出\n`;
  content += `🌐 ${WEBSITE_URL}\n`;
  content += `═══════════════════════════════════════\n`;

  return content;
}

// Downloads text content via server API (works reliably on Android WeChat)
export async function downloadTextViaAPI(content: string, filename: string): Promise<void> {
  const safeFilename = filename.replace(/[^a-zA-Z0-9_\u4e00-\u9fff.-]/g, '_');
  const res = await fetch('/api/export/text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, filename: safeFilename }),
  });
  if (!res.ok) throw new Error(`Server error: ${res.status}`);
  const { id, filename: serverFilename } = await res.json() as { id: string; filename: string };

  // Detect Android WeChat (X5 browser) — use preview page with copy button
  const ua = navigator.userAgent.toLowerCase();
  const isAndroid = ua.includes('android');
  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);

  const baseUrl = `/api/export/text?id=${encodeURIComponent(id)}&filename=${encodeURIComponent(serverFilename)}`;

  if (isAndroid && isWeChat) {
    // X5 browser blocks all downloads — open preview page with clipboard copy
    location.href = baseUrl + '&preview=1';
  } else {
    // Normal direct download for desktop/iOS/other browsers
    location.href = baseUrl;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function wrapTextToLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const cleanText = text.replace(/[*_`#\[\]()>]/g, '');
  const paragraphs = cleanText.split('\n');
  const lines: string[] = [];

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) { lines.push(''); continue; }

    let currentLine = '';
    const chars = paragraph.split('');
    for (const char of chars) {
      const testLine = currentLine + char;
      const metrics = ctx.measureText(testLine);
      if (metrics.width > maxWidth && currentLine) {
        lines.push(currentLine);
        currentLine = char;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) lines.push(currentLine);
  }

  return lines.length > 0 ? lines : [''];
}

/**
 * Upload a data URL to /api/export/image and trigger a browser download by
 * navigating to the returned URL. Works across desktop / iOS / Android WeChat.
 */
export async function downloadImageViaAPI(
  dataUrl: string,
  filename: string,
  isAndroid: boolean = false
): Promise<void> {
  const safeFilename = filename.replace(/[^a-zA-Z0-9_\u4e00-\u9fff.-]/g, '_');
  const res = await fetch('/api/export/image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataUrl, filename: safeFilename }),
  });
  if (!res.ok) throw new Error(`Server error: ${res.status}`);
  const { id, filename: serverFilename } = await res.json() as { id: string; filename: string };
  const imageUrl = `/api/export/image?id=${encodeURIComponent(id)}&filename=${encodeURIComponent(serverFilename)}`;
  const previewUrl = imageUrl + (imageUrl.includes('?') ? '&preview=1' : '?preview=1');

  if (isAndroid) {
    window.open(previewUrl, '_blank');
  } else {
    location.href = imageUrl;
  }
}

function formatDateForFile(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
