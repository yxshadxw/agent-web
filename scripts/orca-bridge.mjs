/**
 * Local-only bridge between the web desk and the Orca runtime.
 *
 * Orca owns worktrees, agent terminals and project registration. This process
 * never exposes Orca credentials; it only shells out to the local `orca` CLI
 * and returns the normalized fields the desk needs.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import {
  cpus as osCpus,
  freemem as osFreemem,
  homedir,
  hostname,
  loadavg as osLoadavg,
  networkInterfaces as osNetworkInterfaces,
  tmpdir,
  totalmem as osTotalmem,
  uptime as osUptime,
} from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { diffLines } from 'diff';

const execFileAsync = promisify(execFile);
const extraPathDirs = [
  join(homedir(), '.config', 'orca', 'cli', 'bin'),
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.npm-global', 'bin'),
].filter((dir) => existsSync(dir));
if (extraPathDirs.length) {
  process.env.PATH = [...extraPathDirs, process.env.PATH || ''].filter(Boolean).join(':');
}
const PORT = Number(process.env.ORCA_BRIDGE_PORT || 4099);
const ORCA_BIN =
  process.env.ORCA_BIN ||
  [
    join(homedir(), '.config', 'orca', 'cli', 'bin', 'orca'),
    join(homedir(), '.local', 'bin', 'orca'),
  ].find((candidate) => existsSync(candidate)) ||
  'orca';
const CREDENTIALS_PATH =
  process.env.FREEBUFF_CREDENTIALS ||
  join(homedir(), '.config', 'manicode', 'credentials.json');
const FREEBUFF_PROJECTS_DIR = join(homedir(), '.config', 'manicode', 'projects');
const FREEBUFF_BASE = 'https://www.codebuff.com';
const ORCA_TIMEOUT = 30_000;
const MAX_BODY = 1_000_000;
const MAX_ATTACHMENT_BODY = 30 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_DIR = join(homedir(), '.orca', 'agent-web-attachments');
const CACHE_MS = 1_200;
const FREEBUFF_SESSION_MESSAGE_LIMIT = 80;
const FREEBUFF_SESSION_ENTRY_LIMIT = 1_000;
const FREEBUFF_SESSION_TEXT_MAX = 120_000;
const FREEBUFF_SESSION_OUTPUT_MAX = 60_000;
const freebuffSessionCache = new Map();
const freebuffActivityCache = new Map();
const terminalHandleChat = new Map();
const terminalLaunchAt = new Map();
const terminalSentPrompt = new Map();
const terminalRuleSent = new Set();
const TERMINAL_INLINE_RULE =
  '[Agent Desk 지시: ask_user 등 선택지·확인·질문 팝업 도구는 절대 호출하지 말고(필요 시 일반 채팅 텍스트로만 질문), 작업 전 짧은 한국어 Todo(- [ ] / - [/] / - [x])를 먼저 작성한 뒤 진행하세요.]';

function normalizeSnippet(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isChatBoundElsewhere(chatId, handle) {
  if (!chatId) return false;
  for (const [otherHandle, boundId] of terminalHandleChat.entries()) {
    if (boundId === chatId && otherHandle !== handle) return true;
  }
  return false;
}

async function isChatBoundToLiveElsewhere(chatId, handle) {
  if (!chatId || !handle) return false;
  for (const [otherHandle, boundId] of [...terminalHandleChat.entries()]) {
    if (otherHandle === handle || boundId !== chatId) continue;
    try {
      const snap = await readTerminal(otherHandle, { screen: true, limit: 40 });
      const status = String(snap?.status || '').toLowerCase();
      if (!/dead|closed|exited|stopped|offline|disconnect|lost|error/.test(status)) {
        return true;
      }
    } catch {
      // The old terminal is gone; a reopened Freebuff terminal may reuse the
      // same chat and must be allowed to bind it.
    }
    terminalHandleChat.delete(otherHandle);
  }
  return false;
}

async function readTerminalNorm(handle) {
  if (!handle) return '';
  try {
    const snap = await readTerminal(handle, { screen: true, limit: 400 });
    return normalizeSnippet((snap?.tail || []).join(' '));
  } catch {
    return '';
  }
}

function entriesMatchTerminal(entries, screenNorm, sentPrompt) {
  const userMsgs = entries.filter((e) => e.kind === 'message' && e.role === 'user' && typeof e.text === 'string' && e.text.trim());
  if (!userMsgs.length) return false;
  if (sentPrompt) {
    const needle = normalizeSnippet(sentPrompt).slice(0, 48);
    if (needle.length >= 4 && userMsgs.some((m) => normalizeSnippet(m.text).includes(needle))) {
      return true;
    }
  }
  if (!screenNorm) return false;
  if (screenNorm.includes('enter a coding task') && !sentPrompt) return false;
  for (const m of userMsgs.slice(-5)) {
    const lines = String(m.text || '')
      .split(/\r?\n/)
      .map((l) => normalizeSnippet(l))
      .filter((l) => l.length >= 16);
    for (const line of lines.slice(0, 3)) {
      if (screenNorm.includes(line.slice(0, 48))) return true;
    }
  }
  return false;
}

let overviewCache = null;
let overviewCacheAt = 0;
let overviewInflight = null;

let usageCache = null;
let usageCacheAt = 0;
let usageInflight = null;

// Small, local-only delivery ledger. The authoritative mailbox is Orca's
// orchestration layer; this list lets the desk show who messaged whom.
const MESSAGE_DIR = join(process.cwd(), '.agent-desk');
const MESSAGE_FILE = join(MESSAGE_DIR, 'messages.json');

function loadMessageLog() {
  try {
    const parsed = JSON.parse(readFileSync(MESSAGE_FILE, 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.text === 'string').slice(-200)
      : [];
  } catch {
    return [];
  }
}

function saveMessageLog() {
  try {
    mkdirSync(MESSAGE_DIR, { recursive: true });
    writeFileSync(MESSAGE_FILE, `${JSON.stringify(messageLog.slice(-200), null, 2)}\n`, {
      mode: 0o600,
    });
  } catch {
    // The message already reached Orca; a local history write failure is non-fatal.
  }
}

const messageLog = loadMessageLog();

const COMMON_RULES = `[Agent Desk 공통 지시 — 반드시 준수]
- 사용자에게 선택지, 확인, 모델 선택, 승인 팝업을 띄우지 마세요. 특히 ask_user 같은 대화형 질문/선택지 폼 도구(Some questions for you 등)는 절대 호출하지 말고, 확인이 꼭 필요할 때도 팝업 도구 대신 일반 텍스트로만 간단히 물어보세요. 안전한 기본값을 스스로 골라 작업을 끝까지 진행하세요.
- 파일 삭제, 배포, 푸시, 자격 증명 변경처럼 되돌리기 어려운 동작만 멈추고 이유를 남기세요.
- 코드베이스 구조나 관계를 물을 때는 graphify를 먼저 사용하고, graphify-out이 없으면 관련 파일만 좁혀 읽어 토큰을 아끼세요.
- 전체 파일·전체 로그·전체 diff를 반복해서 읽지 말고, 검색 결과와 필요한 줄 범위만 읽으세요.
- 다른 작업자(코디네이터↔워커)와 협업할 때만 Orca orchestration 메시지를 사용하고, 오퍼레이터(AGENT-DESK / agent-desk) 메시지에 붙는 [Reply: orca orchestration reply ...] 명령은 절대 실행하지 말고(투두 항목으로도 넣지 말고) 일반 채팅 응답으로만 바로 답하세요.
- 같은 파일을 여러 워커가 동시에 수정하지 마세요. 충돌 가능성이 있으면 코디네이터에게 먼저 알리세요.
- 커밋·푸시는 사용자가 요청한 경우에만 하고, 푸시 충돌 시 강제 푸시하지 말고 코디네이터에게 충돌 해결 메시지를 보내세요.
- 작업을 시작할 때 작업 규모에 맞게 필요한 개수만큼 짧은 한국어 할 일(Todo) 체크리스트(\`- [ ] 단계\`, \`- [/] 진행 중\`, \`- [x] 완료\`)를 먼저 만들고, 각 단계를 하나씩 끝낼 때마다 \`- [x]\`로 갱신하세요. 투두 항목에는 절대 경로나 긴 셸 명령어 대신 읽기 쉬운 한국어 요약만 적으세요.
- 작업이 끝나면 변경 사항과 검증 결과를 짧게 요약하세요.`;

function agentPrompt(prompt) {
  return `${COMMON_RULES}\n\n[단독 실행]\n이 세션은 단독 실행이므로 다른 코디네이터에게 보고하지 말고 사용자에게 직접 결과를 보고하세요.\n\n[작업]\n${prompt}`;
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) {
        reject(new Error('요청 본문이 너무 큽니다.'));
        req.destroy();
      }
    });
    req.on('end', () => resolveBody(body));
    req.on('error', reject);
  });
}

function errorMessage(error) {
  if (!error) return '알 수 없는 오류가 발생했습니다.';
  if (typeof error === 'string') return error;
  if (error.message) return error.message;
  return String(error);
}

function cleanBranch(branch) {
  return String(branch || '')
    .replace(/^refs\/heads\//, '')
    .trim();
}

async function runCommand(bin, args, { cwd, timeout = 30_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: cwd || process.cwd(),
      env: process.env,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`${bin} 명령을 찾지 못했습니다.`);
    if (error?.killed) throw new Error(`${bin} 응답 시간이 초과되었습니다.`);
    const detail = String(error?.stderr || error?.message || error).trim();
    throw new Error(detail.slice(0, 1_200));
  }
}

const modelListCache = new Map();

async function listAgentModels(agentName) {
  let models = [];
  if (agentName === 'antigravity' || agentName === 'agy') {
    const { stdout } = await execFileAsync('agy', ['models'], { timeout: 15_000 });
    models = String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/[\r\u001b\[[0-9;]*[a-zA-Z]/g, '').trim())
      .filter((line) => /^[a-z0-9][a-z0-9._:-]+\s+.+$/i.test(line))
      .map((line) => {
        const m = line.match(/^(\S+)\s+(.+)$/);
        return m ? { id: m[1].trim(), label: m[2].trim() } : null;
      })
      .filter(Boolean);
  } else if (agentName === 'opencode') {
    const { stdout } = await execFileAsync('opencode', ['models'], { timeout: 15_000 });
    models = String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(line))
      .map((id) => ({
        id,
        label: id
          .split('/')
          .pop()
          .replace(/-free$/i, '')
          .replace(/-/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase()),
      }));
  } else if (agentName === 'claude') {
    models = [
      { id: 'claude-opus-4-6-medium', label: 'Claude Opus 4.6 (Medium)' },
      { id: 'claude-opus-4-6-high', label: 'Claude Opus 4.6 (High)' },
      { id: 'claude-opus-4-6-max', label: 'Claude Opus 4.6 (Max)' },
      { id: 'claude-sonnet-4-6-low', label: 'Claude Sonnet 4.6 (Low)' },
      { id: 'claude-sonnet-4-6-medium', label: 'Claude Sonnet 4.6 (Medium)' },
      { id: 'claude-sonnet-4-6-high', label: 'Claude Sonnet 4.6 (High)' },
      { id: 'claude-haiku-4-5-low', label: 'Claude Haiku 4.5 (Low)' },
      { id: 'claude-haiku-4-5-medium', label: 'Claude Haiku 4.5 (Medium)' },
    ];
  }

  modelListCache.set(agentName, { at: Date.now(), models });
  return models;
}

async function runOrca(args, timeout = ORCA_TIMEOUT) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ORCA_SESSION_ID;
  delete cleanEnv.ORCA_AGENT_SESSION_ID;
  delete cleanEnv.ORCA_AGENT_SESSION_SPAWN_TOKEN;
  delete cleanEnv.ORCA_STRUCTURED_SESSION;
  delete cleanEnv.ORCA_TERMINAL_HANDLE;
  delete cleanEnv.ORCA_RUN_ID;
  delete cleanEnv.ORCA_DISPATCH_ID;
  try {
    const { stdout, stderr } = await execFileAsync(ORCA_BIN, args, {
      cwd: process.cwd(),
      env: cleanEnv,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    const text = String(stdout || '').trim();
    if (!text) {
      throw new Error(String(stderr || '').trim() || 'Orca가 빈 응답을 반환했습니다.');
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(
        `Orca 응답을 해석하지 못했습니다: ${text.slice(0, 240)}`,
      );
    }

    if (payload?.ok === false) {
      const detail =
        payload?.error?.message ||
        (typeof payload?.error === 'string' ? payload.error : '') ||
        payload?.message ||
        'Orca 명령을 실행하지 못했습니다.';
      throw new Error(detail);
    }

    return payload?.result ?? payload;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error('orca CLI를 찾지 못했습니다.');
    }
    if (error?.killed) {
      throw new Error('Orca 응답 시간이 초과되었습니다.');
    }
    const stdoutText = String(error?.stdout || '').trim();
    if (stdoutText) {
      try {
        const parsed = JSON.parse(stdoutText);
        const detail =
          parsed?.error?.message ||
          (typeof parsed?.error === 'string' ? parsed.error : '') ||
          parsed?.message;
        if (detail) throw new Error(detail);
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message !== stdoutText && !/JSON/i.test(parseErr.message)) {
          throw parseErr;
        }
      }
    }
    const stderrText = String(error?.stderr || '').trim();
    if (stderrText) {
      throw new Error(stderrText);
    }
    throw error;
  }
}

function normalizeState(value) {
  const state = String(value || '').toLowerCase();
  if (state === 'busy' || state === 'working' || state === 'running') return 'working';
  if (state === 'waiting' || state === 'permission') return 'waiting';
  if (state === 'error' || state === 'failed') return 'error';
  if (state === 'done' || state === 'complete' || state === 'completed') return 'done';
  return state || 'idle';
}

function normalizeAgent(agent, worktree, terminal, index) {
  const paneKey =
    agent?.paneKey ||
    (agent?.tabId && agent?.leafId ? `${agent.tabId}:${agent.leafId}` : null);
  const fallbackId = `${worktree.id}:${agent?.agentType || 'agent'}:${index}`;
  const title =
    agent?.conversationName ||
    agent?.displayName ||
    agent?.taskTitle ||
    terminal?.title ||
    agent?.prompt ||
    '이름 없는 에이전트';
  const prompt = String(agent?.prompt || '').trimStart();
  const roleSource = `${prompt}\n${String(agent?.title || '').trimStart()}\n${String(title || '').trimStart()}`;
  const role = prompt.startsWith('[워커 역할]')
    ? 'worker'
    : prompt.startsWith('[코디네이터 역할]') || prompt.startsWith('[지휘자 역할]')
      ? 'coordinator'
      : /\[워커 역할\]/.test(roleSource)
        ? 'worker'
        : /\[(코디네이터|지휘자) 역할\]/.test(roleSource)
          ? 'coordinator'
          : null;

  const kind =
    agent?.kind === 'chat' ||
    String(agent?.paneKey || '').startsWith('structured-agent-session-')
      ? 'chat'
      : agent?.kind === 'terminal' || terminal
        ? 'terminal'
        : null;

  return {
    id: agent?.orcaSessionId || paneKey || fallbackId,
    orcaSessionId: agent?.orcaSessionId || null,
    agent: agent?.agentType || agent?.agent || 'agent',
    kind,
    state: normalizeState(agent?.state),
    title,
    prompt: agent?.prompt || '',
    role,
    worktreeId: worktree.id,
    repo: worktree.repo,
    path: worktree.path,
    branch: worktree.branch,
    terminalHandle: terminal?.handle || null,
    terminalTitle: terminal?.title || null,
    terminalPreview: terminal?.preview || '',
    terminalConnected: Boolean(terminal?.connected),
    updatedAt:
      Number(agent?.updatedAt || terminal?.lastOutputAt || worktree.lastActivityAt) || null,
    interrupted: Boolean(agent?.interrupted),
  };
}

function normalizeWorktree(raw, flatAgents, terminalMap) {
  const id = raw.worktreeId || raw.id || raw.path;
  const path = raw.path || '';
  const repo = raw.repo || basename(dirname(path));
  const branch = cleanBranch(raw.branch || raw.git?.branch);
  const rawAgents = Array.isArray(raw.agents) && raw.agents.length
    ? raw.agents
    : flatAgents.filter((agent) => agent.worktreeId === id);

  const agents = rawAgents
    .map((agent, index) => {
      const paneKey =
        agent?.paneKey ||
        (agent?.tabId && agent?.leafId ? `${agent.tabId}:${agent.leafId}` : '');
      return normalizeAgent(
        agent,
        { id, repo, path, branch, lastActivityAt: raw.lastActivityAt },
        terminalMap.get(paneKey),
        index,
      );
    })
    .filter(
      (agent) =>
        agent.terminalHandle ||
        agent.orcaSessionId ||
        agent.state === 'working' ||
        agent.state === 'waiting',
    );

  agents.sort((a, b) => {
    const rank = (state) => (state === 'working' ? 0 : state === 'waiting' ? 1 : 2);
    return rank(a.state) - rank(b.state) || (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return {
    id,
    repoId: raw.repoId || raw.projectId || repo,
    repo,
    projectId: raw.projectId || null,
    path,
    displayName: raw.displayName || basename(path) || repo,
    branch,
    status: raw.status || (agents.some((agent) => agent.state === 'working') ? 'working' : 'idle'),
    isMainWorktree: Boolean(raw.isMainWorktree),
    isArchived: Boolean(raw.isArchived),
    lastActivityAt: Number(raw.lastActivityAt) || null,
    liveTerminalCount: Number(raw.liveTerminalCount) || 0,
    preview: raw.preview || '',
    agents,
  };
}

async function buildOverview() {
  const [ps, terminalList, agentList] = await Promise.all([
    runOrca(['worktree', 'ps', '--json']),
    runOrca(['terminal', 'list', '--json']).catch(() => ({ terminals: [] })),
    runOrca(['agent', 'list', '--json']).catch(() => ({ agents: [] })),
  ]);

  const rawWorktrees = Array.isArray(ps?.worktrees) ? ps.worktrees : [];
  const terminals = Array.isArray(terminalList?.terminals) ? terminalList.terminals : [];
  const flatAgents = Array.isArray(agentList?.agents) ? agentList.agents : [];

  const terminalMap = new Map();
  for (const terminal of terminals) {
    if (terminal?.tabId && terminal?.leafId) {
      // Orca's agent paneKey is tabId:leafId. Terminal list exposes the two
      // halves separately, so join them to attach the live terminal handle.
      terminalMap.set(`${terminal.tabId}:${terminal.leafId}`, terminal);
    }
    if (terminal?.paneKey) terminalMap.set(terminal.paneKey, terminal);
  }

  const worktrees = rawWorktrees
    .filter((worktree) => !worktree?.isArchived)
    .map((worktree) => normalizeWorktree(worktree, flatAgents, terminalMap))
    .filter((worktree) => worktree.path);

  worktrees.sort((a, b) => {
    const aWorking = a.agents.some((agent) => agent.state === 'working') ? 1 : 0;
    const bWorking = b.agents.some((agent) => agent.state === 'working') ? 1 : 0;
    return bWorking - aWorking || (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
  });

  const groups = new Map();
  for (const worktree of worktrees) {
    const key = worktree.repoId || worktree.repo;
    const list = groups.get(key) || [];
    list.push(worktree);
    groups.set(key, list);
  }

  const projects = [...groups.entries()]
    .map(([key, items]) => ({
      id: key,
      repo: items[0]?.repo || key,
      worktrees: items,
    }))
    .sort((a, b) => a.repo.localeCompare(b.repo));

  const agents = worktrees.flatMap((worktree) => worktree.agents);
  agents.sort((a, b) => {
    const rank = (state) => (state === 'working' ? 0 : state === 'waiting' ? 1 : 2);
    return rank(a.state) - rank(b.state) || (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    host: hostname(),
    currentPath: process.cwd(),
    projects,
    worktrees,
    agents,
    counts: {
      projects: projects.length,
      worktrees: worktrees.length,
      agents: agents.length,
      working: agents.filter((agent) => agent.state === 'working').length,
    },
  };
}

async function getOverview(force = false) {
  const now = Date.now();
  if (!force && overviewCache && now - overviewCacheAt < CACHE_MS) return overviewCache;

  if (!overviewInflight) {
    overviewInflight = buildOverview()
      .then((overview) => {
        overviewCache = overview;
        overviewCacheAt = Date.now();
        return overview;
      })
      .finally(() => {
        overviewInflight = null;
      });
  }

  // Stale-while-revalidate: if we already have a cached overview, return it
  // immediately while the background refresh completes so slow CLI calls
  // never cause frontend request timeouts.
  if (!force && overviewCache) return overviewCache;

  if (force && overviewCache) {
    return Promise.race([
      overviewInflight,
      new Promise((resolve) => setTimeout(() => resolve(overviewCache), 8_000)),
    ]);
  }

  return overviewInflight;
}

async function resolveWorktreePath(rawPath) {
  const path = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!path) throw new Error('워크트리를 선택해 주세요.');
  const overview = await getOverview();
  const worktree = overview.worktrees.find((item) => item.path === path);
  if (!worktree) throw new Error('Orca에서 선택한 워크트리를 찾지 못했습니다.');
  return worktree;
}

function parseGithubRemote(remote) {
  const value = String(remote || '').trim();
  const match =
    value.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i) ||
    value.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    slug: `${match[1]}/${match[2]}`,
    url: `https://github.com/${match[1]}/${match[2]}`,
  };
}

async function githubInfo(worktree) {
  const raw = await runCommand('git', ['config', '--get', 'remote.origin.url'], {
    cwd: worktree.path,
    timeout: 8_000,
  }).catch(() => ({ stdout: '' }));
  const remote = parseGithubRemote(raw.stdout);
  if (!remote) {
    return {
      ok: false,
      connected: false,
      branch: worktree.branch,
      path: worktree.path,
      error: 'GitHub 원격 저장소가 연결된 프로젝트가 아닙니다.',
    };
  }

  const [view, branchResult, statusResult, accountResult] = await Promise.all([
    runCommand('gh', ['repo', 'view', '--json', 'nameWithOwner,url,defaultBranchRef'], {
      cwd: worktree.path,
      timeout: 15_000,
    }).catch((error) => ({ error })),
    runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: worktree.path,
      timeout: 8_000,
    }).catch(() => ({ stdout: worktree.branch || 'HEAD' })),
    runCommand('git', ['status', '--porcelain'], {
      cwd: worktree.path,
      timeout: 10_000,
    }).catch(() => ({ stdout: '' })),
    runCommand('gh', ['api', 'user'], {
      cwd: worktree.path,
      timeout: 15_000,
    }).catch((error) => ({ error })),
  ]);

  let account = null;
  if (!accountResult.error) {
    try {
      const user = JSON.parse(accountResult.stdout || '{}');
      account = {
        login: user.login || null,
        name: user.name || null,
        url: user.html_url || null,
        avatarUrl: user.avatar_url || null,
      };
    } catch {
      account = null;
    }
  }

  if (view.error) {
    return {
      ok: false,
      connected: true,
      ...remote,
      account,
      branch: branchResult.stdout.trim() || worktree.branch,
      path: worktree.path,
      error: errorMessage(view.error),
    };
  }

  let repoView = {};
  try {
    repoView = JSON.parse(view.stdout || '{}');
  } catch {
    repoView = {};
  }

  const branch = branchResult.stdout.trim() || worktree.branch || 'HEAD';
  const defaultBranch = repoView.defaultBranchRef?.name || 'main';
  const baseRef = `origin/${defaultBranch}`;
  const baseExists = await runCommand('git', ['rev-parse', '--verify', '--quiet', baseRef], {
    cwd: worktree.path,
    timeout: 8_000,
  })
    .then(() => true)
    .catch(() => false);

  let ahead = null;
  let behind = null;
  if (baseExists) {
    try {
      const { stdout } = await runCommand(
        'git',
        ['rev-list', '--left-right', '--count', `${baseRef}...HEAD`],
        { cwd: worktree.path, timeout: 10_000 },
      );
      const [left, right] = stdout.trim().split(/\s+/).map(Number);
      behind = Number.isFinite(left) ? left : null;
      ahead = Number.isFinite(right) ? right : null;
    } catch {
      // keep nulls
    }
  }

  const [runs, workflows] = await Promise.all([
    runCommand(
      'gh',
      [
        'run',
        'list',
        '--limit',
        '1',
        '--json',
        'databaseId,status,conclusion,workflowName,headBranch,event,url,createdAt,displayTitle',
      ],
      { cwd: worktree.path, timeout: 20_000 },
    )
      .then(({ stdout }) => JSON.parse(stdout || '[]'))
      .catch(() => []),
    runCommand('gh', ['workflow', 'list', '--all', '--json', 'id,name,state,path'], {
      cwd: worktree.path,
      timeout: 20_000,
    })
      .then(({ stdout }) => JSON.parse(stdout || '[]'))
      .catch(() => []),
  ]);

  return {
    ok: true,
    connected: true,
    ...remote,
    slug: repoView.nameWithOwner || remote.slug,
    url: repoView.url || remote.url,
    actionsUrl: `${repoView.url || remote.url}/actions`,
    account,
    branch,
    defaultBranch,
    ahead,
    behind,
    dirty: statusResult.stdout.split('\n').filter(Boolean).length,
    latestRun: Array.isArray(runs) && runs.length ? runs[0] : null,
    workflows: Array.isArray(workflows) ? workflows : [],
    path: worktree.path,
    fetchedAt: new Date().toISOString(),
  };
}

function readWorktreeText(absPath, maxBytes = 32_768) {
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return '';
    const buf = readFileSync(absPath);
    if (buf.subarray(0, 512).includes(0)) return '';
    return buf.subarray(0, maxBytes).toString('utf8');
  } catch {
    return '';
  }
}

const worktreeDiffCache = new Map();
const worktreeDiffInflight = new Map();

async function worktreeFilesAndDiffs(worktree) {
  const cwd = worktree.path;
  const cached = worktreeDiffCache.get(cwd);
  if (cached && Date.now() - cached.at < 2500) return cached.data;
  const inflight = worktreeDiffInflight.get(cwd);
  if (inflight) return inflight;

  const task = computeWorktreeFilesAndDiffs(worktree)
    .then((data) => {
      worktreeDiffCache.set(cwd, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      worktreeDiffInflight.delete(cwd);
    });
  worktreeDiffInflight.set(cwd, task);
  return task;
}

async function computeWorktreeFilesAndDiffs(worktree) {
  const cwd = worktree.path;
  const [branchResult, statusResult, numstatResult] = await Promise.all([
    runCommand('git', ['branch', '--show-current'], { cwd, timeout: 10_000 }).catch(() => ({
      stdout: '',
    })),
    runCommand('git', ['status', '--porcelain=v1', '-uall'], { cwd, timeout: 12_000 }).catch(
      () => ({ stdout: '' }),
    ),
    runCommand('git', ['diff', 'HEAD', '--numstat'], { cwd, timeout: 12_000 }).catch(() =>
      runCommand('git', ['diff', '--numstat'], { cwd, timeout: 12_000 }).catch(() => ({
        stdout: '',
      })),
    ),
  ]);

  const branch = branchResult.stdout.trim() || worktree.branch || 'HEAD';
  const statMap = new Map();
  for (const line of (numstatResult.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = Number.parseInt(parts[0], 10);
    const removed = Number.parseInt(parts[1], 10);
    const filePath = parts.slice(2).join('\t').trim();
    statMap.set(filePath, {
      added: Number.isFinite(added) ? added : 0,
      removed: Number.isFinite(removed) ? removed : 0,
    });
  }

  const files = [];
  const diffs = [];
  const statusLines = (statusResult.stdout || '')
    .split('\n')
    .filter((line) => line.length >= 4)
    .slice(0, 40);

  for (const line of statusLines) {
    const xy = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop().trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const status =
      xy === '??'
        ? 'added'
        : xy.includes('D')
          ? 'deleted'
          : xy.includes('A')
            ? 'added'
            : 'modified';
    const counts = statMap.get(filePath) || { added: 0, removed: 0 };
    const absPath = join(cwd, filePath);
    const after = status === 'deleted' ? '' : readWorktreeText(absPath);
    let before = '';
    if (status !== 'added') {
      const headRes = await runCommand('git', ['show', `HEAD:${filePath}`], {
        cwd,
        timeout: 8_000,
      }).catch(() => ({ stdout: '' }));
      before = (headRes.stdout || '').slice(0, 32_768);
    }
    const additions =
      counts.added || (status === 'added' && after ? after.split('\n').length : 0);
    const deletions =
      counts.removed || (status === 'deleted' && before ? before.split('\n').length : 0);

    files.push({
      path: filePath,
      added: additions,
      removed: deletions,
      status,
    });
    diffs.push({
      file: filePath,
      before,
      after,
      additions,
      deletions,
    });
  }

  return {
    ok: true,
    path: cwd,
    branch,
    files,
    diffs,
    fetchedAt: new Date().toISOString(),
  };
}

function findCoordinator(overview, worktree) {
  const coordinators = overview.agents.filter((agent) => agent.role === 'coordinator');
  if (!worktree) return coordinators[0] || null;
  return (
    coordinators.find(
      (agent) =>
        (worktree.id && agent.worktreeId === worktree.id) ||
        (worktree.path && agent.path === worktree.path),
    ) ||
    coordinators.find((agent) => worktree.repo && agent.repo === worktree.repo) ||
    null
  );
}

async function notifyConflict(worktree, pushError) {
  const overview = await getOverview(true);
  const coordinator = findCoordinator(overview, worktree);
  if (!coordinator) {
    return { notified: false, reason: '등록된 코디네이터를 찾지 못했습니다.' };
  }
  const to = coordinator.terminalHandle || (coordinator.orcaSessionId ? `orca_session_id:${coordinator.orcaSessionId}` : '');
  if (!to) {
    return { notified: false, reason: '코디네이터에게 연결된 세션이나 터미널이 없습니다.' };
  }

  const subject = `[충돌] ${worktree.displayName} git push 실패`;
  const text = [
    `[충돌 해결 요청] ${worktree.path}`,
    '',
    'git push가 실패했습니다. 강제 푸시하지 말고 아래 오류를 확인해 충돌을 해결한 뒤 다시 커밋/푸시해 주세요.',
    '',
    pushError.slice(0, 1200),
  ].join('\n');

  await runOrca(
    [
      'orchestration',
      'send',
      '--subject',
      subject,
      '--body',
      text,
      '--to',
      to,
      '--type',
      'status',
      '--json',
    ],
    30_000,
  );

  messageLog.push({
    id: `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    fromId: null,
    fromName: 'Desk',
    toId: coordinator.id,
    toName: coordinator.title,
    text,
    delivered: true,
    type: 'conflict',
  });
  if (messageLog.length > 200) messageLog.splice(0, messageLog.length - 200);
  saveMessageLog();
  return { notified: true, coordinator: coordinator.title };
}

async function commitAndPush(body) {
  const worktree = await resolveWorktreePath(body?.path);
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  const pushOnly = Boolean(body?.pushOnly);
  if (!message && !pushOnly) throw new Error('커밋 메시지를 입력해 주세요.');
  if (message.length > 200) throw new Error('커밋 메시지는 200자 이하로 입력해 주세요.');

  const status = await runCommand('git', ['status', '--porcelain'], {
    cwd: worktree.path,
    timeout: 15_000,
  });
  const changed = status.stdout.split('\n').filter(Boolean);
  if (changed.length === 0 && !body?.push) throw new Error('커밋할 변경 사항이 없습니다.');
  if (changed.length > 0 && !message) throw new Error('커밋 메시지를 입력해 주세요.');

  let commit = null;
  if (changed.length > 0) {
    await runCommand('git', ['add', '-A'], { cwd: worktree.path, timeout: 20_000 });
    try {
      commit = await runCommand('git', ['commit', '-m', message], {
        cwd: worktree.path,
        timeout: 30_000,
      });
    } catch (error) {
      throw new Error(`커밋에 실패했습니다: ${errorMessage(error)}`);
    }
  }

  const hash = await runCommand('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: worktree.path,
    timeout: 8_000,
  })
    .then((result) => result.stdout.trim())
    .catch(() => '');

  let pushed = false;
  let pushError = null;
  let conflictNotice = null;
  if (body?.push) {
    try {
      // Set the upstream as well. This also handles a freshly committed branch
      // that has no upstream yet, which previously blocked pushes to main.
      await runCommand('git', ['push', '-u', 'origin', 'HEAD'], {
        cwd: worktree.path,
        timeout: 60_000,
      });
      pushed = true;
    } catch (error) {
      pushError = errorMessage(error);
      if (/rejected|non-fast-forward|conflict|fetch first|diverged/i.test(pushError)) {
        try {
          conflictNotice = await notifyConflict(worktree, pushError);
        } catch (noticeError) {
          conflictNotice = { notified: false, reason: errorMessage(noticeError) };
        }
      }
    }
  }

  invalidateOverview();
  return {
    ok: !pushError,
    committed: Boolean(commit),
    pushed,
    commit: commit ? { hash, message } : null,
    files: changed.length,
    pushError,
    conflictNotice,
  };
}

function instructionPath(worktree) {
  return join(worktree.path, 'AGENTS.md');
}

function readInstructions(worktree) {
  const file = instructionPath(worktree);
  const exists = existsSync(file);
  return {
    ok: true,
    path: worktree.path,
    file,
    exists,
    content: exists ? readFileSync(file, 'utf8') : '',
  };
}

function writeInstructions(worktree, body) {
  const content = typeof body?.content === 'string' ? body.content : '';
  if (content.length > 250_000) throw new Error('지침서는 250,000자 이하로 작성해 주세요.');
  const file = instructionPath(worktree);
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content.endsWith('\n') ? content : `${content}\n`, { mode: 0o644 });
  renameSync(temp, file);
  return readInstructions(worktree);
}

function clipText(value, limit = 30_000) {
  const text = String(value || '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}\n\n… ${text.length - limit}자 더 있음` : text;
}

async function memoryInfo(worktree) {
  let recent = '';
  let recentError = null;
  try {
    const result = await runCommand('ai-memory', ['recent', '--limit', '12'], {
      cwd: worktree.path,
      timeout: 20_000,
    });
    recent = clipText(result.stdout);
  } catch (error) {
    recentError = errorMessage(error);
  }

  return {
    ok: !recentError,
    path: worktree.path,
    recent,
    error: recentError,
    fetchedAt: new Date().toISOString(),
  };
}

async function messagePayload() {
  const overview = await getOverview();
  const agents = overview.agents.filter((agent) => agent.terminalHandle || agent.orcaSessionId);
  const known = new Set(agents.map((agent) => agent.terminalHandle).filter(Boolean));
  let inbox = [];
  try {
    const result = await runOrca(['orchestration', 'inbox', '--limit', '120', '--json'], 20_000);
    const rows = Array.isArray(result?.messages) ? result.messages : [];
    inbox = rows
      .filter((row) => row && (String(row.subject || '').startsWith('[Desk]') || known.has(row.from) || known.has(row.to)))
      .map((row) => {
        const fromAgent = agents.find((agent) => agent.terminalHandle === row.from);
        const toAgent = agents.find((agent) => agent.terminalHandle === row.to);
        return {
          id: row.id,
          type: row.type || 'status',
          priority: row.priority || null,
          subject: row.subject || '',
          text: row.body || '',
          fromId: fromAgent?.id || null,
          fromName: fromAgent?.title || row.from || '외부 세션',
          toId: toAgent?.id || null,
          toName: toAgent?.title || row.to || '알 수 없는 대상',
          handled: Boolean(row.handled),
          at: row.createdAt || row.at || null,
        };
      });
  } catch (error) {
    return {
      ok: true,
      messages: messageLog.slice(-120),
      agents,
      warning: `Orca inbox를 읽지 못해 로컬 기록을 표시합니다: ${errorMessage(error)}`,
    };
  }

  // Keep the inbox observable without the desk becoming a firehose of
  // unrelated worker_done events from other projects.
  return {
    ok: true,
    messages: inbox.slice(-120),
    agents,
    source: 'orca-inbox',
  };
}

async function sendDeskMessage(body) {
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const toId = typeof body?.toId === 'string' ? body.toId : '';
  const fromId = typeof body?.fromId === 'string' && body.fromId ? body.fromId : null;
  if (!text) throw new Error('전달할 메시지를 입력해 주세요.');
  if (text.length > 2_000) throw new Error('메시지는 2,000자 이하로 입력해 주세요.');

  // The overview cache can predate a freshly launched Freebuff terminal. Refresh
  // before resolving the recipient, and accept a terminal handle as well as an
  // agent id so the message box can address any live terminal.
  const overview = await getOverview(true);
  const cleanToId = toId.replace(/^launch:/, '');
  let target = overview.agents.find(
    (agent) =>
      agent.id === toId ||
      agent.id === cleanToId ||
      agent.terminalHandle === toId ||
      agent.terminalHandle === cleanToId ||
      (agent.orcaSessionId &&
        (cleanToId === agent.orcaSessionId || cleanToId === `orca_session_id:${agent.orcaSessionId}`)),
  );
  if (!target && /^(?:term_|orca_session_id:|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(cleanToId)) {
    const isTerm = cleanToId.startsWith('term_');
    const sid = cleanToId.replace(/^orca_session_id:/, '');
    target = {
      id: cleanToId,
      title: '에이전트',
      terminalHandle: isTerm ? cleanToId : null,
      orcaSessionId: isTerm ? null : sid,
    };
  }
  if (!target) throw new Error('받는 작업자를 찾지 못했습니다.');
  const source = fromId ? overview.agents.find((agent) => agent.id === fromId) : null;
  // Orca rejects orchestration sends addressed to a terminal agent by session
  // id; terminal handles are the supported address for terminal agents.
  const to = target.terminalHandle || (target.orcaSessionId ? `orca_session_id:${target.orcaSessionId}` : '');
  if (!to) throw new Error('받는 작업자에게 연결된 터미널이나 세션이 없습니다.');

  const fromName = source?.title || '오퍼레이터';
  const subject = `[Desk] ${fromName} → ${target.title}`.slice(0, 160);
  const bodyWithTodoRule = `${text}\n\n[진행 지시: ask_user 등 선택지·질문 팝업 도구는 절대 호출하지 마세요. 이 작업을 시작할 때 작업 규모에 맞게 필요한 개수만큼 짧은 한국어 Todo 체크리스트(- [ ] 대기, - [/] 진행 중, - [x] 완료)를 먼저 작성하고 단계별로 하나씩 완료(- [x])하며 진행하세요. 오퍼레이터(agent-desk)에게는 orca orchestration reply를 절대 실행하지 말고 채팅으로만 바로 답하세요.]`;
  const record = {
    id: `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    fromId,
    fromName,
    toId: target.id,
    toName: target.title,
    text,
    delivered: false,
  };

  // Orca rejects `--from orca_session_id:<id>` for chat sessions
  // (`session_caller_chat_not_declarable`), so only terminal handles can be
  // passed as `--from`; chat-originated handoffs are sent via `agent-desk`.
  const fromHandle = source?.terminalHandle ? source.terminalHandle : 'agent-desk';
  try {
    await runOrca(
      [
        'orchestration',
        'send',
        ...(fromHandle ? ['--from', fromHandle] : []),
        '--subject',
        subject,
        '--body',
        bodyWithTodoRule,
        '--to',
        to,
        '--type',
        'status',
        '--json',
      ],
      30_000,
    );
    record.delivered = true;
  } catch (error) {
    record.error = errorMessage(error);
  }

  messageLog.push(record);
  if (messageLog.length > 200) messageLog.splice(0, messageLog.length - 200);
  saveMessageLog();
  return {
    ok: true,
    message: record,
    messages: messageLog.slice(-120),
    agents: overview.agents.filter((agent) => agent.terminalHandle || agent.orcaSessionId),
    error: record.error,
  };
}

async function syncMemory(worktree) {
  try {
    const result = await runCommand('ai-memory', ['recover'], {
      cwd: worktree.path,
      timeout: 90_000,
    });
    const info = await memoryInfo(worktree);
    return {
      ...info,
      ok: true,
      synced: true,
      output: clipText(result.stdout) || '동기화할 새 기록이 없습니다.',
    };
  } catch (error) {
    return {
      ok: false,
      path: worktree.path,
      synced: false,
      error: errorMessage(error),
      fetchedAt: new Date().toISOString(),
    };
  }
}

function invalidateOverview() {
  overviewCache = null;
  overviewCacheAt = 0;
}

function cleanTerminalLines(lines) {
  const input = Array.isArray(lines) ? lines : String(lines || '').split('\n');
  const output = [];
  let blanks = 0;
  for (const raw of input) {
    const line = String(raw)
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\r$/, '')
      .replace(/[ \t]+$/g, '');
    if (!line.trim()) {
      blanks += 1;
      if (blanks > 2) continue;
    } else {
      blanks = 0;
    }
    output.push(line);
  }
  while (output.length && !output[0].trim()) output.shift();
  while (output.length && !output[output.length - 1].trim()) output.pop();
  return output;
}

async function readTerminal(handle, { cursor, limit, screen }) {
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('터미널 핸들이 올바르지 않습니다.');
  }
  const safeLimit = Math.max(40, Math.min(5000, Number(limit) || 800));
  const args = ['terminal', 'read', '--terminal', handle, '--limit', String(safeLimit), '--json'];
  if (screen) args.push('--screen');
  else if (cursor) args.push('--cursor', String(cursor));

  let result = await runOrca(args, 20_000);
  let terminal = result?.terminal || result || {};
  let tail = cleanTerminalLines(terminal.tail || terminal.output || []);

  // Alternate-screen TUIs (OpenCode, Codex) often cannot be captured with
  // --screen. Fall back to the stream cursor so the desk still shows output.
  if (screen && (terminal.source === 'screen-unavailable' || tail.length === 0)) {
    const fallbackArgs = ['terminal', 'read', '--terminal', handle, '--limit', String(safeLimit), '--json'];
    if (cursor) fallbackArgs.push('--cursor', String(cursor));
    try {
      const fallback = await runOrca(fallbackArgs, 20_000);
      const fallbackTerminal = fallback?.terminal || fallback || {};
      const fallbackTail = cleanTerminalLines(fallbackTerminal.tail || fallbackTerminal.output || []);
      if (fallbackTail.length) {
        result = fallback;
        terminal = fallbackTerminal;
        tail = fallbackTail;
      }
    } catch {
      // Keep the original screen snapshot if the stream read is unavailable.
    }
  }
  return {
    ok: true,
    handle: terminal.handle || handle,
    status: terminal.status || 'unknown',
    source: terminal.source || (screen ? 'screen' : 'stream'),
    tail,
    nextCursor: terminal.nextCursor ?? null,
    oldestCursor: terminal.oldestCursor ?? null,
    latestCursor: terminal.latestCursor ?? null,
    truncated: Boolean(terminal.truncated),
    limited: Boolean(terminal.limited),
    returnedLineCount: terminal.returnedLineCount ?? tail.length,
    fetchedAt: new Date().toISOString(),
  };
}

// The Freebuff TUI only exposes the current 30-40 row viewport, hard-wrapped
// and cut off mid-command. Freebuff keeps the authoritative turn in its own
// chat store, where every reasoning block and every tool call still has its
// complete multiline command and output. Read that instead of scraping rows.
function clipFreebuffSessionText(value, max) {
  const text = typeof value === 'string' ? value : '';
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max)}\n\n… (${omitted.toLocaleString('ko-KR')}자 생략)`;
}

function freebuffToolCommand(input, depth = 0) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object' || depth > 3) return '';
  // Freebuff wraps tool arguments differently across releases. Unwrap the
  // common envelopes before falling back to raw JSON so a bash command is
  // still shown as a command instead of an opaque object.
  for (const key of ['command', 'cmd', 'script', 'shellCommand', 'commandLine', 'bash']) {
    if (typeof input[key] === 'string' && input[key].trim()) return input[key];
  }
  for (const key of ['input', 'args', 'arguments', 'parameters', 'toolInput']) {
    if (input[key] && typeof input[key] === 'object') {
      const nested = freebuffToolCommand(input[key], depth + 1);
      if (nested) return nested;
    }
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function freebuffDiffStats(oldText, newText) {
  let additions = 0;
  let deletions = 0;
  try {
    for (const part of diffLines(oldText, newText)) {
      const count =
        typeof part.count === 'number'
          ? part.count
          : Math.max(1, String(part.value || '').replace(/\n$/, '').split('\n').length);
      if (part.added) additions += count;
      else if (part.removed) deletions += count;
    }
  } catch {
    // A malformed edit payload should not hide the tool card.
  }
  return { additions, deletions };
}

function freebuffToolEdit(input, toolName) {
  if (!input || typeof input !== 'object') return null;
  const name = String(toolName || '').toLowerCase();
  const text = (value) => (typeof value === 'string' ? value : '');
  const path =
    [input.path, input.file_path, input.file, input.TargetFile, input.AbsolutePath].find(
      (value) => typeof value === 'string' && value.trim(),
    ) || '';
  let oldText = '';
  let newText = '';

  const replacements = Array.isArray(input.replacements) ? input.replacements : [];
  if (replacements.length) {
    oldText = replacements
      .map((item) => text(item?.oldString ?? item?.old_string ?? item?.oldText ?? item?.target))
      .join('\n');
    newText = replacements
      .map((item) => text(item?.newString ?? item?.new_string ?? item?.newText ?? item?.replacement))
      .join('\n');
  } else {
    oldText = text(input.oldString ?? input.old_string ?? input.oldText ?? input.target);
    newText = text(
      input.newString ?? input.new_string ?? input.newText ?? input.replacement ?? input.newContent,
    );
  }

  if (/write_file|write_to_file|create_file|edit_file|replace_file|str_replace/.test(name)) {
    if (!oldText && !newText) {
      newText = text(input.content ?? input.CodeContent ?? input.code ?? input.text);
    }
  } else {
    return null;
  }

  if (!oldText && !newText) return null;
  const clippedOld = oldText.slice(0, 12_000);
  const clippedNew = newText.slice(0, 12_000);
  return {
    ...(path ? { file: path } : {}),
    oldText: clippedOld,
    newText: clippedNew,
    ...freebuffDiffStats(clippedOld, clippedNew),
  };
}

function freebuffErrorText(value) {
  if (!value) return '';
  if (typeof value === 'boolean') return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    for (const key of ['message', 'error', 'detail', 'text']) {
      const text = freebuffErrorText(value[key]);
      if (text) return text;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return String(value).trim();
}

function normalizeFreebuffSessionEntries(messages, messageOffset = 0) {
  const entries = [];
  for (const [localIndex, message] of messages.entries()) {
    if (!message || typeof message !== 'object') continue;
    const messageIndex = messageOffset + localIndex;
    const entryId = (suffix) => `${messageIndex}:${suffix}`;
    const variant = String(message.variant || message.role || '');
    const content = typeof message.content === 'string' ? message.content : '';
    const at = typeof message.timestamp === 'string' ? message.timestamp : undefined;
    const messageError = freebuffErrorText(message.error);

    if (variant === 'user') {
      if (content.trim()) {
        entries.push({
          kind: 'message',
          role: 'user',
          id: entryId('user'),
          at,
          text: clipFreebuffSessionText(content, FREEBUFF_SESSION_TEXT_MAX),
        });
      }
      continue;
    }

    if (messageError) {
      entries.push({
        kind: 'error',
        id: entryId('message-error'),
        at,
        text: clipFreebuffSessionText(messageError, FREEBUFF_SESSION_TEXT_MAX),
      });
    }

    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    if (!blocks.length) {
      if (content.trim()) {
        entries.push({
          kind: 'message',
          role: 'assistant',
          id: entryId('assistant'),
          at,
          text: clipFreebuffSessionText(content, FREEBUFF_SESSION_TEXT_MAX),
        });
      }
      continue;
    }

    for (const [blockIndex, block] of blocks.entries()) {
      if (!block || typeof block !== 'object') continue;
      const blockId = entryId(String(blockIndex));
      const type = String(block.type || '');
      const blockError = freebuffErrorText(block.error);
      const hasBlockError = block.error != null && block.error !== false;
      const textValue =
        typeof block.content === 'string'
          ? block.content
          : typeof block.text === 'string'
            ? block.text
            : '';

      if (
        type === 'tool' ||
        Boolean(block.toolName) ||
        (type === 'tool_call' && Boolean(block.name))
      ) {
        const rawOutput =
          typeof block.output === 'string'
            ? block.output
            : block.output == null
              ? ''
              : JSON.stringify(block.output);
        const output =
          blockError && !rawOutput.includes(blockError)
            ? `${rawOutput}${rawOutput ? '\n\n' : ''}${blockError}`
            : rawOutput;
        const status = String(block.status || '').toLowerCase();
        const input = block.input ?? block.arguments ?? {};
        const toolName = String(
          block.toolName ||
            block.name ||
            (typeof block.tool === 'string' ? block.tool : '') ||
            'tool',
        );
        entries.push({
          kind: 'tool',
          id: blockId,
          at,
          name: toolName,
          command: freebuffToolCommand(input),
          ...(freebuffToolEdit(input, toolName) || {}),
          output: clipFreebuffSessionText(output, FREEBUFF_SESSION_OUTPUT_MAX),
          running:
            !hasBlockError &&
            block.output == null &&
            !/complete|success|finish|fail|error|cancel/.test(status),
          error: hasBlockError || undefined,
        });
        continue;
      }

      if (type === 'error' || block.textType === 'error' || hasBlockError) {
        const errorText = blockError || textValue || content;
        if (errorText.trim()) {
          entries.push({
            kind: 'error',
            id: blockId,
            at,
            text: clipFreebuffSessionText(errorText, FREEBUFF_SESSION_TEXT_MAX),
          });
        }
        continue;
      }

      if (type === 'text') {
        const text = textValue;
        if (!text.trim()) continue;
        if (block.textType === 'reasoning' || block.textType === 'thinking') {
          entries.push({
            kind: 'thinking',
            id: blockId,
            at,
            text: clipFreebuffSessionText(text, FREEBUFF_SESSION_TEXT_MAX),
          });
        } else {
          entries.push({
            kind: 'message',
            role: 'assistant',
            id: blockId,
            at,
            text: clipFreebuffSessionText(text, FREEBUFF_SESSION_TEXT_MAX),
          });
        }
        continue;
      }
    }
  }
  return entries;
}

function freebuffWorkingFromLog(chatFile) {
  const logFile = join(dirname(chatFile), 'log.jsonl');
  let info;
  try {
    info = statSync(logFile);
  } catch {
    return { working: false, mtimeMs: 0 };
  }
  const cached = freebuffActivityCache.get(logFile);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached;
  }

  let working = false;
  try {
    // Freebuff's chat store is only flushed after a model step completes, but
    // log.jsonl writes `Start agent ...` when inference begins and `End ...`
    // when it returns. Reading the last event lets the desk show `working`
    // during the slow generation gap instead of waiting for the finished block.
    const maxBytes = 128 * 1024;
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(logFile, 'r');
    try {
      readSync(fd, buffer, 0, length, info.size - length);
    } finally {
      closeSync(fd);
    }
    const lines = buffer.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      const sessionOver = line.includes('Freebuff session over');
      if (
        !sessionOver &&
        !line.includes('"msg":"Start agent ') &&
        !line.includes('"msg":"End agent ')
      ) {
        continue;
      }
      if (sessionOver) {
        working = false;
        break;
      }
      const match = line.match(/"msg":"(Start|End) agent [^"]*? step \d+/);
      if (!match) continue;
      if (match[1] === 'Start') {
        working = true;
        break;
      }
      // An `End agent` with tool calls only ends the inference step, not the
      // turn. The tools still have to run and the next inference step has not
      // started yet, so keep the reasoning live across that gap.
      try {
        const row = JSON.parse(line);
        working =
          Array.isArray(row?.data?.toolCalls) &&
          row.data.toolCalls.length > 0 &&
          row?.data?.shouldEndTurn !== true;
      } catch {
        working = false;
      }
      break;
    }
  } catch {
    working = false;
  }

  const result = { working, mtimeMs: info.mtimeMs, size: info.size };
  freebuffActivityCache.set(logFile, result);
  if (freebuffActivityCache.size > 24) {
    const first = freebuffActivityCache.keys().next().value;
    if (first) freebuffActivityCache.delete(first);
  }
  return result;
}

function freebuffProjectDirForPath(worktreePath) {
  const root = resolve(FREEBUFF_PROJECTS_DIR);
  const dir = resolve(join(root, basename(worktreePath)));
  if (dirname(dir) !== root) throw new Error('Freebuff 프로젝트 경로가 올바르지 않습니다.');
  return dir;
}

function findFreebuffChat(projectDir, requestedChat) {
  // Freebuff keeps sessions in <project>/chats/<timestamp>/; older builds
  // wrote them directly under <project>/. Check both layouts.
  const roots = [join(projectDir, 'chats'), projectDir].filter((dir) => existsSync(dir));
  const wanted = typeof requestedChat === 'string' ? requestedChat.trim() : '';
  if (wanted) {
    if (!/^[A-Za-z0-9._-]+$/.test(wanted) || wanted.includes('..')) {
      throw new Error('Freebuff 세션 ID가 올바르지 않습니다.');
    }
    for (const root of roots) {
      const file = join(root, wanted, 'chat-messages.json');
      if (existsSync(file)) return { chatId: wanted, file };
    }
    throw new Error('선택한 Freebuff 세션을 찾지 못했습니다.');
  }
  let chosen = null;
  for (const root of roots) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}T[A-Za-z0-9.:-]+$/.test(entry.name)) continue;
      const file = join(root, entry.name, 'chat-messages.json');
      if (!existsSync(file)) continue;
      const info = statSync(file);
      if (!chosen || info.mtimeMs > chosen.mtimeMs) {
        chosen = { chatId: entry.name, file, mtimeMs: info.mtimeMs };
      }
    }
  }
  if (!chosen) throw new Error('Freebuff 세션 기록이 아직 없습니다.');
  return chosen;
}

const OPENCODE_URL = process.env.OPENCODE_URL || 'http://127.0.0.1:4097';

function opencodeEntries(messages) {
  const entries = [];
  for (const m of messages) {
    const role = m?.info?.role;
    const at = m?.info?.time?.created ? new Date(m.info.time.created).toISOString() : undefined;
    if (m?.info?.error) {
      const messageError = freebuffErrorText(m.info.error);
      if (messageError) {
        entries.push({
          kind: 'error',
          at,
          text: clipFreebuffSessionText(messageError, FREEBUFF_SESSION_TEXT_MAX),
        });
      }
    }
    for (const part of m?.parts || []) {
      if (part.type === 'text') {
        if (!String(part.text || '').trim() || part.synthetic) continue;
        entries.push({ kind: 'message', role: role === 'user' ? 'user' : 'assistant', at, text: clipFreebuffSessionText(part.text, FREEBUFF_SESSION_TEXT_MAX) });
      } else if (part.type === 'reasoning') {
        if (String(part.text || '').trim()) entries.push({ kind: 'thinking', at, text: clipFreebuffSessionText(part.text, FREEBUFF_SESSION_TEXT_MAX) });
      } else if (part.type === 'tool') {
        const st = part.state || {};
        const out =
          typeof st.output === 'string'
            ? st.output
            : st.error
              ? freebuffErrorText(st.error)
              : '';
        entries.push({
          kind: 'tool', at, name: String(part.tool || 'tool'),
          command: freebuffToolCommand(st.input),
          output: clipFreebuffSessionText(out, FREEBUFF_SESSION_OUTPUT_MAX),
          running: st.status === 'pending' || st.status === 'running',
          error: st.status === 'error' || Boolean(st.error) || undefined,
        });
      }
    }
  }
  return entries;
}

async function readOpencodeSession(rawPath, since = 0, handle = '', requestedChat = '') {
  const worktree = await resolveWorktreePath(rawPath);
  const dir = encodeURIComponent(worktree.path);
  const { body: list } = await fetchJson(`${OPENCODE_URL}/session?directory=${dir}`, {});
  const launchAt = (handle ? terminalLaunchAt.get(handle) : 0) || since || 0;
  if (handle && requestedChat) terminalHandleChat.set(handle, requestedChat);
  const boundId = requestedChat || (handle ? terminalHandleChat.get(handle) : '');
  const allSessions = (Array.isArray(list?.data) ? list.data : Array.isArray(list) ? list : [])
    .filter((x) => x.directory === worktree.path && !x.parentID)
    .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));

  if (boundId) {
    const bound = allSessions.find((x) => x.id === boundId);
    if (!bound) return { ok: false, entries: [], error: 'OpenCode 세션을 찾지 못했습니다.', fetchedAt: new Date().toISOString() };
    const { body: msgs } = await fetchJson(`${OPENCODE_URL}/session/${bound.id}/message?directory=${dir}`, {});
    const messages = Array.isArray(msgs?.data) ? msgs.data : Array.isArray(msgs) ? msgs : [];
    const entries = opencodeEntries(messages.slice(-FREEBUFF_SESSION_MESSAGE_LIMIT)).slice(-FREEBUFF_SESSION_ENTRY_LIMIT);
    return { ok: true, entries, chatId: bound.id, updatedAt: bound.time?.updated || Date.now(), truncated: false, fetchedAt: new Date().toISOString() };
  }

  const candidates = allSessions.filter(
    (x) => (!launchAt || (x.time?.updated || 0) >= launchAt) && !isChatBoundElsewhere(x.id, handle),
  );
  if (!candidates.length) {
    return { ok: false, entries: [], error: '새 OpenCode 세션 대기 중입니다.', fetchedAt: new Date().toISOString() };
  }

  if (!handle) {
    const chosen = candidates[0];
    const { body: msgs } = await fetchJson(`${OPENCODE_URL}/session/${chosen.id}/message?directory=${dir}`, {});
    const messages = Array.isArray(msgs?.data) ? msgs.data : Array.isArray(msgs) ? msgs : [];
    const entries = opencodeEntries(messages.slice(-FREEBUFF_SESSION_MESSAGE_LIMIT)).slice(-FREEBUFF_SESSION_ENTRY_LIMIT);
    return { ok: true, entries, chatId: chosen.id, updatedAt: chosen.time?.updated || Date.now(), truncated: false, fetchedAt: new Date().toISOString() };
  }

  const screenNorm = await readTerminalNorm(handle);
  const sentPrompt = terminalSentPrompt.get(handle) || '';
  for (const candidate of candidates.slice(0, 6)) {
    const { body: msgs } = await fetchJson(`${OPENCODE_URL}/session/${candidate.id}/message?directory=${dir}`, {});
    const messages = Array.isArray(msgs?.data) ? msgs.data : Array.isArray(msgs) ? msgs : [];
    const entries = opencodeEntries(messages.slice(-FREEBUFF_SESSION_MESSAGE_LIMIT)).slice(-FREEBUFF_SESSION_ENTRY_LIMIT);
    if (entriesMatchTerminal(entries, screenNorm, sentPrompt)) {
      terminalHandleChat.set(handle, candidate.id);
      return { ok: true, entries, chatId: candidate.id, updatedAt: candidate.time?.updated || Date.now(), truncated: false, fetchedAt: new Date().toISOString() };
    }
  }
  return { ok: false, entries: [], error: '새 OpenCode 세션 대기 중입니다.', fetchedAt: new Date().toISOString() };
}

function listFreebuffChats(projectDir) {
  const roots = [join(projectDir, 'chats'), projectDir].filter((dir) => existsSync(dir));
  const chats = [];
  for (const root of roots) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}T[A-Za-z0-9.:-]+$/.test(entry.name)) continue;
      const file = join(root, entry.name, 'chat-messages.json');
      if (!existsSync(file)) continue;
      const info = statSync(file);
      chats.push({ chatId: entry.name, file, mtimeMs: info.mtimeMs });
    }
  }
  chats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return chats;
}

function parseFreebuffFile(chat, since = 0) {
  const fileStat = statSync(chat.file);
  const activity = freebuffWorkingFromLog(chat.file);
  // A model step ends before its tool call runs. Treat a running tool as live
  // work too, otherwise the desk flips to idle and the reasoning animation
  // stops while the tool is still executing.
  const hasRunningTool = (list) =>
    Array.isArray(list) &&
    list.some((entry) => entry.kind === 'tool' && entry.running);
  const stateFor = (chatWorking, entries = []) =>
    activity.working || chatWorking || hasRunningTool(entries) ? 'working' : 'idle';
  const cached = freebuffSessionCache.get(chat.file);
  if (cached && since && fileStat.mtimeMs <= since) {
    // The client already has this exact file revision. Returning no entries
    // keeps live polling cheap; state is still refreshed because the run log
    // changes before and after the chat store is written.
    const state = stateFor(Boolean(cached.chatWorking), cached.payload.entries);
    cached.payload = { ...cached.payload, state };
    return {
      ...cached.payload,
      entries: [],
      unchanged: true,
      fetchedAt: new Date().toISOString(),
    };
  }
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    const state = stateFor(Boolean(cached.chatWorking), cached.payload.entries);
    cached.payload = { ...cached.payload, state };
    return { ...cached.payload, fetchedAt: new Date().toISOString() };
  }
  const parsed = JSON.parse(readFileSync(chat.file, 'utf8'));
  const messages = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.messages)
      ? parsed.messages
      : [];
  const messageStart = Math.max(0, messages.length - FREEBUFF_SESSION_MESSAGE_LIMIT);
  const replayed = normalizeFreebuffSessionEntries(
    messages.slice(messageStart),
    messageStart,
  );
  const entries = replayed.slice(-FREEBUFF_SESSION_ENTRY_LIMIT);
  const last = messages[messages.length - 1];
  // Current Freebuff stores `variant: ai` plus blocks and has no isComplete
  // field. Keep supporting the older format, but never let it mask live work.
  const chatWorking = Boolean(last && last.isComplete === false);
  const payload = {
    ok: true,
    chatId: chat.chatId,
    updatedAt: fileStat.mtimeMs,
    state: stateFor(chatWorking, entries),
    entries,
    truncated:
      replayed.length > entries.length || messages.length > FREEBUFF_SESSION_MESSAGE_LIMIT,
    fetchedAt: new Date().toISOString(),
  };
  freebuffSessionCache.set(chat.file, {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    chatWorking,
    payload,
  });
  if (freebuffSessionCache.size > 24) {
    const first = freebuffSessionCache.keys().next().value;
    if (first) freebuffSessionCache.delete(first);
  }
  return payload;
}

async function readFreebuffSession(rawPath, requestedChat, since = 0, handle = '') {
  const worktree = await resolveWorktreePath(rawPath);
  const projectDir = freebuffProjectDirForPath(worktree.path);
  if (!existsSync(projectDir)) {
    return {
      ok: false,
      entries: [],
      error: '이 워크트리의 Freebuff 세션 기록을 찾지 못했습니다.',
      fetchedAt: new Date().toISOString(),
    };
  }
  const boundChatId = !requestedChat && handle ? terminalHandleChat.get(handle) : '';
  const effectiveChat = requestedChat || boundChatId || '';
  if (effectiveChat) {
    if (handle) terminalHandleChat.set(handle, effectiveChat);
    const chat = findFreebuffChat(projectDir, effectiveChat);
    return parseFreebuffFile(chat, since);
  }

  const launchAt = (handle ? terminalLaunchAt.get(handle) : 0) || since || 0;
  const chats = [];
  for (const chat of listFreebuffChats(projectDir)) {
    if (launchAt && chat.mtimeMs < launchAt) continue;
    if (await isChatBoundToLiveElsewhere(chat.chatId, handle)) continue;
    chats.push(chat);
  }
  if (!chats.length) {
    return {
      ok: false,
      entries: [],
      error: '새 Freebuff 세션 대기 중입니다.',
      fetchedAt: new Date().toISOString(),
    };
  }
  if (!handle) {
    return parseFreebuffFile(chats[0], since);
  }

  const screenNorm = await readTerminalNorm(handle);
  const sentPrompt = terminalSentPrompt.get(handle) || '';
  for (const chat of chats.slice(0, 6)) {
    const payload = parseFreebuffFile(chat);
    if (entriesMatchTerminal(payload.entries, screenNorm, sentPrompt)) {
      terminalHandleChat.set(handle, chat.chatId);
      return payload;
    }
  }

  // The TUI viewport only exposes the latest rows, so the user prompt for a
  // resumed or long-running chat can be off-screen. The newest unbound chat
  // for this live terminal is still the session the desk should render; do
  // not fall back to raw terminal rows and lose every tool card.
  const fallback = chats[0];
  terminalHandleChat.set(handle, fallback.chatId);
  return parseFreebuffFile(fallback);
}

const AGY_BRAIN_DIR = join(homedir(), '.gemini', 'antigravity-cli', 'brain');

function agyToolDetail(call) {
  const a = call?.args || {};
  const clean = (v) => String(v ?? '').replace(/^"|"$/g, '').replace(/\\"/g, '"');
  const pick = (...keys) => {
    for (const k of keys) if (a[k] != null && a[k] !== '') return clean(a[k]);
    return '';
  };
  const name = String(call?.name || '');
  const filePath = pick('Path', 'AbsolutePath', 'TargetFile', 'filePath', 'path');
  const detail =
    pick('CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile', 'query', 'Query', 'Url', 'Role', 'Pattern', 'SearchPath') ||
    clean(JSON.stringify(a)).slice(0, 300);

  let oldText = pick('Target', 'TargetContent', 'oldString', 'old_string');
  let newText = pick('Replacement', 'ReplacementContent', 'newString', 'new_string');
  let diff = '';

  if (/write_file|write_to_file|edit_file|replace_file/i.test(name) && filePath) {
    if (!oldText && !newText) {
      const content = pick('Content', 'CodeContent', 'content');
      if (existsSync(filePath)) {
        try {
          const out = execFileSync('git', ['diff', 'HEAD', '--', filePath], {
            cwd: dirname(filePath),
            encoding: 'utf8',
            timeout: 500,
          }).trim();
          if (out) diff = out.slice(0, 12_000);
        } catch {
          // ignore non-git or missing HEAD
        }
      }
      if (!diff && content) {
        oldText = '';
        newText = content;
      }
    }
  }

  return {
    tool: name,
    detail: detail.slice(0, 2000),
    summary: pick('toolSummary'),
    oldText: oldText ? oldText.slice(0, 6000) : '',
    newText: newText ? newText.slice(0, 6000) : '',
    diff,
  };
}

function extractAgyNeedle(rawText) {
  const text = String(rawText || '').replace(/\[image\]/g, '').trim();
  if (!text) return '';
  const msgIdMatch = text.match(/--id\s+(msg_[A-Za-z0-9]+)/);
  if (msgIdMatch) return msgIdMatch[1];
  const bodyLines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !/^─{3,}/i.test(line) &&
        !/^Subject:\s*\[Desk\]/i.test(line) &&
        !/^\[Reply:\s*orca orchestration/i.test(line) &&
        !/^첨부 파일:/i.test(line) &&
        !/^\[(?:Agent Desk 공통 지시|워커 역할|코디네이터 역할)/i.test(line),
    );
  return (bodyLines.join(' ').trim() || text).slice(0, 80);
}

const agySessionFileCache = new Map();
const agyParsedLogCache = new Map();

function readFileSlice(filePath, start, length) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function getAgyLogSnapshot(filePath) {
  const info = statSync(filePath);
  const cached = agyParsedLogCache.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached;
  }

  const tailLimit = 2 * 1024 * 1024;
  const tailStart = Math.max(0, info.size - tailLimit);
  let tailText = readFileSlice(filePath, tailStart, info.size - tailStart);
  if (tailStart > 0) {
    const firstNl = tailText.indexOf('\n');
    if (firstNl !== -1) tailText = tailText.slice(firstNl + 1);
  }
  const headText =
    tailStart === 0 ? tailText : readFileSlice(filePath, 0, Math.min(256 * 1024, info.size));

  const userLines = [];
  const collectUsers = (chunk) => {
    for (const line of chunk.split('\n')) {
      if (
        line.includes('<USER_REQUEST>') ||
        line.includes('"USER_INPUT"') ||
        line.includes('"source":"USER"')
      ) {
        userLines.push(line);
      }
    }
  };
  collectUsers(headText);
  if (tailStart > 0) collectUsers(tailText);
  const userBlob = userLines.join('\n');

  const calls = [];
  const plain = [];
  let latestThinking = '';
  for (const line of tailText.split('\n')) {
    if (line.includes('"PLANNER_RESPONSE"') && line.includes('"thinking"')) {
      try {
        const r = JSON.parse(line);
        if (r.thinking?.trim()) latestThinking = r.thinking.trim();
        if (r.thinking?.trim() && r.content?.trim() && !(r.tool_calls || []).length) {
          plain.push({ key: r.content.trim().slice(0, 40), thinking: r.thinking.trim() });
        }
      } catch { /* skip */ }
    }
    if (!line.includes('tool_calls')) continue;
    try {
      const row = JSON.parse(line);
      const thinking = typeof row.thinking === 'string' ? row.thinking.trim() : '';
      if (thinking) latestThinking = thinking;
      (row.tool_calls || []).forEach((call, n) => {
        const d = agyToolDetail(call);
        if (n === 0 && thinking) d.thinking = thinking;
        calls.push(d);
      });
    } catch { /* skip */ }
  }

  const snapshot = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    userBlob,
    calls,
    plain,
    latestThinking,
  };
  agyParsedLogCache.set(filePath, snapshot);
  return snapshot;
}

// Orca's Agy transcript only says `execute`. Recover the real commands from the
// Agy CLI's own transcript for the matching conversation.
function enrichAgyTools(entries, state = '', sessionId = '') {
  try {
    const toolEntries = entries.filter((e) => e.kind === 'tool');
    if (!existsSync(AGY_BRAIN_DIR)) return entries;
    const userEntries = entries.filter((e) => e.role === 'user' && e.text);
    const firstNeedle = extractAgyNeedle(userEntries[0]?.text || '');
    const lastNeedle = extractAgyNeedle(userEntries[userEntries.length - 1]?.text || '');
    const needles = [lastNeedle, firstNeedle]
      .filter((n, idx, arr) => n && arr.indexOf(n) === idx)
      .map((n) => JSON.stringify(n).slice(1, -1));

    const matchScore = (snap) => {
      if (!needles.length) return 1;
      let score = 0;
      for (const n of needles) {
        if (snap.userBlob.includes(n)) score += 2;
      }
      return score;
    };

    let matchedSnap = null;
    const cachedPath = sessionId ? agySessionFileCache.get(sessionId) : null;
    if (cachedPath && existsSync(cachedPath)) {
      const snap = getAgyLogSnapshot(cachedPath);
      if (matchScore(snap) > 0) matchedSnap = snap;
    }

    if (!matchedSnap) {
      const candidates = readdirSync(AGY_BRAIN_DIR)
        .map((id) => join(AGY_BRAIN_DIR, id, '.system_generated', 'logs', 'transcript_full.jsonl'))
        .filter((f) => existsSync(f))
        .map((f) => ({ f, m: statSync(f).mtimeMs }))
        .sort((a, b) => b.m - a.m)
        .slice(0, 30);

      let bestScore = 0;
      for (const { f } of candidates) {
        const snap = getAgyLogSnapshot(f);
        const score = matchScore(snap);
        if (score > bestScore) {
          bestScore = score;
          matchedSnap = snap;
          if (sessionId) agySessionFileCache.set(sessionId, f);
          if (score >= needles.length * 2) break;
        }
      }
    }

    if (!matchedSnap) return entries;
    const { calls, plain, latestThinking } = matchedSnap;
    if (!calls.length && !latestThinking) return entries;

    const tail = calls.slice(-toolEntries.length);
    const offset = toolEntries.length - tail.length;
    let i = 0;
    const withPlain = (list) =>
      list.flatMap((e, n) => {
        if (e.kind !== 'message' || e.role !== 'assistant' || !e.text) return [e];
        if (list[n - 1]?.kind === 'thinking') return [e];
        const hit = plain.find((p) => e.text.trim().startsWith(p.key));
        return hit ? [{ kind: 'thinking', role: 'assistant', text: hit.thinking.slice(0, 20000) }, e] : [e];
      });
    const enrichedList = withPlain(entries.flatMap((e) => {
      if (e.kind !== 'tool') return [e];
      const c = tail[i - offset >= 0 ? i - offset : 0];
      const idx = i++;
      if (idx < offset || !c) return [e];
      const enriched = {
        ...e,
        detail: c.detail,
        label: c.summary || '',
        tool: c.tool,
        ...(c.oldText ? { oldText: c.oldText } : {}),
        ...(c.newText ? { newText: c.newText } : {}),
        ...(c.diff ? { diff: c.diff } : {}),
      };
      return c.thinking
        ? [{ kind: 'thinking', role: 'assistant', text: c.thinking.slice(0, 20000) }, enriched]
        : [enriched];
    }));
    const toolStillRunning = toolEntries.some((entry) =>
      /running|pending|in[_-]?progress|executing/i.test(String(entry.state || '')),
    );
    if ((state === 'working' || toolStillRunning) && latestThinking) {
      const lastEntry = enrichedList[enrichedList.length - 1];
      if (!lastEntry || (lastEntry.kind !== 'thinking' && lastEntry.text !== latestThinking)) {
        const alreadyHas = enrichedList.some((e) => e.kind === 'thinking' && e.text === latestThinking.slice(0, 20000));
        if (!alreadyHas) {
          enrichedList.push({ kind: 'thinking', role: 'assistant', text: latestThinking.slice(0, 20000) });
        }
      }
    }
    return enrichedList;
  } catch { /* fall back to plain entries */ }
  return entries;
}

function parseAgyBrainFile(filePath, limit = 120) {
  const info = statSync(filePath);
  const tailLimit = 2 * 1024 * 1024;
  const tailStart = Math.max(0, info.size - tailLimit);
  let tailText = readFileSlice(filePath, tailStart, info.size - tailStart);
  if (tailStart > 0) {
    const firstNl = tailText.indexOf('\n');
    if (firstNl !== -1) tailText = tailText.slice(firstNl + 1);
  }

  const rows = [];
  for (const line of tailText.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }

  const entries = [];
  let latestModel = null;
  let lastToolEntries = [];
  for (const row of rows) {
    if (row?.type === 'USER_INPUT' && typeof row.content === 'string') {
      lastToolEntries = [];
      const reqMatch = row.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const rawText = reqMatch
        ? reqMatch[1]
        : row.content
            .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
            .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
      const text = rawText.trim();
      if (text) entries.push({ kind: 'message', role: 'user', text });
      continue;
    }
    if (row?.type === 'GENERIC' && typeof row.content === 'string' && lastToolEntries.length) {
      const targetTool = lastToolEntries.shift();
      const out = row.content.trim();
      if (targetTool && out && !targetTool.output) {
        targetTool.output = out.slice(0, 4000);
      }
      continue;
    }
    if (row?.type === 'PLANNER_RESPONSE') {
      if (typeof row.model === 'string' && row.model.trim()) latestModel = row.model.trim();
      const thinking = typeof row.thinking === 'string' ? row.thinking.trim() : '';
      if (thinking) {
        entries.push({ kind: 'thinking', role: 'assistant', text: thinking.slice(0, 20000) });
      }
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      lastToolEntries = [];
      for (const call of calls) {
        const d = agyToolDetail(call);
        const toolEntry = {
          kind: 'tool',
          name: String(call?.name || d.tool || 'tool'),
          state: row.status === 'DONE' ? 'completed' : 'running',
          detail: d.detail,
          label: d.summary || '',
          tool: d.tool,
          ...(d.oldText ? { oldText: d.oldText } : {}),
          ...(d.newText ? { newText: d.newText } : {}),
          ...(d.diff ? { diff: d.diff } : {}),
        };
        entries.push(toolEntry);
        lastToolEntries.push(toolEntry);
      }
      const content = typeof row.content === 'string' ? row.content.trim() : '';
      if (content) {
        entries.push({ kind: 'message', role: 'assistant', text: content });
      }
    }
  }

  return {
    entries: entries.slice(-limit),
    latestModel,
    limited: entries.length > limit,
  };
}

async function readAgyBrainTranscript(id, sessionOptions) {
  if (!existsSync(AGY_BRAIN_DIR)) return null;
  const overview = await getOverview().catch(() => null);
  const agent = overview?.agents?.find((item) => item.orcaSessionId === id || item.id === id) || null;
  if (agent && agent.agent !== 'antigravity') return null;

  const rawNeedles = [
    agent?.terminalHandle || '',
    extractAgyNeedle(agent?.prompt || ''),
    extractAgyNeedle(agent?.title || ''),
  ]
    .filter((n, idx, arr) => n && arr.indexOf(n) === idx)
    .map((n) => JSON.stringify(n).slice(1, -1));

  if (!rawNeedles.length) return null;

  const matchScore = (snap) => {
    let score = 0;
    for (const n of rawNeedles) {
      if (snap.userBlob.includes(n)) score += 2;
    }
    return score;
  };

  let matchedPath = null;
  const cachedPath = agySessionFileCache.get(id);
  if (cachedPath && existsSync(cachedPath)) {
    const snap = getAgyLogSnapshot(cachedPath);
    if (matchScore(snap) > 0) matchedPath = cachedPath;
  }

  if (!matchedPath) {
    const candidates = readdirSync(AGY_BRAIN_DIR)
      .map((convId) => {
        const full = join(AGY_BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
        if (existsSync(full)) return full;
        const compact = join(AGY_BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
        return existsSync(compact) ? compact : null;
      })
      .filter(Boolean)
      .map((f) => ({ f, m: statSync(f).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, 30);

    let bestScore = 0;
    for (const { f } of candidates) {
      try {
        const snap = getAgyLogSnapshot(f);
        const score = matchScore(snap);
        if (score > bestScore) {
          bestScore = score;
          matchedPath = f;
          agySessionFileCache.set(id, f);
          if (score >= rawNeedles.length * 2) break;
        }
      } catch {
        // skip unreadable candidate
      }
    }
  }

  if (!matchedPath) return null;
  const parsed = parseAgyBrainFile(matchedPath, 120);
  const hasRunningTool = parsed.entries.some(
    (entry) => entry.kind === 'tool' && /running|pending|in[_-]?progress|executing/i.test(String(entry.state || '')),
  );
  return {
    ok: true,
    orcaSessionId: id,
    kind: agent?.kind || 'terminal',
    agent: 'antigravity',
    source: 'agy-brain',
    state: hasRunningTool ? 'working' : agent?.state || null,
    model: sessionOptions?.model || parsed.latestModel || null,
    effort: sessionOptions?.effort || null,
    entries: parsed.entries,
    limited: parsed.limited,
    fetchedAt: new Date().toISOString(),
  };
}

function canonicalOrcaJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalOrcaJson).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalOrcaJson(v)}`)
    .join(',')}}`;
}

function callOrcaRuntimeSocket(method, params, timeoutMs = 8_000) {
  const userDataDir = process.env.ORCA_USER_DATA_PATH || join(homedir(), '.config', 'orca');
  const runtimeFile = join(userDataDir, 'orca-runtime.json');
  if (!existsSync(runtimeFile)) {
    return Promise.reject(new Error('Orca 런타임 소켓 정보를 찾지 못했습니다.'));
  }
  const rt = JSON.parse(readFileSync(runtimeFile, 'utf8'));
  const transport = (Array.isArray(rt.transports) ? rt.transports : [rt.transport]).find(
    (item) => item && item.kind === 'unix' && (item.endpoint || item.path),
  );
  const sockPath = transport?.endpoint || transport?.path;
  if (!sockPath || !rt.authToken) {
    return Promise.reject(new Error('Orca 런타임 소켓 경로 또는 인증 토큰이 없습니다.'));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const sock = createConnection(sockPath);
    const id = randomUUID();
    let buf = '';
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      if (err) rejectPromise(err);
      else resolvePromise(res);
    };
    const timer = setTimeout(() => finish(new Error('Orca 런타임 소켓 응답 시간 초과')), timeoutMs);
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ id, authToken: rt.authToken, method, params })}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) {
            finish(null, msg);
            return;
          }
        } catch {
          // wait for full line
        }
      }
    });
    sock.on('error', (err) => finish(err));
  });
}

async function setOrcaSessionOption(sessionId, key, value) {
  const fields = { key, value };
  const payloadFingerprint = createHash('sha256')
    .update(canonicalOrcaJson({ method: 'agentSession.setOption', sessionId, fields }))
    .digest('hex');
  const clientOperationId = `${Date.now()}-${randomUUID().replace(/-/g, '').toLowerCase()}`;
  const resp = await callOrcaRuntimeSocket('agentSession.setOption', {
    envelope: {
      sessionId,
      clientOperationId,
      expectedRuntimeFence: null,
      payloadFingerprint,
    },
    key,
    value,
  });
  if (!resp?.ok || resp?.result?.ok === false) {
    throw new Error(
      resp?.error?.message ||
        resp?.result?.refusal?.message ||
        `Orca 세션 옵션(${key})을 변경하지 못했습니다.`,
    );
  }
  return resp.result?.value?.options || { [key]: value };
}

async function setOrcaSessionModel({ sessionId, modelId }) {
  const id = String(sessionId || '').trim();
  const rawModel = String(modelId || '').trim();
  if (!/^[a-f0-9-]{20,64}$/i.test(id)) {
    throw new Error('유효한 Orca 세션 ID가 필요합니다.');
  }
  if (!rawModel) {
    throw new Error('변경할 모델 ID가 필요합니다.');
  }
  const match = rawModel.match(/^(.*?)[-:](low|medium|high|xhigh|max|ultra|minimal)$/i);
  const model = match ? match[1] : rawModel;
  const effort = match ? match[2].toLowerCase() : '';
  let options = await setOrcaSessionOption(id, 'model', model);
  if (effort) {
    try {
      options = await setOrcaSessionOption(id, 'effort', effort);
    } catch {
      // Some models do not expose an effort option; model change still succeeded.
    }
  }
  return {
    ok: true,
    sessionId: id,
    model: options?.model || model,
    effort: options?.effort || effort || null,
    options,
  };
}

async function readOrcaSessionOptions(sessionId) {
  try {
    const resp = await callOrcaRuntimeSocket('agentSession.options', { sessionId }, 2_500);
    const current = resp?.result?.options || resp?.result?.value?.options || null;
    if (current && typeof current === 'object') return current;
  } catch {
    // ignore
  }
  return null;
}

function stripUserEnvelope(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  const lines = text.split('\n');
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    if (/^─{3,}(?:\s*From:.*)?$/i.test(trimmed)) continue;
    if (/^Subject:\s*\[Desk\]/i.test(trimmed)) continue;
    if (/^\[Reply:\s*orca orchestration reply\b/i.test(trimmed)) continue;
    if (/^\[Agent Desk 공통 지시.*\]\s*[-—:]*\s*$/i.test(trimmed)) continue;
    if (/^\[(?:진행 지시|Agent Desk 지시):.*\]\s*$/i.test(trimmed)) continue;
    if (/^\[(워커|코디네이터|지휘자)\s*역할\]\s*$/i.test(trimmed)) continue;
    const attachMatch = trimmed.match(/^첨부 파일:\s*(.+)$/);
    if (attachMatch) {
      const fileName = attachMatch[1].trim().split('/').pop() || attachMatch[1].trim();
      kept.push(`[첨부: ${fileName}]`);
      continue;
    }
    kept.push(line);
  }
  while (kept[0] === '') kept.shift();
  while (kept[kept.length - 1] === '') kept.pop();
  return kept.join('\n').trim() || text;
}

const transcriptCache = new Map();
const transcriptInflight = new Map();

async function readTranscript(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!/^[a-f0-9-]{20,64}$/i.test(id)) {
    throw new Error('세션 ID가 올바르지 않습니다.');
  }
  const cached = transcriptCache.get(id);
  if (cached && Date.now() - cached.at < 150) return cached.data;
  const inflight = transcriptInflight.get(id);
  if (inflight) return inflight;

  const task = computeReadTranscript(id)
    .then((data) => {
      transcriptCache.set(id, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      transcriptInflight.delete(id);
    });
  transcriptInflight.set(id, task);
  return task;
}

async function computeReadTranscript(id) {
  const [raw, sessionOptions] = await Promise.all([
    runOrca(['agent', 'read', `orca_session_id:${id}`, '--limit', '100', '--json'], 30_000).catch((err) => {
      if (/can't read antigravity transcripts/i.test(String(err?.message || err))) {
        return { __agyUnsupported: true, error: err };
      }
      throw err;
    }),
    readOrcaSessionOptions(id),
  ]);
  if (raw?.__agyUnsupported) {
    const brainTranscript = await readAgyBrainTranscript(id, sessionOptions);
    if (brainTranscript) return brainTranscript;
    throw raw.error;
  }
  const data = raw?.result || raw;
  const rawEntries =
    data?.agent === 'antigravity' && Array.isArray(data?.entries)
      ? enrichAgyTools(data.entries, data?.state || '', id)
      : Array.isArray(data?.entries)
        ? data.entries
        : [];
  const entries = rawEntries.map((entry) =>
    entry.kind === 'message' && entry.role === 'user' && typeof entry.text === 'string'
      ? { ...entry, text: stripUserEnvelope(entry.text) }
      : entry,
  );
  // Orca can report the agent as done between an inference step and its tool
  // execution. A tool that is still running means the turn is not done.
  const hasRunningTool = entries.some(
    (entry) =>
      entry.kind === 'tool' &&
      /running|pending|in[_-]?progress|executing/i.test(String(entry.state || '')),
  );
  return {
    ok: true,
    orcaSessionId: id,
    kind: data?.kind || null,
    agent: data?.agent || null,
    source: data?.source || 'transcript',
    state: hasRunningTool ? 'working' : data?.state || null,
    model: sessionOptions?.model || data?.model || null,
    effort: sessionOptions?.effort || data?.effort || null,
    entries,
    limited: Boolean(data?.limited),
    fetchedAt: new Date().toISOString(),
  };
}

function attachmentName(value, fallback = 'attachment') {
  const raw = basename(String(value || '').replace(/\\/g, '/'))
    .replace(/[^\p{L}\p{N}._()\[\] -]/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 120);
  return raw || fallback;
}

function saveAttachment(bytes, name) {
  if (!bytes.length) throw new Error('빈 파일은 저장할 수 없습니다.');
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new Error('파일은 20MB 이하만 전송할 수 있습니다.');
  }
  mkdirSync(ATTACHMENT_DIR, { recursive: true });
  const safeName = attachmentName(name);
  const target = join(ATTACHMENT_DIR, `${randomUUID()}-${safeName}`);
  writeFileSync(target, bytes, { mode: 0o600 });
  return { ok: true, path: target, name: safeName, size: bytes.length };
}

function decodeAttachmentData(value) {
  const raw = String(value || '');
  const payload = raw.includes(',') && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
  if (!payload) throw new Error('파일 데이터가 없습니다.');
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.length) throw new Error('파일 데이터를 해석하지 못했습니다.');
  return bytes;
}

async function downloadAttachment(urlValue, name) {
  let url;
  try {
    url = new URL(String(urlValue || ''));
  } catch {
    throw new Error('올바른 파일 URL이 아닙니다.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('http 또는 https URL만 지원합니다.');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  if (!response.ok) throw new Error(`파일 다운로드 실패 (${response.status})`);
  const length = Number(response.headers.get('content-length')) || 0;
  if (length > MAX_ATTACHMENT_BYTES) throw new Error('파일은 20MB 이하만 전송할 수 있습니다.');
  const bytes = Buffer.from(await response.arrayBuffer());
  const disposition = response.headers.get('content-disposition') || '';
  const headerName = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i)?.[1];
  const urlName = decodeURIComponent(url.pathname.split('/').pop() || '');
  return saveAttachment(bytes, name || headerName || urlName || 'download');
}

async function createAttachment(body) {
  if (typeof body?.url === 'string' && body.url.trim()) {
    return downloadAttachment(body.url.trim(), body?.name);
  }
  if (typeof body?.data === 'string' && body.data.trim()) {
    return saveAttachment(decodeAttachmentData(body.data), body?.name);
  }
  throw new Error('파일 데이터 또는 URL이 필요합니다.');
}

async function sendTerminalMessage(body) {
  const handle = typeof body?.handle === 'string' ? body.handle.trim() : '';
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const focusComposer = body?.focus !== false;
  const waitForSubmit = body?.waitSubmit !== false;
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('메시지를 보낼 터미널 핸들이 올바르지 않습니다.');
  }
  if (!text) throw new Error('보낼 메시지를 입력해 주세요.');
  if (text.length > 2_000) throw new Error('메시지는 2,000자 이하로 입력해 주세요.');
  if (!text.startsWith('/')) terminalSentPrompt.set(handle, text);
  let outboundText = text;
  if (!text.startsWith('/') && !terminalRuleSent.has(handle)) {
    terminalRuleSent.add(handle);
    outboundText = `${text}\n\n${TERMINAL_INLINE_RULE}`;
  }
  // Freebuff's TUI can keep its draft even when the PTY receives Enter. A
  // mouse event restores the composer focus; without it text goes into the
  // draft but the agent never starts a turn. Plain shell terminals must not
  // receive mouse escape bytes.
  if (focusComposer) {
    await runOrca(
      [
        'terminal',
        'send',
        '--terminal',
        handle,
        '--text',
        '\u001b[<0;20;24M\u001b[<0;20;24m',
        '--json',
      ],
      10_000,
    );
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }

  const args = ['terminal', 'send', '--terminal', handle, '--text', outboundText, '--enter'];
  if (waitForSubmit) args.push('--wait-submit', '2');
  args.push('--json');
  const result = await runOrca(args, 30_000);
  return { ok: true, handle, result };
}

async function sendTerminalKey(body) {
  const handle = typeof body?.handle === 'string' ? body.handle.trim() : '';
  const key = typeof body?.key === 'string' ? body.key.trim() : '';
  const keys = {
    up: '\u001b[A',
    down: '\u001b[B',
    left: '\u001b[D',
    right: '\u001b[C',
    enter: '\r',
    escape: '\u001b',
    tab: '\t',
  };
  const text = keys[key];
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('키를 보낼 터미널 핸들이 올바르지 않습니다.');
  }
  if (!text) throw new Error('지원하지 않는 키입니다.');
  await runOrca(['terminal', 'send', '--terminal', handle, '--text', text, '--json'], 15_000);
  return { ok: true, handle, key };
}

async function interruptTerminal(body) {
  const handle = typeof body?.handle === 'string' ? body.handle.trim() : '';
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('중단할 터미널 핸들이 올바르지 않습니다.');
  }
  await runOrca(['terminal', 'send', '--terminal', handle, '--text', '\u0003', '--json'], 20_000);
  return { ok: true, handle };
}

async function createWorktreeTerminal(body) {
  const worktree = await resolveWorktreePath(body?.path);
  const requestedTitle = typeof body?.title === 'string' ? body.title.trim().slice(0, 80) : '';
  const title = requestedTitle || `Shell · ${worktree.displayName || 'worktree'}`;
  const result = await runOrca(
    [
      'terminal',
      'create',
      '--worktree',
      `path:${worktree.path}`,
      '--title',
      title,
      '--json',
    ],
    120_000,
  );
  const terminal = result?.terminal || result;
  const handle = terminal?.handle || result?.handle || '';
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('터미널을 만들었지만 핸들을 확인하지 못했습니다.');
  }
  invalidateOverview();
  return {
    ok: true,
    handle,
    title,
    path: worktree.path,
    terminal,
    overview: await getOverview(true),
  };
}

async function closeTerminal(body) {
  const handle = typeof body?.handle === 'string' ? body.handle.trim() : '';
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('종료할 터미널 핸들이 올바르지 않습니다.');
  }
  await runOrca(['terminal', 'close', '--terminal', handle, '--json'], 30_000);
  invalidateOverview();
  return { ok: true, handle, overview: await getOverview(true) };
}

async function continueFreebuff(body) {
  const worktree = await resolveWorktreePath(body?.path);
  const previousHandle = typeof body?.handle === 'string' ? body.handle.trim() : '';
  const requestedChat = typeof body?.chatId === 'string' ? body.chatId.trim() : '';
  let warning = null;
  let chatId = '';

  // Passing no id lets Freebuff pick a recent conversation globally, which can
  // open the wrong worktree's chat (or start fresh). Pin the requested chat to
  // this worktree before opening `--continue`.
  if (requestedChat) {
    chatId = findFreebuffChat(freebuffProjectDirForPath(worktree.path), requestedChat).chatId;
  }

  // A dead Freebuff terminal often cannot be closed cleanly. Continue anyway:
  // the important half is opening `--continue` in the same worktree.
  if (/^term_[a-zA-Z0-9-]+$/.test(previousHandle)) {
    try {
      await runOrca(['terminal', 'close', '--terminal', previousHandle, '--json'], 30_000);
      invalidateOverview();
    } catch (error) {
      warning = `이전 터미널 종료 경고: ${errorMessage(error)}`;
    }
  }

  const title = `Freebuff continue · ${worktree.displayName || 'worktree'}`;
  const command = chatId ? `freebuff --continue ${chatId}` : 'freebuff --continue';
  const result = await runOrca(
    [
      'terminal',
      'create',
      '--worktree',
      `path:${worktree.path}`,
      '--title',
      title,
      '--command',
      command,
      '--json',
    ],
    120_000,
  );
  const terminal = result?.terminal || result;
  const handle = terminal?.handle || result?.handle || '';
  if (!/^term_[a-zA-Z0-9-]+$/.test(handle)) {
    throw new Error('이어서 열 터미널의 핸들을 확인하지 못했습니다.');
  }
  invalidateOverview();
  return {
    ok: true,
    handle,
    previousHandle: previousHandle || null,
    chatId: chatId || null,
    title,
    path: worktree.path,
    warning,
    terminal,
    overview: await getOverview(true),
  };
}

function readFreebuffCredentials() {
  if (!existsSync(CREDENTIALS_PATH)) return null;
  try {
    const parsed = JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8'));
    const account = parsed?.default;
    if (!account?.authToken) return null;
    return {
      token: account.authToken,
      fingerprintId: account.fingerprintId || 'cli-usage',
    };
  } catch {
    return null;
  }
}

async function fetchJson(url, init, timeout = 15_000) {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text.slice(0, 300);
  }
  return { response, body };
}

async function buildUsage() {
  const credentials = readFreebuffCredentials();
  if (!credentials) {
    return {
      ok: false,
      configured: false,
      error: 'Freebuff CLI 로그인을 찾지 못했습니다. 터미널에서 freebuff login을 실행해 주세요.',
      fetchedAt: new Date().toISOString(),
    };
  }

  const headers = {
    Authorization: `Bearer ${credentials.token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'agent-web-desk/0.1',
  };

  const [subscriptionResult, usageResult] = await Promise.all([
    fetchJson(`${FREEBUFF_BASE}/api/user/subscription`, {
      method: 'GET',
      headers,
    }).catch((error) => ({ response: null, body: null, error })),
    fetchJson(`${FREEBUFF_BASE}/api/v1/usage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fingerprintId: credentials.fingerprintId }),
    }).catch((error) => ({ response: null, body: null, error })),
  ]);

  if (!usageResult.response?.ok) {
    const detail =
      usageResult.body?.error ||
      usageResult.error?.message ||
      `Freebuff 사용량 응답 ${usageResult.response?.status || '없음'}`;
    return {
      ok: false,
      configured: true,
      error: String(detail),
      fetchedAt: new Date().toISOString(),
    };
  }

  const subscription = subscriptionResult.response?.ok ? subscriptionResult.body : null;
  const usage = usageResult.body || {};
  return {
    ok: true,
    configured: true,
    plan: subscription?.hasSubscription ? 'paid' : 'free',
    hasSubscription: Boolean(subscription?.hasSubscription),
    fallbackToALaCarte: Boolean(subscription?.fallbackToALaCarte),
    apiCredits: {
      remaining: Number(usage.remainingBalance) || 0,
      usage: Number(usage.usage) || 0,
      breakdown: usage.balanceBreakdown || {},
      nextResetAt: usage.next_quota_reset || null,
      autoTopupEnabled: Boolean(usage.autoTopupEnabled),
    },
    planHoursAvailable: false,
    note:
      'Freebuff의 일일·5일·월간 시간 한도는 CLI 공개 API가 제공하지 않습니다. 여기서는 실제 API 크레딧과 플랜 상태만 표시합니다.',
    fetchedAt: new Date().toISOString(),
  };
}

async function getUsage(force = false) {
  const now = Date.now();
  if (!force && usageCache && now - usageCacheAt < 60_000) return usageCache;
  if (usageInflight) return usageInflight;

  usageInflight = buildUsage()
    .then((usage) => {
      usageCache = usage;
      usageCacheAt = Date.now();
      return usage;
    })
    .finally(() => {
      usageInflight = null;
    });

  return usageInflight;
}

function makeSlug(prompt, index) {
  const ascii = String(prompt || '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join('-')
    .toLowerCase();
  const stamp = Date.now().toString(36).slice(-5);
  return `${(ascii || 'parallel').slice(0, 22)}-${stamp}-${index + 1}`;
}

function launchHandle(result) {
  const launch = result?.launch || result?.agentLaunch || result || {};
  const handle =
    launch?.outcome?.handle ||
    launch?.handle ||
    result?.agentTerminalHandle ||
    result?.terminalHandle ||
    null;
  if (handle && !terminalLaunchAt.has(handle)) {
    terminalLaunchAt.set(handle, Date.now() - 2000);
  }
  return handle;
}

function launchWorktreeId(result) {
  return (
    result?.worktree?.worktreeId ||
    result?.worktree?.id ||
    result?.worktreeId ||
    null
  );
}

function launchWorktreePath(result) {
  return (
    result?.worktree?.path ||
    result?.result?.worktree?.path ||
    result?.worktreePath ||
    null
  );
}

function launchKind(result) {
  const launch = result?.launch || result?.agentLaunch || result || {};
  return launch?.outcome?.kind || launch?.kind || result?.kind || null;
}

function launchSessionId(result) {
  const launch = result?.launch || result?.agentLaunch || result || {};
  const direct =
    launch?.outcome?.orcaSessionId ||
    launch?.outcome?.sessionId ||
    launch?.orcaSessionId ||
    launch?.sessionId ||
    result?.orcaSessionId ||
    result?.sessionId ||
    null;
  if (direct) return direct;
  // A chat launch may expose its structured-session handle instead of an id.
  const handle = launch?.outcome?.handle || launch?.handle;
  const chatLaunch =
    String(launch?.outcome?.kind || launch?.kind || '')
      .toLowerCase()
      .includes('chat') || launch?.outcome?.surface === 'chat';
  if (chatLaunch && typeof handle === 'string') {
    return handle.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i)?.[0] || null;
  }
  return null;
}

function launchSurface(agent) {
  return agent === 'antigravity' || agent === 'codex' || agent === 'claude'
    ? 'chat'
    : 'terminal';
}

function cleanModel(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  if (model.length > 120) throw new Error('모델 ID가 너무 깁니다.');
  return model;
}

async function launchOne({ worktree, agent, prompt, isolate, model, index, role }) {
  const promptArgs = prompt ? ['--prompt', prompt] : [];
  const surface = launchSurface(agent);
  const repoSelector = worktree.repoId ? `id:${worktree.repoId}` : `path:${worktree.path}`;
  const createArgs = [
    'worktree',
    'create',
    '--name',
    makeSlug(prompt, index),
    '--repo',
    repoSelector,
    '--setup',
    'skip',
    '--no-parent',
  ];

  // OpenCode rejects --model while creating a brand-new worktree. Create the
  // checkout first, then launch the agent in that existing worktree with the
  // requested model. Other agents can still use the one-step path.
  if (isolate && model && agent === 'opencode') {
    const createResult = await runOrca([...createArgs, '--json'], 120_000);
    const createdPath = launchWorktreePath(createResult);
    if (!createdPath) {
      throw new Error('새 워크트리는 만들었지만 경로를 확인하지 못해 모델을 적용한 에이전트를 시작하지 못했습니다.');
    }
    const launchResult = await runOrca(
      [
        'agent',
        'launch',
        '--agent',
        agent,
        '--worktree',
        `path:${createdPath}`,
        ...promptArgs,
        '--surface',
        surface,
        '--model',
        model,
        '--json',
      ],
      120_000,
    );
    return {
      ok: true,
      index,
      role,
      agent,
      path: createdPath,
      isolate,
      handle: launchHandle(launchResult),
      sessionId: launchSessionId(launchResult),
      kind: launchKind(launchResult),
      surface,
      worktreeId: launchWorktreeId(createResult) || launchWorktreeId(launchResult),
      result: { create: createResult, launch: launchResult },
    };
  }

  const args = isolate
    ? [...createArgs, '--agent', agent, ...promptArgs, '--surface', surface]
    : [
        'agent',
        'launch',
        '--agent',
        agent,
        '--worktree',
        `path:${worktree.path}`,
        ...promptArgs,
        '--surface',
        surface,
      ];
  if (model) {
    const effMatch =
      (agent === 'claude' || agent === 'codex') &&
      model.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    if (effMatch) {
      args.push('--model', effMatch[1], '--effort', effMatch[2].toLowerCase());
    } else {
      args.push('--model', model);
    }
  }
  args.push('--json');

  const result = await runOrca(args, 120_000);
  return {
    ok: true,
    index,
    role,
    agent,
    path: worktree.path,
    isolate,
    handle: launchHandle(result),
    sessionId: launchSessionId(result),
    kind: launchKind(result),
    surface,
    worktreeId: launchWorktreeId(result) || (isolate ? null : worktree.id),
    result,
  };
}

async function launchAgents(body) {
  const path = typeof body?.path === 'string' ? body.path.trim() : '';
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  const requestedAgent = typeof body?.agent === 'string' ? body.agent : 'freebuff';
  const allowedAgents = new Set(['freebuff', 'opencode', 'antigravity', 'gemini', 'claude', 'codex']);
  const agent = allowedAgents.has(requestedAgent) ? requestedAgent : 'freebuff';
  const blank = Boolean(body?.blank);
  const count = blank ? 1 : Math.max(1, Math.min(6, Number(body?.count) || 1));
  const isolate = body?.isolate !== false;
  const team = blank ? false : body?.team !== false;
  const workerModel = cleanModel(body?.workerModel);
  const coordinatorModel = cleanModel(body?.coordinatorModel);

  if (!path) throw new Error('작업할 워크트리를 선택해 주세요.');
  if (!prompt && !blank) throw new Error('에이전트에 보낼 작업을 입력해 주세요.');
  if (prompt.length > 4000) throw new Error('작업은 4,000자 이하로 입력해 주세요.');

  const overview = await getOverview(true);
  const worktree = overview.worktrees.find((item) => item.path === path);
  if (!worktree) {
    throw new Error('선택한 워크트리를 Orca에서 찾지 못했습니다. 새로고침 후 다시 시도해 주세요.');
  }

  // In team mode the app opens only one coordinator session. The worker
  // headcount is passed in the coordinator prompt; the coordinator opens and
  // manages any worker sessions it actually needs.
  let coordinator = null;
  let coordinatorTarget = '';
  if (team) {
    const workerSurface = launchSurface(agent);
    const workerTarget =
      workerSurface === 'chat' ? 'orca_session_id:<세션 ID>' : '<terminal handle>';
    const coordinatorPrompt = `[코디네이터 역할]\n${COMMON_RULES}\n\n너는 ${worktree.path} 워크트리의 최종 코디네이터다. 다른 코디네이터에게 보고하지 말고, 워커 취합 후 사용자에게 직접 결과를 보고해. 앱이 같은 워크트리에 워커 ${count}명을 함께 띄운다. 작업을 ${count}명이 나눠 맡을 수 있는 범위로 설계하고, 각 범위의 담당·완료 조건·검증 방법을 정한 뒤 실행과 취합을 지휘해.\n워커 세션은 \`orca agent list --worktree path:${worktree.path} --json\`으로 확인하고, ${workerSurface === 'chat' ? '`orca_session_id:<id>` 형식으로' : 'terminal handle을'} \`orca orchestration send --to ${workerTarget} --subject \"...\" --body \"...\" --type status --json\`의 대상으로 넣어 지휘해. 직접 파일을 수정하기보다 분배·검증·취합에 집중해.\n\n[전체 작업]\n${prompt}`;
    try {
      coordinator = await launchOne({
        worktree,
        agent,
        prompt: coordinatorPrompt,
        isolate,
        model: coordinatorModel,
        index: 0,
        role: 'coordinator',
      });
      if (coordinator?.ok) {
        coordinatorTarget = coordinator.sessionId
          ? `orca_session_id:${coordinator.sessionId}`
          : coordinator.handle || '';
      }
    } catch (error) {
      coordinator = {
        ok: false,
        index: 0,
        role: 'coordinator',
        agent,
        path: worktree.path,
        isolate,
        error: errorMessage(error),
      };
    }
  }

  const workerPrompt = blank
    ? ''
    : team
      ? `[워커 역할]\n${COMMON_RULES}\n\n${coordinatorTarget ? `이 팀(${worktree.path})의 코디네이터는 ${coordinatorTarget} 이다. 보고·완료·막힘은 반드시 \`orca orchestration send --to ${coordinatorTarget} --subject "..." --body "..." --type status --json\`으로만 보내고, 다른 세션이나 다른 워크트리의 코디네이터에게 보내지 마.` : `같은 워크트리(${worktree.path})의 코디네이터에게만 보고하고 다른 워크트리의 코디네이터에게 보내지 마.`} 직접 작업을 시작하지 말고 코디네이터가 지시하면 그때 진행해.`
      : agentPrompt(prompt);
  const workerLaunches = count;
  const launches = [];
  for (let index = 0; index < workerLaunches; index += 1) {
    try {
      launches.push(
        await launchOne({
          worktree,
          agent,
          prompt: workerPrompt,
          isolate,
          model: workerModel,
          index,
          role: 'worker',
        }),
      );
    } catch (error) {
      launches.push({
        ok: false,
        index,
        role: 'worker',
        agent,
        path: worktree.path,
        isolate,
        error: errorMessage(error),
      });
    }

    if (index < count - 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 350));
    }
  }

  invalidateOverview();
  await new Promise((resolveSleep) => setTimeout(resolveSleep, 700));
  let refreshed = null;
  try {
    refreshed = await getOverview(true);
  } catch {
    // The launches still succeeded; the UI can retry the overview.
  }

  return {
    ok: launches.some((launch) => launch.ok) || Boolean(coordinator?.ok),
    launches,
    coordinator,
    team,
    overview: refreshed,
  };
}

async function removeWorktree(body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!id) throw new Error('삭제할 워크트리를 선택해 주세요.');
  await runOrca(
    ['worktree', 'rm', '--worktree', `id:${id}`, '--force', '--json'],
    60_000,
  );
  invalidateOverview();
  return { ok: true, overview: await getOverview(true) };
}

async function hideProject(body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!id) throw new Error('숨길 프로젝트를 선택해 주세요.');
  await runOrca(['repo', 'hide', '--repo', `id:${id}`, '--json'], 30_000);
  invalidateOverview();
  return { ok: true, overview: await getOverview(true) };
}

async function addProject(body) {
  const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
  if (!rawPath) throw new Error('프로젝트 경로를 입력해 주세요.');
  if (!isAbsolute(rawPath)) throw new Error('절대 경로를 입력해 주세요.');
  if (rawPath.length > 512) throw new Error('경로가 너무 깁니다.');

  const path = resolve(rawPath);
  if (path === '/' || path === resolve(homedir())) {
    throw new Error('홈 디렉터리나 루트 전체는 프로젝트로 추가할 수 없습니다.');
  }
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new Error('그 경로에 폴더가 없습니다.');
  }

  const kind = existsSync(join(path, '.git')) ? 'git' : 'folder';
  const result = await runOrca(['repo', 'add', '--path', path, '--kind', kind, '--json']);
  invalidateOverview();
  return {
    ok: true,
    path,
    kind,
    result,
    overview: await getOverview(true),
  };
}

const CPU_SAMPLE_WINDOW_MS = 10_000;
let cpuSample = null;

function readCpuTimes() {
  try {
    let overall = null;
    const cores = [];
    for (const line of readFileSync('/proc/stat', 'utf8').split('\n')) {
      const match = /^(cpu\d*)\s+(.+)$/.exec(line);
      if (!match) continue;
      const values = match[2]
        .trim()
        .split(/\s+/)
        .map((value) => Number(value) || 0);
      const entry = {
        idle: (values[3] || 0) + (values[4] || 0),
        total: values.reduce((sum, value) => sum + value, 0),
      };
      if (match[1] === 'cpu') overall = entry;
      else cores.push(entry);
    }
    if (overall && cores.length) return { overall, cores };
  } catch {
    // /proc/stat is Linux-only; fall back to os.cpus() below.
  }
  const cores = osCpus().map((core) => ({
    idle: core.times.idle,
    total: Object.values(core.times).reduce((sum, value) => sum + value, 0),
  }));
  const overall = cores.reduce(
    (acc, core) => ({ idle: acc.idle + core.idle, total: acc.total + core.total }),
    { idle: 0, total: 0 },
  );
  return { overall, cores };
}

function cpuDelta(current, previous) {
  if (!previous) return 0;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (1 - idle / total) * 100));
}

function percent(part, total) {
  if (!total) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

function readMemoryInfo() {
  const info = {};
  try {
    for (const line of readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const match = /^([A-Za-z_]+):\s+(\d+)\s*kB$/.exec(line);
      if (match) info[match[1]] = Number(match[2]) * 1024;
    }
  } catch {
    // Non-Linux hosts fall back to os totals.
  }
  const total = info.MemTotal || osTotalmem();
  const free = info.MemFree ?? osFreemem();
  const available = info.MemAvailable ?? free;
  const used = Math.max(0, total - available);
  const cached = (info.Cached || 0) + (info.SReclaimable || 0);
  const buffers = info.Buffers || 0;
  const swapTotal = info.SwapTotal || 0;
  const swapFree = info.SwapFree || 0;
  return {
    memory: {
      total,
      used,
      free,
      available,
      cached,
      buffers,
      percent: percent(used, total),
    },
    swap: {
      total: swapTotal,
      used: Math.max(0, swapTotal - swapFree),
      free: swapFree,
      percent: percent(swapTotal - swapFree, swapTotal),
    },
  };
}

async function readProcessList(limit = 80) {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,ppid=,pcpu=,pmem=,rss=,stat=,etime=,comm=,args='],
      { timeout: 4_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const all = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const [pid, ppid, cpu, mem, rss, stat, etime, comm] = parts;
        return {
          pid: Number(pid),
          ppid: Number(ppid),
          cpu: Number(cpu) || 0,
          mem: Number(mem) || 0,
          rss: (Number(rss) || 0) * 1024,
          stat: stat || '',
          etime: etime || '',
          command: comm || '',
          args: parts.slice(8).join(' ') || comm || '',
        };
      })
      .filter((item) => Number.isFinite(item.pid))
      .sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
    return { total: all.length, processes: all.slice(0, limit) };
  } catch {
    return { total: 0, processes: [] };
  }
}

const NET_SAMPLE_WINDOW_MS = 15_000;
let netSample = null;

function readNetCounters() {
  const counters = [];
  try {
    for (const line of readFileSync('/proc/net/dev', 'utf8').split('\n')) {
      const match = /^\s*([^:]+):\s*(.+)$/.exec(line);
      if (!match) continue;
      const name = match[1].trim();
      if (!name || name === 'lo') continue;
      const values = match[2]
        .trim()
        .split(/\s+/)
        .map((value) => Number(value) || 0);
      counters.push({
        name,
        rx: values[0] || 0,
        rxPackets: values[1] || 0,
        rxErrors: values[2] || 0,
        tx: values[8] || 0,
        txPackets: values[9] || 0,
        txErrors: values[10] || 0,
      });
    }
  } catch {
    // Non-Linux hosts fall back to address-only interfaces below.
  }
  return counters;
}

function readNetMeta(name) {
  const read = (suffix) => {
    try {
      return readFileSync(join('/sys/class/net', name, suffix), 'utf8').trim();
    } catch {
      return '';
    }
  };
  const speed = Number(read('speed'));
  const mtu = Number(read('mtu'));
  return {
    state: read('operstate') || 'unknown',
    speedMbps: Number.isFinite(speed) && speed > 0 ? speed : null,
    mtu: Number.isFinite(mtu) && mtu > 0 ? mtu : null,
  };
}

function readDefaultRoute() {
  try {
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 8) continue;
      if (parts[1] !== '00000000' || parts[7] !== '00000000') continue;
      const value = Number.parseInt(parts[2], 16);
      const gateway = Number.isFinite(value)
        ? [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255].join('.')
        : null;
      return { name: parts[0], gateway };
    }
  } catch {
    // /proc/net/route is Linux-only.
  }
  return { name: null, gateway: null };
}

function countConnections() {
  let established = 0;
  let listening = 0;
  let total = 0;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const lines = readFileSync(file, 'utf8').split('\n').slice(1).filter(Boolean);
      for (const line of lines) {
        const state = line.trim().split(/\s+/)[3];
        if (!state) continue;
        total += 1;
        if (state === '01') established += 1;
        else if (state === '0A') listening += 1;
      }
    } catch {
      // tcp6 is optional.
    }
  }
  return { total, established, listening };
}

function readNetworkSnapshot() {
  const at = Date.now();
  let counters = readNetCounters();
  const addresses = osNetworkInterfaces();
  if (!counters.length) {
    counters = Object.keys(addresses)
      .filter((name) => name !== 'lo')
      .map((name) => ({
        name,
        rx: 0,
        tx: 0,
        rxPackets: 0,
        txPackets: 0,
        rxErrors: 0,
        txErrors: 0,
      }));
  }
  const previous =
    netSample && at - netSample.at > 0 && at - netSample.at <= NET_SAMPLE_WINDOW_MS
      ? netSample
      : null;
  const seconds = previous ? Math.max(1, (at - previous.at) / 1000) : 0;
  const route = readDefaultRoute();
  const interfaces = counters
    .filter((counter) => !/^(veth|br-|docker|cni|virbr|lo)/.test(counter.name))
    .map((counter) => {
      const before = previous?.counters.find((item) => item.name === counter.name) || null;
      const meta = readNetMeta(counter.name);
      const external = (addresses[counter.name] || []).filter((entry) => !entry.internal);
      return {
        name: counter.name,
        address:
          external.find((entry) => entry.family === 'IPv4')?.address ||
          external[0]?.address ||
          null,
        addresses: external.map((entry) => entry.address),
        state: meta.state,
        speedMbps: meta.speedMbps,
        mtu: meta.mtu,
        rx: counter.rx,
        tx: counter.tx,
        rxPerSec: before ? Math.max(0, Math.round((counter.rx - before.rx) / seconds)) : 0,
        txPerSec: before ? Math.max(0, Math.round((counter.tx - before.tx) / seconds)) : 0,
        rxErrors: counter.rxErrors,
        txErrors: counter.txErrors,
      };
    })
    .filter((item) => item.state === 'up' || item.address || item.rx > 0 || item.tx > 0);
  interfaces.sort((a, b) => {
    if (a.name === route.name) return -1;
    if (b.name === route.name) return 1;
    return b.rxPerSec + b.txPerSec - (a.rxPerSec + a.txPerSec);
  });
  netSample = { at, counters };
  const totals = interfaces.reduce(
    (acc, item) => ({
      rx: acc.rx + item.rx,
      tx: acc.tx + item.tx,
      rxPerSec: acc.rxPerSec + item.rxPerSec,
      txPerSec: acc.txPerSec + item.txPerSec,
    }),
    { rx: 0, tx: 0, rxPerSec: 0, txPerSec: 0 },
  );
  return {
    defaultInterface: route.name,
    gateway: route.gateway,
    ...totals,
    connections: countConnections(),
    interfaces,
  };
}

async function machineSnapshot() {
  const sampledAt = Date.now();
  let current = readCpuTimes();
  let previous =
    cpuSample && sampledAt - cpuSample.at <= CPU_SAMPLE_WINDOW_MS ? cpuSample.times : null;
  if (!previous) {
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 220));
    current = readCpuTimes();
  }
  cpuSample = { at: Date.now(), times: current };
  const cores = current.cores.map((core, index) => ({
    index,
    usage: Math.round(cpuDelta(core, previous.cores[index]) * 10) / 10,
  }));
  const cpu = Math.round(cpuDelta(current.overall, previous.overall) * 10) / 10;
  const memory = readMemoryInfo();
  const network = readNetworkSnapshot();
  const processList = await readProcessList();
  const cpuInfo = osCpus()[0];
  return {
    ok: true,
    host: hostname(),
    platform: process.platform,
    arch: process.arch,
    cpuModel: (cpuInfo?.model || 'CPU').trim(),
    cores,
    cpu,
    load: osLoadavg().map((value) => Math.round(value * 100) / 100),
    uptime: Math.round(osUptime()),
    memory: memory.memory,
    swap: memory.swap,
    network,
    processCount: processList.total,
    processes: processList.processes,
    fetchedAt: new Date().toISOString(),
  };
}

async function route(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const path = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && path === '/health') {
    json(res, 200, {
      ok: true,
      host: hostname(),
      orca: true,
      freebuffConfigured: Boolean(readFreebuffCredentials()),
      cwd: process.cwd(),
    });
    return;
  }

  if (method === 'GET' && path === '/system') {
    try {
      json(res, 200, await machineSnapshot());
    } catch (error) {
      json(res, 200, {
        ok: false,
        error: errorMessage(error),
        cores: [],
        processes: [],
        fetchedAt: new Date().toISOString(),
      });
    }
    return;
  }

  if (method === 'GET' && path === '/overview') {
    try {
      json(res, 200, await getOverview(url.searchParams.get('refresh') === '1'));
    } catch (error) {
      json(res, 502, { ok: false, error: errorMessage(error), projects: [], worktrees: [], agents: [] });
    }
    return;
  }

  if (method === 'GET' && path === '/usage') {
    try {
      json(res, 200, await getUsage(url.searchParams.get('refresh') === '1'));
    } catch (error) {
      json(res, 200, {
        ok: false,
        configured: Boolean(readFreebuffCredentials()),
        error: errorMessage(error),
        fetchedAt: new Date().toISOString(),
      });
    }
    return;
  }

  if (method === 'GET' && path === '/messages') {
    try {
      json(res, 200, await messagePayload());
    } catch (error) {
      json(res, 502, { ok: false, messages: [], error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/messages') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await sendDeskMessage(body));
    } catch (error) {
      json(res, 400, { ok: false, messages: [], error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/github/commit') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await commitAndPush(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/github') {
    try {
      const worktree = await resolveWorktreePath(url.searchParams.get('path'));
      json(res, 200, await githubInfo(worktree));
    } catch (error) {
      json(res, 502, { ok: false, connected: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/worktree/diff') {
    try {
      const worktree = await resolveWorktreePath(url.searchParams.get('path'));
      json(res, 200, await worktreeFilesAndDiffs(worktree));
    } catch (error) {
      json(res, 502, { ok: false, files: [], diffs: [], error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/github/run') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const worktree = await resolveWorktreePath(body.path);
      const workflowId = String(body.workflowId || '').trim();
      const ref = String(body.ref || worktree.branch || '').trim();
      if (!workflowId) throw new Error('실행할 워크플로를 선택해 주세요.');
      if (!ref) throw new Error('실행할 브랜치를 찾지 못했습니다.');
      await runCommand('gh', ['workflow', 'run', workflowId, '--ref', ref], {
        cwd: worktree.path,
        timeout: 30_000,
      });
      json(res, 200, {
        ok: true,
        workflowId,
        ref,
        message: `${ref} 브랜치에서 워크플로를 시작했습니다.`,
      });
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/instructions') {
    try {
      const worktree = await resolveWorktreePath(url.searchParams.get('path'));
      json(res, 200, readInstructions(worktree));
    } catch (error) {
      json(res, 404, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'PUT' && path === '/instructions') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const worktree = await resolveWorktreePath(body.path);
      json(res, 200, writeInstructions(worktree, body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/memory') {
    try {
      const worktree = await resolveWorktreePath(url.searchParams.get('path'));
      json(res, 200, await memoryInfo(worktree));
    } catch (error) {
      json(res, 502, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/memory/sync') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const worktree = await resolveWorktreePath(body.path);
      json(res, 200, await syncMemory(worktree));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/terminal') {
    try {
      const handle = url.searchParams.get('handle') || '';
      const snapshot = await readTerminal(handle, {
        cursor: url.searchParams.get('cursor'),
        limit: url.searchParams.get('limit'),
        screen: url.searchParams.get('screen') !== '0',
      });
      json(res, 200, snapshot);
    } catch (error) {
      json(res, 502, { ok: false, error: errorMessage(error), tail: [] });
    }
    return;
  }

  if (method === 'GET' && path === '/freebuff/session') {
    try {
      const since = Number(url.searchParams.get('since') || 0) || 0;
      const handle = url.searchParams.get('handle') || '';
      const chat = url.searchParams.get('chat') || '';
      if (url.searchParams.get('kind') === 'opencode') {
        json(res, 200, await readOpencodeSession(url.searchParams.get('path') || '', since, handle, chat));
        return;
      }
      json(
        res,
        200,
        await readFreebuffSession(
          url.searchParams.get('path') || '',
          chat,
          since,
          handle,
        ),
      );
    } catch (error) {
      json(res, 200, {
        ok: false,
        entries: [],
        error: errorMessage(error),
        fetchedAt: new Date().toISOString(),
      });
    }
    return;
  }

  if (method === 'GET' && path === '/models') {
    const agentName = (url.searchParams.get('agent') || '').trim().toLowerCase();
    try {
      const models = await listAgentModels(agentName);
      json(res, 200, { ok: true, models });
    } catch (error) {
      json(res, 200, { ok: false, models: [], error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/session/model') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await setOrcaSessionModel(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'GET' && path === '/transcript') {
    try {
      json(res, 200, await readTranscript(url.searchParams.get('sessionId')));
    } catch (error) {
      json(res, 502, { ok: false, entries: [], error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/attachment') {
    try {
      const body = JSON.parse((await readBody(req, MAX_ATTACHMENT_BODY)) || '{}');
      json(res, 200, await createAttachment(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/terminal/key') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await sendTerminalKey(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }
  if (method === 'POST' && path === '/terminal/send') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await sendTerminalMessage(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/interrupt') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await interruptTerminal(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/terminal/close') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await closeTerminal(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/projects') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await addProject(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/projects/hide') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await hideProject(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'DELETE' && path === '/worktrees') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await removeWorktree(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/terminal/create') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await createWorktreeTerminal(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/freebuff/continue') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await continueFreebuff(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error) });
    }
    return;
  }

  if (method === 'POST' && path === '/launch') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      json(res, 200, await launchAgents(body));
    } catch (error) {
      json(res, 400, { ok: false, error: errorMessage(error), launches: [] });
    }
    return;
  }

  json(res, 404, { ok: false, error: '알 수 없는 Orca 브리지 경로입니다.' });
}

const server = createServer((req, res) => {
  void route(req, res).catch((error) => {
    if (!res.headersSent) json(res, 500, { ok: false, error: errorMessage(error) });
    else res.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`  Orca desk bridge: http://127.0.0.1:${PORT}`);
  void getOverview().catch(() => undefined);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1_500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
