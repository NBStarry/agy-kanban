// Tests for the agy-kanban sidecar: HTTP API, auth, SSE push, static assets,
// conversation tracker and frontend syntax. Run: node --test tests/sidecar.test.mjs
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SIDECAR_DIR = join(ROOT, 'sidecars', 'board');

const TMP = mkdtempSync(join(tmpdir(), 'agy-kanban-sidecar-'));
const DATA_DIR = join(TMP, 'data');
const DSH_DIR = join(TMP, 'dsh');
const BRAIN_DIR = join(TMP, 'brain');
const WS = join(TMP, 'workspace-alpha');
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(BRAIN_DIR, { recursive: true });
mkdirSync(WS, { recursive: true });
process.env.AGY_KANBAN_DATA_DIR = DATA_DIR; // belt and braces: never touch the real plugin_data
process.env.AGY_KANBAN_BRAIN_DIR = BRAIN_DIR; // belt and braces: never touch the real brain dir

const { createKanbanServer, buildContinuePrompt, errorStatus, HttpError, findPreloadJs, resolveSidecarDataDir } = await import(join(SIDECAR_DIR, 'main.mjs'));
const conv = await import(join(SIDECAR_DIR, 'conversations.mjs'));
const store = await import(join(ROOT, 'lib', 'store.mjs'));

const TOKEN = 'tok-123456';
const CONV_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const CONV_B = 'bbbbbbbb-1111-2222-3333-444444444444';

// ---------------------------------------------------------------- fakes
function writeTranscript(brainDir, convId, entries) {
  const dir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return file;
}

function fakeTracker() {
  const now = new Date().toISOString();
  const convs = {
    [CONV_A]: { id: CONV_A, title: 'Alpha work', summary: 'Alpha summary', displayTitle: 'Alpha work', runState: 'RUN_STATE_RUNNING', running: true, updateTime: now, workspaceKey: WS, projectId: 'proj-1', known: true, parentConversationId: '' },
    [CONV_B]: { id: CONV_B, title: 'Beta idle', summary: 'Beta summary', displayTitle: 'Beta idle', runState: 'RUN_STATE_IDLE', running: false, updateTime: now, workspaceKey: WS, projectId: 'proj-1', known: true, parentConversationId: '' },
  };
  return {
    revision: 0,
    started: false,
    start() { this.started = true; },
    stop() { this.started = false; },
    get: (id) => convs[id] || null,
    fetchOne: async () => null,
    requestWorkspace: () => {},
    recent: ({ workspaceKey } = {}) => Object.values(convs).filter((c) => !workspaceKey || c.workspaceKey === workspaceKey),
    listConversationsForSync: () => Object.values(convs).map((c) => ({
      id: c.id, title: c.title, summary: c.summary, runState: c.runState, updateTime: c.updateTime, workspaceKey: c.workspaceKey,
    })),
    describeMany: (ids) => Object.fromEntries([...ids].filter((id) => convs[id]).map((id) => [id, convs[id]])),
    runningCount: () => 1,
    status: () => ({ online: true, available: true }),
  };
}

const agentCalls = [];
async function fakeAgentapi(args, opts = {}) {
  agentCalls.push({ args, opts });
  if (args[0] === 'new-conversation') return { response: { newConversation: { conversationId: 'cccccccc-1111-2222-3333-444444444444' } } };
  if (args[0] === 'get-conversation-metadata') return { response: { conversationMetadata: { metadata: { workspaceUris: [`file://${WS}`], projectId: 'proj-1' } } } };
  return { response: { sendMessage: { recipientId: args[1] } } };
}

// ---------------------------------------------------------------- http helpers
let app;
let base;
function reqAt(baseUrl, method, path, { body, token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (data !== null) h['Content-Type'] = 'application/json';
    if (token) h['X-Sidecar-Token'] = token;
    const r = http.request(`${baseUrl}${path}`, { method, headers: h }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (data !== null) r.write(data);
    r.end();
  });
}
const req = (method, path, opts) => reqAt(base, method, path, opts);
const post = (path, body, token = TOKEN) => req('POST', path, { body, token });
const get = (path) => req('GET', path);

function openSse(baseUrl = base) {
  const events = [];
  const waiters = [];
  let buf = '';
  const r = http.get(`${baseUrl}/api/events`, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = { event: 'message', data: '' };
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) ev.event = line.slice(6).trim();
          else if (line.startsWith('data:')) ev.data += line.slice(5).trim();
        }
        if (raw.startsWith(':')) continue;
        events.push(ev);
        for (const w of waiters.splice(0)) w();
      }
    });
    r.res = res;
  });
  return {
    events,
    headersPromise: new Promise((resolve) => r.once('response', resolve)),
    async waitFor(pred, ms = 3000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = events.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`timed out waiting for SSE event; got ${JSON.stringify(events)}`);
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 100); });
      }
    },
    close() { r.destroy(); },
  };
}

before(async () => {
  app = createKanbanServer({
    dataDir: DATA_DIR,
    brainDir: BRAIN_DIR,
    enableAutoSync: false,
    enableFeishuAutoRefresh: false,
    token: TOKEN,
    tracker: fakeTracker(),
    agentapi: fakeAgentapi,
    preloadJs: '/* preload stub */ window.sidecar = window.sidecar || null;',
    dshDir: DSH_DIR,
    pollFallbackMs: 400,
    log: () => {},
  });
  const addr = await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await app.close();
  rmSync(TMP, { recursive: true, force: true });
});

// ---------------------------------------------------------------- static
describe('static assets', () => {
  test('aux pane and sidebar pages serve the app shell', async () => {
    for (const p of ['/', '/board', '/index.html']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers['content-type'], /text\/html/);
      assert.match(r.text, /<script src="\/preload\.js"><\/script>/);
      assert.match(r.text, /<script src="\/app\.js"><\/script>/);
      assert.match(r.text, /href="\/styles\.css"/);
      assert.match(r.text, /<link rel="icon"/);
    }
  });
  test('css, js, favicon and preload are served with correct types', async () => {
    const css = await get('/styles.css');
    assert.equal(css.status, 200);
    assert.match(css.headers['content-type'], /text\/css/);
    assert.match(css.text, /--kb-bg/);
    const js = await get('/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    const fav = await get('/favicon.ico');
    assert.equal(fav.status, 204);
    const pre = await get('/preload.js');
    assert.equal(pre.status, 200);
    assert.match(pre.text, /preload stub/);
  });
  test('unknown paths 404', async () => {
    assert.equal((await get('/nope')).status, 404);
    assert.equal((await post('/api/nope', {})).status, 404);
  });
  test('findPreloadJs always returns a script string', () => {
    const s = findPreloadJs({}, []);
    assert.equal(typeof s, 'string');
    assert.ok(s.length > 0);
  });
});

// ---------------------------------------------------------------- frontend syntax
describe('frontend', () => {
  test('app.js parses and never assigns untrusted innerHTML', () => {
    const src = readFileSync(join(SIDECAR_DIR, 'public', 'app.js'), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: 'app.js' }));
    // innerHTML is only allowed through the `html` prop, which is used for static icons.
    const assigns = src.match(/\.innerHTML\s*=/g) || [];
    assert.equal(assigns.length, 1, 'only the h() helper may touch innerHTML');
    const htmlProps = src.match(/\bhtml:\s*([A-Z_]+)/g) || [];
    for (const m of htmlProps) assert.match(m, /html:\s*ICON_[A-Z_]+/);
  });
  test('app.js uses the sidecar bridge, verbatim prompt, summarize and Feishu APIs without card clamping or EventSource sockets', () => {
    const src = readFileSync(join(SIDECAR_DIR, 'public', 'app.js'), 'utf8');
    assert.ok(!/\bnew\s+EventSource\b/.test(src), 'app.js must not open browser EventSource sockets (HTTP/1.1 6-connection pool exhaustion)');
    for (const api of [
      'toggleConversation', 'toggleAuxPane', 'getWorkspaceUris', 'onWorkspaceChange', 'conversationId',
      'sendMessage', 'startConversation', 'AbortController', 'BroadcastChannel', 'refreshFeishuPicker',
      '/api/sync-transcripts', '/api/settings', '/api/items/split-prompt', '/api/items/summarize',
      '/api/feishu/tasks', '/api/feishu/draft', '/api/feishu/refresh', '/api/feishu/link',
      '/api/feishu/unlink', '/api/feishu/import', '/api/feishu/create', '/api/feishu/complete', '/api/feishu/comment',
    ]) {
      assert.ok(src.includes(api), `app.js should use ${api}`);
    }
    const css = readFileSync(join(SIDECAR_DIR, 'public', 'styles.css'), 'utf8');
    for (const cls of [
      '.prompt-quote', '.overflow-popover', '.prompt-entry', '.board-empty-hero',
      '.view-tabs', '.ai-summary', '.prompt-fold-btn', '.fs-card-pill', '.fs-suggest-row',
      '.fs-auth-banner', '.fs-tree', '.fs-drawer-card', '.drawer-more-toggle',
    ]) {
      assert.ok(css.includes(cls), `styles.css should define ${cls}`);
    }
    assert.ok(!css.includes('-webkit-line-clamp'), 'styles.css must never truncate card or task text with -webkit-line-clamp');
    for (const sel of ['.card-title', '.ai-sum-text', '.card-callout .callout-text', '.prompt-quote .pq-text', '.fs-title']) {
      const idx = css.indexOf(`${sel} {`);
      assert.ok(idx >= 0, `expected rule for ${sel}`);
      const rule = css.slice(idx, css.indexOf('}', idx) + 1);
      assert.ok(!rule.includes('-webkit-line-clamp'), `${sel} must not truncate text with -webkit-line-clamp`);
    }
  });
  test('sidecar.json declares aux pane and sidebar views', () => {
    const cfg = JSON.parse(readFileSync(join(SIDECAR_DIR, 'sidecar.json'), 'utf8'));
    assert.equal(cfg.command, 'node');
    assert.deepEqual(cfg.args, ['main.mjs']);
    assert.equal(cfg.has_web_ui, true);
    assert.equal(cfg.restart_policy, 'always');
    assert.equal(cfg.sandbox, undefined);
    const views = cfg.ui_config.views;
    assert.deepEqual(views.map((v) => [v.path, v.entrypoint]), [['/', 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'], ['/board', 'SIDECAR_UI_ENTRYPOINT_SIDEBAR']]);
  });
});

// ---------------------------------------------------------------- auth
describe('auth', () => {
  test('mutations require the sidecar token', async () => {
    assert.equal((await post('/api/items/create', { title: 'x' }, null)).status, 401);
    assert.equal((await post('/api/items/create', { title: 'x' }, 'wrong-token')).status, 401);
    assert.equal((await post('/api/sync-transcripts', {}, null)).status, 401);
    assert.equal((await post('/api/settings', { autoCaptureEnabled: false }, null)).status, 401);
    assert.equal((await post('/api/items/split-prompt', { id: 'REQ-001', promptId: 'p1' }, null)).status, 401);
    assert.equal((await post('/api/items/summarize', { id: 'REQ-001' }, null)).status, 401);
    assert.equal((await post('/api/feishu/refresh', {}, null)).status, 401);
    assert.equal((await post('/api/feishu/link', { id: 'REQ-001', guid: 'g1', profile: 'p1' }, null)).status, 401);
    assert.equal((await post('/api/feishu/unlink', { id: 'REQ-001' }, null)).status, 401);
    assert.equal((await post('/api/feishu/import', { guid: 'g1', profile: 'p1' }, null)).status, 401);
    assert.equal((await post('/api/feishu/create', { id: 'REQ-001', profile: 'p1', summary: 'x', confirm: true }, null)).status, 401);
    assert.equal((await post('/api/feishu/complete', { id: 'REQ-001', completed: true, confirm: true }, null)).status, 401);
    assert.equal((await post('/api/feishu/comment', { id: 'REQ-001', content: 'hi', confirm: true }, null)).status, 401);
    assert.equal((await post('/_sidecar/send-message', { conversationId: CONV_A, message: 'hi' }, null)).status, 401);
  });
  test('token is also accepted as a query parameter', async () => {
    const r = await req('POST', `/api/items/create?token=${TOKEN}`, { body: { title: 'Query token item', workspace: WS } });
    assert.equal(r.status, 200);
    await post('/api/items/delete', { id: r.json.item.id });
  });
  test('mutation routes are never reachable via GET', async () => {
    const r = await get('/api/items/create?title=evil');
    assert.equal(r.status, 405);
    assert.equal((await get('/api/sync-transcripts')).status, 405);
    assert.equal((await get('/api/settings')).status, 405);
    assert.equal((await get('/api/items/split-prompt')).status, 405);
    assert.equal((await get('/api/items/summarize')).status, 405);
    for (const p of ['/api/feishu/refresh', '/api/feishu/link', '/api/feishu/unlink', '/api/feishu/import', '/api/feishu/create', '/api/feishu/complete', '/api/feishu/comment']) {
      assert.equal((await get(p)).status, 405, `GET ${p} must be 405`);
    }
    assert.equal((await store.listItems({ query: 'evil' }, { dataDir: DATA_DIR })).items.length, 0);
  });
  test('non GET/POST methods are rejected', async () => {
    assert.equal((await req('DELETE', '/api/state', { token: TOKEN })).status, 405);
  });
  test('malformed JSON is a 400', async () => {
    const r = await req('POST', '/api/items/create', { body: '{bad json', token: TOKEN });
    assert.equal(r.status, 400);
  });
});

// ---------------------------------------------------------------- state + lifecycle
describe('state and item lifecycle', () => {
  let id;
  test('empty state shape', async () => {
    const r = await get(`/api/state?workspace=${encodeURIComponent(WS)}&conversationId=${CONV_A}`);
    assert.equal(r.status, 200);
    const s = r.json;
    for (const k of ['workspaces', 'items', 'brief', 'recentSessions', 'currentConversation', 'revision', 'serverTime', 'etag', 'scope', 'conversations', 'settings', 'syncStatus']) assert.ok(k in s, `missing ${k}`);
    assert.equal(s.scope.all, false);
    assert.equal(s.currentConversation.id, CONV_A);
    assert.equal(s.recentSessions.length, 2);
    assert.equal(s.runningSessions, 1);
    assert.equal(s.settings.autoCaptureEnabled, true);
    assert.equal(s.settings.autoCaptureMode, 'per-conversation');
    assert.equal(s.syncStatus.syncing, false);
    assert.equal(s.syncStatus.lastSyncAt, null);
  });

  test('create item (auto-links conversation) and etag short-circuit', async () => {
    const r = await post('/api/items/create', { title: '实现需求看板侧栏', priority: 'p1', workspace: `file://${WS}`, conversationId: CONV_A, tags: ['ui', 'sidecar'], acceptanceCriteria: [{ text: 'SSE 推送' }, { text: '拖拽排序' }] });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    id = r.json.item.id;
    assert.match(id, /^REQ-\d+/);
    assert.equal(r.json.item.priority, 'p1');
    assert.equal(r.json.item.workspaceKey, WS);
    assert.equal(r.json.item.sessions[0].conversationId, CONV_A);
    assert.equal(r.json.item.sessions[0].title, 'Alpha work');

    const s1 = (await get(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
    assert.equal(s1.items.length, 1);
    assert.ok(s1.brief);
    assert.ok(s1.conversations[CONV_A]);
    const s2 = (await get(`/api/state?workspace=${encodeURIComponent(WS)}&etag=${s1.etag}`)).json;
    assert.equal(s2.unchanged, true);
    const all = (await get('/api/state?allWorkspaces=1')).json;
    assert.equal(all.scope.all, true);
    assert.equal(all.items.length, 1);
  });

  test('duplicate titles are reused, empty titles rejected', async () => {
    const dup = await post('/api/items/create', { title: '实现需求看板侧栏', workspace: WS });
    assert.equal(dup.json.duplicate, true);
    assert.equal(dup.json.item.id, id);
    assert.equal((await post('/api/items/create', { title: '   ' })).status, 400);
  });

  test('start / note / block / review / complete', async () => {
    let r = await post('/api/items/start', { id, nextStep: '接入 SSE', conversationId: CONV_A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.item.status, 'doing');
    assert.equal(r.json.item.nextStep, '接入 SSE');

    r = await post('/api/items/note', { id, note: '完成了 HTTP 路由', nextStep: '写测试' });
    assert.equal(r.json.item.nextStep, '写测试');
    assert.ok(r.json.item.progress.some((p) => p.text === '完成了 HTTP 路由'));
    assert.equal((await post('/api/items/note', { id })).status, 400);

    assert.equal((await post('/api/items/block', { id })).status, 400);
    r = await post('/api/items/block', { id, blocker: '等待 lib 接口' });
    assert.equal(r.json.item.status, 'blocked');
    assert.equal(r.json.item.blocker, '等待 lib 接口');

    r = await post('/api/items/review', { id });
    assert.equal(r.json.item.status, 'review');
    r = await post('/api/items/complete', { id, checkAllCriteria: true });
    assert.equal(r.json.item.status, 'done');
    assert.ok(r.json.item.acceptanceCriteria.every((c) => c.done));
  });

  test('update patch fields, workspace and criteria', async () => {
    const r = await post('/api/items/update', { id, patch: { title: '需求看板 v1', tags: ['ui'], status: 'todo', relatedFiles: ['sidecars/board/main.mjs'], acceptanceCriteria: [{ text: 'a', done: true }, { text: 'b' }] } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.item.title, '需求看板 v1');
    assert.deepEqual(r.json.item.tags, ['ui']);
    assert.equal(r.json.item.status, 'todo');
    assert.deepEqual(r.json.item.relatedFiles, ['sidecars/board/main.mjs']);
    assert.equal(r.json.item.acceptanceCriteria.length, 2);
    assert.equal((await post('/api/items/update', { id })).status, 400);
    assert.equal((await post('/api/items/update', { id, patch: { priority: 'p9' } })).status, 400);
  });

  test('reorder across columns, within a column, and safely across workspaces', async () => {
    const a = (await post('/api/items/create', { title: 'Card A', workspace: WS, status: 'todo' })).json.item;
    const b = (await post('/api/items/create', { title: 'Card B', workspace: WS, status: 'todo' })).json.item;
    const otherWs = join(TMP, 'workspace-beta');
    const c = (await post('/api/items/create', { title: 'Card C', workspace: otherWs, status: 'doing' })).json.item;
    let r = await post('/api/items/reorder', { id: b.id, beforeId: a.id });
    assert.equal(r.status, 200, r.text);
    let todo = (await store.listItems({ workspace: WS, status: 'todo' }, { dataDir: DATA_DIR })).items.map((i) => i.id);
    assert.ok(todo.indexOf(b.id) < todo.indexOf(a.id), `B should be above A: ${todo}`);
    r = await post('/api/items/reorder', { id: a.id, status: 'doing', beforeId: c.id });
    assert.equal(r.status, 200, 'cross-workspace drop anchor should degrade cleanly rather than 404');
    assert.equal(r.json.item.status, 'doing');
    await post('/api/items/delete', { id: a.id });
    await post('/api/items/delete', { id: b.id });
    await post('/api/items/delete', { id: c.id });
  });

  test('state resolves workspace from activity.jsonl fallback when tracker does not know conversation', async () => {
    const convUnknown = 'dddddddd-1111-2222-3333-444444444444';
    const actWs = join(TMP, 'workspace-from-hook');
    writeFileSync(join(DATA_DIR, 'activity.jsonl'), `${JSON.stringify({ conversationId: convUnknown, workspacePaths: [actWs], workspaceKey: actWs, event: 'SessionStart', ts: new Date().toISOString() })}\n`, { flag: 'a' });
    const s = (await get(`/api/state?conversationId=${convUnknown}`)).json;
    assert.equal(s.scope.all, false);
    assert.equal(s.scope.workspaceKey, actWs);
  });

  test('state preferCurrent=1 infers active non-global workspace from tracker or activity while keeping bare /api/state backwards-compatible', async () => {
    // Bare GET /api/state stays all-workspaces for backwards compatibility.
    const bare = (await get('/api/state')).json;
    assert.equal(bare.scope.all, true);

    // With preferCurrent=1, main app tracker has recent non-global workspace WS.
    const pref = (await get('/api/state?preferCurrent=1')).json;
    assert.equal(pref.scope.all, false);
    assert.equal(pref.scope.workspaceKey, WS);
    assert.notEqual(pref.etag, bare.etag);

    // Explicit allWorkspaces=1 still overrides preferCurrent=1.
    const overrideAll = (await get('/api/state?allWorkspaces=1&preferCurrent=1')).json;
    assert.equal(overrideAll.scope.all, true);

    // Fallback to activity.jsonl when tracker only has __global__ or empty recent conversations.
    const fbDataDir = join(TMP, 'prefer-current-fb');
    mkdirSync(fbDataDir, { recursive: true });
    const actWs = join(TMP, 'workspace-recent-act');
    writeFileSync(
      join(fbDataDir, 'activity.jsonl'),
      `${JSON.stringify({ conversationId: 'conv-act-1', workspaceKey: actWs, workspacePaths: [actWs], event: 'SessionStart', ts: new Date().toISOString() })}\n`,
      'utf8',
    );
    const fbServer = createKanbanServer({
      dataDir: fbDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: false,
      tracker: {
        revision: 0,
        start() {},
        stop() {},
        get: () => null,
        recent: () => [{ id: 'global-only', workspaceKey: '__global__' }],
        describeMany: () => ({}),
        runningCount: () => 0,
        status: () => ({ online: true, available: true }),
      },
      preloadJs: '',
      log: () => {},
    });
    const addr = await fbServer.listen(0, '127.0.0.1');
    const fbBase = `http://127.0.0.1:${addr.port}`;
    try {
      const sBare = (await reqAt(fbBase, 'GET', '/api/state')).json;
      assert.equal(sBare.scope.all, true);
      const sPref = (await reqAt(fbBase, 'GET', '/api/state?preferCurrent=1')).json;
      assert.equal(sPref.scope.all, false);
      assert.equal(sPref.scope.workspaceKey, actWs);
    } finally {
      await fbServer.close();
    }
  });

  test('link / unlink session', async () => {
    let r = await post('/api/items/link-session', { id, conversationId: CONV_B, role: 'primary' });
    assert.equal(r.status, 200, r.text);
    const s = r.json.item.sessions.find((x) => x.conversationId === CONV_B);
    assert.equal(s.role, 'primary');
    assert.equal(s.title, 'Beta idle');
    assert.equal((await post('/api/items/link-session', { id, conversationId: '../etc' })).status, 400);
    r = await post('/api/items/unlink-session', { id, conversationId: CONV_B });
    assert.ok(!r.json.item.sessions.some((x) => x.conversationId === CONV_B));
  });

  test('send-to-session and new-session drive agentapi and link the conversation', async () => {
    agentCalls.length = 0;
    let r = await post('/api/items/send-to-session', { id, conversationId: CONV_B });
    assert.equal(r.status, 200, r.text);
    assert.equal(agentCalls[0].args[0], 'send-message');
    assert.equal(agentCalls[0].args[1], CONV_B);
    assert.match(agentCalls[0].args[2], new RegExp(id));
    assert.equal(agentCalls[0].opts.projectId, 'proj-1');
    assert.ok(r.json.item.sessions.some((x) => x.conversationId === CONV_B));

    r = await post('/api/items/new-session', { id });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.conversationId, 'cccccccc-1111-2222-3333-444444444444');
    const call = agentCalls.find((c) => c.args[0] === 'new-conversation');
    assert.ok(call.args.some((a) => a.startsWith('--title=')));
    assert.ok(r.json.item.sessions.some((x) => x.conversationId === r.json.conversationId && x.role === 'primary'));
  });

  test('sidecar_sdk compatibility routes', async () => {
    agentCalls.length = 0;
    let r = await post('/_sidecar/send-message', { conversationId: CONV_A, message: 'hello', projectId: 'p2' });
    assert.equal(r.status, 200);
    assert.deepEqual(agentCalls[0].args, ['send-message', CONV_A, 'hello']);
    assert.equal(agentCalls[0].opts.projectId, 'p2');
    r = await post('/_sidecar/get-conversation-metadata', { conversationId: CONV_A });
    assert.equal(r.status, 200);
    assert.ok(r.json.response.conversationMetadata);
    r = await post('/_sidecar/new-conversation', { message: 'start', model: 'flash' });
    assert.equal(r.status, 200);
    assert.equal((await post('/_sidecar/send-message', { conversationId: 'bad id', message: 'x' })).status, 400);
  });

  test('export markdown and json', async () => {
    const md = await get(`/api/export?workspace=${encodeURIComponent(WS)}&format=md`);
    assert.equal(md.status, 200);
    assert.match(md.headers['content-type'], /markdown/);
    assert.match(md.headers['content-disposition'], /attachment; filename="agy-kanban-/);
    assert.ok(md.text.includes(id));
    const js = await get('/api/export?allWorkspaces=1&format=json');
    assert.equal(js.status, 200);
    const parsed = JSON.parse(js.text);
    assert.ok(parsed.items.some((i) => i.id === id));
  });

  test('archive, include archived and delete; unknown ids 404', async () => {
    await post('/api/items/complete', { id });
    let r = await post('/api/items/archive', { id });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.archivedIds.includes(id));
    assert.equal((await get('/api/state?allWorkspaces=1')).json.items.some((i) => i.id === id), false);
    assert.equal((await get('/api/state?allWorkspaces=1&includeArchived=1')).json.items.some((i) => i.id === id), true);
    assert.equal((await post('/api/items/archive', {})).status, 400);
    r = await post('/api/items/delete', { id });
    assert.equal(r.json.deletedId, id);
    assert.equal((await post('/api/items/start', { id: 'REQ-999' })).status, 404);
    assert.equal((await post('/api/items/start', {})).status, 400);
  });
});

// ---------------------------------------------------------------- DSH
describe('DSH import', () => {
  test('preview and import from a read-only fixture', async () => {
    const dir = join(DSH_DIR, 'storages', 'session_backlog', 'sessions');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, 'sess-1.json'), JSON.stringify({ version: 1, record: { items: [
      { id: 'i1', title: 'DSH pending item', details: 'details', status: 'pending', revision: 2, createdAt: now, updatedAt: now },
      { id: 'i2', title: 'DSH done item', details: '', status: 'done', revision: 1, createdAt: now, updatedAt: now },
    ] } }));
    const before = readFileSync(join(dir, 'sess-1.json'), 'utf8');
    const p = await get('/api/dsh-preview');
    assert.equal(p.status, 200, p.text);
    assert.equal(p.json.available, true);
    assert.equal(p.json.items.length, 2);
    const refs = p.json.items.map((i) => i.sourceRef);
    const r = await post('/api/dsh-import', { sourceRefs: refs, includeDone: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.imported.length, 1);
    assert.equal(r.json.skipped.length, 1);
    const again = await get('/api/dsh-preview');
    assert.equal(again.json.items.find((i) => i.itemId === 'i1').alreadyImported, true);
    assert.equal(readFileSync(join(dir, 'sess-1.json'), 'utf8'), before, 'DSH fixture must not be modified');
    assert.equal((await post('/api/dsh-import', { sourceRefs: [] })).status, 400);
    for (const it of r.json.imported) await post('/api/items/delete', { id: it.id });
  });
});

// ---------------------------------------------------------------- SSE
describe('real-time push', () => {
  test('SSE hello, push on API mutation and on external store writes', async () => {
    const sse = openSse();
    const res = await sse.headersPromise;
    assert.match(res.headers['content-type'], /text\/event-stream/);
    await sse.waitFor((e) => e.event === 'hello');
    assert.equal(app.clients >= 1, true);

    // Mutation through the API.
    const n0 = sse.events.length;
    const created = await post('/api/items/create', { title: 'SSE via API', workspace: WS });
    await sse.waitFor((e, i) => e.event === 'update' && sse.events.indexOf(e) >= n0);

    // External writer (e.g. the MCP server process) writing the shared store.
    const n1 = sse.events.length;
    await new Promise((r) => setTimeout(r, 200));
    await store.addItem({ title: 'SSE via external writer', workspace: WS, author: 'agent' }, { dataDir: DATA_DIR });
    const ev = await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n1 && /store/.test(e.data), 4000);
    assert.ok(JSON.parse(ev.data).revision > 0);

    // Activity file changes (written by hooks) also push.
    const n2 = sse.events.length;
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(DATA_DIR, 'activity.jsonl'), `${JSON.stringify({ conversationId: CONV_A, workspaceKey: WS, event: 'Stop', ts: Date.now() })}\n`, { flag: 'a' });
    await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n2 && /activity/.test(e.data), 4000);

    sse.close();
    await post('/api/items/delete', { id: created.json.item.id });
  });

  test('MAX_SSE_CLIENTS caps concurrent SSE sockets at 4 and evicts the oldest client', async () => {
    const sseDataDir = join(TMP, 'sse-cap-data');
    mkdirSync(sseDataDir, { recursive: true });
    const capServer = createKanbanServer({
      dataDir: sseDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: false,
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr = await capServer.listen(0, '127.0.0.1');
    const capBase = `http://127.0.0.1:${addr.port}`;
    const opened = [];
    try {
      for (let i = 0; i < 4; i += 1) {
        const c = openSse(capBase);
        opened.push(c);
        await c.headersPromise;
        await c.waitFor((e) => e.event === 'hello');
      }
      assert.equal(capServer.clients, 4);

      const firstRes = await opened[0].headersPromise;
      const firstEnded = new Promise((resolve) => {
        if (firstRes.complete) resolve(true);
        else {
          firstRes.once('end', () => resolve(true));
          firstRes.once('close', () => resolve(true));
        }
      });

      const fifth = openSse(capBase);
      opened.push(fifth);
      await fifth.headersPromise;
      await fifth.waitFor((e) => e.event === 'hello');

      await Promise.race([
        firstEnded,
        new Promise((_, reject) => setTimeout(() => reject(new Error('oldest SSE client was not evicted')), 2000)),
      ]);
      assert.equal(capServer.clients, 4, 'SSE client count must stay capped at MAX_SSE_CLIENTS (4)');

      const n0 = fifth.events.length;
      const created = await reqAt(capBase, 'POST', '/api/items/create', { body: { title: 'After eviction', workspace: WS }, token: TOKEN });
      assert.equal(created.status, 200);
      await fifth.waitFor((e) => e.event === 'update' && fifth.events.indexOf(e) >= n0, 2000);
    } finally {
      for (const c of opened) c.close();
      await capServer.close();
    }
  });
});

// ---------------------------------------------------------------- helpers
describe('helpers', () => {
  test('errorStatus maps KanbanError codes', () => {
    assert.equal(errorStatus(new HttpError(418, 'x')), 418);
    assert.equal(errorStatus(Object.assign(new Error('x'), { code: 'invalid' })), 400);
    assert.equal(errorStatus(Object.assign(new Error('x'), { code: 'not_found' })), 404);
    assert.equal(errorStatus(Object.assign(new Error('x'), { code: 'lock_timeout' })), 503);
    assert.equal(errorStatus(new Error('boom')), 500);
  });
  test('resolveSidecarDataDir ignores leaked PLUGIN_DATA from other plugins', () => {
    const fakeApp = join(TMP, 'app');
    const resolved = resolveSidecarDataDir(undefined, {
      PLUGIN_DATA: join(fakeApp, 'plugin_data', 'agy-powertools'),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(fakeApp, 'sidecar_data', 'agy-kanban', 'board', 'data'),
    });
    assert.equal(resolved, join(fakeApp, 'plugin_data', 'agy-kanban'));
    const fallback = resolveSidecarDataDir(undefined, {
      PLUGIN_DATA: join(fakeApp, 'plugin_data', 'agy-powertools'),
      ANTIGRAVITY_APP_DATA_DIR: fakeApp,
    });
    assert.equal(fallback, join(fakeApp, 'plugin_data', 'agy-kanban'));
  });
  test('buildContinuePrompt contains the essentials', () => {
    const text = buildContinuePrompt({ id: 'REQ-007', title: 'T', status: 'doing', priority: 'p0', nextStep: 'N', blocker: '', acceptanceCriteria: [{ text: 'c1', done: true }, { text: 'c2', done: false }], progress: [{ ts: '2026-12-01T10:00:00Z', text: 'did x' }], relatedFiles: ['a.js'] });
    for (const s of ['REQ-007', '「T」', '进行中', 'P0', '下一步：N', '[x] c1', '[ ] c2', 'did x', 'a.js', 'kanban_note']) assert.ok(text.includes(s), s);
  });
});

describe('conversation tracker', () => {
  test('lsBaseUrl only accepts loopback addresses', () => {
    assert.equal(conv.lsBaseUrl('127.0.0.1:5387'), 'http://127.0.0.1:5387');
    assert.equal(conv.lsBaseUrl('http://localhost:80/'), 'http://localhost:80');
    assert.equal(conv.lsBaseUrl('evil.com:80'), '');
    assert.equal(conv.lsBaseUrl('https://127.0.0.1:1'), '');
    assert.equal(conv.lsBaseUrl(''), '');
  });

  test('extractWorkspaceUris / findConversationId', () => {
    const r = conv.extractWorkspaceUris({ response: { conversationMetadata: { metadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///w1' }], workspaceUris: ['file:///w1', 'file:///w2'], parentConversationId: 'p' } } } });
    assert.deepEqual(r.uris, ['file:///w1', 'file:///w2']);
    assert.equal(r.parentConversationId, 'p');
    assert.equal(conv.findConversationId({ response: { x: { conversation_id: CONV_A } } }), CONV_A);
    assert.equal(conv.findConversationId({ nothing: 1 }), '');
  });

  test('polls ListConversations, resolves workspaces in the background and merges activity', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.headers['Connect-Protocol-Version'], '1');
      assert.equal(init.headers['x-antigravity-csrf-token'], 'csrf');
      return { ok: true, json: async () => ({ conversations: [
        { id: CONV_A, annotations: { title: 'A' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString(), summary: 's' }, metadata: { projectId: 'p1' } },
        { id: CONV_B, annotations: {}, state: { runState: 'RUN_STATE_IDLE', summary: 'Beta summary', updateTime: '2026-01-01T00:00:00Z' }, metadata: {} },
        { id: 'child-1', annotations: { title: 'child' }, state: { runState: 'RUN_STATE_RUNNING' }, metadata: { parentConversationId: CONV_A } },
      ] }) };
    };
    const metaCalls = [];
    let changes = 0;
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:5999', csrfToken: 'csrf', fetchImpl,
      agentapi: async (args) => { metaCalls.push(args[1]); return { response: { conversationMetadata: { metadata: { workspaceUris: ['file:///ws/one'] } } } }; },
      normalizeWorkspaceKey: (u) => String(u).replace('file://', ''),
      readActivity: async () => [{ conversationId: 'fresh-conv', workspaceKey: '/ws/one', lastUserInput: 'hello world', lastTs: Date.now(), lastEvent: 'PreInvocation' }],
      onChange: () => { changes += 1; },
    });
    await t.poll();
    assert.match(calls[0].url, /product\.v1\.ConversationService\/ListConversations$/);
    assert.equal(t.get(CONV_A).running, true);
    assert.equal(t.get(CONV_A).projectId, 'p1');
    assert.equal(t.get(CONV_B).displayTitle, 'Beta summary');
    assert.equal(t.get('fresh-conv').workspaceKey, '/ws/one');
    assert.equal(t.get('fresh-conv').displayTitle, 'hello world');
    assert.equal(t.runningCount(), 1, 'child conversations are not counted');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(t.get(CONV_A).workspaceKey, '/ws/one');
    assert.equal(t.projectIdForWorkspace('/ws/one'), 'p1');
    assert.equal(t.projectIdForWorkspace('/ws/missing'), '');
    assert.ok(!metaCalls.includes('fresh-conv'), 'activity-known workspaces skip agentapi');
    const recent = t.recent({ workspaceKey: '/ws/one' });
    assert.equal(recent[0].id, CONV_A, 'running first');
    assert.ok(!recent.some((r) => r.id === 'child-1'), 'children hidden');
    const syncList = t.listConversationsForSync();
    assert.ok(syncList.some((c) => c.id === CONV_A && c.workspaceKey === '/ws/one'));
    assert.ok(!syncList.some((c) => c.id === 'child-1'), 'children excluded from transcript sync');
    assert.ok(changes > 0);
    assert.equal(t.status().online, true);
  });

  test('degrades gracefully when the language server is unreachable', async () => {
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:1', csrfToken: 'csrf',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      agentapi: async () => { throw new Error('no agentapi'); },
      readActivity: async () => { throw new Error('no file'); },
    });
    await t.poll();
    assert.equal(t.status().online, false);
    assert.equal(t.get(CONV_A), null);
    assert.deepEqual(t.recent(), []);
    const none = conv.createConversationTracker({ lsAddress: '', csrfToken: '' });
    await none.poll();
    assert.equal(none.status().available, false);
  });

  test('workspace resolution is bounded in concurrency', async () => {
    let inflight = 0;
    let peak = 0;
    const list = Array.from({ length: 8 }, (_, i) => ({ id: `conv-${i}`, state: { runState: 'RUN_STATE_IDLE' } }));
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:5999', csrfToken: 'c', concurrency: 2,
      fetchImpl: async () => ({ ok: true, json: async () => ({ conversations: list }) }),
      agentapi: async () => { inflight += 1; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 10)); inflight -= 1; return {}; },
    });
    await t.poll();
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(peak <= 2, `peak concurrency ${peak}`);
  });
});

// ---------------------------------------------------------------- transcript sync, settings, split-prompt & auto-sync
describe('transcript sync, settings and split-prompt', () => {
  test('POST /api/sync-transcripts imports verbatim prompts, updates syncStatus and supports incremental + force sync', async () => {
    const now = new Date().toISOString();
    writeTranscript(BRAIN_DIR, CONV_A, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: now, content: '<USER_REQUEST>给看板卡片直接展示用户的原话内容，不要隐藏</USER_REQUEST>' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 2, created_at: now, content: '好的' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 4, created_at: now, content: '另外在详情抽屉加一个一键拆成独立需求的按钮' },
    ]);
    writeTranscript(BRAIN_DIR, CONV_B, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: now, content: '修复卡片两行截断底部多露出半行的问题' },
    ]);

    const sse = openSse();
    await sse.headersPromise;
    await sse.waitFor((e) => e.event === 'hello');
    const n0 = sse.events.length;

    const r1 = await post('/api/sync-transcripts', {});
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.scanned, 2);
    assert.equal(r1.json.created, 2);
    assert.equal(r1.json.appended, 1);
    assert.equal(r1.json.ignored, 1);

    const ev = await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n0 && /store-updated/.test(e.data), 3000);
    assert.ok(JSON.parse(ev.data).revision > 0);

    const st = (await get(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
    assert.ok(st.syncStatus.lastSyncAt);
    assert.equal(st.syncStatus.syncing, false);
    assert.equal(st.syncStatus.lastResult.created, 2);

    const cardA = st.items.find((i) => i.originalPrompt.includes('展示用户的原话内容'));
    assert.ok(cardA, 'CONV_A item should exist');
    assert.equal(cardA.autoCaptured, true);
    assert.equal(cardA.prompts.length, 2);
    assert.equal(cardA.prompts[1].text, '另外在详情抽屉加一个一键拆成独立需求的按钮');

    // Second incremental call skips unchanged transcripts without redundant SSE push.
    const n1 = sse.events.length;
    const r2 = await post('/api/sync-transcripts', { force: false });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.created, 0);
    assert.equal(r2.json.appended, 0);
    assert.equal(r2.json.skipped, 2);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sse.events.slice(n1).filter((e) => e.event === 'update').length, 0);

    // Forced rescan scans files again and deduplicates.
    const r3 = await post('/api/sync-transcripts', { force: true });
    assert.equal(r3.status, 200, r3.text);
    assert.equal(r3.json.scanned, 2);
    assert.equal(r3.json.created, 0);
    assert.equal(r3.json.duplicates, 3);

    sse.close();
  });

  test('POST /api/items/split-prompt splits a captured follow-up prompt into a standalone card and broadcasts SSE', async () => {
    const st = (await get(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
    const source = st.items.find((i) => Array.isArray(i.prompts) && i.prompts.length === 2);
    assert.ok(source, 'expected a card with 2 captured prompts');
    const followUp = source.prompts[1];

    assert.equal((await post('/api/items/split-prompt', { id: source.id })).status, 400);
    assert.equal((await post('/api/items/split-prompt', { id: source.id, promptId: 'nope' })).status, 404);

    const sse = openSse();
    await sse.headersPromise;
    await sse.waitFor((e) => e.event === 'hello');
    const n0 = sse.events.length;

    const r = await post('/api/items/split-prompt', { id: source.id, promptId: followUp.id });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.notEqual(r.json.item.id, source.id);
    assert.equal(r.json.item.originalPrompt, followUp.text);
    assert.equal(r.json.item.prompts.length, 1);
    assert.equal(r.json.item.autoCaptured, true);
    assert.equal(r.json.sourceItem.id, source.id);
    assert.equal(r.json.sourceItem.prompts.length, 1);

    await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n0 && /store/.test(e.data), 3000);
    sse.close();
  });

  test('POST /api/settings persists settings, validates input, and optionally triggers syncNow', async () => {
    assert.equal((await post('/api/settings', { autoCaptureMode: 'bogus' })).status, 400);
    assert.equal((await post('/api/settings', { autoCaptureEnabled: 'yes' })).status, 400);

    let r = await post('/api/settings', { autoCaptureMode: 'per-prompt' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.settings.autoCaptureEnabled, true);
    assert.equal(r.json.settings.autoCaptureMode, 'per-prompt');

    let st = (await get(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
    assert.deepEqual(st.settings, { autoCaptureEnabled: true, autoCaptureMode: 'per-prompt' });

    r = await post('/api/settings', { autoCaptureEnabled: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.settings.autoCaptureEnabled, false);

    // Re-enable with syncNow: true
    r = await post('/api/settings', { autoCaptureEnabled: true, autoCaptureMode: 'per-conversation', syncNow: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.settings.autoCaptureEnabled, true);
    assert.equal(r.json.settings.autoCaptureMode, 'per-conversation');
    assert.ok(r.json.syncResult, 'syncNow should return syncResult');

    st = (await get(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
    assert.deepEqual(st.settings, { autoCaptureEnabled: true, autoCaptureMode: 'per-conversation' });
  });

  test('automatic startup sync and subsequent updateTime advance push SSE store-updated', async () => {
    const autoDataDir = join(TMP, 'auto-data');
    const autoBrainDir = join(TMP, 'auto-brain');
    const convLive = 'eeeeeeee-1111-2222-3333-444444444444';
    mkdirSync(autoDataDir, { recursive: true });
    mkdirSync(autoBrainDir, { recursive: true });

    let t1 = new Date(Date.now() - 5000).toISOString();
    writeTranscript(autoBrainDir, convLive, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: t1, content: '启动时自动同步我这条历史原话到看板' },
    ]);

    let currentUpdateTime = t1;
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        conversations: [
          {
            id: convLive,
            annotations: { title: 'Auto sync test conv' },
            state: { runState: 'RUN_STATE_RUNNING', updateTime: currentUpdateTime, summary: 'Auto sync summary' },
            metadata: {},
          },
        ],
      }),
    });

    // Use a real tracker wired via createKanbanServer's internal tracker? Or test both internal onPoll and external startup:
    // Here we test the real internal tracker path by temporarily pointing ANTIGRAVITY_LS_ADDRESS / CSRF?
    // Even cleaner: instantiate an isolated server with enableAutoSync: true + fake tracker for startup, AND verify poll-triggered sync with real createConversationTracker!
    const autoServer = createKanbanServer({
      dataDir: autoDataDir,
      brainDir: autoBrainDir,
      token: TOKEN,
      enableAutoSync: true,
      enableFeishuAutoRefresh: false,
      autoSyncDebounceMs: 80,
      watch: false,
      tracker: {
        revision: 0,
        start() {},
        stop() {},
        get: (id) => (id === convLive ? { id: convLive, title: 'Auto sync test conv', displayTitle: 'Auto sync test conv', runState: 'RUN_STATE_RUNNING', running: true, updateTime: currentUpdateTime, workspaceKey: WS, known: true } : null),
        recent: () => [{ id: convLive, title: 'Auto sync test conv', displayTitle: 'Auto sync test conv', runState: 'RUN_STATE_RUNNING', running: true, updateTime: currentUpdateTime, workspaceKey: WS, known: true }],
        listConversationsForSync: () => [{ id: convLive, title: 'Auto sync test conv', summary: 'Auto sync summary', runState: 'RUN_STATE_RUNNING', updateTime: currentUpdateTime, workspaceKey: WS }],
        describeMany: () => ({}),
        runningCount: () => 1,
        status: () => ({ online: true, available: true }),
      },
      preloadJs: '',
      log: () => {},
    });

    const addr = await autoServer.listen(0, '127.0.0.1');
    const autoBase = `http://127.0.0.1:${addr.port}`;
    const sse = openSse(autoBase);
    try {
      await sse.headersPromise;
      await sse.waitFor((e) => e.event === 'hello');
      const ev = await sse.waitFor((e) => e.event === 'update' && /store-updated/.test(e.data), 3000);
      assert.ok(JSON.parse(ev.data).revision > 0);

      const st = (await reqAt(autoBase, 'GET', `/api/state?workspace=${encodeURIComponent(WS)}`)).json;
      assert.equal(st.items.length, 1);
      assert.equal(st.items[0].originalPrompt, '启动时自动同步我这条历史原话到看板');
      assert.ok(st.syncStatus.lastSyncAt);
    } finally {
      sse.close();
      await autoServer.close();
    }

    // Verify real createConversationTracker fires onPoll({ initial: true }) and onPoll({ updateTimeAdvanced: true }).
    const pollEvents = [];
    const realTracker = conv.createConversationTracker({
      lsAddress: '127.0.0.1:5999',
      csrfToken: 'csrf',
      fetchImpl,
      agentapi: async () => ({ response: { conversationMetadata: { metadata: { workspaceUris: [`file://${WS}`] } } } }),
      normalizeWorkspaceKey: (u) => String(u).replace('file://', ''),
      onPoll: (info) => pollEvents.push(info),
    });
    await realTracker.poll();
    assert.equal(pollEvents.length, 1);
    assert.equal(pollEvents[0].initial, true);
    assert.equal(pollEvents[0].updateTimeAdvanced, true);

    // Same updateTime -> updateTimeAdvanced is false.
    await realTracker.poll();
    assert.equal(pollEvents.length, 2);
    assert.equal(pollEvents[1].initial, false);
    assert.equal(pollEvents[1].updateTimeAdvanced, false);

    // Advancing updateTime -> updateTimeAdvanced is true.
    currentUpdateTime = new Date().toISOString();
    await realTracker.poll();
    assert.equal(pollEvents.length, 3);
    assert.equal(pollEvents[2].initial, false);
    assert.equal(pollEvents[2].updateTimeAdvanced, true);
  });

  test('auto-sync respects autoCaptureEnabled=false', async () => {
    const offDataDir = join(TMP, 'off-data');
    const offBrainDir = join(TMP, 'off-brain');
    const convOff = 'ffffffff-1111-2222-3333-444444444444';
    mkdirSync(offDataDir, { recursive: true });
    mkdirSync(offBrainDir, { recursive: true });
    await store.updateSettings({ autoCaptureEnabled: false }, { dataDir: offDataDir });
    writeTranscript(offBrainDir, convOff, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: new Date().toISOString(), content: '关闭自动提取时不应该在后台自动入库' },
    ]);

    const offServer = createKanbanServer({
      dataDir: offDataDir,
      brainDir: offBrainDir,
      token: TOKEN,
      enableAutoSync: true,
      enableFeishuAutoRefresh: false,
      autoSyncDebounceMs: 30,
      watch: false,
      tracker: {
        revision: 0,
        start() {},
        stop() {},
        get: () => null,
        recent: () => [],
        listConversationsForSync: () => [{ id: convOff, title: 'Off', summary: '', runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString(), workspaceKey: WS }],
        describeMany: () => ({}),
        runningCount: () => 0,
        status: () => ({ online: true, available: true }),
      },
      preloadJs: '',
      log: () => {},
    });
    const addr = await offServer.listen(0, '127.0.0.1');
    const offBase = `http://127.0.0.1:${addr.port}`;
    try {
      await new Promise((r) => setTimeout(r, 140));
      const st = (await reqAt(offBase, 'GET', '/api/state?allWorkspaces=1')).json;
      assert.equal(st.items.length, 0, 'startup auto-sync must skip when autoCaptureEnabled is false');
      assert.equal(st.syncStatus.lastSyncAt, null);
    } finally {
      await offServer.close();
    }
  });
});

// ---------------------------------------------------------------- Feishu integration & summarize (100% offline)
describe('feishu integration and summarize (offline mock)', () => {
  function makeFixtureSnapshot({ completedT1 = false, fetchedAt = Date.now() } = {}) {
    return {
      fetchedAt,
      fromCache: false,
      accounts: [
        {
          id: 'team-work',
          label: 'Alice · team-work',
          user: 'Alice',
          ok: true,
          count: 3,
          todoCount: completedT1 ? 1 : 2,
          doneCount: completedT1 ? 2 : 1,
          tasklistCount: 1,
          truncated: false,
          contextPartial: false,
        },
        {
          id: 'cli_demo000000000001',
          label: 'cli_demo000000000001',
          user: '',
          ok: false,
          count: 0,
          todoCount: 0,
          doneCount: 0,
          tasklistCount: 0,
          truncated: false,
          contextPartial: false,
          errorCode: 'CLI_AUTH',
          errorMessage: 'RAW_STDERR_SHOULD_NOT_LEAK_TOKEN_999',
          authHint: 'lark-cli auth login --profile cli_demo000000000001 --domain task',
        },
      ],
      tasklists: [
        { guid: 'tl-1', name: 'Team Tasks', profile: 'team-work', profileLabel: 'Alice · team-work' },
      ],
      tasks: [
        {
          key: 'team-work:fs-guid-1',
          guid: 'fs-guid-1',
          profile: 'team-work',
          profileLabel: 'Alice · team-work',
          title: '用量面板对接飞书任务',
          description: '完成用量面板的飞书任务关联与验收',
          url: 'https://applink.feishu.cn/client/todo/task?guid=fs-guid-1',
          completed: completedT1,
          status: completedT1 ? 'done' : 'todo',
          due: Date.now() + 86400_000,
          allDay: true,
          parentTaskGuid: 'fs-parent-0',
          parentTitle: 'Q4 看板总任务',
          subtaskCount: 0,
          hasReminder: true,
          tasklistGuids: ['tl-1'],
          tasklistGuid: 'tl-1',
          tasklistName: 'Team Tasks',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          contextOnly: false,
        },
        {
          key: 'team-work:fs-guid-2',
          guid: 'fs-guid-2',
          profile: 'team-work',
          profileLabel: 'Alice · team-work',
          title: '设备告警链路巡检',
          description: '验证告警信号延迟',
          url: 'javascript:alert(1)', // unsafe URL must be sanitized to ''
          completed: false,
          status: 'todo',
          due: Date.now() - 86400_000,
          allDay: false,
          parentTaskGuid: null,
          parentTitle: '',
          subtaskCount: 1,
          hasReminder: false,
          tasklistGuids: [],
          tasklistGuid: '',
          tasklistName: '',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T12:00:00Z',
          contextOnly: false,
        },
        {
          key: 'team-work:fs-guid-3',
          guid: 'fs-guid-3',
          profile: 'team-work',
          profileLabel: 'Alice · team-work',
          title: '历史已完成任务',
          description: '',
          url: 'https://evil.example.com/phish', // non-feishu host must be sanitized to ''
          completed: true,
          status: 'done',
          due: null,
          allDay: false,
          parentTaskGuid: null,
          parentTitle: '',
          subtaskCount: 0,
          hasReminder: false,
          tasklistGuids: ['tl-1'],
          tasklistGuid: 'tl-1',
          tasklistName: 'Team Tasks',
          createdAt: '2026-11-20T00:00:00Z',
          updatedAt: '2026-11-25T00:00:00Z',
          contextOnly: false,
        },
      ],
      contextTasks: [
        {
          key: 'team-work:fs-parent-0',
          guid: 'fs-parent-0',
          profile: 'team-work',
          profileLabel: 'Alice · team-work',
          title: 'Q4 看板总任务',
          description: '',
          url: 'https://applink.feishu.cn/client/todo/task?guid=fs-parent-0',
          completed: false,
          status: 'todo',
          due: null,
          allDay: false,
          parentTaskGuid: null,
          parentTitle: '',
          subtaskCount: 1,
          hasReminder: false,
          tasklistGuids: ['tl-1'],
          tasklistGuid: 'tl-1',
          tasklistName: 'Team Tasks',
          createdAt: '2026-11-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
          contextOnly: true,
        },
      ],
    };
  }

  test('full Feishu read/write lifecycle, single-flight refresh, suggestions, validation, summarize and safe error masking', async () => {
    const fsDataDir = join(TMP, 'feishu-data');
    mkdirSync(fsDataDir, { recursive: true });

    let loadCalls = 0;
    let loadDelayMs = 40;
    let remoteCompletedT1 = false;
    let failMode = null; // null | 'auth' | 'timeout' | 'create_secret' | 'complete_secret' | 'comment_secret'
    const writeCalls = [];

    const mockFeishu = {
      readFeishuCache: () => makeFixtureSnapshot({ completedT1: false }),
      loadFeishuWorkspace: async (args) => {
        loadCalls += 1;
        await new Promise((r) => setTimeout(r, loadDelayMs));
        if (failMode === 'auth') {
          const e = new Error('raw stderr bearer t-g104SECRET_TOKEN_XYZ');
          e.code = 'CLI_AUTH';
          throw e;
        }
        if (failMode === 'timeout') {
          const e = new Error('ETIMEDOUT secret_path=/Users/x/.lark');
          e.code = 'CLI_TIMEOUT';
          throw e;
        }
        return makeFixtureSnapshot({ completedT1: remoteCompletedT1, fetchedAt: Date.now() });
      },
      createFeishuTask: async (args) => {
        writeCalls.push({ op: 'create', args });
        if (failMode === 'create_secret') {
          const e = new Error('stderr: u-SECRET_USER_ACCESS_TOKEN_12345');
          e.code = 'CLI_AUTH';
          throw e;
        }
        return {
          guid: 'fs-created-99',
          profile: args.profile,
          title: args.summary,
          url: 'https://applink.feishu.cn/client/todo/task?guid=fs-created-99',
          completed: false,
          tasklistGuid: args.tasklistGuid || '',
          due: null,
        };
      },
      setFeishuTaskCompleted: async (args) => {
        writeCalls.push({ op: 'complete', args });
        if (failMode === 'complete_secret') {
          const e = new Error('stderr: APP_SECRET_SHOULD_NEVER_LEAK');
          e.code = 'CLI_FAILED';
          throw e;
        }
        return { guid: args.guid, profile: args.profile, completed: args.completed, status: args.completed ? 'done' : 'todo' };
      },
      commentFeishuTask: async (args) => {
        writeCalls.push({ op: 'comment', args });
        if (failMode === 'comment_secret') {
          const e = new Error('stderr: SESSION_COOKIE_SECRET_777');
          e.code = 'CLI_STORAGE';
          throw e;
        }
        return { ok: true, guid: args.guid, profile: args.profile, commentId: 'cmt-1' };
      },
    };

    const fsServer = createKanbanServer({
      dataDir: fsDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: false,
      feishuClient: mockFeishu,
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr = await fsServer.listen(0, '127.0.0.1');
    const fsBase = `http://127.0.0.1:${addr.port}`;
    const fGet = (p) => reqAt(fsBase, 'GET', p);
    const fPost = (p, body, tok = TOKEN) => reqAt(fsBase, 'POST', p, { body, token: tok });

    try {
      // Seed an unlinked active card matching fs-guid-1.
      const created = await fPost('/api/items/create', {
        title: '用量面板对接飞书任务',
        workspace: WS,
        status: 'doing',
        conversationId: CONV_A,
        nextStep: '联调详情抽屉',
        acceptanceCriteria: [{ text: '关联成功', done: false }],
      });
      assert.equal(created.status, 200, created.text);
      const cardId = created.json.item.id;

      // GET /api/state includes feishuSummary & feishuSuggestions (from hydrated cache, zero CLI calls!).
      assert.equal(loadCalls, 0);
      const st1 = (await fGet(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
      assert.equal(st1.feishuSummary.todoCount, 2);
      assert.equal(st1.feishuSummary.doneCount, 1);
      assert.equal(st1.feishuSummary.tasklistCount, 1);
      assert.equal(st1.feishuSummary.linkedCount, 0);
      assert.equal(st1.feishuSummary.authWarningCount, 1);
      assert.ok(!JSON.stringify(st1.feishuSummary).includes('RAW_STDERR_SHOULD_NOT_LEAK'), 'account errorMessage must be safe');
      assert.ok(Array.isArray(st1.feishuSuggestions[cardId]) && st1.feishuSuggestions[cardId].length >= 1, 'expected Feishu match suggestion');
      assert.equal(st1.feishuSuggestions[cardId][0].guid, 'fs-guid-1');

      // GET /api/feishu/tasks filtering, validation & URL sanitization.
      const tAll = await fGet('/api/feishu/tasks?status=all&profile=all');
      assert.equal(tAll.status, 200);
      assert.equal(tAll.json.tasks.length, 3);
      assert.equal(tAll.json.contextTasks.length, 1);
      assert.equal(tAll.json.tasks.find((t) => t.guid === 'fs-guid-1').url, 'https://applink.feishu.cn/client/todo/task?guid=fs-guid-1');
      assert.equal(tAll.json.tasks.find((t) => t.guid === 'fs-guid-2').url, '', 'javascript: URL must be stripped');
      assert.equal(tAll.json.tasks.find((t) => t.guid === 'fs-guid-3').url, '', 'non-feishu URL must be stripped');
      assert.equal(tAll.json.accounts[1].authHint, 'lark-cli auth login --profile cli_demo000000000001 --domain task');
      assert.equal((await fGet('/api/feishu/tasks?status=todo')).json.tasks.length, 2);
      assert.equal((await fGet('/api/feishu/tasks?status=done')).json.tasks.length, 1);
      assert.equal((await fGet('/api/feishu/tasks?profile=cli_demo000000000001')).json.tasks.length, 0);
      const badStatus = await fGet('/api/feishu/tasks?status=bogus');
      assert.equal(badStatus.status, 400);
      assert.equal(badStatus.json.errorCode, 'INVALID_STATUS');
      const badProf = await fGet('/api/feishu/tasks?profile=../evil');
      assert.equal(badProf.status, 400);
      assert.equal(badProf.json.errorCode, 'INVALID_ACCOUNT');

      // GET /api/feishu/draft
      assert.equal((await fGet('/api/feishu/draft')).status, 400);
      assert.equal((await fGet('/api/feishu/draft?id=REQ-999')).status, 404);
      const draft = await fGet(`/api/feishu/draft?id=${cardId}`);
      assert.equal(draft.status, 200);
      assert.equal(draft.json.summary, '用量面板对接飞书任务');
      assert.match(draft.json.description, /## /);

      // POST /api/feishu/link & linkedByKey & feishuLinked state filter
      assert.equal((await fPost('/api/feishu/link', { id: cardId, guid: 'missing', profile: 'team-work' })).status, 404);
      assert.equal((await fPost('/api/feishu/link', { id: cardId })).status, 400);
      const linked = await fPost('/api/feishu/link', { id: cardId, guid: 'fs-guid-1', profile: 'team-work' });
      assert.equal(linked.status, 200, linked.text);
      assert.equal(linked.json.item.feishuTask.guid, 'fs-guid-1');
      assert.equal(linked.json.item.feishuTask.profile, 'team-work');

      const tAfterLink = (await fGet('/api/feishu/tasks')).json;
      assert.equal(tAfterLink.linkedByKey['team-work:fs-guid-1'].length, 1);
      assert.equal(tAfterLink.linkedByKey['team-work:fs-guid-1'][0].id, cardId);
      assert.equal(tAfterLink.linkedByKey['team-work:fs-guid-1'][0].sessionId, CONV_A);

      const stLinked = (await fGet(`/api/state?workspace=${encodeURIComponent(WS)}`)).json;
      assert.equal(stLinked.feishuSummary.linkedCount, 1);
      assert.equal(stLinked.feishuSuggestions[cardId], undefined, 'linked card should not receive suggestions');
      assert.equal((await fGet(`/api/state?workspace=${encodeURIComponent(WS)}&feishuLinked=linked`)).json.items.length, 1);
      assert.equal((await fGet(`/api/state?workspace=${encodeURIComponent(WS)}&feishuLinked=unlinked`)).json.items.length, 0);

      // Single-flight POST /api/feishu/refresh + remote status sync + SSE
      const sse = openSse(fsBase);
      await sse.headersPromise;
      await sse.waitFor((e) => e.event === 'hello');
      const n0 = sse.events.length;
      remoteCompletedT1 = true;
      const [rf1, rf2] = await Promise.all([fPost('/api/feishu/refresh', {}), fPost('/api/feishu/refresh', {})]);
      assert.equal(rf1.status, 200);
      assert.equal(rf2.status, 200);
      assert.equal(loadCalls, 1, 'concurrent forced refresh calls must share one in-flight request');
      await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n0 && /feishu-updated/.test(e.data), 2000);
      await sse.waitFor((e) => e.event === 'update' && sse.events.indexOf(e) >= n0 && /store-updated/.test(e.data), 2000);
      sse.close();
      const syncedCard = await store.getItem(cardId, { dataDir: fsDataDir });
      assert.equal(syncedCard.feishuTask.completed, true, 'refresh should sync linked Feishu completion status');

      // POST /api/feishu/complete validation & cross-profile guard & alsoCompleteCard
      assert.equal((await fPost('/api/feishu/complete', { id: cardId, completed: false })).status, 400);
      assert.equal((await fPost('/api/feishu/complete', { id: cardId, completed: false, confirm: false })).status, 400);
      assert.equal((await fPost('/api/feishu/complete', { id: cardId, completed: 'yes', confirm: true })).status, 400);
      const crossComp = await fPost('/api/feishu/complete', { id: cardId, completed: false, confirm: true, profile: 'other-tenant' });
      assert.equal(crossComp.status, 400);
      assert.equal(crossComp.json.errorCode, 'INVALID_ACCOUNT');
      assert.equal(writeCalls.length, 0);

      const reopen = await fPost('/api/feishu/complete', { id: cardId, completed: false, confirm: true });
      assert.equal(reopen.status, 200, reopen.text);
      assert.equal(reopen.json.item.feishuTask.completed, false);
      assert.equal(writeCalls[0].args.profile, 'team-work');
      assert.equal(writeCalls[0].args.guid, 'fs-guid-1');

      const compBoth = await fPost('/api/feishu/complete', { id: cardId, completed: true, confirm: true, alsoCompleteCard: true });
      assert.equal(compBoth.status, 200, compBoth.text);
      assert.equal(compBoth.json.item.feishuTask.completed, true);
      assert.equal(compBoth.json.item.status, 'done');

      // POST /api/feishu/comment validation & local progress logging
      assert.equal((await fPost('/api/feishu/comment', { id: cardId, content: '进展 A' })).status, 400);
      assert.equal((await fPost('/api/feishu/comment', { id: cardId, content: '   ', confirm: true })).status, 400);
      assert.equal((await fPost('/api/feishu/comment', { id: cardId, content: 'x', confirm: true, profile: 'other' })).status, 400);
      const cmt = await fPost('/api/feishu/comment', { id: cardId, content: '已完成联调与单测', confirm: true });
      assert.equal(cmt.status, 200, cmt.text);
      assert.equal(cmt.json.comment.commentId, 'cmt-1');
      assert.ok(cmt.json.item.progress.some((p) => p.text.includes('已完成联调与单测') && p.text.includes('飞书评论')));

      // POST /api/feishu/unlink
      const unlinked = await fPost('/api/feishu/unlink', { id: cardId });
      assert.equal(unlinked.status, 200, unlinked.text);
      assert.equal(unlinked.json.item.feishuTask, null);
      assert.equal((await fPost('/api/feishu/complete', { id: cardId, completed: true, confirm: true })).status, 400);
      assert.equal((await fPost('/api/feishu/comment', { id: cardId, content: 'x', confirm: true })).status, 400);

      // POST /api/feishu/import (idempotent)
      assert.equal((await fPost('/api/feishu/import', { guid: 'missing', profile: 'team-work' })).status, 404);
      const imp1 = await fPost('/api/feishu/import', { guid: 'fs-guid-2', profile: 'team-work', workspace: WS, priority: 'p1' });
      assert.equal(imp1.status, 200, imp1.text);
      assert.equal(imp1.json.ok, true);
      assert.equal(imp1.json.existed, false);
      assert.equal(imp1.json.item.priority, 'p1');
      assert.equal(imp1.json.item.feishuTask.guid, 'fs-guid-2');
      const imp2 = await fPost('/api/feishu/import', { guid: 'fs-guid-2', profile: 'team-work', workspace: WS });
      assert.equal(imp2.status, 200);
      assert.equal(imp2.json.existed, true);
      assert.equal(imp2.json.item.id, imp1.json.item.id);

      // POST /api/feishu/create strict confirm + explicit authenticated profile checks
      const prevWrites = writeCalls.length;
      assert.equal((await fPost('/api/feishu/create', { id: cardId, profile: 'team-work', summary: '新任务' })).status, 400);
      assert.equal((await fPost('/api/feishu/create', { id: cardId, profile: 'team-work', summary: '新任务', confirm: false })).status, 400);
      const noProf = await fPost('/api/feishu/create', { id: cardId, profile: '', summary: '新任务', confirm: true });
      assert.equal(noProf.status, 400);
      assert.equal(noProf.json.errorCode, 'INVALID_ACCOUNT');
      const allProf = await fPost('/api/feishu/create', { id: cardId, profile: 'all', summary: '新任务', confirm: true });
      assert.equal(allProf.status, 400);
      assert.equal(allProf.json.errorCode, 'INVALID_ACCOUNT');
      const badAccCreate = await fPost('/api/feishu/create', { id: cardId, profile: 'cli_demo000000000001', summary: '新任务', confirm: true });
      assert.equal(badAccCreate.status, 400);
      assert.equal(badAccCreate.json.errorCode, 'CLI_AUTH');
      assert.equal((await fPost('/api/feishu/create', { id: cardId, profile: 'team-work', summary: '   ', confirm: true })).status, 400);
      assert.equal(writeCalls.length, prevWrites, 'invalid create requests must never invoke createFeishuTask');

      const createdFs = await fPost('/api/feishu/create', {
        id: cardId,
        profile: 'team-work',
        summary: '看板新建的飞书任务',
        tasklistGuid: 'tl-1',
        confirm: true,
      });
      assert.equal(createdFs.status, 200, createdFs.text);
      assert.equal(createdFs.json.task.guid, 'fs-created-99');
      assert.equal(createdFs.json.task.tasklistName, 'Team Tasks');
      assert.equal(createdFs.json.item.feishuTask.guid, 'fs-created-99');
      const afterCreateTasks = (await fGet('/api/feishu/tasks')).json;
      assert.ok(afterCreateTasks.tasks.some((t) => t.guid === 'fs-created-99'));

      // POST /api/items/summarize (manual/ai override & heuristic recompute)
      const cap = await store.captureUserPrompt({
        conversationId: CONV_A,
        workspace: WS,
        text: '帮我把看板上的需求标题和摘要都优化成完整可读的中文描述不要截断省略号',
        conversationTitle: 'Alpha work',
      }, { dataDir: fsDataDir });
      assert.ok(cap.item && cap.item.id, `expected captured item, got ${JSON.stringify(cap)}`);
      const sumAi = await fPost('/api/items/summarize', { id: cap.item.id, aiSummary: '优化看板标题与摘要，杜绝省略号截断。', summarySource: 'ai' });
      assert.equal(sumAi.status, 200, sumAi.text);
      assert.equal(sumAi.json.item.aiSummary, '优化看板标题与摘要，杜绝省略号截断。');
      assert.equal(sumAi.json.item.summarySource, 'ai');
      const sumAuto = await fPost('/api/items/summarize', { id: cap.item.id });
      assert.equal(sumAuto.status, 200, sumAuto.text);
      assert.ok(sumAuto.json.item.aiSummary.length > 0);
      assert.equal(sumAuto.json.item.originalPrompt, '帮我把看板上的需求标题和摘要都优化成完整可读的中文描述不要截断省略号');

      // Safe error-code masking: zero raw stderr or tokens ever leak into HTTP responses!
      loadDelayMs = 5;
      failMode = 'auth';
      const errRefresh = await fPost('/api/feishu/refresh', {});
      assert.equal(errRefresh.status, 502);
      assert.equal(errRefresh.json.errorCode, 'CLI_AUTH');
      assert.ok(!errRefresh.text.includes('SECRET_TOKEN_XYZ'));

      failMode = 'timeout';
      const errTimeout = await fPost('/api/feishu/refresh', {});
      assert.equal(errTimeout.status, 504);
      assert.equal(errTimeout.json.errorCode, 'CLI_TIMEOUT');
      assert.ok(!errTimeout.text.includes('secret_path'));

      failMode = 'create_secret';
      const errCreate = await fPost('/api/feishu/create', { id: cap.item.id, profile: 'team-work', summary: 'x', confirm: true });
      assert.equal(errCreate.status, 502);
      assert.equal(errCreate.json.errorCode, 'CLI_AUTH');
      assert.ok(!errCreate.text.includes('SECRET_USER_ACCESS_TOKEN'));

      failMode = 'complete_secret';
      const errComp = await fPost('/api/feishu/complete', { id: cardId, completed: true, confirm: true });
      assert.equal(errComp.status, 502);
      assert.equal(errComp.json.errorCode, 'CLI_FAILED');
      assert.ok(!errComp.text.includes('APP_SECRET_SHOULD_NEVER_LEAK'));

      failMode = 'comment_secret';
      const errCmt = await fPost('/api/feishu/comment', { id: cardId, content: 'hi', confirm: true });
      assert.equal(errCmt.status, 503);
      assert.equal(errCmt.json.errorCode, 'CLI_STORAGE');
      assert.ok(!errCmt.text.includes('SESSION_COOKIE_SECRET'));
    } finally {
      await fsServer.close();
    }
  });

  test('non-blocking startup auto-refresh hydrates empty cache in background and broadcasts SSE feishu-updated', async () => {
    const bgDataDir = join(TMP, 'feishu-bg-data');
    mkdirSync(bgDataDir, { recursive: true });
    let startedAt = 0;
    const bgServer = createKanbanServer({
      dataDir: bgDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: true,
      feishuClient: {
        readFeishuCache: () => null,
        loadFeishuWorkspace: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return makeFixtureSnapshot({ fetchedAt: Date.now() });
        },
      },
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    startedAt = Date.now();
    const addr = await bgServer.listen(0, '127.0.0.1');
    const listenElapsed = Date.now() - startedAt;
    assert.ok(listenElapsed < 200, `listen() must not block on Feishu refresh (${listenElapsed}ms)`);
    const bgBase = `http://127.0.0.1:${addr.port}`;
    const sse = openSse(bgBase);
    try {
      await sse.headersPromise;
      await sse.waitFor((e) => e.event === 'hello');
      await sse.waitFor((e) => e.event === 'update' && /feishu-updated/.test(e.data), 2000);
      const st = (await reqAt(bgBase, 'GET', '/api/state?allWorkspaces=1')).json;
      assert.equal(st.feishuSummary.todoCount, 2);
      assert.equal(st.feishuSummary.refreshing, false);
    } finally {
      sse.close();
      await bgServer.close();
    }
  });

  test('GET /api/feishu/tasks applies retry cooldown after a failed background load (no SSE loop)', async () => {
    const errDataDir = join(TMP, 'feishu-err-data');
    mkdirSync(errDataDir, { recursive: true });
    let attempts = 0;
    const errServer = createKanbanServer({
      dataDir: errDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: true,
      feishuClient: {
        readFeishuCache: () => null,
        loadFeishuWorkspace: async () => {
          attempts += 1;
          const e = new Error('ENOENT secret_env');
          e.code = 'CLI_MISSING';
          throw e;
        },
      },
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr = await errServer.listen(0, '127.0.0.1');
    const errBase = `http://127.0.0.1:${addr.port}`;
    try {
      await new Promise((r) => setTimeout(r, 40));
      const r1 = await reqAt(errBase, 'GET', '/api/feishu/tasks');
      const r2 = await reqAt(errBase, 'GET', '/api/feishu/tasks');
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r1.json.lastError.errorCode, 'CLI_MISSING');
      assert.ok(!r1.text.includes('secret_env'));
      assert.equal(attempts, 1, 'repeated GET /api/feishu/tasks during cooldown must not loop refresh');
    } finally {
      await errServer.close();
    }
  });

  test('GET /api/feishu/tasks and GET /api/state auto-refresh stale cache (> ttlMs), return cached data immediately, and respect cooldown', async () => {
    const staleDataDir = join(TMP, 'feishu-stale-data');
    mkdirSync(staleDataDir, { recursive: true });
    let loadCalls = 0;
    let lastForce = null;
    const makeHealthySnap = (title, fetchedAt = Date.now()) => {
      const snap = makeFixtureSnapshot({ fetchedAt });
      snap.accounts = [snap.accounts[0]]; // all accounts healthy
      snap.tasks = [{ ...snap.tasks[0], title }];
      return snap;
    };
    const staleServer = createKanbanServer({
      dataDir: staleDataDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: true,
      feishuCacheTtlMs: 80,
      feishuCooldownMs: 5000,
      feishuClient: {
        readFeishuCache: () => makeHealthySnap('旧缓存飞书任务', Date.now()),
        loadFeishuWorkspace: async (args) => {
          loadCalls += 1;
          lastForce = args.force;
          await new Promise((r) => setTimeout(r, 50));
          return makeHealthySnap('最新刷新飞书任务', Date.now());
        },
      },
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr = await staleServer.listen(0, '127.0.0.1');
    const staleBase = `http://127.0.0.1:${addr.port}`;
    try {
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(loadCalls, 0, 'fresh cache on startup must not refresh');

      // Wait until cache expires past 80ms TTL.
      await new Promise((r) => setTimeout(r, 95));
      const r1 = await reqAt(staleBase, 'GET', '/api/feishu/tasks');
      assert.equal(r1.status, 200);
      assert.equal(r1.json.refreshing, true, 'stale GET /api/feishu/tasks must return refreshing: true immediately');
      assert.equal(r1.json.tasks.length, 1);
      assert.equal(r1.json.tasks[0].title, '旧缓存飞书任务', 'existing cached tasks must be returned immediately');
      assert.equal(lastForce, true, 'stale background refresh must pass force: true');

      // Concurrent GET while refreshing must not start a second load.
      const rDuring = await reqAt(staleBase, 'GET', '/api/feishu/tasks');
      assert.equal(rDuring.json.refreshing, true);
      assert.equal(loadCalls, 1);

      // Wait for background refresh to finish.
      await new Promise((r) => setTimeout(r, 90));
      const r2 = await reqAt(staleBase, 'GET', '/api/feishu/tasks');
      assert.equal(r2.json.refreshing, false);
      assert.equal(r2.json.tasks[0].title, '最新刷新飞书任务');

      // Wait past TTL again while still within 5000ms cooldown -> must not spam refresh.
      await new Promise((r) => setTimeout(r, 100));
      const r3 = await reqAt(staleBase, 'GET', '/api/feishu/tasks');
      assert.equal(r3.json.refreshing, false);
      assert.equal(loadCalls, 1, 'must not spam refresh within cooldown');
    } finally {
      await staleServer.close();
    }

    // Also verify GET /api/state triggers stale auto-refresh and advances ETag immediately.
    const stateStaleDir = join(TMP, 'feishu-state-stale');
    mkdirSync(stateStaleDir, { recursive: true });
    let stateLoads = 0;
    const stateServer = createKanbanServer({
      dataDir: stateStaleDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: true,
      feishuCacheTtlMs: 70,
      feishuCooldownMs: 5000,
      feishuClient: {
        readFeishuCache: () => makeHealthySnap('初始状态任务', Date.now()),
        loadFeishuWorkspace: async () => {
          stateLoads += 1;
          await new Promise((r) => setTimeout(r, 40));
          return makeHealthySnap('状态后台刷新任务', Date.now());
        },
      },
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr2 = await stateServer.listen(0, '127.0.0.1');
    const stateBase = `http://127.0.0.1:${addr2.port}`;
    try {
      const s1 = (await reqAt(stateBase, 'GET', '/api/state?allWorkspaces=1')).json;
      assert.equal(s1.feishuSummary.refreshing, false);
      assert.equal(stateLoads, 0);

      await new Promise((r) => setTimeout(r, 95));
      const s2 = (await reqAt(stateBase, 'GET', `/api/state?allWorkspaces=1&etag=${s1.etag}`)).json;
      assert.ok(!s2.unchanged, 'stale auto-refresh must advance ETag instead of returning unchanged');
      assert.notEqual(s2.etag, s1.etag);
      assert.equal(s2.feishuSummary.refreshing, true);
      assert.equal(stateLoads, 1);

      await new Promise((r) => setTimeout(r, 80));
      const s3 = (await reqAt(stateBase, 'GET', `/api/state?allWorkspaces=1&etag=${s2.etag}`)).json;
      assert.ok(!s3.unchanged, 'completing refresh must advance ETag');
      assert.notEqual(s3.etag, s2.etag);
      assert.equal(s3.feishuSummary.refreshing, false);
    } finally {
      await stateServer.close();
    }
  });

  test('GET /api/feishu/tasks rechecks failed auth accounts (ok === false) after cooldown with force: true', async () => {
    const authRetryDir = join(TMP, 'feishu-auth-retry');
    mkdirSync(authRetryDir, { recursive: true });
    let loadCalls = 0;
    let lastForce = null;
    let accountFixed = false;
    const makeAuthSnap = (fixed) => {
      const snap = makeFixtureSnapshot({ fetchedAt: Date.now() });
      if (fixed) {
        snap.accounts = snap.accounts.map((a) => (a.id === 'cli_demo000000000001'
          ? { id: a.id, label: '已登录账号 · cli_demo000000000001', user: '已登录', ok: true, count: 1, todoCount: 1, doneCount: 0, tasklistCount: 0, truncated: false, contextPartial: false }
          : a));
      }
      return snap;
    };
    const authServer = createKanbanServer({
      dataDir: authRetryDir,
      brainDir: BRAIN_DIR,
      token: TOKEN,
      watch: false,
      enableAutoSync: false,
      enableFeishuAutoRefresh: true,
      feishuCacheTtlMs: 300_000,
      feishuCooldownMs: 90,
      feishuClient: {
        readFeishuCache: () => makeAuthSnap(false),
        loadFeishuWorkspace: async (args) => {
          loadCalls += 1;
          lastForce = args.force;
          await new Promise((r) => setTimeout(r, 35));
          return makeAuthSnap(accountFixed);
        },
      },
      tracker: fakeTracker(),
      preloadJs: '',
      log: () => {},
    });
    const addr = await authServer.listen(0, '127.0.0.1');
    const authBase = `http://127.0.0.1:${addr.port}`;
    try {
      await new Promise((r) => setTimeout(r, 20));
      // Fresh cache on startup & /api/state should not spam CLI while user is on Kanban tab.
      const st0 = (await reqAt(authBase, 'GET', '/api/state?allWorkspaces=1')).json;
      assert.equal(st0.feishuSummary.authWarningCount, 1);
      assert.equal(loadCalls, 0);

      // Opening Feishu tasks triggers background recheck with force: true and returns cached tasks immediately.
      const r1 = await reqAt(authBase, 'GET', '/api/feishu/tasks');
      assert.equal(r1.status, 200);
      assert.equal(r1.json.refreshing, true);
      assert.equal(r1.json.tasks.length, 3);
      assert.equal(loadCalls, 1);
      assert.equal(lastForce, true);

      // Wait for first recheck (still failed) -> immediate next GET is within 90ms cooldown.
      await new Promise((r) => setTimeout(r, 55));
      const r2 = await reqAt(authBase, 'GET', '/api/feishu/tasks');
      assert.equal(r2.json.refreshing, false);
      assert.equal(r2.json.summary.authWarningCount, 1);
      assert.equal(loadCalls, 1, 'must not recheck failed account before cooldown elapses');

      // User completes `lark-cli auth login`; wait past cooldown and reopen Feishu tab.
      accountFixed = true;
      await new Promise((r) => setTimeout(r, 110));
      const r3 = await reqAt(authBase, 'GET', '/api/feishu/tasks');
      assert.equal(r3.json.refreshing, true);
      assert.equal(loadCalls, 2);

      await new Promise((r) => setTimeout(r, 60));
      const r4 = await reqAt(authBase, 'GET', '/api/feishu/tasks');
      assert.equal(r4.json.refreshing, false);
      assert.equal(r4.json.summary.authWarningCount, 0);
      assert.ok(r4.json.accounts.every((a) => a.ok === true));

      // Once all accounts are healthy and cache is fresh, waiting past cooldown does not trigger again.
      await new Promise((r) => setTimeout(r, 110));
      const r5 = await reqAt(authBase, 'GET', '/api/feishu/tasks');
      assert.equal(r5.json.refreshing, false);
      assert.equal(loadCalls, 2);
    } finally {
      await authServer.close();
    }
  });

  test('frontend buildFeishuTree keeps same-profile parents, includes contextOnly ancestors, and breaks cycles without dropping tasks', () => {
    const src = readFileSync(join(SIDECAR_DIR, 'public', 'app.js'), 'utf8');
    // Stub a minimal browser window/document so the IIFE attaches window.__agyKanban without booting network.
    const listeners = [];
    const ctx = {
      URL,
      URLSearchParams,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      RegExp,
      JSON,
      Error,
      Promise,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      encodeURI,
      encodeURIComponent,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      location: { pathname: '/board', search: '' },
      localStorage: { getItem: () => null, setItem: () => {} },
      document: {
        readyState: 'loading',
        addEventListener: (ev, fn) => listeners.push([ev, fn]),
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      window: null,
      Node: function Node() {},
      CSS: { escape: (s) => s },
    };
    ctx.window = ctx;
    vm.runInNewContext(src, ctx, { filename: 'app.js' });
    const { buildFeishuTree, safeFeishuUrl, cardSummaryText, hasDistinctSummary, buildProfileShortLabels, prefs: boardPrefs } = ctx.window.__agyKanban;

    // Default scopeMode on /board is 'current' and prefVersion migrates legacy 'all' prefs once.
    assert.equal(boardPrefs.scopeMode, 'current');
    assert.equal(boardPrefs.prefVersion, 2);

    const saved = {};
    const makeCtxWithStorage = (initialRaw) => {
      const storeMap = initialRaw ? { 'agy-kanban:prefs:board': JSON.stringify(initialRaw) } : {};
      const c = {
        ...ctx,
        window: null,
        localStorage: {
          getItem: (k) => (k in storeMap ? storeMap[k] : null),
          setItem: (k, v) => { storeMap[k] = v; saved[k] = v; },
        },
        document: { readyState: 'loading', addEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] },
      };
      c.window = c;
      vm.runInNewContext(src, c, { filename: 'app.js' });
      return c.window.__agyKanban.prefs;
    };
    const migrated = makeCtxWithStorage({ scopeMode: 'all', pickedWorkspace: '/old' });
    assert.equal(migrated.scopeMode, 'current', 'legacy v1 scopeMode=all must migrate once to current');
    assert.equal(migrated.pickedWorkspace, '');
    assert.equal(migrated.prefVersion, 2);
    const preserved = makeCtxWithStorage({ prefVersion: 2, scopeMode: 'all', pickedWorkspace: '' });
    assert.equal(preserved.scopeMode, 'all', 'explicit v2 scopeMode=all must be preserved');

    // Duplicate summary suppression & leading title-echo stripping (ignore whitespace & punctuation)
    assert.equal(hasDistinctSummary({ title: '修复飞书无限加载', aiSummary: '修复飞书无限加载。' }), false);
    assert.equal(hasDistinctSummary({ title: '修复飞书无限加载问题', aiSummary: '修复飞书无限加载' }), false);
    assert.equal(hasDistinctSummary({ title: '修复飞书无限加载', aiSummary: '' }), false);
    assert.equal(hasDistinctSummary({ title: '修复飞书无限加载', aiSummary: '移除 EventSource 并改用 2s 可见性感知 ETag 轮询。' }), true);
    assert.equal(
      cardSummaryText({ title: '侧边浏览器组件', aiSummary: '侧边浏览器组件；最新关注：再触发一次吧，然后帮我盯着' }),
      '最新关注：再触发一次吧，然后帮我盯着',
    );
    assert.equal(
      cardSummaryText({
        title: '我想知道 policy-v2 在实际训练使用中有什么细节技巧吗，为什么我们训出来的执行任务成功率很低而且结果不稳定',
        aiSummary: '我想知道 policy-v2 在实际训练使用中有什么细节技巧吗，为什么我们训出来的执行任务成功率很低而且结果不稳定；最新关注：现在模型收敛很慢怎么办',
      }),
      '最新关注：现在模型收敛很慢怎么办',
    );
    assert.equal(
      cardSummaryText({
        title: '我感觉现在有点太复杂了做的，能否大幅简化侧栏和全页看板的布局',
        aiSummary: '我感觉现在有点太复杂了做的，能否大幅简化侧栏和全页看板的布局让界面更聚焦；最新关注：调整成默认显示当前项目的需求',
      }),
      '最新关注：调整成默认显示当前项目的需求',
    );

    // Repetitive same-user Feishu profile labels shorten cleanly
    const shortMap = buildProfileShortLabels([
      { id: 'cli_demo000000000001', label: 'Alice · cli_demo000000000001', user: 'Alice' },
      { id: 'team-work', label: 'Alice · team-work', user: 'Alice' },
    ]);
    assert.equal(shortMap.get('cli_demo000000000001'), 'cli_demo…');
    assert.equal(shortMap.get('team-work'), 'team-work');

    // Strict URL sanitization
    assert.equal(safeFeishuUrl('https://applink.feishu.cn/client/todo/task?guid=1'), 'https://applink.feishu.cn/client/todo/task?guid=1');
    assert.equal(safeFeishuUrl('https://open.larksuite.com/task/1'), 'https://open.larksuite.com/task/1');
    assert.equal(safeFeishuUrl('http://applink.feishu.cn/x'), '');
    assert.equal(safeFeishuUrl('https://user:pass@applink.feishu.cn/x'), '');
    assert.equal(safeFeishuUrl('https://evil.feishu.cn.attacker.com/x'), '');
    assert.equal(safeFeishuUrl('javascript:alert(1)'), '');

    // Cycle A <-> B, self-loop C -> C, cross-profile collision p2:child -> p1:shared, and contextOnly parent.
    const tasks = [
      { key: 'p1:a', guid: 'a', profile: 'p1', title: 'Cycle A', parentTaskGuid: 'b', completed: false },
      { key: 'p1:b', guid: 'b', profile: 'p1', title: 'Cycle B', parentTaskGuid: 'a', completed: false },
      { key: 'p1:c', guid: 'c', profile: 'p1', title: 'Self loop C', parentTaskGuid: 'c', completed: false },
      { key: 'p1:shared', guid: 'shared', profile: 'p1', title: 'P1 Parent', parentTaskGuid: null, completed: false },
      { key: 'p2:child', guid: 'child', profile: 'p2', title: 'P2 Child (same guid ref, different profile)', parentTaskGuid: 'shared', completed: false },
      { key: 'p1:leaf', guid: 'leaf', profile: 'p1', title: 'Leaf under contextOnly', parentTaskGuid: 'ctx-parent', completed: false },
    ];
    const contextTasks = [
      { key: 'p1:ctx-parent', guid: 'ctx-parent', profile: 'p1', title: 'Completed Parent Header', parentTaskGuid: null, completed: true, contextOnly: true },
      { key: 'p1:unused-ctx', guid: 'unused-ctx', profile: 'p1', title: 'Unused Context Parent', parentTaskGuid: null, completed: true, contextOnly: true },
    ];
    const { roots, allNodes } = buildFeishuTree(tasks, tasks, contextTasks);
    const walked = [];
    const walk = (n) => { walked.push(n.key); for (const ch of n.children) walk(ch); };
    for (const r of roots) walk(r);

    // Every filtered task + only the needed contextOnly ancestor must be visited exactly once.
    assert.equal(walked.length, new Set(walked).size, 'no duplicate/loop visits');
    for (const t of tasks) assert.ok(walked.includes(t.key), `task ${t.key} must not be dropped`);
    assert.ok(walked.includes('p1:ctx-parent'), 'needed contextOnly parent should appear');
    assert.ok(!walked.includes('p1:unused-ctx'), 'unused contextOnly parent should be omitted');
    assert.ok(allNodes.get('p1:ctx-parent').task.contextOnly === true);
    // Cross-profile child MUST stay a root, never attached under p1:shared!
    assert.ok(roots.some((r) => r.key === 'p2:child'), 'p2:child must not attach across profiles');
    assert.equal(allNodes.get('p1:shared').children.length, 0);
  });

  test('frontend aux pane makes project doing and todo sections collapsible with persistence and search auto-expand', () => {
    const src = readFileSync(join(SIDECAR_DIR, 'public', 'app.js'), 'utf8');
    class FakeNode {
      constructor(tag, text = '') {
        this.tag = tag;
        this.className = '';
        this.attrs = {};
        this.dataset = {};
        this.style = {};
        this.children = [];
        this.listeners = {};
        this._text = text;
      }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      getAttribute(k) { return this.attrs[k] ?? null; }
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      appendChild(c) { this.children.push(c); return c; }
      get firstChild() { return this.children[0] || null; }
      removeChild(c) { const idx = this.children.indexOf(c); if (idx >= 0) this.children.splice(idx, 1); return c; }
      set textContent(v) { this.children = []; this._text = String(v ?? ''); }
      get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
      click() { for (const fn of (this.listeners.click || [])) fn({ stopPropagation() {}, preventDefault() {}, target: this }); }
      findAll(pred, out = []) {
        if (pred(this)) out.push(this);
        for (const c of this.children) c.findAll(pred, out);
        return out;
      }
    }

    const storage = {};
    const bootAuxVm = () => {
      const ctx = {
        URL, URLSearchParams, Date, Math, Number, String, Boolean, Array, Object, Map, Set, RegExp, JSON, Error, Promise,
        parseInt, parseFloat, isNaN, isFinite, encodeURI, encodeURIComponent,
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, requestAnimationFrame: () => 0,
        location: { pathname: '/', search: `?conversationId=${CONV_A}` },
        localStorage: {
          getItem: (k) => (k in storage ? storage[k] : null),
          setItem: (k, v) => { storage[k] = String(v); },
        },
        document: {
          readyState: 'loading',
          addEventListener: () => {},
          createElement: (tag) => new FakeNode(tag),
          createTextNode: (t) => new FakeNode('#text', String(t)),
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        window: null,
        Node: FakeNode,
        CSS: { escape: (s) => s },
      };
      ctx.window = ctx;
      vm.runInNewContext(src, ctx, { filename: 'app.js' });
      return ctx.window.__agyKanban;
    };

    const sampleData = {
      scope: { all: false, workspaceKey: WS },
      items: [
        { id: 'REQ-001', title: '当前会话卡片', status: 'doing', priority: 'p1', workspaceKey: WS, sessions: [{ conversationId: CONV_A }] },
        { id: 'REQ-002', title: '项目进行中卡片 Alpha', status: 'doing', priority: 'p2', workspaceKey: WS, sessions: [{ conversationId: CONV_B }] },
        { id: 'REQ-003', title: '项目待办卡片 Beta', status: 'todo', priority: 'p2', workspaceKey: WS, sessions: [] },
        { id: 'REQ-004', title: '已完成卡片 Gamma', status: 'done', priority: 'p2', workspaceKey: WS, sessions: [] },
      ],
      conversations: [],
    };

    const app1 = bootAuxVm();
    assert.equal(app1.prefs.auxDoingCollapsed, false);
    assert.equal(app1.prefs.auxTodoCollapsed, false);
    assert.equal(app1.prefs.auxDoneOpen, false);

    app1.state.data = sampleData;
    const root = new FakeNode('div');
    const secByLabel = (label) => root.children.find((s) => s.getAttribute('aria-label') === label);
    const collapseBtn = (sec) => sec.findAll((n) => n.tag === 'button' && n.className.includes('collapse-btn'))[0];
    const hasList = (sec) => sec.children.some((c) => c.className === 'list');

    app1.renderAux(root);
    // 当前会话 is always visible without a collapse button; 本项目进行中 & 本项目待办 start expanded; 已完成 starts collapsed.
    assert.equal(collapseBtn(secByLabel('当前会话')), undefined);
    assert.equal(hasList(secByLabel('当前会话')), true);
    assert.equal(collapseBtn(secByLabel('本项目进行中')).getAttribute('aria-expanded'), 'true');
    assert.ok(collapseBtn(secByLabel('本项目进行中')).textContent.includes('▾'));
    assert.equal(hasList(secByLabel('本项目进行中')), true);
    assert.equal(collapseBtn(secByLabel('本项目待办')).getAttribute('aria-expanded'), 'true');
    assert.equal(hasList(secByLabel('本项目待办')), true);
    assert.equal(collapseBtn(secByLabel('已完成')).getAttribute('aria-expanded'), 'false');
    assert.equal(hasList(secByLabel('已完成')), false);

    // Click 本项目进行中 -> collapses, persists in localStorage, hides its cards
    collapseBtn(secByLabel('本项目进行中')).click();
    assert.equal(app1.prefs.auxDoingCollapsed, true);
    assert.equal(JSON.parse(storage['agy-kanban:prefs:aux']).auxDoingCollapsed, true);
    assert.equal(collapseBtn(secByLabel('本项目进行中')).getAttribute('aria-expanded'), 'false');
    assert.ok(collapseBtn(secByLabel('本项目进行中')).textContent.includes('▸'));
    assert.equal(hasList(secByLabel('本项目进行中')), false);
    assert.equal(hasList(secByLabel('当前会话')), true);
    assert.equal(hasList(secByLabel('本项目待办')), true);

    // Click 本项目待办 -> collapses & persists
    collapseBtn(secByLabel('本项目待办')).click();
    assert.equal(app1.prefs.auxTodoCollapsed, true);
    assert.equal(JSON.parse(storage['agy-kanban:prefs:aux']).auxTodoCollapsed, true);
    assert.equal(collapseBtn(secByLabel('本项目待办')).getAttribute('aria-expanded'), 'false');
    assert.equal(hasList(secByLabel('本项目待办')), false);

    // Smart search temporarily expands matching collapsed section without overwriting prefs
    app1.state.filter.query = 'Alpha';
    app1.renderAux(root);
    assert.equal(app1.prefs.auxDoingCollapsed, true, 'search must not overwrite saved collapsed pref');
    assert.equal(collapseBtn(secByLabel('本项目进行中')).getAttribute('aria-expanded'), 'true');
    assert.equal(hasList(secByLabel('本项目进行中')), true);

    // Clearing search restores collapsed state
    app1.state.filter.query = '';
    app1.renderAux(root);
    assert.equal(collapseBtn(secByLabel('本项目进行中')).getAttribute('aria-expanded'), 'false');
    assert.equal(hasList(secByLabel('本项目进行中')), false);

    // Reloading from localStorage preserves collapsed prefs and clicking re-expands cleanly
    const app2 = bootAuxVm();
    assert.equal(app2.prefs.auxDoingCollapsed, true);
    assert.equal(app2.prefs.auxTodoCollapsed, true);
    app2.state.data = sampleData;
    const root2 = new FakeNode('div');
    app2.renderAux(root2);
    const doingSec2 = root2.children.find((s) => s.getAttribute('aria-label') === '本项目进行中');
    assert.equal(collapseBtn(doingSec2).getAttribute('aria-expanded'), 'false');
    assert.equal(hasList(doingSec2), false);
    collapseBtn(doingSec2).click();
    assert.equal(app2.prefs.auxDoingCollapsed, false);
    const doingSec2Open = root2.children.find((s) => s.getAttribute('aria-label') === '本项目进行中');
    assert.equal(collapseBtn(doingSec2Open).getAttribute('aria-expanded'), 'true');
    assert.equal(hasList(doingSec2Open), true);
  });
});
