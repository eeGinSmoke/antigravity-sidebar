import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  DATA_DIR,
  DEFAULT_SETTINGS,
  formatTokens,
  formatWindowBadge,
  resolveModelSpec,
  sanitizeSettings,
} from './core.mjs';
import { extractConversationCodexSessions } from './codex.mjs';

export const MEMO_FILENAME = 'handoff-memo.md';
export const LINEAGE_PATH = join(DATA_DIR, 'handoff-lineage.json');

const TRIVIAL_UTTERANCE_RE =
  /^(?:好|好的|好呀|好滴|可以|行|中|嗯|是的|对|对的|没问题|继续|开始吧|改吧|弄吧|收到|谢谢|多谢|ok|yes|yeah|sure|go|done|方案\s*[1234ab]|选\s*[1234ab]|\d+)$/i;

export function loadHandoffLineage() {
  try {
    if (existsSync(LINEAGE_PATH)) {
      const parsed = JSON.parse(readFileSync(LINEAGE_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Ignore corrupted lineage store.
  }
  return {};
}

export function saveHandoffLineage(lineage) {
  try {
    if (!existsSync(DATA_DIR)) {
      mkdirSync(DATA_DIR, { recursive: true });
    }
    const entries = Object.entries(lineage || {});
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    const trimmed = Object.fromEntries(entries.slice(0, 120));
    writeFileSync(LINEAGE_PATH, JSON.stringify(trimmed, null, 2), 'utf-8');
  } catch {
    // Non-fatal if lineage write fails.
  }
}

export function stripHandoffPrefix(title) {
  let s = String(title || '').trim();
  while (/^[\[【]?\s*接力(?:\s*[#·•\-]\s*\d+)?\s*[\]】]?[\s:：·\-]*/.test(s)) {
    s = s.replace(/^[\[【]?\s*接力(?:\s*[#·•\-]\s*\d+)?\s*[\]】]?[\s:：·\-]*/, '').trim();
  }
  return s;
}

function visualLength(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    w += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.55;
  }
  return w;
}

function clipByVisualWidth(str, maxWidth) {
  const s = String(str || '').trim();
  if (!s || visualLength(s) <= maxWidth) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = ch.charCodeAt(0) > 0x2e80 ? 1 : 0.55;
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out.replace(/[，,、：:（(\[\s\-·]+$/g, '').trim();
}

export function cleanTopicText(raw, maxWidth = 16) {
  let s = String(raw || '');
  if (!s.trim()) return '';

  // Remove fenced code blocks and markdown decorations
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  // Replace long local file paths with basename so titles stay readable
  s = s.replace(/[A-Za-z]:\\(?:[^\s\\/:*?"<>|]+\\)+([^\s\\/:*?"<>|]+)/g, '$1');
  s = s.replace(/\/(?:Users|home|var|etc|tmp|opt)\/(?:[^\s/]+\/)+([^\s/]+)/g, '$1');
  s = s.replace(/[`*_>#~]/g, ' ');
  s = stripHandoffPrefix(s);
  s = s.replace(/\s+/g, ' ').trim();

  if (!s) return '';

  // Prefer the first meaningful sentence/clause
  const firstClause = s.split(/[。！？!?\n]/)[0]?.trim() || s;
  if (visualLength(firstClause) >= 3) {
    s = firstClause;
  }

  // Strip polite filler prefixes only if substantive content remains
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(
        /^(?:请帮我|能不能帮我|可不可以帮我|麻烦帮我|帮我看一下|帮我看下|请帮忙|请问|麻烦|帮我|能不能|可不可以|我想问一下|我想|试一下|看一下|看看|目前|现在|那就|那|其实)[，,：:\s]*/i,
        '',
      )
      .trim();
    if (next && visualLength(next) >= 4 && next !== s) {
      s = next;
    } else {
      break;
    }
  }

  s = s.replace(/^[，,、。：:；;\s\-]+/, '').replace(/[，,、。：:；;\s\-]+$/, '').trim();
  if (!s) return '';

  return clipByVisualWidth(s, maxWidth);
}

function isHandoffPacketText(text) {
  const s = String(text || '').trim().slice(0, 140);
  return /^#\s*会话接力交接包/.test(s);
}

function parseUserHistoryItems(sectionText) {
  const items = [];
  const lines = String(sectionText || '').split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const m = /^\s*(\d+)\.\s*\[行\s*\d+\]\s*(.*)$/.exec(line);
    if (m) {
      if (current) items.push(current.join('\n').trim());
      current = [m[2] || ''];
    } else if (current) {
      current.push(line.replace(/^ {1,3}/, ''));
    }
  }
  if (current) items.push(current.join('\n').trim());
  return items.filter(Boolean);
}

function unwrapHandoffChain(userMessages, lineage) {
  let depth = 0;
  let inheritedRoot = '';
  let inheritedGen = 0;
  let originUserText = '';
  let latestPacketTask = '';
  const extraNonHandoffUsers = [];

  for (let i = 0; i < userMessages.length; i++) {
    const rawText = String(userMessages[i]?.text || '').trim();
    if (!rawText) continue;

    if (i === 0 && isHandoffPacketText(rawText)) {
      let cursor = rawText;
      for (let hop = 0; hop < 12; hop++) {
        if (!isHandoffPacketText(cursor)) {
          if (!originUserText) originUserText = cursor;
          break;
        }
        depth++;

        // Check parent conversation ID against local lineage first
        const idMatch = /上一个\s*Antigravity\s*会话（ID:\s*`([^`]+)`）/.exec(cursor);
        const parentId = idMatch ? idMatch[1].trim() : '';
        if (parentId && lineage[parentId]) {
          const rec = lineage[parentId];
          if (rec.rootTitle) inheritedRoot = rec.rootTitle;
          if (typeof rec.generation === 'number') {
            inheritedGen = Math.max(inheritedGen, rec.generation + depth - 1);
          }
          if (inheritedRoot) break;
        }

        // Capture most recent packet's specified nextTask as secondary topic fallback
        if (!latestPacketTask) {
          const taskMatch = /执行用户指定的下一步指令：\*\*([\s\S]*?)\*\*/.exec(cursor);
          if (taskMatch && taskMatch[1]) {
            latestPacketTask = taskMatch[1].trim();
          }
        }

        // Extract top-level user history section (nested layers are indented by 3 spaces)
        const secMatch = /(?:^|\n)##\s*用户原话全记录[^\n]*\n([\s\S]*?)(?:\n---\n|\n##\s|$)/.exec(cursor);
        if (!secMatch) break;
        const innerItems = parseUserHistoryItems(secMatch[1]);
        if (innerItems.length === 0) break;

        if (!isHandoffPacketText(innerItems[0])) {
          originUserText = innerItems[0];
          break;
        }
        cursor = innerItems[0];
      }
    } else {
      extraNonHandoffUsers.push(rawText);
    }
  }

  return {
    depth,
    inheritedRoot,
    inheritedGen,
    originUserText,
    latestPacketTask,
    extraNonHandoffUsers,
  };
}

function isSubstantiveTopic(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (TRIVIAL_UTTERANCE_RE.test(s)) return false;
  return visualLength(s) >= 3;
}

export function deriveHandoffTitle({ extracted, nextTask = '', conversationId = '' }) {
  const lineage = loadHandoffLineage();
  const convRec = conversationId ? lineage[conversationId] : null;
  const userMsgs = Array.isArray(extracted?.userMessages) ? extracted.userMessages : [];
  const chain = unwrapHandoffChain(userMsgs, lineage);

  // Determine current conversation's generation & root topic
  const currentGen = Math.max(
    convRec?.generation || 0,
    chain.inheritedGen || 0,
    chain.depth || 0,
  );
  const nextGen = currentGen + 1;
  const prefix = nextGen <= 1 ? '[接力]' : `[接力#${nextGen}]`;

  let rootTopic = '';
  if (convRec?.rootTitle) {
    rootTopic = cleanTopicText(convRec.rootTitle, 16);
  } else if (chain.inheritedRoot) {
    rootTopic = cleanTopicText(chain.inheritedRoot, 16);
  } else if (chain.originUserText) {
    rootTopic = cleanTopicText(chain.originUserText, 16);
  } else if (chain.depth === 0 && userMsgs[0]?.text) {
    rootTopic = cleanTopicText(userMsgs[0].text, 16);
  } else if (chain.latestPacketTask) {
    rootTopic = cleanTopicText(chain.latestPacketTask, 16);
  }

  const taskTopic = cleanTopicText(nextTask, 18);

  // Pick a meaningful recent user message if no explicit nextTask was entered
  let recentTopic = '';
  if (!taskTopic && chain.extraNonHandoffUsers.length > 0) {
    for (let i = chain.extraNonHandoffUsers.length - 1; i >= 0; i--) {
      const candidate = cleanTopicText(chain.extraNonHandoffUsers[i], 14);
      if (isSubstantiveTopic(candidate)) {
        recentTopic = candidate;
        break;
      }
    }
  }

  let title = '';
  if (rootTopic && taskTopic) {
    const rLow = rootTopic.toLowerCase();
    const tLow = taskTopic.toLowerCase();
    if (rLow === tLow || tLow.includes(rLow)) {
      title = `${prefix} ${taskTopic}`;
    } else if (rLow.includes(tLow)) {
      title = `${prefix} ${rootTopic}`;
    } else {
      title = `${prefix} ${clipByVisualWidth(rootTopic, 14)} · ${clipByVisualWidth(taskTopic, 16)}`;
    }
  } else if (taskTopic) {
    title = `${prefix} ${taskTopic}`;
  } else if (rootTopic && recentTopic && nextGen >= 2) {
    const rLow = rootTopic.toLowerCase();
    const cLow = recentTopic.toLowerCase();
    if (rLow !== cLow && !rLow.includes(cLow) && !cLow.includes(rLow)) {
      title = `${prefix} ${clipByVisualWidth(rootTopic, 14)} · ${recentTopic}`;
    } else {
      title = `${prefix} ${rootTopic}`;
    }
  } else if (rootTopic) {
    title = `${prefix} ${rootTopic}`;
  } else if (recentTopic) {
    title = `${prefix} ${recentTopic}`;
  } else {
    title = `${prefix} 延续上一段会话`;
  }

  const effectiveRootTitle = rootTopic || taskTopic || recentTopic || '延续上一段会话';
  return {
    title,
    rootTitle: effectiveRootTitle,
    nextGen,
  };
}

export function recordHandoffLineage({
  newConversationId,
  parentConversationId,
  finalTitle,
  derived,
  customTitleProvided,
}) {
  if (!newConversationId) return;
  const lineage = loadHandoffLineage();
  const cleanedFinal = stripHandoffPrefix(finalTitle);
  const rootTitle =
    customTitleProvided && cleanedFinal
      ? clipByVisualWidth(cleanedFinal, 20)
      : derived?.rootTitle || cleanedFinal || '延续上一段会话';

  lineage[newConversationId] = {
    rootTitle,
    generation: derived?.nextGen || 1,
    parentConversationId: parentConversationId || '',
    lastTitle: String(finalTitle || '').trim(),
    updatedAt: Date.now(),
  };
  saveHandoffLineage(lineage);
}

export const MEMO_GENERATION_PROMPT = [
  '请把我们当前会话的完整上下文整理成一份高保真交接备忘录，用 write_file 保存到本会话 artifact 目录下的 `scratch/handoff-memo.md`（若已存在则覆盖）。请严格包含以下 6 个板块：',
  '1. 当前总目标与背景',
  '2. 已确认的关键设计决策与取舍理由（包括已否决的方案及原因）',
  '3. 用户的硬性约束与偏好（禁止事项、格式/风格要求、环境信息）',
  '4. 已完成事项与涉及的关键文件路径及作用',
  '5. 尚未解决的问题、踩过的坑或待验证假设',
  '6. 建议新会话接手后的第一步动作',
  '写完后简短回复我“备忘录已就绪”，我将在侧边栏一键发起新会话接力。',
].join('\n');

export const HANDOFF_MODEL_CHOICES = [
  { id: '', label: '沿用当前会话模型（推荐）' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
];

function unwrapArg(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function cleanUserRequest(raw) {
  if (typeof raw !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (m) return m[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function truncateText(text, maxChars) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return { text: s, truncated: false };
  const headLen = Math.floor(maxChars * 0.68);
  const tailLen = Math.max(80, maxChars - headLen - 40);
  return {
    text: `${s.slice(0, headLen).trimEnd()}\n\n... [中间省略 ${s.length - headLen - tailLen} 字，完整原文见旧会话 transcript] ...\n\n${s.slice(-tailLen).trimStart()}`,
    truncated: true,
  };
}

export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x2e80) cjk++;
  }
  const other = s.length - cjk;
  return Math.max(1, Math.round(cjk * 0.72 + other * 0.27));
}

function resolveBrainDir(transcriptPath) {
  if (!transcriptPath) return null;
  // <appData>/brain/<convId>/.system_generated/logs/transcript.jsonl
  const logsDir = dirname(transcriptPath);
  const sysDir = dirname(logsDir);
  return dirname(sysDir);
}

function scanArtifactsAndMemo(brainDir) {
  const artifacts = [];
  let memoPath = null;
  let memoContent = '';

  if (!brainDir || !existsSync(brainDir)) {
    return { artifacts, memoPath, memoContent };
  }

  const candidateMemo = join(brainDir, 'scratch', MEMO_FILENAME);
  if (existsSync(candidateMemo)) {
    try {
      memoPath = candidateMemo;
      memoContent = readFileSync(candidateMemo, 'utf-8').trim();
    } catch {
      memoContent = '';
    }
  }

  try {
    for (const entry of readdirSync(brainDir)) {
      if (entry === '.system_generated' || entry.startsWith('.')) continue;
      const full = join(brainDir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isFile()) {
        artifacts.push({ name: entry, path: full, size: st.size });
      } else if (st.isDirectory() && entry === 'scratch') {
        for (const sub of readdirSync(full)) {
          if (sub.startsWith('handoff-archive-')) continue;
          const subFull = join(full, sub);
          try {
            const sst = statSync(subFull);
            if (sst.isFile()) {
              artifacts.push({ name: `scratch/${sub}`, path: subFull, size: sst.size });
            }
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    // ignore
  }

  return { artifacts, memoPath, memoContent };
}

const WAIT_BLURB_RE =
  /(?:已启动.*?(?:等待|随后|完成)|正在等待.*?(?:返回|完成|结果)|将等待.*?(?:完成|通知)|等待后台任务|wait(?:ing)? for .*?(?:finish|complete))/i;

function isTransitionalReply(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.length <= 130 && WAIT_BLURB_RE.test(s)) return true;
  return false;
}

function selectSubstantiveReplies(replies, maxCount) {
  if (!Array.isArray(replies) || replies.length === 0 || maxCount <= 0) return [];
  const chosen = [];
  const last = replies[replies.length - 1];
  for (let i = replies.length - 1; i >= 0 && chosen.length < maxCount; i--) {
    const r = replies[i];
    if (i === replies.length - 1 && isTransitionalReply(r.text) && replies.length > 1) {
      // Skip pure wait-blurb at the end only if an earlier substantive reply exists;
      // otherwise fall back below.
      continue;
    }
    if (isTransitionalReply(r.text)) continue;
    chosen.push(r);
  }
  if (chosen.length === 0) {
    return replies.slice(-maxCount);
  }
  // Ensure the very latest non-empty reply is still visible if it wasn't pure wait noise
  if (last && !isTransitionalReply(last.text) && !chosen.includes(last)) {
    chosen[0] = last;
  }
  return chosen.sort((a, b) => a.index - b.index);
}

function unwrapAllUserHistory(userMessages) {
  const result = [];
  const seenNorm = new Set();
  const pushUnique = (entry) => {
    const norm = String(entry.text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    result.push(entry);
  };

  for (let i = 0; i < userMessages.length; i++) {
    const m = userMessages[i];
    if (i === 0 && isHandoffPacketText(m.text)) {
      const chainTexts = [];
      let cursor = m.text;
      for (let hop = 0; hop < 10; hop++) {
        if (!isHandoffPacketText(cursor)) {
          chainTexts.unshift({ text: cursor, tag: '前代原话' });
          break;
        }
        const taskMatch = /执行用户指定的下一步指令：\*\*([\s\S]*?)\*\*/.exec(cursor);
        const secMatch = /(?:^|\n)##\s*用户原话全记录[^\n]*\n([\s\S]*?)(?:\n---\n|\n##\s|$)/.exec(cursor);
        const innerItems = secMatch ? parseUserHistoryItems(secMatch[1]) : [];
        // Keep items 1..N from this hop, and recurse on item 0 if it's another packet
        const tailItems = innerItems.slice(1).map((t) => ({ text: t, tag: '前代原话' }));
        if (taskMatch && taskMatch[1]) {
          tailItems.push({ text: taskMatch[1].trim(), tag: '前代接力指令' });
        }
        chainTexts.unshift(...tailItems);
        if (innerItems.length === 0) break;
        if (!isHandoffPacketText(innerItems[0])) {
          chainTexts.unshift({ text: innerItems[0], tag: '初始需求' });
          break;
        }
        cursor = innerItems[0];
      }
      for (const item of chainTexts) {
        pushUnique({
          index: result.length + 1,
          stepIndex: m.stepIndex,
          lineNum: m.lineNum,
          tag: item.tag,
          text: item.text,
        });
      }
    } else {
      pushUnique({
        index: result.length + 1,
        stepIndex: m.stepIndex,
        lineNum: m.lineNum,
        tag: '',
        text: m.text,
      });
    }
  }
  return result;
}

export function extractHandoffData(transcriptPath, conversationId, settings) {
  const cleanSettings = sanitizeSettings(settings);
  const hCfg = cleanSettings.handoff || DEFAULT_SETTINGS.handoff;
  const brainDir = resolveBrainDir(transcriptPath);
  const fullTranscriptPath = transcriptPath
    ? join(dirname(transcriptPath), 'transcript_full.jsonl')
    : null;

  const userMessages = [];
  const modifiedFilesMap = new Map(); // path -> { path, actions: Set, lastStep }
  const commands = [];
  const assistantReplies = [];
  const stepIndexMap = [];

  let activeModel = '';
  let latestContextTokens = 0;
  let totalSteps = 0;

  if (transcriptPath && existsSync(transcriptPath)) {
    const raw = readFileSync(transcriptPath, 'utf-8');
    const lines = raw.split(/\r?\n/);
    const objs = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        objs.push({ lineNum: i + 1, obj: JSON.parse(line) });
      } catch {
        continue;
      }
    }

    for (let idx = 0; idx < objs.length; idx++) {
      const { lineNum, obj } = objs[idx];
      totalSteps++;
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : totalSteps - 1;

      if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
        const text = cleanUserRequest(obj.content);
        if (text) {
          userMessages.push({
            index: userMessages.length + 1,
            stepIndex: stepIdx,
            lineNum,
            createdAt: obj.created_at || null,
            text,
          });
          stepIndexMap.push({
            lineNum,
            stepIndex: stepIdx,
            kind: 'USER',
            summary: isHandoffPacketText(text)
              ? '[上一代交接包]'
              : text.replace(/\s+/g, ' ').slice(0, 72),
          });
        }
      } else if (obj.type === 'PLANNER_RESPONSE') {
        if (obj.model) activeModel = obj.model;
        if (typeof obj.input_tokens === 'number') {
          latestContextTokens = (obj.input_tokens || 0) + (obj.cache_read_tokens || 0);
        }

        // Collect subsequent GENERIC steps before next PLANNER_RESPONSE to infer command outcome
        const followingGenerics = [];
        for (let j = idx + 1; j < objs.length; j++) {
          const nextObj = objs[j].obj;
          if (nextObj.type === 'PLANNER_RESPONSE' || nextObj.type === 'USER_INPUT') break;
          if (nextObj.type === 'GENERIC') followingGenerics.push(nextObj);
        }

        let cmdSeq = 0;
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const name = tc?.name || '';
            const args = tc?.args || {};
            if (name === 'write_file' || name === 'edit_file') {
              const filePath = unwrapArg(args.Path || args.path || '');
              if (typeof filePath === 'string' && filePath.trim()) {
                const key = filePath.trim();
                const entry = modifiedFilesMap.get(key) || {
                  path: key,
                  actions: new Set(),
                  lastStep: stepIdx,
                };
                entry.actions.add(name === 'write_file' ? '写入' : '修改');
                entry.lastStep = stepIdx;
                modifiedFilesMap.set(key, entry);
              }
            } else if (name === 'run_command') {
              const cmd = unwrapArg(args.CommandLine || args.command || '');
              const summary = unwrapArg(args.toolSummary || '');
              if (typeof cmd === 'string' && cmd.trim()) {
                let outcome = '';
                const g = followingGenerics[cmdSeq] || followingGenerics.find((x) =>
                  /Command exited with code|Tool is running as a background task/i.test(x.content || ''),
                );
                cmdSeq++;
                if (g) {
                  const body = String(g.content || '');
                  const codeMatch = /Command exited with code (\d+)/i.exec(body);
                  if (codeMatch) {
                    const code = Number(codeMatch[1]);
                    outcome = code === 0 ? 'ok' : `exit ${code}`;
                  } else if (g.status === 'ERROR') {
                    outcome = 'error';
                  } else if (/background task/i.test(body)) {
                    outcome = 'bg';
                  }
                }
                commands.push({
                  stepIndex: stepIdx,
                  lineNum,
                  summary: typeof summary === 'string' ? summary : '',
                  command: cmd.trim().replace(/\s+/g, ' ').slice(0, 180),
                  outcome,
                });
              }
            }
          }
        }

        const replyText = typeof obj.content === 'string' ? obj.content.trim() : '';
        if (replyText) {
          assistantReplies.push({
            index: assistantReplies.length + 1,
            stepIndex: stepIdx,
            lineNum,
            createdAt: obj.created_at || null,
            text: replyText,
          });
          stepIndexMap.push({
            lineNum,
            stepIndex: stepIdx,
            kind: 'ASSISTANT',
            summary: replyText.replace(/\s+/g, ' ').slice(0, 72),
          });
        }
      }
    }
  }

  const modifiedFiles = [...modifiedFilesMap.values()].map((e) => ({
    path: e.path,
    actions: [...e.actions].join('/'),
    lastStep: e.lastStep,
  }));

  const { artifacts, memoPath, memoContent } = scanArtifactsAndMemo(brainDir);
  const modelSpec = resolveModelSpec(activeModel, cleanSettings);
  const codexResult = transcriptPath ? extractConversationCodexSessions(transcriptPath) : null;
  const codexSessions = (codexResult?.sessions || []).map((s) => ({
    id: s.sessionId || s.id,
    status: s.status || 'completed',
    model: s.model || '',
    turns: s.turns || 1,
    firstPromptPreview: s.firstPromptPreview || '',
  }));

  return {
    conversationId,
    transcriptPath,
    fullTranscriptPath:
      fullTranscriptPath && existsSync(fullTranscriptPath) ? fullTranscriptPath : null,
    brainDir,
    activeModel,
    modelSpec,
    latestContextTokens,
    totalSteps,
    userMessages,
    modifiedFiles,
    commands,
    assistantReplies,
    artifacts,
    codexSessions,
    memoPath,
    memoContent,
    stepIndexMap,
    config: hCfg,
  };
}

export function buildHandoffPacket(extracted, options = {}) {
  const cfg = extracted.config || DEFAULT_SETTINGS.handoff;
  const nextTask = String(options.nextTask || '').trim();
  const archivePath = options.archivePath || null;

  const unwrappedUsers = cfg.includeUserMessages
    ? unwrapAllUserHistory(extracted.userMessages)
    : [];
  const selectedReplies = selectSubstantiveReplies(
    extracted.assistantReplies,
    cfg.includeRecentReplies || 0,
  );
  const selectedCommands = cfg.includeCommands ? extracted.commands.slice(-15) : [];

  const headerSec = [
    '# 会话接力交接包（Context Monitor 自动生成）',
    '',
    `你正在接手上一个 Antigravity 会话（ID: \`${extracted.conversationId || 'unknown'}\`）。原会话已累计约 **${formatTokens(extracted.latestContextTokens)} / ${formatWindowBadge(extracted.modelSpec.contextWindow)}** 上下文（共 ${extracted.totalSteps} 步），为保持清晰注意力和节省额度，用户开启了本条全新接力会话。`,
    '',
    '## 你的首轮任务要求',
    nextTask
      ? `1. 先快速消化下方交接包内容，用简洁清晰的结构输出一份 **《接力确认单》**（当前总目标 / 已完成与改动文件 / 用户的硬性约束 / 待办与风险）。\n2. 确认完毕后，直接着手执行用户指定的下一步指令：**${nextTask}**。`
      : '1. 先快速消化下方交接包内容，用简洁清晰的结构输出一份 **《接力确认单》**（当前总目标 / 已完成与改动文件 / 用户的硬性约束 / 遗留问题与建议下一步）。\n2. 停下来等用户确认或补充指示后再做下一步改动，不要擅自改动代码。',
    '3. 若交接包中某处细节不足（例如需要核对旧报错栈或历史工具原始输出），再按需用 `read_file` 读取文末附带的无损存档或原会话 `transcript.jsonl` 对应行号，避免一次性读入全部旧日志。',
  ].join('\n');

  const memoSec =
    cfg.includeMemoFile && extracted.memoContent
      ? ['## 旧会话亲手整理的深度备忘录（高优先级）', '', truncateText(extracted.memoContent, 4200).text].join('\n')
      : '';

  const buildUsersSec = (items, perItemMax = 900) => {
    if (!cfg.includeUserMessages || items.length === 0) return '';
    const lines = items.map((m, idx) => {
      const t = truncateText(m.text, perItemMax).text.replace(/\n/g, '\n   ');
      const tagPart = m.tag ? `${m.tag}` : `行 ${m.lineNum}`;
      return `${idx + 1}. [${tagPart}] ${t}`;
    });
    return [
      `## 用户原话全记录（共 ${items.length} 条，已自动解包多代接力）`,
      '',
      ...lines,
    ].join('\n');
  };

  const filesSec =
    cfg.includeModifiedFiles && extracted.modifiedFiles.length > 0
      ? [
          `## 原会话创建 / 修改过的文件（共 ${extracted.modifiedFiles.length} 个）`,
          '',
          ...extracted.modifiedFiles.map(
            (f) => `- \`${f.path}\`（${f.actions}，最后步号 #${f.lastStep}）`,
          ),
        ].join('\n')
      : '';

  const codexSec =
    Array.isArray(extracted.codexSessions) && extracted.codexSessions.length > 0
      ? [
          `## 关联 Codex MCP 会话（共 ${extracted.codexSessions.length} 个，可用 codex_reply 续接）`,
          '',
          ...extracted.codexSessions.map(
            (s) =>
              `- \`${s.id}\`（${s.status}${s.model ? ` · ${s.model}` : ''} · ${s.turns}轮）${s.firstPromptPreview ? `：${s.firstPromptPreview.slice(0, 90)}` : ''}`,
          ),
        ].join('\n')
      : '';

  const buildCmdsSec = (cmds) => {
    if (!cfg.includeCommands || cmds.length === 0) return '';
    const lines = cmds.map((c) => {
      const statusTag =
        c.outcome && c.outcome !== 'ok'
          ? ` [${c.outcome}]`
          : c.outcome === 'ok'
            ? ' [ok]'
            : '';
      return `- [步 #${c.stepIndex}]${statusTag} ${c.summary ? `${c.summary}: ` : ''}\`${c.command}\``;
    });
    const extra =
      extracted.commands.length > cmds.length
        ? `（展示关键 ${cmds.length} 条，共 ${extracted.commands.length} 条）`
        : '';
    return [`## 关键终端命令轨迹${extra}`, '', ...lines].join('\n');
  };

  const buildArtifactsSec = (arts) => {
    if (!cfg.includeArtifacts || arts.length === 0) return '';
    const lines = arts.map(
      (a) => `- \`${a.name}\` → \`${a.path}\`（${Math.max(1, Math.round(a.size / 1024))} KB）`,
    );
    return [`## 原会话产物文件（Artifacts，共 ${arts.length} 个）`, '', ...lines].join('\n');
  };

  const buildRepliesSec = (replies, perReplyMax = cfg.maxReplyChars) => {
    if (replies.length === 0) return '';
    const blocks = replies.map((r) => {
      const cut = truncateText(r.text, perReplyMax);
      return `### 助手回复 #${r.index}（transcript 行 ${r.lineNum}）\n${cut.text}`;
    });
    return [`## 最近 ${replies.length} 轮有效助手回复现场`, '', ...blocks].join('\n');
  };

  const pointerSec = (() => {
    if (!cfg.includeTranscriptPointer) return '';
    const pointerLines = [];
    if (archivePath) {
      pointerLines.push(`- 完整未裁剪交接存档：\`${archivePath}\``);
    }
    if (extracted.transcriptPath) {
      pointerLines.push(`- 原会话精简日志（推荐按行号查）：\`${extracted.transcriptPath}\``);
    }
    if (extracted.fullTranscriptPath) {
      pointerLines.push(`- 原会话完整日志（含未截断长输出）：\`${extracted.fullTranscriptPath}\``);
    }
    if (extracted.brainDir) {
      pointerLines.push(`- 原会话 Artifact 目录：\`${extracted.brainDir}\``);
    }
    if (extracted.stepIndexMap.length > 0) {
      const mapTail = extracted.stepIndexMap.slice(-14);
      pointerLines.push('', '**关键对话行号索引（用于按需 `read_file` 精查）：**');
      for (const row of mapTail) {
        pointerLines.push(`- 行 ${row.lineNum} [${row.kind}] ${row.summary}`);
      }
    }
    return ['## 无损回溯索引（按需深挖）', '', ...pointerLines].join('\n');
  })();

  const joinSections = (list) => list.filter(Boolean).join('\n\n---\n\n');

  const fullMarkdown = joinSections([
    headerSec,
    memoSec,
    buildUsersSec(unwrappedUsers, 900),
    filesSec,
    codexSec,
    buildCmdsSec(selectedCommands),
    buildArtifactsSec(extracted.artifacts),
    buildRepliesSec(selectedReplies, cfg.maxReplyChars),
    pointerSec,
  ]);

  // Priority-preserving inline budget (never slice off the tail pointer/index!).
  let usersSec = buildUsersSec(unwrappedUsers, 900);
  let cmdsSec = buildCmdsSec(selectedCommands);
  let artsSec = buildArtifactsSec(extracted.artifacts);
  let repliesSec = buildRepliesSec(selectedReplies, cfg.maxReplyChars);

  const assemble = () =>
    joinSections([headerSec, memoSec, usersSec, filesSec, codexSec, cmdsSec, artsSec, repliesSec, pointerSec]);

  let inlinePrompt = assemble();
  let inlineTruncated = false;

  if (inlinePrompt.length > cfg.maxInlineChars) {
    inlineTruncated = true;
    // Step 1: Trim artifacts list if large
    if (extracted.artifacts.length > 8) {
      artsSec = buildArtifactsSec(extracted.artifacts.slice(-8)) + `\n（仅列最近 8/${extracted.artifacts.length} 个产物）`;
      inlinePrompt = assemble();
    }
    // Step 2: Keep failed commands + latest 6 commands
    if (inlinePrompt.length > cfg.maxInlineChars && selectedCommands.length > 6) {
      const failed = selectedCommands.filter((c) => c.outcome && c.outcome !== 'ok' && c.outcome !== 'bg');
      const tail = selectedCommands.slice(-6);
      const merged = [...new Map([...failed, ...tail].map((c) => [c.stepIndex, c])).values()].sort(
        (a, b) => a.stepIndex - b.stepIndex,
      );
      cmdsSec = buildCmdsSec(merged);
      inlinePrompt = assemble();
    }
    // Step 3: Shrink older assistant replies while keeping the latest substantive reply intact
    if (inlinePrompt.length > cfg.maxInlineChars && selectedReplies.length > 1) {
      repliesSec = buildRepliesSec(selectedReplies.slice(-1), Math.min(cfg.maxReplyChars, 1800));
      inlinePrompt = assemble();
    }
    if (inlinePrompt.length > cfg.maxInlineChars && selectedReplies.length >= 1) {
      repliesSec = buildRepliesSec(selectedReplies.slice(-1), 900);
      inlinePrompt = assemble();
    }
    // Step 4: Compact middle user messages if history is huge, always keeping #1 & latest 4
    if (inlinePrompt.length > cfg.maxInlineChars && unwrappedUsers.length > 5) {
      const keepUsers = [unwrappedUsers[0], ...unwrappedUsers.slice(-4)];
      usersSec =
        buildUsersSec(keepUsers, 650) +
        `\n\n> （中间省略 ${unwrappedUsers.length - 5} 条历史原话，完整版见文末存档）`;
      inlinePrompt = assemble();
    }
    // Step 5: Final safety guard — preserve header at top AND pointerSec at bottom
    if (inlinePrompt.length > cfg.maxInlineChars) {
      const tailNote = archivePath
        ? `\n\n> ⚠️ 交接包较长（完整 ${fullMarkdown.length} 字），已按优先级裁剪中间细节；完整版见：\`${archivePath}\``
        : `\n\n> ⚠️ 交接包较长（完整 ${fullMarkdown.length} 字），已按优先级裁剪中间细节。`;
      const fixedHead = joinSections([headerSec, memoSec, usersSec, filesSec, codexSec]);
      const fixedTail = pointerSec ? `\n\n---\n\n${pointerSec}${tailNote}` : tailNote;
      const middle = joinSections([cmdsSec, artsSec, repliesSec]);
      const availForHeadAndMid = Math.max(1800, cfg.maxInlineChars - fixedTail.length);
      const combinedHead = joinSections([fixedHead, middle]);
      inlinePrompt =
        combinedHead.length > availForHeadAndMid
          ? combinedHead.slice(0, availForHeadAndMid).trimEnd() + fixedTail
          : combinedHead + fixedTail;
    }
  }

  const estimatedPromptTokens = estimateTokens(inlinePrompt);
  const savedPercent =
    extracted.latestContextTokens > 0
      ? Math.max(
          0,
          Math.min(
            99.9,
            ((extracted.latestContextTokens - estimatedPromptTokens) /
              extracted.latestContextTokens) *
              100,
          ),
        )
      : 0;

  return {
    fullMarkdown,
    inlinePrompt,
    inlineTruncated,
    estimatedPromptTokens,
    savedPercent,
    stats: {
      userMessagesCount: cfg.includeUserMessages ? unwrappedUsers.length : 0,
      userMessagesTotal: unwrappedUsers.length,
      modifiedFilesCount: cfg.includeModifiedFiles ? extracted.modifiedFiles.length : 0,
      modifiedFilesTotal: extracted.modifiedFiles.length,
      commandsCount: selectedCommands.length,
      commandsTotal: extracted.commands.length,
      repliesCount: selectedReplies.length,
      repliesTotal: extracted.assistantReplies.length,
      artifactsCount: cfg.includeArtifacts ? extracted.artifacts.length : 0,
      codexCount: extracted.codexSessions.length,
      memoFound: Boolean(extracted.memoContent),
      memoPath: extracted.memoPath,
      inlineChars: inlinePrompt.length,
      fullChars: fullMarkdown.length,
    },
    sources: {
      transcriptPath: extracted.transcriptPath,
      fullTranscriptPath: extracted.fullTranscriptPath,
      brainDir: extracted.brainDir,
      memoPath: extracted.memoPath,
    },
    extractedPreview: {
      userMessages: unwrappedUsers.map((m, idx) => ({
        index: idx + 1,
        lineNum: m.lineNum,
        preview: m.text.replace(/\s+/g, ' ').slice(0, 120),
      })),
      modifiedFiles: extracted.modifiedFiles,
      commands: selectedCommands,
      artifacts: extracted.artifacts,
      codexSessions: extracted.codexSessions,
    },
  };
}

export function writeHandoffArchive(extracted, fullMarkdown) {
  if (!extracted.brainDir) return null;
  const scratchDir = join(extracted.brainDir, 'scratch');
  if (!existsSync(scratchDir)) {
    mkdirSync(scratchDir, { recursive: true });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filePath = join(scratchDir, `handoff-archive-${stamp}.md`);
  writeFileSync(filePath, fullMarkdown, 'utf-8');
  return filePath;
}

export function launchHandoffConversation({ prompt, model, title, projectId }) {
  const args = ['new-conversation'];
  if (model && String(model).trim()) {
    args.push('--model', String(model).trim());
  }
  if (title && String(title).trim()) {
    args.push('--title', String(title).trim().slice(0, 120));
  }
  args.push(prompt);

  const env = { ...process.env };
  if (projectId && String(projectId).trim()) {
    env.ANTIGRAVITY_PROJECT_ID = String(projectId).trim();
  }

  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  let out;
  if (exe) {
    out = execFileSync(exe, ['agentapi', ...args], {
      encoding: 'utf-8',
      env,
      maxBuffer: 4 * 1024 * 1024,
    });
  } else {
    // Fallback outside Antigravity sidecar runtime
    out = execFileSync('agentapi', args, {
      encoding: 'utf-8',
      env,
      shell: process.platform === 'win32',
      maxBuffer: 4 * 1024 * 1024,
    });
  }

  const parsed = out.trim() ? JSON.parse(out) : {};
  const newConvId =
    parsed?.response?.newConversation?.conversationId ||
    parsed?.response?.new_conversation?.conversation_id ||
    parsed?.conversationId ||
    '';
  return { raw: parsed, conversationId: newConvId };
}
