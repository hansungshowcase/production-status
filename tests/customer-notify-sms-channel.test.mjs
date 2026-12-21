import assert from 'node:assert/strict';
import test from 'node:test';

const KEYS = ['SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'SMS_SENDER', 'KAKAO_PF_ID', 'SOLAPI_TPL_ORDERED', 'CUSTOMER_NOTIFY_CHANNEL'];

async function run(t, env) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-22T03:00:00Z') });
  const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body).message); return { ok: true, status: 200, json: async () => ({ messageId: 'm1' }) }; };
  t.after(() => { globalThis.fetch = originalFetch; });
  const logs = [];
  const db = { async execute(q) {
    if (q.sql.trim().startsWith('UPDATE orders') && q.sql.includes('RETURNING id')) return { rows: [{ id: 901 }] };
    if (q.sql.includes('INSERT INTO notification_log')) logs.push(q.args);
    return { rows: [] };
  } };
  const { maybeNotify } = await import(`../api/_lib/notify.js?ch=${Math.random()}`);
  const result = await maybeNotify(db, { id: 901, client_name: '시험', phone: '01012345678', quantity: 1, track_token: 'tok123', status: 'in_production' }, 'ordered');
  return { bodies, logs, result };
}

const FULL = { SOLAPI_API_KEY: 't', SOLAPI_API_SECRET: 't', SMS_SENDER: '0212345678', KAKAO_PF_ID: 'pf', SOLAPI_TPL_ORDERED: 'tpl' };

test('알림톡 설정이 다 있어도 접수 알림은 LMS 로 나가고 kakaoOptions 가 없다', async t => {
  const { bodies, logs } = await run(t, FULL);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].type, 'LMS');
  assert.equal(bodies[0].kakaoOptions, undefined);
  assert.equal(bodies[0].subject, '[한성쇼케이스] 주문 접수 안내');
  assert.ok(logs.some(a => a.includes('lms')));
  assert.ok(!logs.some(a => a.includes('alimtalk')));
});

test('CUSTOMER_NOTIFY_CHANNEL=alimtalk 이면 예전처럼 kakaoOptions 가 있다', async t => {
  const { bodies } = await run(t, { ...FULL, CUSTOMER_NOTIFY_CHANNEL: 'alimtalk' });
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].kakaoOptions);
  assert.equal(bodies[0].kakaoOptions.templateId, 'tpl');
});

test('SMS_SENDER 가 없으면 실패로 기록되고 알림톡으로 나가지 않는다', async t => {
  const { bodies, result } = await run(t, { ...FULL, SMS_SENDER: '' });
  assert.equal(bodies.length, 0);
  assert.notEqual(result?.ok, true);
});

test('접수 문자 글에 단계 알림 약속이 없고 조회 링크와 문의 줄이 있다', async t => {
  const { bodies } = await run(t, FULL);
  const text = bodies[0].text;
  assert.doesNotMatch(text, /단계별로 진행 알림/);
  assert.match(text, /\/track\/tok123/);
  assert.match(text, /\n\n문의: 한성쇼케이스 고객센터$/);
});
