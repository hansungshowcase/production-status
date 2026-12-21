// 자동 문구 관리자 확인 번호(auto_copy_to) 한 칸 저장 시험. 가짜 db 만 쓴다(실제 발송·네트워크 호출 없음).
import assert from 'node:assert/strict';
import test from 'node:test';
import { handleSmsConsole } from '../api/sms-console.js';
import { _resetTextTemplateSchemaForTest, setAutoCopyTo } from '../api/_lib/smsTextTemplates.js';

const response = () => ({ statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const SAME = { origin: 'https://production-status.vercel.app', host: 'production-status.vercel.app', 'x-forwarded-proto': 'https' };
const post = body => ({ method: 'POST', body, query: {}, url: '/api/sms-console', socket: { remoteAddress: '9.9.9.9' }, headers: SAME });

const CUSTOMER = { auto_kind: 'ship_plus_days', auto_audience: 'customer', auto_ata_template: null };
function fakeDb(rows) {
  const updates = [];
  return {
    updates,
    async execute({ sql, args }) {
      const t = sql.replace(/\s+/g, ' ').trim();
      if (/^(CREATE|ALTER)/.test(t) || t.startsWith('SELECT conname')) return { rows: [] };
      if (t.startsWith('SELECT id, name, auto_kind, auto_audience, auto_ata_template FROM sms_text_templates WHERE id IN')) return { rows: rows.filter(r => args.includes(r.id)) };
      if (t.startsWith('UPDATE sms_text_templates SET auto_copy_to = ? WHERE id IN')) {
        updates.push({ sql: t, args });
        return { rows: args.slice(1).map(id => ({ id, auto_copy_to: args[0] })) };
      }
      throw new Error(`예상 못 한 SQL ${t}`);
    },
  };
}
const three = () => [1, 2, 3].map(id => ({ id, name: `문구${id}`, ...CUSTOMER }));
const fresh = rows => { _resetTextTemplateSchemaForTest(); return fakeDb(rows); };

test('올바른 요청은 UPDATE 1번, auto_copy_to 한 칸만 바꾼다', async () => {
  const db = fresh(three());
  const out = await setAutoCopyTo(db, { ids: [3, 1, 2, 2], copy_to: '010-7731-4237' });
  assert.equal(out.status, 200);
  assert.equal(db.updates.length, 1);
  const { sql, args } = db.updates[0];
  assert.match(sql, /SET auto_copy_to = \? WHERE/);
  for (const word of ['auto_enabled', 'updated_at', 'body', 'auto_copy_date']) assert.ok(!sql.includes(word), word);
  assert.equal(args[0], '01077314237');
  assert.deepEqual(out.body.items.map(i => i.id), [1, 2, 3]);
  assert.ok(out.body.items.every(i => i.auto_copy_to === '01077314237'));
});

test('번호 형식 오류는 400, UPDATE 0번', async () => {
  for (const copy_to of ['0212345678', 'abc', 12345678901, null, '01077']) {
    const db = fresh(three());
    const out = await setAutoCopyTo(db, { ids: [1], copy_to });
    assert.equal(out.status, 400, String(copy_to));
    assert.equal(db.updates.length, 0);
  }
});

test('없는 id 가 섞이면 404, UPDATE 0번', async () => {
  const db = fresh(three());
  const out = await setAutoCopyTo(db, { ids: [1, 99], copy_to: '01077314237' });
  assert.equal(out.status, 404);
  assert.equal(db.updates.length, 0);
});

test('자동 발송 없는 문구·직원 대상 문구가 섞이면 400, UPDATE 0번', async () => {
  for (const odd of [{ id: 4, name: '수동', auto_kind: null, auto_audience: 'customer', auto_ata_template: null }, { id: 4, name: '직원', auto_kind: 'ship_plus_days', auto_audience: 'staff', auto_ata_template: null }]) {
    const db = fresh([...three(), odd]);
    const out = await setAutoCopyTo(db, { ids: [1, 4], copy_to: '01077314237' });
    assert.equal(out.status, 400);
    assert.equal(db.updates.length, 0);
  }
});

test('빈 문자열은 빈 값을 저장한다(사본 끄기)', async () => {
  const db = fresh(three());
  const out = await setAutoCopyTo(db, { id: 2, copy_to: '' });
  assert.equal(out.status, 200);
  assert.equal(db.updates[0].args[0], '');
  assert.deepEqual(out.body.items, [{ id: 2, auto_copy_to: '' }]);
});

test('핸들러에 auto_copy_set 을 보내면 setAutoCopyTo 길로 들어가 200', async () => {
  const db = fresh(three());
  const res = response();
  await handleSmsConsole(post({ action: 'auto_copy_set', ids: [1, 2], copy_to: '01077314237' }), res, { db, rateLimitCheck: () => true, env: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(db.updates.length, 1);
  assert.deepEqual(res.body.items.map(i => i.id), [1, 2]);
});
