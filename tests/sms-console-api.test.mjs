import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { handleSmsConsole, _resetConsoleCacheForTest, PROGRAM_TEMPLATE_ENVS, programTemplateIds } from '../api/sms-console.js';

class SolapiKakaoError extends Error {
  constructor(status, publicMessage) { super(publicMessage); this.name = 'SolapiKakaoError'; this.status = status; this.publicMessage = publicMessage; }
}
const NOW = Date.parse('2026-11-11T03:00:00Z');
const response = () => ({ statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const request = (method, { body, query = {}, origin = 'https://production-status.vercel.app', ip = '9.9.9.9' } = {}) => ({
  method, body, query, url: '/api/sms-console', socket: { remoteAddress: ip },
  headers: { origin, host: 'production-status.vercel.app', 'x-forwarded-proto': 'https' },
});
const allow = () => true;
const tpl = (over = {}) => ({ id: 'KA01', name: '배송 안내', status: 'PENDING', supported: true, editable: true, target: { kind: 'group', id: 'G1', name: '한성' }, content: '본문', ...over });

function fakeKakao(over = {}) {
  const calls = [];
  const rec = name => async (...args) => { calls.push([name, ...args.slice(0, -1)]); return {}; };
  const kakao = {
    calls, cleared: 0,
    SolapiKakaoError,
    clearTemplateCache() { this.cleared += 1; },
    async listDirectory() { return { channels: [{ id: 'C1', name: 'a' }], groups: [{ id: 'G1', name: '한성' }], groupsResolved: true }; },
    scopeOf(raw) { const id = raw.channelId || raw.channelGroupId; return { allowed: id === 'G1', id }; },
    async listTemplates() { return { items: [tpl()], targets: [{ kind: 'group', id: 'G1', name: '한성' }], counts: { total: 1, APPROVED: 0, INSPECTING: 0, PENDING: 1, REJECTED: 0 }, unresolved_groups: 0 }; },
    async getTemplateFresh(id) { return id === 'NONE' ? null : { raw: {}, template: tpl({ id }), scope: { allowed: id !== 'OUT' } }; },
    createTemplate: async (v) => { calls.push(['create', v]); return { templateId: 'NEW1' }; },
    updateTemplate: rec('update'), renameTemplate: rec('rename'), requestInspection: rec('inspect'),
    cancelInspection: rec('cancel'), deleteTemplate: rec('delete'),
    async listCategories() { return [{ code: '999999', name: '기타' }]; },
    async getBalance() { return 9679; },
    ...over,
  };
  return kakao;
}
const guard = (over = {}) => ({
  writeStatus: async () => ({ enabled: true, reason: null }),
  ...over,
});
const emptyDay = async () => ({ messages: [], partial: false });
function deps(over = {}) {
  return { kakao: fakeKakao(), guard: guard(), fetchSolapiDay: emptyDay, nowMs: NOW, rateLimitCheck: allow, hasCredentials: () => true, ...over };
}
const run = async (req, d) => { const res = response(); await handleSmsConsole(req, res, d); return res; };
const post = (body, o) => request('POST', { body, ...o });
const validTemplate = () => ({ target: { kind: 'group', id: 'G1' }, name: '시험', content: '#{이름}님 시험입니다', categoryCode: '999999', messageType: 'BA', emphasizeType: 'NONE', securityFlag: false, buttons: [] });
const reset = () => { _resetConsoleCacheForTest(); };

function noForbiddenKeys(value) {
  const bad = ['to', 'text', 'password'];
  const walk = v => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { assert.ok(!bad.includes(k), `금지 키 ${k}`); walk(x); } };
  walk(value);
}

test('GET: 틀린 resource 400, no-store 헤더', async () => {
  reset();
  const res = await run(request('GET', { query: { resource: 'nope' } }), deps());
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.message, '올바른 조회가 아닙니다.');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal((await run(request('PUT'), deps())).statusCode, 405);
});

test('GET: 쏠라피 키 없음 configured:false 빈 값 200', async () => {
  reset();
  for (const resource of ['overview', 'templates', 'usage', 'categories', 'scope']) {
    const res = await run(request('GET', { query: { resource } }), deps({ hasCredentials: () => false }));
    assert.equal(res.statusCode, 200, resource);
    assert.equal(res.body.configured, false);
  }
});

test('GET: overview·templates·categories·scope 정상, 실패는 502', async () => {
  reset();
  const o = await run(request('GET', { query: { resource: 'overview' } }), deps());
  assert.equal(o.body.balance, 9679); assert.equal(o.body.template_counts.PENDING, 1); assert.equal(o.body.write.enabled, true);
  const t = await run(request('GET', { query: { resource: 'templates' } }), deps());
  assert.equal(t.body.items.length, 1); assert.equal(t.body.targets[0].id, 'G1');
  const c = await run(request('GET', { query: { resource: 'categories' } }), deps());
  assert.equal(c.body.items[0].code, '999999');
  const s = await run(request('GET', { query: { resource: 'scope' } }), deps());
  assert.deepEqual(s.body.channels, [{ id: 'C1', allowed: false }]);
  assert.deepEqual(s.body.groups, [{ id: 'G1', allowed: true, template_count: 1 }]);
  const bad = await run(request('GET', { query: { resource: 'templates' } }), deps({ kakao: fakeKakao({ listTemplates: async () => { throw new SolapiKakaoError(500, 'x'); } }) }));
  assert.equal(bad.statusCode, 502);
  assert.deepEqual(bad.body, { error: { message: '쏠라피에서 불러오지 못했습니다', status: 502 } });
});

test('GET usage: 7일 셈, 대체발송 제외, 2개씩, 실패는 partial, 1분 캐시, 수신번호·본문 없음', async () => {
  reset();
  const seen = []; let inflight = 0, maxInflight = 0;
  const fetchSolapiDay = async date => {
    seen.push(date); inflight += 1; maxInflight = Math.max(maxInflight, inflight);
    await new Promise(r => setTimeout(r, 2)); inflight -= 1;
    if (date === '2026-11-08') throw new Error('boom');
    return { partial: false, messages: [
      { messageId: 'original', groupId: 'g', to: '01011112222', text: '비밀', dateCreated: `${date}T01:00:00Z`, kakaoOptions: { templateId: 'KA01' } },
      { messageId: 'retry', groupId: 'g', to: '01011112222', text: '대체', replacement: true, dateCreated: `${date}T02:00:00Z`, kakaoOptions: { templateId: 'KA01' } },
      { messageId: 'n', to: '0', dateCreated: `${date}T00:00:00Z`, kakaoOptions: { templateId: null } },
    ] };
  };
  const d = deps({ fetchSolapiDay });
  const res = await run(request('GET', { query: { resource: 'usage' } }), d);
  assert.deepEqual(seen.slice().sort(), ['2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11']); // 실패한 날(11-08)은 1번 더 시도한다
  assert.ok(maxInflight <= 2);
  assert.equal(res.body.partial, true);
  assert.equal(res.body.by_template.KA01.count, 6);
  assert.equal(res.body.by_template.KA01.last_at, '2026-11-11T01:00:00.000Z');
  noForbiddenKeys(res.body);
  const n = seen.length;
  await run(request('GET', { query: { resource: 'usage' } }), d);
  assert.equal(seen.length, n, '캐시');
});

test('POST: 다른 출처 차단', async () => {
  reset();
  let called = 0;
  const d = deps({ guard: guard({ writeStatus: async () => { called += 1; return { enabled: true }; } }) });
  const res = await run(post({ action: 'rename', id: 'KA01', name: 'x' }, { origin: 'https://untrusted.example' }), d);
  assert.equal(res.statusCode, 403);
  assert.equal(called, 0);
});

test('POST: 본문 모양 400, 쓰기 꺼짐 503, 비밀번호 없이 바로 처리(사장님 11/11 결정), unlock 동작 없음', async () => {
  reset();
  assert.equal((await run(post({ action: 'zzz' }), deps())).statusCode, 400);
  assert.equal((await run(post('not json'), deps())).statusCode, 400);
  assert.equal((await run(post({ action: 'unlock' }), deps())).statusCode, 400);
  const off = await run(post({ action: 'rename', id: 'KA01', name: '새 이름' }), deps({ guard: guard({ writeStatus: async () => ({ enabled: false, reason: 'disabled' }) }) }));
  assert.equal(off.statusCode, 503);
  const d = deps();
  const ok = await run(post({ action: 'rename', id: 'KA01', name: '새 이름' }), d);
  assert.equal(ok.statusCode, 200);
  assert.ok(d.kakao.calls.some(c => c[0] === 'rename'));
});

test('POST: 범위 밖 403, 없는 템플릿 404, 잘못된 ID 400', async () => {
  reset();
  assert.equal((await run(post({ action: 'rename', id: 'OUT', name: 'x' }), deps())).statusCode, 403);
  assert.equal((await run(post({ action: 'rename', id: 'NONE', name: 'x' }), deps())).statusCode, 404);
  assert.equal((await run(post({ action: 'rename', id: '../x', name: 'x' }), deps())).statusCode, 400);
  const d = deps();
  const c = await run(post({ action: 'create', template: { ...validTemplate(), target: { kind: 'channel', id: 'C1' } } }), d);
  assert.equal(c.statusCode, 403);
  assert.equal(d.kakao.calls.length, 0);
});

test('POST delete: 사용 중 409, 사용량 실패 409, confirmName 불일치 400, 성공', async () => {
  reset();
  const used = async date => ({ partial: false, messages: date === '2026-11-11' ? [{ messageId: 'a', kakaoOptions: { templateId: 'KA01' }, dateCreated: `${date}T01:00:00Z` }, { messageId: 'b', kakaoOptions: { templateId: 'KA01' }, dateCreated: `${date}T02:00:00Z` }] : [] });
  let d = deps({ fetchSolapiDay: used });
  let res = await run(post({ action: 'delete', id: 'KA01', confirmName: '배송 안내' }), d);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.message, '최근 7일 동안 2건 발송된 템플릿입니다. 이 템플릿을 쓰는 자동 발송(쏠라피 자동화·프로그램 알림)을 먼저 끄세요.');
  assert.ok(!d.kakao.calls.some(c => c[0] === 'delete'));

  reset();
  d = deps({ fetchSolapiDay: async () => { throw new Error('down'); } });
  res = await run(post({ action: 'delete', id: 'KA01', confirmName: '배송 안내' }), d);
  assert.equal(res.statusCode, 409);
  assert.ok(!d.kakao.calls.some(c => c[0] === 'delete'));

  reset();
  d = deps();
  res = await run(post({ action: 'delete', id: 'KA01', confirmName: '다른 이름' }), d);
  assert.equal(res.statusCode, 400);
  assert.ok(!d.kakao.calls.some(c => c[0] === 'delete'));

  reset();
  d = deps();
  res = await run(post({ action: 'delete', id: 'KA01', confirmName: '배송 안내' }), d);
  assert.equal(res.statusCode, 200); assert.deepEqual(res.body, { deleted: true, id: 'KA01' });
  assert.ok(d.kakao.calls.some(c => c[0] === 'delete' && c[1] === 'KA01'));
  assert.equal(d.kakao.cleared, 1);
});

test('POST create: 201 과 캐시 비움, 입력 검증 400', async () => {
  reset();
  const d = deps();
  const res = await run(post({ action: 'create', template: validTemplate() }), d);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.inspected, false);
  assert.equal(res.body.item.id, 'NEW1');
  assert.equal(d.kakao.cleared, 1);
  assert.equal(d.kakao.calls.filter(c => c[0] === 'inspect').length, 0);
  const bad = await run(post({ action: 'create', template: { ...validTemplate(), name: '' } }), deps());
  assert.equal(bad.statusCode, 400);
});

test('POST create: 검수 요청 성공/실패(등록은 유지)', async () => {
  reset();
  let d = deps();
  let res = await run(post({ action: 'create', template: validTemplate(), requestInspection: true, comment: '참고' }), d);
  assert.equal(res.statusCode, 201); assert.equal(res.body.inspected, true);
  assert.deepEqual(d.kakao.calls.find(c => c[0] === 'inspect'), ['inspect', 'NEW1', '참고']);

  reset();
  d = deps({ kakao: fakeKakao({ requestInspection: async () => { throw new SolapiKakaoError(400, '검수 불가') ; } }) });
  res = await run(post({ action: 'create', template: validTemplate(), requestInspection: true }), d);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.inspected, false);
  assert.match(res.body.warning, /검수 요청은 실패/);
  assert.equal(d.kakao.cleared, 1);
});

test('POST update·inspect·cancel 상태 조건, 쏠라피 4xx 는 409', async () => {
  reset();
  const approved = fakeKakao({ getTemplateFresh: async id => ({ raw: {}, template: tpl({ id, status: 'APPROVED' }), scope: { allowed: true } }) });
  assert.equal((await run(post({ action: 'inspect', id: 'KA01' }), deps({ kakao: approved }))).statusCode, 409);
  assert.equal((await run(post({ action: 'cancel_inspect', id: 'KA01' }), deps())).statusCode, 409);
  let d = deps();
  let res = await run(post({ action: 'update', id: 'KA01', template: { ...validTemplate(), target: undefined } }), d);
  assert.equal(res.statusCode, 200);
  assert.ok(d.kakao.calls.some(c => c[0] === 'update'));
  res = await run(post({ action: 'update', id: 'KA01', template: { name: '' } }), deps());
  assert.equal(res.statusCode, 400);
  d = deps({ kakao: fakeKakao({ renameTemplate: async () => { throw new SolapiKakaoError(400, '이름이 중복입니다') ; } }) });
  res = await run(post({ action: 'rename', id: 'KA01', name: '새 이름' }), d);
  assert.equal(res.statusCode, 409); assert.equal(res.body.error.message, '이름이 중복입니다');
  d = deps({ kakao: fakeKakao({ renameTemplate: async () => { throw new SolapiKakaoError(500, '서버') ; } }) });
  assert.equal((await run(post({ action: 'rename', id: 'KA01', name: '새 이름' }), d)).statusCode, 502);
});

test('응답 JSON 에 to/text/password 키가 없고 입력값이 로그에 새지 않음', async () => {
  reset();
  const logs = [];
  const orig = console.info; console.info = (...a) => logs.push(a.join(' '));
  try {
    const d = deps();
    const responses = [
      await run(request('GET', { query: { resource: 'templates' } }), d),
      await run(request('GET', { query: { resource: 'overview' } }), d),
      await run(post({ action: 'create', template: validTemplate() }), d),
      await run(post({ action: 'rename', id: 'KA01', name: 'good 이름' }), d),
    ];
    for (const r of responses) { noForbiddenKeys(r.body); assert.ok(!JSON.stringify(r.body).includes('good')); }
    assert.ok(logs.length >= 1 && logs.every(l => l.startsWith('[sms-console]') && !l.includes('good')));
  } finally { console.info = orig; }
});

// ── Fable 점검(11/11) 뒤 추가: 프로그램 알림 템플릿 보호·POST 요청 수 제한·권한 오류 문구 ──
const withEnv = async (name, value, fn) => {
  const before = process.env[name];
  process.env[name] = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env[name]; else process.env[name] = before; }
};

test('프로그램 알림 템플릿 목록이 notify.js 의 TEMPLATE_ENV 와 같다', () => {
  const src = readFileSync(new URL('../api/_lib/notify.js', import.meta.url), 'utf8');
  const block = src.match(/const TEMPLATE_ENV = \{([\s\S]*?)\};/);
  assert.ok(block, 'notify.js 에 TEMPLATE_ENV 가 있어야 한다');
  const names = [...block[1].matchAll(/'(SOLAPI_TPL_[A-Z_]+)'/g)].map(m => m[1]).sort();
  assert.deepEqual([...PROGRAM_TEMPLATE_ENVS].sort(), names);
});

test('POST delete: 프로그램 고객 알림에 쓰는 템플릿은 사용량 0이어도 409, 삭제 호출 없음', async () => {
  reset();
  await withEnv('SOLAPI_TPL_SHIPPED', 'KA01', async () => {
    assert.ok(programTemplateIds().has('KA01'));
    const d = deps();
    const res = await run(post({ action: 'delete', id: 'KA01', confirmName: '배송 안내' }), d);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error.message, /프로그램의 고객 알림/);
    assert.ok(!d.kakao.calls.some(c => c[0] === 'delete'));
  });
  await withEnv('SMS_CONSOLE_PROTECTED_TEMPLATE_IDS', 'X1, KA01 ,', async () => {
    const d = deps();
    const res = await run(post({ action: 'delete', id: 'KA01', confirmName: '배송 안내' }), d);
    assert.equal(res.statusCode, 409);
    assert.ok(!d.kakao.calls.some(c => c[0] === 'delete'));
  });
});

test('GET templates: 프로그램 알림 템플릿에 program_use 표시', async () => {
  reset();
  await withEnv('SOLAPI_TPL_ORDERED', 'KA01', async () => {
    const res = await run(request('GET', { query: { resource: 'templates' } }), deps());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.items[0].program_use, true);
  });
  reset();
  const plain = await run(request('GET', { query: { resource: 'templates' } }), deps());
  assert.equal(plain.body.items[0].program_use, undefined);
});

test('POST 는 분당 5회 제한으로 요청 수 검사를 부른다', async () => {
  reset();
  const seen = [];
  const spy = (req, res, opts) => { seen.push(opts); return true; };
  await run(post({ action: 'rename', id: 'KA01', name: 'x' }), deps({ rateLimitCheck: spy }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].max, 5);
  assert.equal(seen[0].keySuffix, 'POST');
  const blocked = await run(post({ action: 'rename', id: 'KA01', name: 'x' }), deps({ rateLimitCheck: (req, res) => { res.status(429).json({ error: { message: 'x' } }); return false; } }));
  assert.equal(blocked.statusCode, 429);
});

test('GET: 쏠라피 카카오 권한 오류(403)는 권한·허용 IP 안내와 함께 502', async () => {
  reset();
  const kakao = fakeKakao({ async listTemplates() { throw new SolapiKakaoError(403, '권한 없음'); } });
  const res = await run(request('GET', { query: { resource: 'templates' } }), deps({ kakao }));
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error.message, /권한·허용 IP/);
});

test('GET templates: fresh=1 이면 캐시를 건너뛰라고 넘기고, 없으면 캐시 사용', async () => {
  reset();
  const seen = [];
  const base = fakeKakao();
  const kakao = fakeKakao({ async listTemplates(opts) { seen.push(Boolean(opts?.fresh)); return base.listTemplates(); } });
  await run(request('GET', { query: { resource: 'templates', fresh: '1' } }), deps({ kakao }));
  await run(request('GET', { query: { resource: 'templates' } }), deps({ kakao }));
  assert.deepEqual(seen, [true, false]);
});

test('GET usage: 하루 조회가 실패하면 1번 더 시도하고, 계속 실패하면 직전 성공 값을 stale:true 로 돌려준다', async () => {
  reset();
  let broken = false; const tries = {};
  const fetchSolapiDay = async date => {
    tries[date] = (tries[date] || 0) + 1;
    if (broken && date === '2026-11-08') throw new Error('boom');
    return { partial: false, messages: [{ messageId: 'n', to: '0', dateCreated: `${date}T01:00:00Z`, kakaoOptions: { templateId: 'KA01' } }] };
  };
  const d = deps({ fetchSolapiDay });
  const ok = await run(request('GET', { query: { resource: 'usage' } }), d);
  assert.equal(ok.body.partial, false);
  assert.equal(ok.body.by_template.KA01.count, 7);
  broken = true;
  const later = deps({ fetchSolapiDay, nowMs: NOW + 11 * 60000 }); // 1분 캐시가 지난 뒤
  const res = await run(request('GET', { query: { resource: 'usage' } }), later);
  assert.equal(res.body.stale, true);
  assert.equal(res.body.by_template.KA01.count, 7, '직전 성공 값');
  assert.equal(tries['2026-11-08'], 3, '첫 성공 1번 + 실패 뒤 재시도 포함 2번');
});

test('GET usage_sent & 동시 usage/sent 중복 훑기 방지', async () => {
  reset();
  let calls = 0;
  const fetchSolapiDay = async (date) => {
    calls += 1;
    await new Promise(r => setTimeout(r, 8));
    return {
      partial: false,
      messages: [
        { messageId: `M-${date}`, groupId: `G-${date}`, to: '01011112222', type: 'ATA', statusCode: '4000', dateCreated: `${date}T01:00:00Z`, kakaoOptions: { templateId: 'KA01' } },
      ],
    };
  };
  const d = deps({ fetchSolapiDay });
  const [uRes, sRes, usRes] = await Promise.all([
    run(request('GET', { query: { resource: 'usage' } }), d),
    run(request('GET', { query: { resource: 'sent' } }), d),
    run(request('GET', { query: { resource: 'usage_sent' } }), d),
  ]);
  assert.equal(calls, 7, '동시 usage+sent+usage_sent 도 7일만 1번 훑는다');
  assert.equal(uRes.body.by_template.KA01.count, 7);
  assert.ok(Array.isArray(sRes.body.groups));
  assert.equal(usRes.body.by_template.KA01.count, 7);
  assert.ok(Array.isArray(usRes.body.groups));
});

test('GET auto_status_batch: 여러 ID 현황을 한 번에 돌려준다', async () => {
  reset();
  const db = {
    async execute({ sql }) {
      if (sql.includes('FROM sms_text_templates WHERE id = ?')) {
        return { rows: [{ id: 1, name: '문구1', body: '안녕', auto_kind: 'ship_plus_days', auto_days: 2, auto_enabled: false }] };
      }
      if (sql.includes('FROM sms_text_templates WHERE COALESCE(auto_kind')) {
        return { rows: [{ id: 1 }] };
      }
      return { rows: [] };
    },
  };
  const res = await run(request('GET', { query: { resource: 'auto_status_batch', ids: '1' } }), deps({ db }));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.statuses && typeof res.body.statuses === 'object');
  assert.equal(res.body.statuses[1].days, 2);
});

test('GET overview&lite=1: 잔액만 읽고 카카오 템플릿 목록은 건너뛴다', async () => {
  reset();
  let listedCount = 0;
  const res = await run(request('GET', { query: { resource: 'overview', lite: '1' } }), deps({
    kakao: fakeKakao({ listTemplates: async () => { listedCount += 1; return { targets: [], items: [], counts: { total: 0 } }; } }),
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(listedCount, 0);
  assert.equal(res.body.balance, 9679);
  assert.equal(res.body.template_counts, null);
  assert.equal(res.body.write.enabled, true);
});

test('usage_sent는 알림톡 원본·대체를 한 건으로 묶어 최종 성공/실패/대기와 최근 성공만 센다', async () => {
  reset();
  const id = 'KA01TP241203032306319qTEW1CUj8Hl';
  const msg = (key, minute, code, extra = {}) => ({
    messageId: key, groupId: key, to: '01000000000', type: 'ATA', statusCode: code,
    dateCreated: `2026-11-11T01:${minute}:00Z`, kakaoOptions: { templateId: id }, ...extra,
  });
  const retry = (key, minute, code) => msg(key + '-r', minute, code, { groupId: key, type: 'LMS', replacement: true, kakaoOptions: {} });
  const messages = [
    msg('a', '01', '4000'), msg('a', '01', '4000'),
    retry('b', '02', '4000'), msg('b', '02', '3040'),
    msg('c', '03', '3040'), retry('c', '04', '2012'),
    msg('d', '05', '2000'), msg('e', '06', '3000'),
  ];
  const d = deps({
    fetchSolapiDay: async date => ({ messages: date === '2026-11-11' ? messages : [] }),
    fetchSolapiGroupsDay: async () => ({ groups: [
      { groupId: 'd', status: 'SENDING' }, { groupId: 'e', status: 'FAILED', count: { sentTotal: 0 } },
    ] }),
  });
  const res = await run(request('GET', { query: { resource: 'usage_sent' } }), d);
  assert.equal(res.body.partial, false);
  assert.deepEqual(res.body.by_template[id], {
    count: 5, success: 2, failed: 2, pending: 1, replaced: 2, replaced_success: 1,
    last_at: '2026-11-11T01:06:00.000Z', last_success_at: '2026-11-11T01:02:00.000Z',
  });
  const g = res.body.groups.find(group => group.key === 'inquiry_received');
  assert.deepEqual([g.count7, g.success7, g.fail7, g.pending7, g.replaced7, g.last_sent], [5, 2, 2, 1, 2, '2026-11-11T01:02:00.000Z']);
  noForbiddenKeys(res.body);
});

test('usage는 한국 자정에 7일 범위를 다시 읽고 불완전한 그룹을 정상으로 확정하지 않는다', async () => {
  reset();
  const dates = [];
  const query = request('GET', { query: { resource: 'usage' } });
  const fetchSolapiDay = async date => {
    dates.push(date);
    return { messages: date === '2026-11-12' ? [
      { messageId: 'p', groupId: 'g', type: 'ATA', statusCode: '3000', kakaoOptions: { templateId: 'KA01' } },
      { messageId: 'f', type: 'LMS', replacement: true, statusCode: '4000', kakaoOptions: { templateId: 'KA02' } },
    ] : [] };
  };
  const check = nowMs => run(query, deps({ fetchSolapiDay, nowMs, fetchSolapiGroupsDay: async () => ({ groups: [] }) }));
  const midnight = Date.parse('2026-11-12T00:00:00+09:00');
  assert.equal((await check(midnight - 1000)).body.partial, false);
  const after = (await check(midnight)).body;
  assert.equal(dates.length, 14);
  assert.equal(dates[7], '2026-11-12');
  assert.equal(after.partial, true);
  assert.equal(after.by_template.KA02.replaced_success, 1);
  assert.equal(after.by_template.KA01.pending, 1);
});

test('프로그램 템플릿은 삭제 보호와 실제 알림톡 활성 설정을 따로 알린다', async () => {
  const check = async extra => {
    const env = { SOLAPI_TPL_ORDERED: 'KA01', KAKAO_PF_ID: 'profile', POSTGRES_URL: 'configured', ...extra };
    const res = await run(request('GET', { query: { resource: 'templates' } }), deps({ env }));
    const item = res.body.items[0];
    assert.equal(item.program_use, true);
    return item.program_active;
  };
  assert.equal(await check({}), false);
  assert.equal(await check({ CUSTOMER_NOTIFY_CHANNEL: 'alimtalk' }), true);
  assert.equal(await check({ CUSTOMER_NOTIFY_CHANNEL: 'alimtalk', SOLAPI_TPL_ORDERED: '', SOLAPI_TPL_SHIPPED: 'KA01' }), false);
  assert.equal(await check({ CUSTOMER_NOTIFY_CHANNEL: 'alimtalk', SOLAPI_TPL_ORDERED: '', SMS_CONSOLE_PROTECTED_TEMPLATE_IDS: 'KA01' }), false);
});
