import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const CODEX_BRIDGE_DIR = join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  'Antigravity',
  'codex-bridge',
);
export const CODEX_BRIDGE_JOBS_DIR = join(CODEX_BRIDGE_DIR, 'jobs');
export const CODEX_BRIDGE_SESSIONS_FILE = join(CODEX_BRIDGE_DIR, 'state', 'sessions.json');
export const CODEX_SESSIONS_DIR = join(homedir(), '.codex', 'sessions');

const CODEX_EXEC_TOOLS = new Set([
  'codex_run',
  'codex_reply',
  'codex_start_async',
  'codex_poll',
  'codex_cancel',
]);

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const JOB_ID_RE = /codex-\d{8}-\d{6}-[0-9a-f]{4,12}/i;

const transcriptCodexCache = new Map(); // path -> { key, data }
const rolloutIndexCache = { scannedAt: 0, map: new Map() };
const rolloutDetailCache = new Map(); // path -> { key, data }

function decodeMaybeJsonString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function parseCodexToolCall(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || '');

  // Lazy MCP tool format: call_mcp_tool(ServerName="codex-bridge", ToolName="codex_run", Arguments={...})
  if (name === 'call_mcp_tool') {
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const serverName = String(decodeMaybeJsonString(args.ServerName) || '').trim();
    if (serverName !== 'codex-bridge') return null;
    const toolName = String(decodeMaybeJsonString(args.ToolName) || '').trim();
    if (!CODEX_EXEC_TOOLS.has(toolName)) return null;
    const rawToolArgs = decodeMaybeJsonString(args.Arguments);
    const toolArgs = rawToolArgs && typeof rawToolArgs === 'object' ? rawToolArgs : {};
    return { toolName, args: toolArgs };
  }

  // Eager MCP tool format fallback: mcp_codex-bridge_codex_run
  if (name.startsWith('mcp_codex-bridge_')) {
    const toolName = name.slice('mcp_codex-bridge_'.length);
    if (!CODEX_EXEC_TOOLS.has(toolName)) return null;
    const rawArgs = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const toolArgs = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      toolArgs[k] = decodeMaybeJsonString(v);
    }
    return { toolName, args: toolArgs };
  }

  return null;
}

function extractJsonFromGenericContent(content) {
  const str = String(content || '');
  if (!str) return null;
  const start = str.indexOf('{');
  if (start < 0) return null;
  const end = str.lastIndexOf('}');
  if (end > start) {
    const slice = str.slice(start, end + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === 'object') return obj;
    } catch {
      // Fall through to regex extraction for truncated outputs
    }
  }
  const jobMatch = /"job_id"\s*:\s*"([^"]+)"/.exec(str);
  const sessMatch = /"session_id"\s*:\s*"([^"]+)"/.exec(str);
  const statusMatch = /"status"\s*:\s*"([^"]+)"/.exec(str);
  const cwdMatch = /"cwd"\s*:\s*"([^"]+)"/.exec(str);
  if (jobMatch || sessMatch) {
    return {
      job_id: jobMatch ? jobMatch[1] : null,
      session_id: sessMatch ? sessMatch[1] : null,
      status: statusMatch ? statusMatch[1] : null,
      cwd: cwdMatch ? cwdMatch[1].replace(/\\\\/g, '\\') : null,
    };
  }
  return null;
}

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function loadBridgeSessionsMap() {
  const data = safeReadJson(CODEX_BRIDGE_SESSIONS_FILE);
  return data && typeof data === 'object' ? data : {};
}

function readThreadIdFromJobEvents(jobId) {
  const evPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.events.jsonl`);
  if (!existsSync(evPath)) return null;
  try {
    const text = readFileSync(evPath, 'utf-8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < Math.min(lines.length, 30); i++) {
      const line = lines[i].trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const obj = JSON.parse(line);
        if (typeof obj.thread_id === 'string' && obj.thread_id) {
          return obj.thread_id;
        }
      } catch {
        // Ignore malformed line
      }
    }
  } catch {
    // Ignore read error
  }
  return null;
}

function readJobMeta(jobId) {
  if (!jobId) return null;
  const metaPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.meta.json`);
  const promptPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.prompt.txt`);
  const eventsPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.events.jsonl`);
  const lastMsgPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.last.txt`);
  const meta = safeReadJson(metaPath);

  let mtimeMs = 0;
  for (const p of [metaPath, eventsPath, lastMsgPath, promptPath]) {
    try {
      if (existsSync(p)) {
        const st = statSync(p);
        if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
      }
    } catch {
      // Ignore stat error
    }
  }

  let prompt = '';
  try {
    if (existsSync(promptPath)) {
      prompt = readFileSync(promptPath, 'utf-8');
    }
  } catch {
    prompt = '';
  }

  const sessionId = meta?.session_id || readThreadIdFromJobEvents(jobId) || null;
  return {
    jobId,
    meta,
    sessionId,
    prompt,
    mtimeMs,
    exists: Boolean(meta || existsSync(eventsPath) || existsSync(promptPath)),
  };
}

function parseJobTimestampMs(jobId) {
  // codex-20261124-160828-d928f5
  const m = /^codex-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(String(jobId || ''));
  if (!m) return NaN;
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  ).getTime();
}

function matchUnreturnedJobByPrompt(promptText, callTimeMs) {
  const needle = String(promptText || '').trim();
  if (!needle || !existsSync(CODEX_BRIDGE_JOBS_DIR)) return null;
  const needleHead = needle.slice(0, 240);
  let files;
  try {
    files = readdirSync(CODEX_BRIDGE_JOBS_DIR).filter((f) => f.endsWith('.prompt.txt'));
  } catch {
    return null;
  }

  let best = null;
  for (const fname of files) {
    const jobId = fname.slice(0, -'.prompt.txt'.length);
    const jobTs = parseJobTimestampMs(jobId);
    if (Number.isFinite(callTimeMs) && Number.isFinite(jobTs)) {
      const diff = Math.abs(jobTs - callTimeMs);
      if (diff > 180000) continue; // within 3 minutes
    }
    try {
      const content = readFileSync(join(CODEX_BRIDGE_JOBS_DIR, fname), 'utf-8').trim();
      if (content === needle || (needleHead.length >= 24 && content.startsWith(needleHead))) {
        const diff =
          Number.isFinite(callTimeMs) && Number.isFinite(jobTs)
            ? Math.abs(jobTs - callTimeMs)
            : 0;
        if (!best || diff < best.diff) {
          best = { jobId, diff };
        }
      }
    } catch {
      // Ignore
    }
  }
  return best ? best.jobId : null;
}

function scanRolloutIndex(force = false) {
  const now = Date.now();
  if (!force && rolloutIndexCache.scannedAt > 0 && now - rolloutIndexCache.scannedAt < 4000) {
    return rolloutIndexCache.map;
  }
  const map = new Map();
  if (!existsSync(CODEX_SESSIONS_DIR)) {
    rolloutIndexCache.scannedAt = now;
    rolloutIndexCache.map = map;
    return map;
  }

  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        const m = UUID_RE.exec(ent.name);
        if (m) {
          const sid = m[0].toLowerCase();
          // Prefer exact suffix match (avoid subagent rollout filenames with two UUIDs)
          const isExactSuffix = ent.name.toLowerCase().endsWith(`-${sid}.jsonl`);
          if (!map.has(sid) || isExactSuffix) {
            map.set(sid, full);
          }
        }
      }
    }
  };

  walk(CODEX_SESSIONS_DIR, 0);
  rolloutIndexCache.scannedAt = now;
  rolloutIndexCache.map = map;
  return map;
}

export function findCodexRolloutPath(sessionId) {
  const key = String(sessionId || '').trim().toLowerCase();
  if (!key) return null;
  let map = scanRolloutIndex(false);
  let hit = map.get(key);
  if (hit && existsSync(hit)) return hit;
  map = scanRolloutIndex(true);
  hit = map.get(key);
  return hit && existsSync(hit) ? hit : null;
}

function readTranscriptLines(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return null;
  }
  const cacheKey = `${st.mtimeMs}:${st.size}`;
  const cached = transcriptCodexCache.get(transcriptPath);
  if (cached && cached.key === cacheKey) {
    return cached.data;
  }

  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  const fullPath = transcriptPath.endsWith('transcript.jsonl')
    ? join(dirname(transcriptPath), 'transcript_full.jsonl')
    : null;
  let fullLinesCache = null;
  const getFullObjAtLine = (lineIdx) => {
    if (!fullPath || !existsSync(fullPath)) return null;
    if (!fullLinesCache) {
      try {
        fullLinesCache = readFileSync(fullPath, 'utf-8').split(/\r?\n/);
      } catch {
        fullLinesCache = [];
      }
    }
    const ln = fullLinesCache[lineIdx];
    if (!ln) return null;
    try {
      return JSON.parse(ln);
    } catch {
      return null;
    }
  };

  const lines = raw.split(/\r?\n/);
  const parsedSteps = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      parsedSteps.push({ lineIdx: i, obj: JSON.parse(line) });
    } catch {
      // Skip malformed line
    }
  }

  const events = [];
  for (let idx = 0; idx < parsedSteps.length; idx++) {
    const { lineIdx, obj } = parsedSteps[idx];
    if (obj.type !== 'PLANNER_RESPONSE' || !Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0) {
      continue;
    }

    let toolCalls = obj.tool_calls;
    if (
      Array.isArray(obj.truncated_fields) &&
      obj.truncated_fields.includes('tool_calls') &&
      JSON.stringify(toolCalls).includes('codex')
    ) {
      const fullObj = getFullObjAtLine(lineIdx);
      if (fullObj && Array.isArray(fullObj.tool_calls)) {
        toolCalls = fullObj.tool_calls;
      }
    }

    const matchedCalls = [];
    for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
      const parsedTc = parseCodexToolCall(toolCalls[tcIdx]);
      if (parsedTc) {
        matchedCalls.push({ tcIdx, ...parsedTc });
      }
    }
    if (matchedCalls.length === 0) continue;

    // Collect immediate following GENERIC tool result steps corresponding to this PLANNER_RESPONSE
    const followingGenerics = [];
    for (let k = idx + 1; k < parsedSteps.length; k++) {
      const nextStep = parsedSteps[k].obj;
      if (nextStep.type === 'PLANNER_RESPONSE' || nextStep.type === 'USER_INPUT') break;
      if (nextStep.type === 'GENERIC') {
        followingGenerics.push(parsedSteps[k]);
      }
    }

    // Match each codex tool call with its corresponding GENERIC output
    for (const mc of matchedCalls) {
      let resultObj = null;
      let resultTimestamp = null;

      // Primary: positional match if counts align; fallback: scan followingGenerics for JSON with job_id/session_id
      const candidateSteps = [];
      if (mc.tcIdx < followingGenerics.length) {
        candidateSteps.push(followingGenerics[mc.tcIdx]);
      }
      for (const fg of followingGenerics) {
        if (!candidateSteps.includes(fg)) candidateSteps.push(fg);
      }

      for (const cand of candidateSteps) {
        let content = cand.obj.content;
        if (
          Array.isArray(cand.obj.truncated_fields) &&
          cand.obj.truncated_fields.includes('content')
        ) {
          const fullCand = getFullObjAtLine(cand.lineIdx);
          if (fullCand && typeof fullCand.content === 'string') {
            content = fullCand.content;
          }
        }
        const extracted = extractJsonFromGenericContent(content);
        if (extracted && (extracted.job_id || extracted.session_id || extracted.status || extracted.error)) {
          // If the tool call already specified a job_id, make sure it matches when multiple codex calls exist
          if (
            mc.args.job_id &&
            extracted.job_id &&
            String(mc.args.job_id) !== String(extracted.job_id) &&
            matchedCalls.length > 1
          ) {
            continue;
          }
          resultObj = extracted;
          resultTimestamp = cand.obj.created_at || null;
          break;
        }
      }

      events.push({
        stepIndex: typeof obj.step_index === 'number' ? obj.step_index : lineIdx,
        createdAt: obj.created_at || null,
        resultAt: resultTimestamp,
        toolName: mc.toolName,
        args: mc.args,
        result: resultObj,
      });
    }
  }

  const data = {
    etag: cacheKey,
    mtimeMs: st.mtimeMs,
    events,
  };
  transcriptCodexCache.set(transcriptPath, { key: cacheKey, data });
  return data;
}

function stripBridgeCallerHeader(text) {
  const s = String(text || '').trimStart();
  if (!s.startsWith('[Antigravity Bridge | Caller:')) return String(text || '');
  const splitIdx = s.indexOf('\n\n');
  if (splitIdx >= 0 && s.slice(splitIdx + 2).trim()) {
    return s.slice(splitIdx + 2).trimStart();
  }
  const lines = s.split(/\r?\n/);
  if (lines.length > 2) {
    return lines.slice(2).join('\n').trimStart();
  }
  return String(text || '');
}

function summarizeText(text, maxLen = 140) {
  const cleaned = stripBridgeCallerHeader(text);
  const s = String(cleaned || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function extractUserMessageContent(item) {
  const parts = Array.isArray(item?.content) ? item.content : [];
  const texts = [];
  const images = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string' && p.text.trim()) {
      texts.push(p.text);
    } else if (p.type === 'local_image' || p.type === 'image' || p.path || p.image_url) {
      images.push(p.path || p.image_url || '[image]');
    }
  }
  return { text: texts.join('\n').trim(), images };
}

function extractAgentMessageContent(item) {
  const parts = Array.isArray(item?.content) ? item.content : [];
  const texts = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string' && p.text.trim()) {
      texts.push(p.text);
    }
  }
  return texts.join('\n').trim();
}

function formatCommandFromRollout(item) {
  if (Array.isArray(item?.parsed_cmd) && item.parsed_cmd.length > 0) {
    const first = item.parsed_cmd[0];
    if (first?.cmd) return String(first.cmd);
  }
  if (Array.isArray(item?.command)) {
    const cmd = item.command;
    if (cmd.length >= 3 && /pwsh|powershell/i.test(String(cmd[0])) && cmd[1] === '-Command') {
      return String(cmd[2]);
    }
    return cmd.join(' ');
  }
  return String(item?.command || '');
}

export function parseCodexRolloutFile(rolloutPath) {
  if (!rolloutPath || !existsSync(rolloutPath)) return null;
  let st;
  try {
    st = statSync(rolloutPath);
  } catch {
    return null;
  }
  const cacheKey = `${st.mtimeMs}:${st.size}`;
  const cached = rolloutDetailCache.get(rolloutPath);
  if (cached && cached.key === cacheKey) {
    return cached.data;
  }

  let raw;
  try {
    raw = readFileSync(rolloutPath, 'utf-8');
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  let sessionId = null;
  let cwd = '';
  let model = '';
  let createdAt = null;
  let updatedAt = null;
  let tokenUsage = null;
  let contextWindow = null;

  const timeline = [];
  const seenAgentIds = new Set();
  const seenUserIds = new Set();
  let userCount = 0;
  let assistantCount = 0;
  let finalAnswerCount = 0;
  let commandCount = 0;
  let fileChangeCount = 0;
  let mcpCallCount = 0;
  let imageViewCount = 0;
  let taskStartedCount = 0;
  let taskCompleteCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = obj.timestamp || null;
    if (ts) {
      if (!createdAt) createdAt = ts;
      updatedAt = ts;
    }

    if (obj.type === 'session_meta' && obj.payload) {
      sessionId = obj.payload.session_id || obj.payload.id || sessionId;
      if (obj.payload.cwd) cwd = String(obj.payload.cwd);
      continue;
    }

    if (obj.type === 'turn_context' && obj.payload) {
      if (obj.payload.cwd && !cwd) cwd = String(obj.payload.cwd);
      continue;
    }

    if (obj.type === 'event_msg' && obj.payload) {
      const p = obj.payload;
      if (p.type === 'thread_settings_applied' && p.thread_settings?.model) {
        model = String(p.thread_settings.model);
      } else if (p.type === 'task_started') {
        taskStartedCount += 1;
      } else if (p.type === 'task_complete') {
        taskCompleteCount += 1;
      } else if (p.type === 'token_count' && p.info) {
        const tot = p.info.total_token_usage || null;
        const last = p.info.last_token_usage || null;
        if (typeof p.info.model_context_window === 'number') {
          contextWindow = p.info.model_context_window;
        }
        if (tot) {
          tokenUsage = {
            inputTokens: Number(tot.input_tokens) || 0,
            cachedInputTokens: Number(tot.cached_input_tokens) || 0,
            outputTokens: Number(tot.output_tokens) || 0,
            reasoningTokens: Number(tot.reasoning_output_tokens) || 0,
            totalTokens: Number(tot.total_tokens) || 0,
            lastContextTokens: last ? Number(last.input_tokens) || 0 : 0,
            contextWindow,
          };
        }
      } else if (p.type === 'item_completed' && p.item && typeof p.item === 'object') {
        const item = p.item;
        const itType = item.type;

        if (itType === 'UserMessage') {
          const id = String(item.id || `user_${userCount + 1}`);
          if (seenUserIds.has(id)) continue;
          seenUserIds.add(id);
          const { text, images } = extractUserMessageContent(item);
          if (!text && images.length === 0) continue;
          userCount += 1;
          timeline.push({
            id,
            kind: 'message',
            role: 'user',
            turn: userCount,
            timestamp: ts,
            text,
            images,
          });
        } else if (itType === 'AgentMessage') {
          const id = String(item.id || `agent_${assistantCount + 1}`);
          if (seenAgentIds.has(id)) continue;
          seenAgentIds.add(id);
          const text = extractAgentMessageContent(item);
          if (!text) continue;
          const phase = item.phase === 'final_answer' ? 'final_answer' : 'commentary';
          assistantCount += 1;
          if (phase === 'final_answer') finalAnswerCount += 1;
          timeline.push({
            id,
            kind: 'message',
            role: 'assistant',
            phase,
            timestamp: ts,
            text,
          });
        } else if (itType === 'CommandExecution') {
          commandCount += 1;
          const cmd = formatCommandFromRollout(item);
          const out = String(item.aggregated_output || '').trim();
          timeline.push({
            id: String(item.id || `cmd_${commandCount}`),
            kind: 'tool',
            toolType: 'command',
            timestamp: ts,
            command: cmd.slice(0, 600),
            status: String(item.status || 'completed'),
            exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
            outputPreview: out.length > 600 ? `${out.slice(0, 600)}…` : out,
          });
        } else if (itType === 'FileChange') {
          fileChangeCount += 1;
          const changesObj = item.changes && typeof item.changes === 'object' ? item.changes : {};
          const files = Object.entries(changesObj).map(([filePath, detail]) => ({
            path: filePath,
            action: String(detail?.type || 'edit'),
          }));
          timeline.push({
            id: String(item.id || `fc_${fileChangeCount}`),
            kind: 'tool',
            toolType: 'file_change',
            timestamp: ts,
            files,
            status: String(item.status || 'completed'),
          });
        } else if (itType === 'McpToolCall') {
          mcpCallCount += 1;
          timeline.push({
            id: String(item.id || `mcp_${mcpCallCount}`),
            kind: 'tool',
            toolType: 'mcp',
            timestamp: ts,
            server: String(item.server || ''),
            tool: String(item.tool || ''),
            status: String(item.status || 'completed'),
          });
        } else if (itType === 'ImageView') {
          imageViewCount += 1;
          timeline.push({
            id: String(item.id || `img_${imageViewCount}`),
            kind: 'tool',
            toolType: 'image_view',
            timestamp: ts,
            path: String(item.path || ''),
          });
        }
      }
      continue;
    }

    // Fallback for older rollouts that may only record response_item assistant messages
    if (
      obj.type === 'response_item' &&
      obj.payload?.type === 'message' &&
      obj.payload?.role === 'assistant'
    ) {
      const id = String(obj.payload.id || '');
      if (id && seenAgentIds.has(id)) continue;
      const parts = Array.isArray(obj.payload.content) ? obj.payload.content : [];
      const text = parts
        .filter((p) => p && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (!text) continue;
      const finalId = id || `resp_agent_${assistantCount + 1}`;
      seenAgentIds.add(finalId);
      const phase = obj.payload.phase === 'final_answer' ? 'final_answer' : 'commentary';
      assistantCount += 1;
      if (phase === 'final_answer') finalAnswerCount += 1;
      timeline.push({
        id: finalId,
        kind: 'message',
        role: 'assistant',
        phase,
        timestamp: ts,
        text,
      });
    }
  }

  const firstUser = timeline.find((e) => e.kind === 'message' && e.role === 'user');
  const lastAssistant = [...timeline].reverse().find((e) => e.kind === 'message' && e.role === 'assistant');

  const data = {
    etag: cacheKey,
    mtimeMs: st.mtimeMs,
    source: 'rollout',
    rolloutPath,
    sessionId,
    cwd,
    model,
    createdAt,
    updatedAt,
    tokenUsage,
    firstPromptPreview: summarizeText(firstUser?.text || '', 160),
    lastReplyPreview: summarizeText(lastAssistant?.text || '', 180),
    stats: {
      turns: userCount,
      assistantMessages: assistantCount,
      finalAnswers: finalAnswerCount,
      commands: commandCount,
      fileChanges: fileChangeCount,
      mcpCalls: mcpCallCount,
      imageViews: imageViewCount,
      taskStartedCount,
      taskCompleteCount,
    },
    timeline,
  };

  rolloutDetailCache.set(rolloutPath, { key: cacheKey, data });
  return data;
}

function buildFallbackTimelineFromJobs(jobIds, transcriptEvents) {
  const timeline = [];
  let userCount = 0;
  let assistantCount = 0;
  let commandCount = 0;
  let tokenUsage = null;
  let cwd = '';
  let model = '';
  let createdAt = null;
  let updatedAt = null;
  let maxMtime = 0;

  const sortedJobs = [...new Set(jobIds)].sort();
  for (const jobId of sortedJobs) {
    const info = readJobMeta(jobId);
    if (!info || !info.exists) continue;
    if (info.mtimeMs > maxMtime) maxMtime = info.mtimeMs;
    const meta = info.meta || {};
    if (meta.cwd && !cwd) cwd = String(meta.cwd);
    if (meta.model && !model) model = String(meta.model);

    const jobTsMs = parseJobTimestampMs(jobId);
    const jobTs = Number.isFinite(jobTsMs) ? new Date(jobTsMs).toISOString() : null;
    if (jobTs && !createdAt) createdAt = jobTs;
    if (jobTs) updatedAt = jobTs;

    if (info.prompt && info.prompt.trim()) {
      userCount += 1;
      timeline.push({
        id: `${jobId}_prompt`,
        kind: 'message',
        role: 'user',
        turn: userCount,
        timestamp: jobTs,
        text: info.prompt.trim(),
        images: [],
      });
    }

    const evPath = join(CODEX_BRIDGE_JOBS_DIR, `${jobId}.events.jsonl`);
    let foundAgentMsg = false;
    if (existsSync(evPath)) {
      try {
        const lines = readFileSync(evPath, 'utf-8').split(/\r?\n/);
        const agentMsgs = [];
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('{')) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.type === 'item.completed' && ev.item) {
            if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text.trim()) {
              agentMsgs.push({ id: `${jobId}_${ev.item.id || agentMsgs.length}`, text: ev.item.text.trim() });
            } else if (ev.item.type === 'command_execution') {
              commandCount += 1;
              const out = String(ev.item.aggregated_output || '').trim();
              timeline.push({
                id: `${jobId}_${ev.item.id || commandCount}`,
                kind: 'tool',
                toolType: 'command',
                timestamp: jobTs,
                command: String(ev.item.command || '').slice(0, 600),
                status: String(ev.item.status || 'completed'),
                exitCode: typeof ev.item.exit_code === 'number' ? ev.item.exit_code : null,
                outputPreview: out.length > 600 ? `${out.slice(0, 600)}…` : out,
              });
            }
          } else if (ev.type === 'turn.completed' && ev.usage) {
            const u = ev.usage;
            tokenUsage = {
              inputTokens: (tokenUsage?.inputTokens || 0) + (Number(u.input_tokens) || 0),
              cachedInputTokens: (tokenUsage?.cachedInputTokens || 0) + (Number(u.cached_input_tokens) || 0),
              outputTokens: (tokenUsage?.outputTokens || 0) + (Number(u.output_tokens) || 0),
              reasoningTokens: (tokenUsage?.reasoningTokens || 0) + (Number(u.reasoning_output_tokens) || 0),
              totalTokens:
                (tokenUsage?.totalTokens || 0) +
                (Number(u.input_tokens) || 0) +
                (Number(u.output_tokens) || 0),
              lastContextTokens: 0,
              contextWindow: null,
            };
          }
        }
        agentMsgs.forEach((am, idx) => {
          foundAgentMsg = true;
          assistantCount += 1;
          timeline.push({
            id: am.id,
            kind: 'message',
            role: 'assistant',
            phase: idx === agentMsgs.length - 1 ? 'final_answer' : 'commentary',
            timestamp: jobTs,
            text: am.text,
          });
        });
      } catch {
        // Ignore
      }
    }

    if (!foundAgentMsg && typeof meta.reply === 'string' && meta.reply.trim()) {
      assistantCount += 1;
      timeline.push({
        id: `${jobId}_reply`,
        kind: 'message',
        role: 'assistant',
        phase: 'final_answer',
        timestamp: jobTs,
        text: meta.reply.trim(),
      });
    }
  }

  // Last-resort fallback from transcript call args/results if jobs files were cleaned up
  if (timeline.length === 0 && Array.isArray(transcriptEvents)) {
    for (const ev of transcriptEvents) {
      if (ev.args?.prompt) {
        userCount += 1;
        timeline.push({
          id: `tr_u_${ev.stepIndex}`,
          kind: 'message',
          role: 'user',
          turn: userCount,
          timestamp: ev.createdAt,
          text: String(ev.args.prompt),
          images: Array.isArray(ev.args.images) ? ev.args.images : [],
        });
      }
      if (ev.result?.reply) {
        assistantCount += 1;
        timeline.push({
          id: `tr_a_${ev.stepIndex}`,
          kind: 'message',
          role: 'assistant',
          phase: 'final_answer',
          timestamp: ev.resultAt || ev.createdAt,
          text: String(ev.result.reply),
        });
      }
    }
  }

  const firstUser = timeline.find((e) => e.kind === 'message' && e.role === 'user');
  const lastAssistant = [...timeline].reverse().find((e) => e.kind === 'message' && e.role === 'assistant');

  return {
    etag: `jobs:${sortedJobs.join(',')}:${maxMtime}`,
    mtimeMs: maxMtime,
    source: 'bridge-jobs',
    rolloutPath: null,
    cwd,
    model,
    createdAt,
    updatedAt,
    tokenUsage,
    firstPromptPreview: summarizeText(firstUser?.text || '', 160),
    lastReplyPreview: summarizeText(lastAssistant?.text || '', 180),
    stats: {
      turns: userCount,
      assistantMessages: assistantCount,
      finalAnswers: assistantCount,
      commands: commandCount,
      fileChanges: 0,
      mcpCalls: 0,
      imageViews: 0,
      taskStartedCount: sortedJobs.length,
      taskCompleteCount: sortedJobs.length,
    },
    timeline,
  };
}

export function extractConversationCodexSessions(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return {
      hasCodex: false,
      etag: 'no-transcript',
      sessions: [],
      totals: {
        sessionCount: 0,
        runningCount: 0,
        totalTurns: 0,
        totalMcpCalls: 0,
      },
    };
  }

  const parsed = readTranscriptLines(transcriptPath);
  if (!parsed || parsed.events.length === 0) {
    return {
      hasCodex: false,
      etag: `empty:${parsed?.etag || '0'}`,
      sessions: [],
      totals: {
        sessionCount: 0,
        runningCount: 0,
        totalTurns: 0,
        totalMcpCalls: 0,
      },
    };
  }

  const bridgeSessions = loadBridgeSessionsMap();
  const jobInfoMap = new Map();
  const getJobInfo = (jobId) => {
    if (!jobId) return null;
    if (!jobInfoMap.has(jobId)) {
      jobInfoMap.set(jobId, readJobMeta(jobId));
    }
    return jobInfoMap.get(jobId);
  };

  // Group all transcript codex events into sessions
  const groups = new Map(); // groupKey -> group accumulator
  const jobToGroupKey = new Map();

  const ensureGroup = (groupKey, sessionId = null) => {
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        groupKey,
        sessionId: sessionId || null,
        jobIds: new Set(),
        events: [],
        firstStep: Infinity,
        lastStep: -1,
        firstSeenAt: null,
        lastSeenAt: null,
        cwd: '',
        model: '',
        sandbox: '',
        lastStatus: '',
        lastPromptPreview: '',
        lastReplyPreview: '',
      });
    }
    const g = groups.get(groupKey);
    if (sessionId && !g.sessionId) g.sessionId = sessionId;
    return g;
  };

  for (const ev of parsed.events) {
    let jobId =
      (typeof ev.result?.job_id === 'string' && ev.result.job_id) ||
      (typeof ev.args?.job_id === 'string' && ev.args.job_id) ||
      null;

    // If codex_run / codex_reply / codex_start_async is still in-flight without a tool result yet,
    // match its prompt file in codex-bridge/jobs
    if (!jobId && ev.args?.prompt && ['codex_run', 'codex_reply', 'codex_start_async'].includes(ev.toolName)) {
      const callTsMs = ev.createdAt ? Date.parse(ev.createdAt) : NaN;
      jobId = matchUnreturnedJobByPrompt(ev.args.prompt, callTsMs);
    }

    let sessionId =
      (typeof ev.result?.session_id === 'string' && ev.result.session_id) ||
      (typeof ev.args?.session_id === 'string' && ev.args.session_id) ||
      null;

    const jobInfo = jobId ? getJobInfo(jobId) : null;
    if (!sessionId && jobInfo?.sessionId) {
      sessionId = jobInfo.sessionId;
    }

    // Determine group key: prefer session_id, else existing job mapping, else job:<jobId>, else step:<stepIndex>
    let groupKey = sessionId
      ? sessionId
      : jobId && jobToGroupKey.has(jobId)
        ? jobToGroupKey.get(jobId)
        : jobId
          ? `job:${jobId}`
          : `step:${ev.stepIndex}`;

    // If we previously grouped a job under `job:<jobId>` and now discovered its `sessionId`, merge it
    if (sessionId && jobId && jobToGroupKey.has(jobId)) {
      const prevKey = jobToGroupKey.get(jobId);
      if (prevKey !== sessionId && groups.has(prevKey)) {
        const oldG = groups.get(prevKey);
        const newG = ensureGroup(sessionId, sessionId);
        for (const jid of oldG.jobIds) {
          newG.jobIds.add(jid);
          jobToGroupKey.set(jid, sessionId);
        }
        newG.events.push(...oldG.events);
        newG.firstStep = Math.min(newG.firstStep, oldG.firstStep);
        newG.lastStep = Math.max(newG.lastStep, oldG.lastStep);
        if (oldG.firstSeenAt && (!newG.firstSeenAt || oldG.firstSeenAt < newG.firstSeenAt)) {
          newG.firstSeenAt = oldG.firstSeenAt;
        }
        if (oldG.lastSeenAt && (!newG.lastSeenAt || oldG.lastSeenAt > newG.lastSeenAt)) {
          newG.lastSeenAt = oldG.lastSeenAt;
        }
        if (!newG.cwd && oldG.cwd) newG.cwd = oldG.cwd;
        if (!newG.model && oldG.model) newG.model = oldG.model;
        if (!newG.sandbox && oldG.sandbox) newG.sandbox = oldG.sandbox;
        groups.delete(prevKey);
      }
    }

    const g = ensureGroup(groupKey, sessionId);
    if (jobId) {
      g.jobIds.add(jobId);
      jobToGroupKey.set(jobId, groupKey);
    }
    g.events.push(ev);
    g.firstStep = Math.min(g.firstStep, ev.stepIndex);
    g.lastStep = Math.max(g.lastStep, ev.stepIndex);
    if (ev.createdAt && (!g.firstSeenAt || ev.createdAt < g.firstSeenAt)) {
      g.firstSeenAt = ev.createdAt;
    }
    const latestTs = ev.resultAt || ev.createdAt;
    if (latestTs && (!g.lastSeenAt || latestTs > g.lastSeenAt)) {
      g.lastSeenAt = latestTs;
    }
    if (ev.args?.cwd) g.cwd = String(ev.args.cwd);
    if (ev.result?.cwd) g.cwd = String(ev.result.cwd);
    if (ev.args?.model) g.model = String(ev.args.model);
    if (ev.args?.sandbox) g.sandbox = String(ev.args.sandbox);
    if (ev.result?.status) g.lastStatus = String(ev.result.status);
    if (ev.args?.prompt) g.lastPromptPreview = summarizeText(ev.args.prompt, 160);
    if (ev.result?.reply) g.lastReplyPreview = summarizeText(ev.result.reply, 180);
  }

  // Enrich each session from bridge sessions.json, job metas, and native Codex rollout JSONL
  const sessions = [];
  const etagParts = [parsed.etag];

  for (const g of groups.values()) {
    const bridgeRec = g.sessionId ? bridgeSessions[g.sessionId] || null : null;
    const jobIds = [...g.jobIds].sort();
    let latestJobMeta = null;
    let latestJobMtime = 0;

    for (const jid of jobIds) {
      const ji = getJobInfo(jid);
      if (ji?.mtimeMs && ji.mtimeMs >= latestJobMtime) {
        latestJobMtime = ji.mtimeMs;
        latestJobMeta = ji.meta;
      }
    }

    const rolloutPath = g.sessionId ? findCodexRolloutPath(g.sessionId) : null;
    const detail = rolloutPath
      ? parseCodexRolloutFile(rolloutPath)
      : buildFallbackTimelineFromJobs(jobIds, g.events);

    if (detail?.etag) {
      etagParts.push(detail.etag);
    }
    if (latestJobMtime) {
      etagParts.push(String(latestJobMtime));
    }

    // Determine real-time status accurately
    let status = latestJobMeta?.status || bridgeRec?.last_status || g.lastStatus || 'unknown';
    // Check if any run/reply call has no result yet and no meta finished status -> likely running
    const lastEv = g.events[g.events.length - 1];
    if (
      lastEv &&
      !lastEv.result &&
      ['codex_run', 'codex_reply', 'codex_start_async'].includes(lastEv.toolName) &&
      (!latestJobMeta || latestJobMeta.status === 'running')
    ) {
      status = 'running';
    }
    // If rollout shows task_complete >= task_started and job meta says running (e.g. stale after crash), reflect completed if rollout is newer
    if (
      status === 'running' &&
      detail?.source === 'rollout' &&
      detail.stats.taskStartedCount > 0 &&
      detail.stats.taskCompleteCount >= detail.stats.taskStartedCount &&
      Date.now() - detail.mtimeMs > 15000
    ) {
      status = 'completed';
    }

    const cwd = detail?.cwd || latestJobMeta?.cwd || bridgeRec?.cwd || g.cwd || '';
    const model = detail?.model || bridgeRec?.model || g.model || '';
    const sandbox = bridgeRec?.sandbox || g.sandbox || '';
    const createdAt = detail?.createdAt || bridgeRec?.created_at || g.firstSeenAt || null;
    const updatedAt = detail?.updatedAt || bridgeRec?.updated_at || g.lastSeenAt || null;
    const firstPromptPreview =
      detail?.firstPromptPreview || bridgeRec?.last_prompt_preview || g.lastPromptPreview || '（无指令预览）';
    const lastReplyPreview = detail?.lastReplyPreview || g.lastReplyPreview || '';
    const turns =
      detail?.stats?.turns ||
      bridgeRec?.turns ||
      g.events.filter((e) => ['codex_run', 'codex_reply', 'codex_start_async'].includes(e.toolName)).length ||
      1;

    sessions.push({
      id: g.sessionId || g.groupKey,
      sessionId: g.sessionId,
      groupKey: g.groupKey,
      shortId: g.sessionId ? g.sessionId.slice(0, 8) : g.groupKey.slice(0, 14),
      status,
      model,
      cwd,
      cwdName: cwd ? basename(cwd) : '',
      sandbox,
      createdAt,
      updatedAt,
      firstStep: Number.isFinite(g.firstStep) ? g.firstStep : 0,
      lastStep: g.lastStep >= 0 ? g.lastStep : 0,
      jobIds,
      mcpCallCount: g.events.length,
      turns,
      firstPromptPreview,
      lastReplyPreview,
      hasRollout: Boolean(rolloutPath),
      source: detail?.source || 'bridge-jobs',
      tokenUsage: detail?.tokenUsage || null,
      stats: detail?.stats || {
        turns,
        assistantMessages: 0,
        finalAnswers: 0,
        commands: 0,
        fileChanges: 0,
        mcpCalls: 0,
        imageViews: 0,
      },
      _detail: detail,
    });
  }

  // Sort most recently updated / active first (running sessions float to top)
  sessions.sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (b.status === 'running' && a.status !== 'running') return 1;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    if (tb !== ta) return tb - ta;
    return b.lastStep - a.lastStep;
  });

  const runningCount = sessions.filter((s) => s.status === 'running').length;
  const totalTurns = sessions.reduce((acc, s) => acc + (s.turns || 0), 0);
  const totalMcpCalls = sessions.reduce((acc, s) => acc + (s.mcpCallCount || 0), 0);

  return {
    hasCodex: sessions.length > 0,
    etag: etagParts.join('|'),
    sessions: sessions.map(({ _detail, ...summary }) => summary),
    _sessionsWithDetail: sessions,
    totals: {
      sessionCount: sessions.length,
      runningCount,
      totalTurns,
      totalMcpCalls,
    },
  };
}

export function getCodexSessionDetailForConversation(transcriptPath, targetId) {
  const result = extractConversationCodexSessions(transcriptPath);
  if (!result.hasCodex) {
    return { found: false, reason: '当前会话未调用过 Codex MCP' };
  }

  const all = result._sessionsWithDetail || [];
  const target = String(targetId || '').trim();
  const matched = target
    ? all.find(
        (s) =>
          s.id === target ||
          s.sessionId === target ||
          s.groupKey === target ||
          s.jobIds.includes(target),
      )
    : all[0];

  if (!matched) {
    return { found: false, reason: `未在当前会话中找到 Codex 会话：${target}` };
  }

  const { _detail, ...summary } = matched;
  return {
    found: true,
    etag: `${summary.id}:${_detail?.etag || result.etag}:${summary.status}`,
    session: summary,
    source: _detail?.source || summary.source,
    rolloutPath: _detail?.rolloutPath || null,
    timeline: _detail?.timeline || [],
  };
}
