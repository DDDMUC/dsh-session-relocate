/**
 * 主机插件的集成测试：用假的 cordis ctx 把 src/plugin.js 真正挂起来，
 * 然后**通过 HTTP 处理器**跑 describe / move / status，验证桥接形状与端到端行为。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { encodeSegment, projectDir } from '../src/paths.js';
import { readFirstLine } from '../src/zstd.js';
import { apply, descendantIdsOf } from '../src/plugin.js';
import { SESSION_ID, makeFixture, assertSingleOccurrence } from './helpers.js';

/** 造一个够用的假 cordis ctx，并把 webServer 注册到的路由抓出来。 */
function makeCtx(fixture, config) {
  const routes = [];
  const events = new Map();
  const effects = [];
  const calls = [];
  const live = new Map();
  /** 模拟 SessionStore 的 entered 记录表：detach() 就是「释放活会话」的那条私有缝。 */
  const liveEntries = new Map();
  /** 模拟后端的 writers 表：live 写句柄，就地接管要从这里取。 */
  const writers = new Map();
  const handles = new Map();
  /** 模拟注册表的路径索引（entity.mutate 会用它过滤 sessionIds）。 */
  const sessionPaths = new Map();
  const state = { openFails: false };
  const workspaces = [];

  /** 模拟 JsonlSessionHandle 里我们用到的那些面。 */
  function makeHandle(id, cwd) {
    let chain = Promise.resolve();
    const handle = {
      header: { version: 4, id, createdAt: Date.now(), cwd, isSeeded: false },
      lease: { async release() { calls.push(['lease-release', id]); } },
      async drainLive() { calls.push(['drain', id]); },
      async flush() { calls.push(['handle-flush', id]); },
      async ensureLease() {
        calls.push(['ensure-lease', id]);
        if (handle.lease === null) handle.lease = { async release() { calls.push(['lease-release-again', id]); } };
      },
      enqueueChain(op) {
        const next = chain.then(op);
        chain = next.catch(() => {});
        return next;
      },
    };
    return handle;
  }

  function directoryOf(workspacePath) {
    return join(projectDir(fixture.sessionsRoot, workspacePath), encodeSegment(SESSION_ID));
  }

  function makeEntity(id, path, title) {
    const record = { id, path, title, sessionIds: [] };
    const entity = {
      id, path, title, record,
      get sessionIds() { return record.sessionIds; },
      async attachSession(sessionId) {
        const dir = directoryOf(path);
        const file = join(dir, 'session.v4.jsonl.zstd');
        if (!existsSync(file)) throw new Error('cannot attach: no log under ' + dir);
        const header = JSON.parse(readFirstLine(readFileSync(file)));
        if (header.cwd !== path) throw new Error('cannot attach ' + sessionId + ' to ' + path + ': its cwd is ' + header.cwd);
        calls.push(['attach', id, sessionId]);
        if (!record.sessionIds.includes(sessionId)) record.sessionIds.unshift(sessionId);
      },
      async detachSession(sessionId) {
        calls.push(['detach', id, sessionId]);
        record.sessionIds = record.sessionIds.filter((entry) => entry !== sessionId);
      },
      // 复刻真实 entity.mutate：写入前按 host.sessionPath(id) 过滤 sessionIds。
      async mutate(fn) {
        const next = fn(record);
        if (next !== record) {
          record.sessionIds = next.sessionIds.filter((entry) => sessionPaths.get(entry) === next.path);
        }
        calls.push(['mutate', id]);
      },
    };
    workspaces.push(entity);
    return entity;
  }

  makeEntity('ws-src', fixture.srcWs, '源工作区');
  // 现实里会话创建时就登记在所属工作区；孤儿场景由测试自己把它摘掉。
  workspaces[0].record.sessionIds.push(SESSION_ID);
  makeEntity('ws-dst', fixture.dstWs, '目标工作区');

  const sctx = {
    webServer: { register(route) { routes.push(route); return () => {}; } },
    effect(fn, name) { effects.push(name); return fn(); },
    on(event, handler) { events.set(event, handler); return () => {}; },
    get: (name) => ctx.get(name),
  };

  const ctx = {
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => live.get(id),
          flush: async (session) => { calls.push(['flush', session.id]); },
          store: liveEntries,
        };
      }
      return undefined;
    },
    sessionPersistence: {
      root: fixture.sessionsRoot,
      // 真实位置是后端的 tracker.writers（不是持久化服务本身）
      tracker: { writers },
      // 写打开探针：成功即代表没有活跃写者（也就是释放成功）。
      async open(id, access) {
        calls.push(['open', id, access]);
        if (state.openFails === true) throw new Error('session "' + id + '" is already owned by an active writer');
        return { close: async () => { calls.push(['close', id]); } };
      },
      async stat(id) {
        if (id !== SESSION_ID) return undefined;
        for (const dir of [fixture.srcDir, fixture.dstDir]) {
          const file = join(dir, 'session.v4.jsonl.zstd');
          if (existsSync(file)) return { header: JSON.parse(readFirstLine(readFileSync(file))) };
        }
        return undefined;
      },
      // 复刻后端的 locate：返回当前 generation 的路径；插件取父目录当会话目录。
      locate(meta) {
        return { kind: 'jsonl', path: join(projectDir(fixture.sessionsRoot, meta.cwd), encodeSegment(meta.id), 'session.v4.jsonl.zstd') };
      },
    },
    workspaceRegistry: {
      list: () => workspaces,
      get: (id) => workspaces.find((entity) => entity.id === id),
      async create(path) {
        // 复刻真实注册表：内部会先 realpath 目标路径（目录不存在就 ENOENT）。
        if (!existsSync(path)) throw new Error("ENOENT: no such file or directory, realpath '" + path + "'");
        calls.push(['create', path]);
        const entity = makeEntity('ws-new', path, path);
        return entity;
      },
      async listStoredHeaders() { return []; },
      async replaceHeaderIndex() { calls.push(['refresh']); },
      async enqueueOperation(operation) { return await operation(); },
      sessionPaths,
      headers: new Map(),
      invalidSessionPaths: new Map(),
    },
    async waterfall() { return []; },
    inject(names, callback) {
      if (names.includes('webServer')) callback(sctx);
    },
    on(event, handler) {
      events.set(event, handler);
      return () => {};
    },
  };

  /** 把一个会话造成「已打开」：live + entered 记录（+ 可选 live 写句柄）。 */
  function makeLive(id, options) {
    const withWriter = options === undefined || options.withWriter !== false;
    // 真实 Session.header 是**普通字段**，但字段值是 deep-frozen 的；这里同样冻住，
    // 用来证明插件是靠「整体换对象」而不是「改字段」来同步的。
    const header = options !== undefined && options.header !== undefined
      ? options.header
      : Object.freeze({ version: 4, id, createdAt: 1790000000000, cwd: fixture.srcWs, isSeeded: false });
    live.set(id, { id, header });
    liveEntries.set(id, {
      id,
      detach() {
        calls.push(['detach-live', id]);
        live.delete(id);
        liveEntries.delete(id);
      },
    });
    sessionPaths.set(id, fixture.srcWs);
    if (withWriter) {
      const handle = makeHandle(id, fixture.srcWs);
      writers.set(id, handle);
      handles.set(id, handle);
    }
  }

  apply(ctx, config);
  return { ctx, routes, events, calls, live, liveEntries, writers, handles, sessionPaths, state, workspaces, effects, makeLive };
}

/** 用一个假的 req/res 调一次路由处理器。 */
async function call(route, method, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = method;
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    end(payload) { this.body = payload === undefined ? '' : payload.toString('utf8'); },
  };
  await route.handler(req, res);
  return { status: res.statusCode, json: res.body.length > 0 ? JSON.parse(res.body) : undefined };
}

function routeFor(routes, suffix) {
  const found = routes.find((route) => route.path.endsWith(suffix));
  assert.ok(found !== undefined, '找不到路由 ' + suffix + '（已注册：' + routes.map((r) => r.path).join(', ') + '）');
  return found;
}

test('apply 注册 5 条桥接路由，并注入引导全局', async () => {
  const fixture = makeFixture('plugin-wire', 'plugin');
  const harness = makeCtx(fixture, { bridgePrefix: '/api/test-move', sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  assert.deepEqual(harness.routes.map((route) => route.path).sort(), [
    '/api/test-move/describe', '/api/test-move/move', '/api/test-move/move-commit', '/api/test-move/move-out', '/api/test-move/status',
  ]);
  assert.deepEqual(harness.routes.map((route) => route.kind), ['exact', 'exact', 'exact', 'exact', 'exact']);

  const table = [];
  harness.events.get('webserver/index-inject')(table);
  assert.equal(table.length, 1);
  assert.equal(table[0].kind, 'global');
  assert.equal(table[0].name, '__DSH_SESSION_RELOCATE__');
  assert.equal(table[0].value.prefix, '/api/test-move');
  rmSync(fixture.base, { recursive: true, force: true });
});

test('describe：不带 sessionId 时列出工作区', async () => {
  const fixture = makeFixture('plugin-describe-list', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const result = await call(routeFor(harness.routes, '/describe'), 'POST', {});
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.session, null);
  assert.deepEqual(result.json.workspaces.map((workspace) => workspace.id).sort(), ['ws-dst', 'ws-src']);
  assert.equal(result.json.workspaces.every((workspace) => workspace.current === undefined), true);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('describe：带 sessionId 时给出当前工作区与可迁移性', async () => {
  const fixture = makeFixture('plugin-describe-one', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const result = await call(routeFor(harness.routes, '/describe'), 'POST', { sessionId: SESSION_ID });
  assert.equal(result.json.ok, true);
  assert.equal(result.json.session.canMove, true);
  assert.equal(result.json.session.currentWorkspaceId, 'ws-src');
  assert.equal(result.json.session.memberOfWorkspaceId, 'ws-src');
  assert.equal(result.json.session.cwdMatchesWorkspaceId, 'ws-src');
  assert.equal(result.json.session.currentWorkspaceBy, 'membership');
  assert.equal(result.json.session.reason, null);
  assert.equal(result.json.session.live, false);
  const current = result.json.workspaces.filter((workspace) => workspace.current);
  assert.deepEqual(current.map((workspace) => workspace.id), ['ws-src']);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('describe / move：cwd 在 DSH 但注册表没归属 → 不算当前工作区，move 补归属', async () => {
  const fixture = makeFixture('plugin-describe-orphan', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const src = harness.workspaces.find((entity) => entity.id === 'ws-src');
  src.record.sessionIds.length = 0;

  const described = await call(routeFor(harness.routes, '/describe'), 'POST', { sessionId: SESSION_ID });
  assert.equal(described.json.session.currentWorkspaceId, null, '没归属就不该标成当前工作区');
  assert.equal(described.json.session.memberOfWorkspaceId, null);
  assert.equal(described.json.session.cwdMatchesWorkspaceId, 'ws-src');
  assert.equal(described.json.session.currentWorkspaceBy, null, '没有归属就没有「当前工作区」');
  assert.deepEqual(described.json.workspaces.filter((workspace) => workspace.current), [], 'DSH 必须留在目标列表里');

  const moved = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-src' });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.ok, true);
  assert.equal(moved.json.applied, 'attached');
  assert.equal(moved.json.targetWorkspaceId, 'ws-src');
  assert.ok(harness.calls.some((entry) => entry[0] === 'mutate' && entry[1] === 'ws-src'), '应当把归属写进注册表');
  rmSync(fixture.base, { recursive: true, force: true });
});

test('describe：打开中的会话可搬，并标明会「就地接管」', async () => {
  const fixture = makeFixture('plugin-describe-live', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  harness.makeLive(SESSION_ID);
  const result = await call(routeFor(harness.routes, '/describe'), 'POST', { sessionId: SESSION_ID });
  assert.equal(result.json.session.live, true);
  assert.equal(result.json.session.canMove, true, '打开中也应当可以搬');
  assert.equal(result.json.session.willHandoff, true, '界面据此提示「会就地接管」');
  assert.equal(result.json.session.willRelease, false);
  assert.equal(result.json.session.reason, null);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('describe：moveLive=false 且 releaseLive=false 时打开中的会话被拒', async () => {
  const fixture = makeFixture('plugin-describe-norelease', 'plugin');
  const harness = makeCtx(fixture, {
    sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base,
    moveLive: false, releaseLive: false,
  });
  harness.makeLive(SESSION_ID);
  const result = await call(routeFor(harness.routes, '/describe'), 'POST', { sessionId: SESSION_ID });
  assert.equal(result.json.session.canMove, false);
  assert.match(result.json.session.reason, /releaseLive=false/);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：通过桥接真的把会话搬走，之后再 describe 指向新工作区', async () => {
  const fixture = makeFixture('plugin-move', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const moveRoute = routeFor(harness.routes, '/move');
  const describeRoute = routeFor(harness.routes, '/describe');

  const before = await call(describeRoute, 'POST', { sessionId: SESSION_ID });
  assert.equal(before.json.session.currentWorkspaceId, 'ws-src');

  const result = await call(moveRoute, 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.applied, 'live');
  assert.equal(result.json.to, fixture.dstWs);
  assert.ok(!existsSync(fixture.srcDir));
  assert.ok(existsSync(fixture.dstDir));
  assert.deepEqual(harness.calls, [['mutate', 'ws-dst'], ['mutate', 'ws-src']], '冷搬移走定向归属写入，不再重建全量索引');

  const after = await call(describeRoute, 'POST', { sessionId: SESSION_ID });
  assert.equal(after.json.session.currentWorkspaceId, 'ws-dst');
  assert.equal(after.json.session.cwd, fixture.dstWs);
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：正在跑的会话走「就地接管」——不释放、换 header、写链内搬文件', async () => {
  const fixture = makeFixture('plugin-move-live', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  harness.makeLive(SESSION_ID);
  const handle = harness.handles.get(SESSION_ID);
  assert.equal(handle.header.cwd, fixture.srcWs, '前置：写句柄的 header 指向源工作区');

  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });

  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.applied, 'live');
  assert.equal(result.json.handedOff, true, '回执必须标明这次是就地接管');
  assert.equal(result.json.released, false, '就地接管不该释放会话');
  assert.equal(harness.live.has(SESSION_ID), true, '会话必须还活着（turn 不中断）');
  // 写句柄已经被指向新路径，锁已释放（下次写入会在新路径重建）
  assert.equal(handle.header.cwd, fixture.dstWs, '写句柄的 header 必须换成目标 cwd');
  assert.equal(handle.lease, null, '内核写锁必须已释放');
  // 内存里那条 live Session 的 header 也必须换 —— 否则 session-query 会认为磁盘与内存冲突，
  // 整个 /api/session/list 报错（issues#1）。真实 header 是冻结对象，所以这里必须换引用。
  const session = harness.live.get(SESSION_ID);
  assert.equal(session.header.cwd, fixture.dstWs, 'live Session 的 header.cwd 必须同步成目标 cwd');
  assert.equal(session.header.id, SESSION_ID, '其它字段原样保留');
  assert.equal(Object.isFrozen(session.header), true, '换上去的 header 仍然要是冻结对象');
  // 归属走的是旁路（adoptSession），不是 attachSession
  assert.deepEqual(harness.calls, [
    ['drain', SESSION_ID],
    ['handle-flush', SESSION_ID],
    ['ensure-lease', SESSION_ID],
    ['lease-release', SESSION_ID],
    ['mutate', 'ws-dst'],
    ['mutate', 'ws-src'],
  ]);
  assert.equal(harness.sessionPaths.get(SESSION_ID), fixture.dstWs, '路径索引必须指向新工作区');
  assert.ok(!existsSync(fixture.srcDir));
  assert.ok(existsSync(fixture.dstDir));
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：探测不到写句柄时绝不静默接管，退回释放路径', async () => {
  const fixture = makeFixture('plugin-move-live-nowriter', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  harness.makeLive(SESSION_ID, { withWriter: false });
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, true);
  assert.equal(result.json.handedOff, false, '没有写句柄就不该声称接管');
  assert.equal(result.json.released, true, '应当退回「先释放再搬」');
  assert.equal(harness.live.has(SESSION_ID), false);
  assert.deepEqual(harness.calls, [
    ['flush', SESSION_ID],
    ['detach-live', SESSION_ID],
    ['open', SESSION_ID, 'write'],
    ['close', SESSION_ID],
    ['mutate', 'ws-dst'],
    ['mutate', 'ws-src'],
  ]);
  assert.ok(!existsSync(fixture.srcDir));
  assert.ok(existsSync(fixture.dstDir));
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：moveLive=false 时退回「先释放再搬」（flush → detach → 探针）', async () => {
  const fixture = makeFixture('plugin-move-release', 'plugin');
  const harness = makeCtx(fixture, {
    sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base, moveLive: false,
  });
  harness.makeLive(SESSION_ID);
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, true);
  assert.equal(result.json.applied, 'live');
  assert.equal(result.json.released, true);
  assert.equal(result.json.handedOff, false);
  assert.equal(harness.live.has(SESSION_ID), false, '释放路径下它不该还在内存里');
  assert.deepEqual(harness.calls, [
    ['flush', SESSION_ID],
    ['detach-live', SESSION_ID],
    ['open', SESSION_ID, 'write'],
    ['close', SESSION_ID],
    ['mutate', 'ws-dst'],
    ['mutate', 'ws-src'],
  ]);
  assert.ok(!existsSync(fixture.srcDir));
  assert.ok(existsSync(fixture.dstDir));
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：释放不掉（写所有权仍被占用）时拒绝，源目录不动', async () => {
  const fixture = makeFixture('plugin-move-stuck', 'plugin');
  const harness = makeCtx(fixture, {
    sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base,
    moveLive: false, releaseRetries: 1, releaseRetryDelayMs: 1,
  });
  harness.makeLive(SESSION_ID);
  harness.state.openFails = true;
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, false);
  assert.equal(result.json.code, 'release-failed');
  assert.ok(existsSync(fixture.srcDir), '释放失败时源目录必须完好');
  assert.ok(!existsSync(fixture.dstDir));
  assert.equal(harness.calls.some((entry) => entry[0] === 'refresh'), false, '没能释放就不该去动注册表');
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：目标目录不存在时会先创建它再注册（文档承诺的行为）', async () => {
  const fixture = makeFixture('plugin-move-newdir', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const newDir = join(fixture.base, 'brand-new-ws');
  assert.equal(existsSync(newDir), false, '前置：这个目录还不存在');
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetPath: newDir });
  assert.equal(result.json.ok, true, JSON.stringify(result.json));
  assert.equal(result.json.applied, 'live');
  assert.equal(existsSync(newDir), true, '目标目录必须被创建出来');
  assert.ok(harness.calls.some((entry) => entry[0] === 'create' && entry[1] === newDir));
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：缺 sessionId / 方法不对 / 坏 JSON 都有稳定响应', async () => {
  const fixture = makeFixture('plugin-move-bad', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const moveRoute = routeFor(harness.routes, '/move');

  const noId = await call(moveRoute, 'POST', {});
  assert.equal(noId.json.ok, false);
  assert.equal(noId.json.code, 'bad-request');

  const wrongMethod = await call(moveRoute, 'GET');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.code, 'method-not-allowed');

  // 直接发一段坏 JSON
  const req = Readable.from([Buffer.from('{not json', 'utf8')]);
  req.method = 'POST';
  const res = { statusCode: 0, setHeader() {}, end(payload) { this.body = payload === undefined ? '' : payload.toString('utf8'); } };
  await moveRoute.handler(req, res);
  assert.equal(res.statusCode, 400);
  const malformed = JSON.parse(res.body);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'bad-request', '坏 JSON 应当是 bad-request 而不是 internal');
  rmSync(fixture.base, { recursive: true, force: true });
});

test('status：报告未收尾的迁移并尝试恢复', async () => {
  const fixture = makeFixture('plugin-status', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const result = await call(routeFor(harness.routes, '/status'), 'GET');
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.deepEqual(result.json.pending, []);
  assert.equal(result.json.sessionsRoot, fixture.sessionsRoot);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('版本号：/status 报的就是 package.json 的版本（防止再写两处漂移）', async () => {
  const fixture = makeFixture('plugin-version', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const result = await call(routeFor(harness.routes, '/status'), 'GET');
  assert.equal(result.status, 200);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(result.json.version, pkg.version, '运行时自报的版本必须等于 package.json 的版本');
  assert.notEqual(result.json.version, '0.0.0-unknown', 'package.json 应当读得到');
  rmSync(fixture.base, { recursive: true, force: true });
});


test('子对话：descendantIdsOf 沿 parentSession 递归、按层序、不串门', () => {
  const snapshots = [
    { header: { id: 'p' } },
    { header: { id: 'c1', parentSession: 'p', origin: 'subagent' } },
    // 子对话的第二种模式：fork 自己（带 seed 历史），isSeeded 只是「有没有继承父日志前缀」，
    // 它仍然是 origin=subagent 的子会话，一样要跟着搬。
    { header: { id: 'c2', parentSession: 'p', origin: 'subagent', isSeeded: true } },
    { header: { id: 'g1', parentSession: 'c1', origin: 'subagent' } },
    // 用户在侧栏「分叉会话」造出来的真正 fork：即使它带了 parentSession（历史上出现过这种），
    // 因为 origin 不是 subagent，也绝不能被当成子会话搬走。
    { header: { id: 'fork', parentSession: 'p', isSeeded: true } },
    { header: { id: 'x', parentSession: 'other', origin: 'subagent' } },
    { header: { id: 'orphan' } },
    null,
  ];
  assert.deepEqual(descendantIdsOf(snapshots, 'p'), ['c1', 'c2', 'g1'], '两种子对话都搬；真 fork 不搬');
  assert.deepEqual(descendantIdsOf(snapshots, 'c1'), ['g1']);
  assert.deepEqual(descendantIdsOf(snapshots, 'nobody'), []);
  assert.deepEqual(descendantIdsOf(undefined, 'p'), []);
});

test('move：live Session 拿不到 header 时放弃接管，文件一个字节都不动（issues#1 护栏）', async () => {
  const fixture = makeFixture('plugin-move-live-noheader', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  harness.makeLive(SESSION_ID, { header: null });
  const handle = harness.handles.get(SESSION_ID);
  // 先推进一次写链，让 flush/drain 的既有断言不受影响
  const before = readFileSync(join(fixture.srcDir, 'session.v4.jsonl.zstd'));
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });

  assert.equal(result.json.ok, false, '必须失败，而不是搬完留一个列表不可用的状态');
  assert.equal(result.json.code, 'handoff-failed');
  assert.equal(harness.live.has(SESSION_ID), true, '会话不受影响，还活着');
  assert.equal(handle.header.cwd, fixture.srcWs, '写句柄 header 必须保持源 cwd');
  assert.ok(existsSync(fixture.srcDir), '源目录必须还在');
  assert.ok(!existsSync(fixture.dstDir), '目标目录不该出现');
  assert.deepEqual(readFileSync(join(fixture.srcDir, 'session.v4.jsonl.zstd')), before, '日志内容一个字节都不该变');
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move-out：只摘归属，不动日志/header，可以从目标工作区再搬回来', async () => {
  const fixture = makeFixture('plugin-move-out', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const before = readFileSync(join(fixture.srcDir, 'session.v4.jsonl.zstd'));

  const result = await call(routeFor(harness.routes, '/move-out'), 'POST', { sessionId: SESSION_ID });

  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.sessionId, SESSION_ID);
  assert.equal(result.json.detachedFrom.id, 'ws-src', '回执要说明从哪个工作区摘的');
  // 注册表：两个工作区都不再包含它（= 未分组）
  for (const workspace of harness.workspaces) {
    assert.equal(workspace.sessionIds.includes(SESSION_ID), false, '哪个工作区都不该再包含它');
  }
  // 文件与 header 一个字节都没动
  assert.deepEqual(readFileSync(join(fixture.srcDir, 'session.v4.jsonl.zstd')), before, '会话日志不该被碰');
  assert.ok(existsSync(fixture.srcDir), '目录仍在原处');
  assert.equal(harness.calls.filter((entry) => entry[0] === 'mutate').length, 1, '只写一次注册表');
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move-out：本来就不在任何工作区时返回 already-ungrouped，不写注册表', async () => {
  const fixture = makeFixture('plugin-move-out-idle', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  for (const workspace of harness.workspaces) {
    // sessionIds 是只读 getter（背后是 record），这里按真实 API 用 mutate 摘掉归属。
    const at = workspace.sessionIds.indexOf(SESSION_ID);
    if (at >= 0) await workspace.mutate((record) => ({ ...record, sessionIds: record.sessionIds.filter((id) => id !== SESSION_ID) }));
  }
  const mutationsBefore = harness.calls.filter((entry) => entry[0] === 'mutate').length;
  const result = await call(routeFor(harness.routes, '/move-out'), 'POST', { sessionId: SESSION_ID });
  assert.equal(result.json.ok, false);
  assert.equal(result.json.code, 'already-ungrouped');
  assert.equal(harness.calls.filter((entry) => entry[0] === 'mutate').length, mutationsBefore, '本来就不在分组里，不该再写注册表');
  assert.ok(!existsSync(fixture.dstDir));
  rmSync(fixture.base, { recursive: true, force: true });
});


test('move：就地接管后 workingDirectory 投影跟着走（workingDirectory.set + workspace-root/change）', async () => {
  const fixture = makeFixture('plugin-move-live-wd', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  harness.makeLive(SESSION_ID);
  const seen = [];
  const session = harness.live.get(SESSION_ID);
  session.append = (type, data) => { seen.push(['append', type, data.cwd]); };
  const agent = { session, inject() {} };
  // 投影缓存文件：同步调用时必须还在（顺序：先改投影，再失效缓存）。
  const cacheFile = join(fixture.base, 'storages', 'session_projcache', 'sessions', SESSION_ID + '.json');
  mkdirSync(join(fixture.base, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  writeFileSync(cacheFile, '{"stale":true}');
  let cacheAtSet = null;
  const wd = {
    value: fixture.srcWs,
    async set(who, dir) {
      cacheAtSet = existsSync(cacheFile);
      seen.push(['set', who === agent, dir]);
      this.value = dir;
      who.session.append('workspace-root/change', { cwd: dir });
    },
    get() { return this.value; },
  };
  const baseGet = harness.ctx.get;
  harness.ctx.get = (name) => {
    if (name === 'workingDirectory') return wd;
    if (name === 'agents') return { get: (id) => (id === SESSION_ID ? agent : undefined) };
    return baseGet(name);
  };

  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, true);
  assert.equal(result.json.handedOff, true);
  // DSH 自己的路径：先 set，set 里追加 dsh 的 workspace-root/change 事件
  assert.deepEqual(seen, [
    ['set', true, fixture.dstWs],
    ['append', 'workspace-root/change', fixture.dstWs],
  ]);
  assert.equal(wd.value, fixture.dstWs, '投影值必须指向目标工作区');
  assert.equal(cacheAtSet, true, '必须先更新投影，再失效投影缓存');
  assert.equal(existsSync(cacheFile), false, '失效之后缓存文件应当已被删掉');
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

function directoryNotice(id, from, to) {
  const text = `The working directory changed from ${JSON.stringify(from)} to ${JSON.stringify(to)}.`;
  return { id, role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text }] };
}

/** 只读队列快照；和 DSH 一样，写入时换掉整个数组。 */
function liveMoves(t, name) {
  const fixture = makeFixture(name, 'plugin');
  t.after(() => rmSync(fixture.base, { recursive: true, force: true }));
  const { srcWs, dstWs, base, sessionsRoot, journalsDir } = fixture;
  const harness = makeCtx(fixture, { sessionsRoot, journalsDir, home: base });
  harness.makeLive(SESSION_ID);
  const events = [];
  const inbox = {
    nextStep: Object.freeze([]),
    splice(target, index, count, inserted) {
      assert.equal(target, 'next-step');
      const copy = this.nextStep.slice();
      const removed = copy.splice(index, count, ...inserted);
      this.nextStep = Object.freeze(copy);
      return removed;
    },
    replace(id, message) {
      const i = this.nextStep.findIndex(item => item.id === id);
      if (i < 0) return false;
      this.splice('next-step', i, 1, [message]);
      return true;
    },
    remove(id) {
      const i = this.nextStep.findIndex(item => item.id === id);
      if (i < 0) return false;
      this.splice('next-step', i, 1, []);
      return true;
    },
  };
  const session = harness.live.get(SESSION_ID);
  session.append = (type, data) => events.push([type, data.cwd]);
  const agent = { session, inbox, inject: msg => inbox.splice('next-step', inbox.nextStep.length, 0, [msg]) };
  const wd = {
    get: () => events.at(-1)?.[1] ?? srcWs,
    async set(who, dir) {
      const previous = this.get();
      who.session.append('workspace-root/change', { cwd: dir });
      who.inject(directoryNotice('wd-' + events.length, previous, dir));
      return dir;
    },
  };
  const baseGet = harness.ctx.get;
  harness.ctx.get = name => {
    if (name === 'workingDirectory') return wd;
    if (name === 'agents') return { get: id => id === SESSION_ID ? agent : undefined };
    return baseGet(name);
  };
  async function move(targetWorkspaceId) {
    const target = targetWorkspaceId ? { targetWorkspaceId } : { targetPath: join(base, 'extra-ws') };
    const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, ...target });
    assert.equal(result.json.handedOff, true, JSON.stringify(result.json));
  }
  return { harness, agent, inbox, events, move, srcWs, dstWs, extraWs: join(base, 'extra-ws') };
}

test('live 通知：DSH 0.4 从默认环境取主目录，列表和往返搬移一致', async t => {
  const { harness, move, inbox, srcWs, dstWs } = liveMoves(t, 'wd-environments');
  const paths = new Map();
  for (const workspace of harness.workspaces) {
    workspace.defaultEnvironmentId = 'env-' + workspace.id;
    paths.set(workspace.defaultEnvironmentId, workspace.path);
    delete workspace.path;
    const mutate = workspace.mutate;
    workspace.mutate = function (fn) {
      assert.equal(this, workspace);
      return mutate(fn);
    };
  }
  harness.ctx.workspaceRegistry.environments = { mainDirectory: id => paths.get(id) };
  const result = await call(routeFor(harness.routes, '/describe'), 'POST', { sessionId: SESSION_ID });
  assert.deepEqual(result.json.workspaces.map(ws => ws.path), [srcWs, dstWs]);
  assert.equal(result.json.session.cwdMatchesWorkspaceId, 'ws-src');
  await move('ws-dst');
  assert.deepEqual(harness.workspaces.map(ws => ws.sessionIds), [[], [SESSION_ID]]);
  await move('ws-src');
  assert.deepEqual(harness.workspaces.map(ws => ws.sessionIds), [[SESSION_ID], []]);
  assert.deepEqual(inbox.nextStep, []);
});

test('live 通知：A → B → A 不通知，两次目录事件都保留', async t => {
  const { move, inbox, events, srcWs, dstWs } = liveMoves(t, 'wd-round-trip');
  await move('ws-dst');
  assert.deepEqual(inbox.nextStep, [directoryNotice('wd-1', srcWs, dstWs)]);
  await move('ws-src');
  assert.deepEqual(events, [['workspace-root/change', dstWs], ['workspace-root/change', srcWs]]);
  assert.deepEqual(inbox.nextStep, []);
});

test('live 通知：A → B → C 只保留 A → C，不碰夹在中间的用户消息', async t => {
  const { move, agent, inbox, srcWs, extraWs } = liveMoves(t, 'wd-multi');
  await move('ws-dst');
  const user = { ...inbox.nextStep[0], id: 'user', source: { kind: 'user' } };
  agent.inject(user);
  await move();
  assert.deepEqual(inbox.nextStep, [user, directoryNotice('wd-2', srcWs, extraWs)]);
});

test('live 通知：已消费的 A → B 不参与下一次合并', async t => {
  const { move, inbox, srcWs, dstWs } = liveMoves(t, 'wd-consumed');
  await move('ws-dst');
  inbox.splice('next-step', 0, 1, []);
  await move('ws-src');
  assert.deepEqual(inbox.nextStep, [directoryNotice('wd-2', dstWs, srcWs)]);
});

test('live 通知：只合并连续的待发链，保留恢复提醒、断链和带转义的路径', async t => {
  const { move, agent, inbox, srcWs, dstWs } = liveMoves(t, 'wd-chain');
  const start = 'C:\\A " to " B\\目录';
  const recovery = { ...directoryNotice('recovery', 'X', 'Y'), content: [{ type: 'text', text: 'The working directory "X" is unavailable. The working directory is now "Y".' }] };
  const earlier = directoryNotice('unrelated', 'Y', 'Z');
  agent.inject(recovery);
  agent.inject(earlier);
  agent.inject(directoryNotice('prev-1', start, 'M'));
  agent.inject(directoryNotice('prev-2', 'M', srcWs));
  await move('ws-dst');
  assert.deepEqual(inbox.nextStep, [recovery, earlier, directoryNotice('wd-1', start, dstWs)]);
});

test('live 通知：收件箱写入失败不能触发重复落盘或导致搬移失败', async t => {
  const { move, inbox, events, srcWs, dstWs } = liveMoves(t, 'wd-inbox-error');
  await move('ws-dst');
  const splice = inbox.splice.bind(inbox);
  inbox.splice = (target, index, count, inserted) => {
    if (count) throw new Error('inbox unavailable');
    return splice(target, index, count, inserted);
  };
  await move('ws-src');
  assert.deepEqual(events, [['workspace-root/change', dstWs], ['workspace-root/change', srcWs]]);
  assert.equal(inbox.nextStep.length, 2);
});

test('move：冷搬移遇到旧的 workspace-root/change 时，在日志末尾补一条指向目标的事件', async () => {
  const fixture = makeFixture('plugin-move-cold-wd', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const appended = [];
  let readEvents = [
    { seq: 0, time: 1, type: 'user/message', data: {} },
    { seq: 1, time: 2, type: 'workspace-root/change', data: { cwd: fixture.srcWs } },
  ];
  harness.ctx.sessionPersistence.open = async (id, access) => ({
    header: JSON.parse(readFirstLine(readFileSync(join(fixture.dstDir, 'session.v4.jsonl.zstd')))),
    async read() { return { events: readEvents }; },
    async append(events) { appended.push(...events); },
    async flush() {},
    async close() {},
  });
  const baseGet = harness.ctx.get;
  const wd = { set: async () => {}, get: () => fixture.srcWs };
  harness.ctx.get = (name) => {
    if (name === 'workingDirectory') return wd;
    if (name === 'agents') return { get: () => undefined };
    return baseGet(name);
  };

  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, true);
  assert.equal(result.json.handedOff, false);
  assert.equal(appended.length, 1, '重放会盖回旧目录，所以末尾必须补一条');
  assert.equal(appended[0].type, 'workspace-root/change');
  assert.deepEqual(appended[0].data, { cwd: fixture.dstWs });
  assert.equal(appended[0].seq, 2, 'seq 必须紧接日志末尾');
  assert.equal(typeof appended[0].time, 'number');
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});

test('move：冷搬移没有旧的 workspace-root/change 时不写多余事件', async () => {
  const fixture = makeFixture('plugin-move-cold-wd-same', 'plugin');
  const harness = makeCtx(fixture, { sessionsRoot: fixture.sessionsRoot, journalsDir: fixture.journalsDir, home: fixture.base });
  const appended = [];
  harness.ctx.sessionPersistence.open = async (id, access) => ({
    header: JSON.parse(readFirstLine(readFileSync(join(fixture.dstDir, 'session.v4.jsonl.zstd')))),
    async read() { return { events: [{ seq: 0, time: 1, type: 'user/message', data: {} }] }; },
    async append(events) { appended.push(...events); },
    async flush() {},
    async close() {},
  });
  const baseGet = harness.ctx.get;
  harness.ctx.get = (name) => {
    if (name === 'workingDirectory') return { set: async () => {}, get: () => fixture.dstWs };
    if (name === 'agents') return { get: () => undefined };
    return baseGet(name);
  };
  const result = await call(routeFor(harness.routes, '/move'), 'POST', { sessionId: SESSION_ID, targetWorkspaceId: 'ws-dst' });
  assert.equal(result.json.ok, true);
  assert.equal(appended.length, 0, 'header.cwd 已经是目标，重放也到目标，不需要再补事件');
  assertSingleOccurrence(fixture);
  rmSync(fixture.base, { recursive: true, force: true });
});
