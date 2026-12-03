// Deterministic extraction of verbatim user prompts ("原话") and clean,
// non-truncated heuristic summaries from hooks and Antigravity transcripts.
// Zero external dependencies.
import fs from 'node:fs';

const TITLE_MAX_CHARS = 90;
const TITLE_CLAUSE_TARGET = 72;
const TITLE_SHORT_PROMPT_CHARS = 36;
const SUMMARY_SINGLE_MAX = 140;
const SUMMARY_PART_MAX = 96;
const SUMMARY_TOTAL_MAX = 220;

const SYSTEM_PREFIXES = [
  '<system_message>',
  'the following is a <system_message>',
  '[swarm]',
  '[board]',
  '[需求看板',
];

const DSH_CALLBACK_RE = /^(?:[「\[【]\s*)?来自\s*dsh\s*工作会话自动回流/i;
const PURE_SLASH_CMD_RE = /^\/[a-zA-Z0-9_:-]+$/;
const LEADING_SLASH_CMD_RE = /^(?:\/[a-zA-Z0-9_:-]+\s+)+/;
const LEADING_SESSION_ID_RE = /^session-[0-9a-f]{8,}(?:-[0-9a-f]+)*\s*[,，:：\-—]?\s*/i;
const INLINE_SESSION_ID_RE = /\bsession-[0-9a-f]{8,}(?:-[0-9a-f]+)*\b/gi;
const PURE_PUNCT_OR_DIGITS_RE = /^[\p{P}\p{S}\d\s]+$/u;
const BARE_DSH_DISPATCH_RE = /^session-[0-9a-f-]+\s*(?:你)?(?:指挥|指导|继续|审查|让)?.*(?:完成任务|这个\s*(?:dsh\s*工作\s*)?session|该\s*session|该会话)/i;
const BARE_DISPATCH_AFTER_STRIP_RE = /^(?:你|请)?(?:指挥|指导|继续|审查|让)?(?:其|它|这个|该)?\s*(?:dsh\s*工作\s*)?(?:session|会话)?\s*(?:去|来)?(?:完成任务|继续推进|干活|执行)?[。！!.,，~～\s]*$/i;
const TRUNCATED_TITLE_RE = /(?:\.\.\.|…)\s*$/;
const PURE_UUID_RE = /^(?:(?:conv|conversation|session)[-_])?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const GENERIC_CONV_TITLES = new Set([
  'new conversation', 'new chat', 'untitled', 'untitled conversation', 'generic title',
  'conversation', 'chat', 'session', 'default', 'test',
  '新会话', '新对话', '未命名', '未命名会话', '未命名对话', '未命名需求', '默认会话', '对话', '会话',
]);

const NOISE_ACKS = new Set([
  // Chinese short confirmations & operational acks
  '好', '好的', '好了', '好吧', '好呀', '好滴',
  '行', '行吧',
  '可以', '可以的', '可以可以',
  '继续', '继续吧',
  '嗯', '嗯嗯', '嗯呢',
  '哦', '哦哦',
  '收到', '知道了', '明白', '明白了', '了解',
  '谢谢', '感谢', '多谢', '不客气',
  '确认', '已确认', '确认推进', '确认推进吧',
  '同意', '没问题',
  '就这样', '就这样吧',
  '也执行了', '执行了', '已执行',
  '授权了', '已授权',
  '完成了', '搞定了',
  '不用了', '算了',
  // English short confirmations & operational acks
  'ok', 'okay', 'yes', 'yep', 'yeah', 'yup', 'y',
  'no', 'nope', 'n',
  'go', 'go ahead', 'continue', 'proceed', 'done',
  'lgtm', 'looks good', 'sounds good',
  'thanks', 'thank you', 'thx', 'ty',
  'got it', 'roger', 'ack', 'sure', 'fine',
  'great', 'nice', 'cool', 'approved', 'confirm', 'confirmed', 'ship it',
]);

/**
 * Extracts the verbatim inner user text from <USER_REQUEST>...</USER_REQUEST>
 * when present, and strips Antigravity metadata/system wrappers cleanly.
 */
export function unwrapUserRequest(raw) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw).replace(/\r\n?/g, '\n');

  const matches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (matches.length > 0) {
    text = matches.map(match => match[1].trim()).filter(Boolean).join('\n\n');
  } else {
    text = text.replace(/^\s*<USER_REQUEST>\s*/i, '');
  }

  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');

  return text.trim();
}

/**
 * Fast, conservative, deterministic filter for non-requirement noise.
 * Never drops real questions, requirements, bug reports, or multi-clause tasks.
 */
export function isNoisePrompt(text) {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  for (const prefix of SYSTEM_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  if (DSH_CALLBACK_RE.test(trimmed)) return true;
  if (PURE_SLASH_CMD_RE.test(trimmed)) return true;
  if (trimmed.length <= 2) return true;
  if (PURE_PUNCT_OR_DIGITS_RE.test(trimmed)) return true;

  // Strip trailing non-question punctuation when testing short confirmations/acks.
  const ackNormalized = lower.replace(/[。！!.,，~～…\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!ackNormalized) return true;
  if (NOISE_ACKS.has(ackNormalized)) return true;

  // Short "ok ..." operational acks (<= 8 chars), e.g. "ok go", "ok 好的", "ok!"
  if (trimmed.length <= 8 && /^ok(?:\b|[\s,，!！。.~～])/.test(lower)) return true;

  return false;
}

/** True when a card title looks like an old hard-truncated stub ending with … or ... */
export function isTruncatedTitle(title) {
  return typeof title === 'string' && TRUNCATED_TITLE_RE.test(title.trim());
}

/** True when a card title still has legacy truncation, leading session-<uuid>, or /cmd prefix. */
export function needsTitleCleanup(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  return TRUNCATED_TITLE_RE.test(trimmed)
    || LEADING_SESSION_ID_RE.test(trimmed)
    || LEADING_SLASH_CMD_RE.test(trimmed);
}

/** Returns a cleaned conversation title if it is specific and human-readable, else ''. */
export function cleanConversationTitle(title) {
  if (typeof title !== 'string') return '';
  const collapsed = title.replace(/\s+/g, ' ').trim();
  if (collapsed.length < 2) return '';
  if (TRUNCATED_TITLE_RE.test(collapsed)) return '';
  if (PURE_PUNCT_OR_DIGITS_RE.test(collapsed)) return '';
  if (PURE_UUID_RE.test(collapsed)) return '';
  if (GENERIC_CONV_TITLES.has(collapsed.toLowerCase())) return '';
  return collapsed;
}

function stripTrailingDanglingPunct(text) {
  return String(text ?? '')
    .replace(/[\s,，、:：;；\-—·]+$/g, '')
    .trim();
}

function stripEndStop(text) {
  return String(text ?? '')
    .replace(/[。；;，,、:：\-—\s]+$/g, '')
    .trim();
}

function clipOnWordBoundary(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length <= max) return s;
  const slice = s.slice(0, max);
  // If we cut inside an ASCII word/identifier, step back to the preceding boundary.
  const nextChar = s[max] || '';
  if (/[A-Za-z0-9_]/.test(slice[slice.length - 1]) && /[A-Za-z0-9_]/.test(nextChar)) {
    const lastBreak = slice.search(/[A-Za-z0-9_]+$/);
    if (lastBreak >= Math.floor(max * 0.45)) {
      return stripTrailingDanglingPunct(slice.slice(0, lastBreak));
    }
  }
  return stripTrailingDanglingPunct(slice);
}

/**
 * Extracts a clean, complete first sentence or clause up to `max` chars
 * without cutting mid-word or appending ugly trailing ellipses when natural
 * boundaries exist.
 */
function extractCleanClause(text, max = TITLE_MAX_CHARS, { clauseTarget = TITLE_CLAUSE_TARGET, multiSentence = false } = {}) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .trim();
  if (!normalized) return '';

  const singleLine = normalized.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= max) {
    // Even if under max, for long multi-line/multi-sentence titles prefer the first clean sentence.
    if (!multiSentence && singleLine.length > 60) {
      const firstLine = normalized.split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || '';
      if (firstLine.length >= 10 && firstLine.length <= clauseTarget) {
        const sent = splitSentences(firstLine)[0];
        if (sent && sent.length >= 8) return stripTrailingDanglingPunct(sent.replace(/。$/, ''));
        return stripTrailingDanglingPunct(firstLine.replace(/。$/, ''));
      }
    }
    return singleLine;
  }

  // Split into cleaned non-empty lines, stripping leading markdown decorations.
  const lines = normalized
    .split('\n')
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s+|[-*•]\s+|\d+[.)、]\s+)/, '').trim())
    .filter(Boolean);
  const sentences = [];
  for (const line of lines) {
    for (const part of splitSentences(line)) {
      const clean = part.replace(/\s+/g, ' ').trim();
      if (clean) sentences.push(clean);
    }
  }
  if (!sentences.length) return clipOnWordBoundary(singleLine, max);

  if (multiSentence) {
    let acc = '';
    for (const sentence of sentences) {
      const candidate = acc ? `${stripEndStop(acc)}；${sentence}` : sentence;
      if (candidate.length <= max) {
        acc = candidate;
        continue;
      }
      if (acc.length >= 24) return stripEndStop(acc);
      break;
    }
    if (acc) return stripEndStop(acc);
  }

  const first = sentences[0];
  if (first.length <= max) {
    return multiSentence ? stripEndStop(first) : stripTrailingDanglingPunct(first.replace(/。$/, ''));
  }

  // First sentence itself exceeds max: pick the cleanest complete clause boundary.
  const limit = Math.min(max, Math.max(clauseTarget, 36));
  const minClause = Math.min(18, Math.floor(limit * 0.3));
  let bestCut = -1;
  const clauseBreakRe = /[，,；;：:、]/g;
  let match;
  while ((match = clauseBreakRe.exec(first)) !== null) {
    const idx = match.index;
    if (idx > limit) break;
    // Skip commas inside numbers like 1,000 or colons inside URLs like https://
    const prev = first[idx - 1] || '';
    const next = first[idx + 1] || '';
    if (match[0] === ',' && /\d/.test(prev) && /\d/.test(next)) continue;
    if (match[0] === ':' && next === '/') continue;
    if (idx >= minClause) bestCut = idx;
  }
  if (bestCut >= minClause) {
    return stripTrailingDanglingPunct(first.slice(0, bestCut));
  }

  return clipOnWordBoundary(first, limit);
}

function splitSentences(line) {
  const out = [];
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1] || '';
    const isCjkEnd = ch === '。' || ch === '！' || ch === '？' || ch === '；';
    const isAsciiEnd = (ch === '.' || ch === '!' || ch === '?' || ch === ';')
      && (next === '' || /\s/.test(next))
      && !(ch === '.' && /\d/.test(line[i - 1] || '') && /\d/.test(next));
    if (isCjkEnd || isAsciiEnd) {
      const piece = line.slice(start, i + 1).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
  }
  const rest = line.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

function replaceInlineSessionIds(text) {
  return text.replace(/([ \t]*)\bsession-[0-9a-f]{8,}(?:-[0-9a-f]+)*\b([ \t]*)/gi, (match, lead, trail, offset, full) => {
    const prev = full[offset - 1] || '';
    const next = full[offset + match.length] || '';
    const padL = lead && /[A-Za-z0-9]/.test(prev) ? ' ' : '';
    const padR = trail && /[A-Za-z0-9]/.test(next) ? ' ' : '';
    return `${padL}关联会话${padR}`;
  });
}

function cleanPromptTextForSummary(raw) {
  let text = unwrapUserRequest(raw);
  if (!text) return '';
  text = text.replace(LEADING_SLASH_CMD_RE, '').trim() || text;
  text = text.replace(LEADING_SESSION_ID_RE, '').trim();
  text = replaceInlineSessionIds(text).replace(/^\s*[,，:：\-—]+\s*/, '').trim();
  text = text.replace(/```[\s\S]*?```/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function quickTokens(text) {
  const tokens = new Set();
  const lower = String(text ?? '').toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9]{2,}/g)) tokens.add(m[0]);
  for (const m of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

function isDivergent(baseText, candidateText) {
  const a = stripEndStop(baseText).toLowerCase();
  const b = stripEndStop(candidateText).toLowerCase();
  if (!b || b.length < 4) return false;
  if (a.includes(b) || b.includes(a)) return false;
  const ta = quickTokens(a);
  const tb = quickTokens(b);
  if (!ta.size || !tb.size) return a !== b;
  let shared = 0;
  for (const tok of tb) if (ta.has(tok)) shared += 1;
  const overlap = shared / Math.min(ta.size, tb.size);
  return overlap < 0.6;
}

/**
 * Builds a crisp, complete, human-readable heuristic summary string from
 * captured user prompts, originalPrompt, conversationTitle and description.
 * Never emits truncated mid-word garbage; strips session-<uuid> & leading /cmd.
 */
export function buildHeuristicSummary({ prompts = [], originalPrompt = '', conversationTitle = '', description = '' } = {}) {
  const convTitle = cleanConversationTitle(conversationTitle);
  const rawList = [];

  // Always preserve originalPrompt first so >30-turn prompt eviction never drops the initial goal.
  if (typeof originalPrompt === 'string' && originalPrompt.trim()) {
    rawList.push(originalPrompt.trim());
  }
  if (Array.isArray(prompts) && prompts.length > 0) {
    for (const entry of prompts) {
      const text = typeof entry === 'string' ? entry : (typeof entry?.text === 'string' ? entry.text : '');
      if (text && text.trim()) rawList.push(text.trim());
    }
  }

  const cleaned = [];
  const seen = new Set();
  for (const raw of rawList) {
    const unwrapped = unwrapUserRequest(raw);
    if (!unwrapped || isNoisePrompt(unwrapped)) continue;
    const isBare = BARE_DSH_DISPATCH_RE.test(unwrapped.replace(LEADING_SLASH_CMD_RE, '').trim());
    const text = cleanPromptTextForSummary(unwrapped);
    if (!text) continue;
    const key = text.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push({ raw: unwrapped, text, isBare: isBare && BARE_DISPATCH_AFTER_STRIP_RE.test(text) });
  }

  if (!cleaned.length) {
    const desc = cleanPromptTextForSummary(description);
    if (desc) return stripEndStop(extractCleanClause(desc, SUMMARY_SINGLE_MAX, { clauseTarget: SUMMARY_SINGLE_MAX, multiSentence: true }));
    return convTitle || '';
  }

  const first = cleaned[0];
  if (cleaned.length === 1) {
    if (first.isBare && convTitle) return convTitle;
    const single = stripEndStop(extractCleanClause(first.text, SUMMARY_SINGLE_MAX, { clauseTarget: SUMMARY_SINGLE_MAX, multiSentence: true }));
    if (single.length <= 8 && convTitle && first.isBare) return convTitle;
    return single || convTitle || '';
  }

  // Multi-turn conversation: summarize initial goal + latest divergent focus.
  const goal = first.isBare && convTitle
    ? convTitle
    : extractCleanClause(first.text, SUMMARY_PART_MAX, { clauseTarget: SUMMARY_PART_MAX, multiSentence: true });

  let latestFocus = '';
  for (let i = cleaned.length - 1; i >= 1; i -= 1) {
    const entry = cleaned[i];
    if (entry.isBare) continue;
    const excerpt = extractCleanClause(entry.text, SUMMARY_PART_MAX, { clauseTarget: SUMMARY_PART_MAX, multiSentence: true });
    if (excerpt && isDivergent(goal, excerpt)) {
      latestFocus = excerpt;
      break;
    }
  }

  if (latestFocus) {
    const combined = `${stripEndStop(goal)}；最新关注：${stripEndStop(latestFocus)}`;
    if (combined.length <= SUMMARY_TOTAL_MAX) return combined;
    const budget = Math.max(40, Math.floor((SUMMARY_TOTAL_MAX - 6) / 2));
    const g = stripEndStop(extractCleanClause(goal, budget, { clauseTarget: budget, multiSentence: false }));
    const f = stripEndStop(extractCleanClause(latestFocus, budget, { clauseTarget: budget, multiSentence: false }));
    return `${g}；最新关注：${f}`;
  }

  return stripEndStop(extractCleanClause(first.text, SUMMARY_SINGLE_MAX, { clauseTarget: SUMMARY_SINGLE_MAX, multiSentence: true })) || convTitle || '';
}

/**
 * Derives a clean, complete 1-line card title (without cutting off with ...).
 * Full verbatim user prompts are always preserved untouched in originalPrompt/prompts[].
 */
export function derivePromptTitle(promptText, conversationTitle = '') {
  const raw = typeof promptText === 'string' ? promptText.trim() : '';
  const convTitle = cleanConversationTitle(conversationTitle);

  const withoutSlash = raw.replace(LEADING_SLASH_CMD_RE, '').trim() || raw;
  const collapsedRaw = withoutSlash.replace(/\s+/g, ' ').trim();
  const isBareDsh = collapsedRaw.length > 0 && collapsedRaw.length < 80 && BARE_DSH_DISPATCH_RE.test(collapsedRaw);

  if (convTitle && (isBareDsh || collapsedRaw.length > TITLE_SHORT_PROMPT_CHARS)) {
    return extractCleanClause(convTitle, TITLE_MAX_CHARS, { clauseTarget: TITLE_MAX_CHARS });
  }

  const strippedSession = withoutSlash.replace(LEADING_SESSION_ID_RE, '').trim();
  const effective = strippedSession || withoutSlash;
  if (!effective) return convTitle || '未命名需求';

  if (effective.replace(/\s+/g, ' ').trim().length <= TITLE_SHORT_PROMPT_CHARS) {
    return effective.replace(/\s+/g, ' ').trim();
  }

  const clause = extractCleanClause(effective, TITLE_MAX_CHARS, { clauseTarget: TITLE_CLAUSE_TARGET });
  return clause || convTitle || '未命名需求';
}

function normalizeTs(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const parsed = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toISOString();
}

/**
 * Detects child/subagent/swarm worker transcripts by inspecting the first few
 * JSONL entries so standalone brainDir scans skip internal worker sessions.
 */
export function isChildTranscript(transcriptPath) {
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return false; }
  const lines = raw.split('\n');
  let checked = 0;
  let firstEntryType = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (checked === 0) firstEntryType = String(obj.type || '');
    if (obj.parentConversationId || obj.parent_conversation_id) return true;
    const content = typeof obj.content === 'string' ? obj.content : '';
    if (/<swarm_worker>/i.test(content)) return true;
    if (firstEntryType === 'SYSTEM_MESSAGE' && (
      /\[swarm\]/i.test(content)
      || /You have just started\.\s*Your assignment/i.test(content)
      || /\bsubagent\b/i.test(content)
    )) {
      return true;
    }
    checked += 1;
    if (checked >= 5) break;
  }
  return false;
}

/**
 * Extracts explicit user prompts in chronological order from an Antigravity
 * transcript.jsonl file. Gracefully ignores missing files and malformed lines.
 */
export function extractTranscriptPrompts(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return [];
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  const prompts = [];
  const lines = raw.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type !== 'USER_INPUT' || obj.source !== 'USER_EXPLICIT') continue;
    const text = unwrapUserRequest(obj.content);
    if (!text) continue;
    const rawStep = obj.step_index ?? obj.stepIndex;
    const stepIndex = rawStep !== undefined && rawStep !== null && String(rawStep).trim() !== ''
      ? String(rawStep).trim()
      : String(index);
    const ts = normalizeTs(obj.created_at ?? obj.createdAt ?? obj.ts ?? obj.timestamp);
    prompts.push({ stepIndex, ts, text });
  }
  return prompts;
}
