import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { handleSmsConsole } from '../api/sms-console.js';
import { _resetTextTemplateSchemaForTest, saveTextTemplate } from '../api/_lib/smsTextTemplates.js';
import { _resetEventSchemaForTest, ataSendVars, fillVars, orderVars, runEventSend, runEventSendAll, runInstantSendAll } from '../api/_lib/smsEventSend.js';
import { byteLength, classifyText, SMS_MAX_BYTES } from '../api/_lib/sendProvider.js';
import { runTimedSendAll } from '../api/_lib/smsAutoSend.js';

const NOW = Date.parse('2026-11-20T01:00:00Z'); // KST 2026-11-20 10:00
const NIGHT = Date.parse('2026-11-19T15:30:00Z'); // KST 11-20 00:30
const ENV = { SMS_SENDER: '0212345678' };
const STAFF = [{ id: 's1', name: '직원A', phone: '01011112222' }, { id: 's2', name: '직원B', phone: '01033334444' }];
const CUSTOMER_BODY = '#{고객명}님, 주문 #{주문번호}(#{규격}, #{수량}) 출고 예정일은 #{예상출고일} 입니다. #{조회링크}';

const mkOrder = (id, extra = {}) => ({
  id, phone: `0100000000${id}`, client_name: `고객${id}`, status: 'in_production', order_date: '2026-11-01', due_date: '2026-11-23', ship_scheduled_date: null,
  product_type: '쇼케이스', door_type: '슬라이딩', width: 1200, depth: 600, height: 1800, quantity: 1, ...extra,
});

function fakeDb({ orders = [], processes = [], templates = [] } = {}) {
  const state = { orders, processes, sends: [], nextId: 1, sql: [], templates };
  return {
    state,
    async execute({ sql, args }) {
      const t = sql.replace(/\s+/g, ' ').trim();
      state.sql.push(t);
      if (/^(CREATE TABLE|CREATE UNIQUE INDEX|ALTER TABLE)/.test(t)) return { rows: [] };
      if (t.includes('FROM orders o WHERE')) {
        assert.ok(t.includes("o.status = 'in_production'"));
        const column = /LEFT\(o\.(\w+), 10\)/.exec(t)[1];
        let rows = state.orders.filter(o => o.status === 'in_production' && o[column] && o[column].slice(0, 10) === args[0]);
        if (t.includes('p.step_name = ?')) rows = rows.filter(o => state.processes.some(p => p.order_id === o.id && p.step_name === args[1] && p.status !== 'completed'));
        return { rows };
      }
      if (t.startsWith('SELECT id, track_token FROM orders')) return { rows: args.map(id => ({ id, track_token: id === 1 ? 'TOK1' : null })) };
      if (t.startsWith('SELECT dedupe_key FROM sms_event_sends')) return { rows: state.sends.filter(r => r.template_id === args[0]).map(r => ({ dedupe_key: r.dedupe_key })) };
      if (t.startsWith('SELECT COUNT(*) AS n FROM sms_event_sends WHERE kst_date')) return { rows: [{ n: state.sends.filter(r => r.kst_date === args[0]).length }] };
      if (t.startsWith('INSERT INTO sms_event_sends')) {
        const rows = [];
        for (let i = 0; i < args.length; i += 6) {
          const [template_id, dedupe_key, order_id, phone_hash, , kst_date] = args.slice(i, i + 6);
          if (state.sends.some(r => r.template_id === template_id && r.dedupe_key === dedupe_key)) continue;
          const row = { id: state.nextId++, template_id, dedupe_key, order_id, phone_hash, kst_date, status: 'claimed' };
          state.sends.push(row); rows.push({ id: row.id, dedupe_key });
        }
        return { rows };
      }
      if (t.startsWith("DELETE FROM sms_event_sends WHERE status = 'claimed'")) { state.sends = state.sends.filter(r => !args.includes(r.id)); return { rows: [] }; }
      if (t.startsWith('UPDATE sms_event_sends SET status = ?')) {
        const [status, , , , ...ids] = args;
        for (const r of state.sends.filter(x => ids.includes(x.id))) r.status = status;
        return { rows: [] };
      }
      if (t.startsWith('SELECT id FROM sms_text_templates WHERE name')) return { rows: state.templates.filter(r => r.name === args[0]) };
      if (t.startsWith('SELECT COUNT(*) AS n FROM sms_text_templates')) return { rows: [{ n: state.templates.length }] };
      if (t.startsWith('SELECT id FROM sms_text_templates WHERE id')) return { rows: state.templates.filter(r => r.id === args[0]) };
      if (t.startsWith('INSERT INTO sms_text_templates')) {
        const cols = /\(([^)]*)\) VALUES/.exec(t)[1].split(',').map(c => c.trim());
        const row = { id: state.templates.length + 1, auto_enabled: false };
        cols.forEach((c, i) => { row[c] = args[i]; });
        state.templates.push(row); return { rows: [{ id: row.id }] };
      }
      if (t.startsWith('UPDATE sms_text_templates SET name = ?, body = ?, auto_enabled = false WHERE id = ?')) {
        const row = state.templates.find(r => r.id === args[2]);
        const changed = row.body !== args[3] || (row.auto_offset ?? 0) !== args[9] || (row.auto_unless_step ?? null) !== args[10] || (row.auto_audience ?? 'customer') !== args[11] || (row.auto_staff ?? null) !== args[12];
        if (row.auto_enabled && changed) { row.auto_enabled = false; return { rows: [{ id: row.id, auto_kind: row.auto_kind }] }; }
        return { rows: [] };
      }
      if (t.startsWith('UPDATE sms_text_templates SET auto_copy_date = ? WHERE id = ?')) {
        if ((state.copyDate || '') === args[0]) return { rows: [] };
        state.copyDate = args[0];
        return { rows: [{ id: args[1] }] };
      }
      if (t.startsWith('UPDATE sms_text_templates SET')) {
        const sets = t.slice('UPDATE sms_text_templates SET '.length, t.indexOf(', updated_at')).split(', ');
        const row = state.templates.find(r => r.id === args[args.length - 1]);
        let k = 0;
        for (const part of sets) { const [col, val] = part.split(' = '); if (val === '?') row[col] = args[k++]; else if (val === 'false') row[col] = false; }
        return { rows: [{ id: row.id, auto_kind: row.auto_kind }] };
      }
      throw new Error(`예상 못 한 SQL ${t}`);
    },
  };
}
function fakeProvider() {
  const calls = { upload: [], send: [] };
  return {
    calls,
    async uploadImage(input) { calls.upload.push(input); return { fileId: 'F1' }; },
    async sendEach(input) { calls.send.push(input); return { accepted: input.messages.length, failed: 0, groupId: `G${calls.send.length}`, uncertain: false, error: '' }; },
  };
}
const tpl = (extra = {}) => ({ id: 5, name: '납기 안내', body: CUSTOMER_BODY, images: [], auto_kind: 'due_date', auto_enabled: true, auto_offset: -3, auto_unless_step: '', auto_audience: 'customer', auto_staff: [], auto_msg_type: 'info', ...extra });
const go = (db, provider, template, extra = {}) => { _resetEventSchemaForTest(); return runEventSend(template, { db, provider, env: ENV, nowMs: NOW, staff: STAFF, warn() {}, ...extra }); };

test('납기 3일 전 + 미완료 공정: 용접작업이 아직 안 끝난 진행 중 주문에만, cancelled·shipped 는 제외, 다시 돌려도 0', async () => {
  const db = fakeDb({
    orders: [mkOrder(1), mkOrder(2), mkOrder(3, { status: 'cancelled' }), mkOrder(4, { status: 'shipped' }), mkOrder(5, { due_date: '2026-11-24' })],
    processes: [{ order_id: 1, step_name: '용접작업', status: 'waiting' }, { order_id: 2, step_name: '용접작업', status: 'completed' }, { order_id: 3, step_name: '용접작업', status: 'waiting' }, { order_id: 4, step_name: '용접작업', status: 'waiting' }, { order_id: 5, step_name: '용접작업', status: 'waiting' }],
  });
  const provider = fakeProvider();
  const out = await go(db, provider, tpl({ auto_unless_step: '용접작업' }));
  assert.equal(out.claimed, 1);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000001']);
  assert.equal((await go(db, provider, tpl({ auto_unless_step: '용접작업' }))).claimed, 0);
  assert.equal(provider.calls.send.length, 1);
});

test('안내 문구도 사진 2장이면 통 사이에 한 번 기다린다(통 1개면 기다림 없음)', async () => {
  const mk = () => fakeDb({ orders: [mkOrder(1)], processes: [{ order_id: 1, step_name: '용접작업', status: 'waiting' }] });
  const slept = [];
  const sleep = async ms => { slept.push(ms); };
  const provider = fakeProvider();
  const out = await go(mk(), provider, tpl({ auto_unless_step: '용접작업', images: ['AAAA', 'BBBB'] }), { sleep });
  assert.equal(provider.calls.send.length, 2);
  assert.deepEqual(slept, [15000]);
  slept.length = 0;
  await go(mk(), fakeProvider(), tpl({ auto_unless_step: '용접작업', images: ['AAAA'] }), { sleep });
  assert.deepEqual(slept, []);
  assert.equal(out.claimed, 1);
});

test('직원 2명에게 같은 주문 알림이 각각 1번, 다시 돌려도(다음 날 포함) 중복 없음', async () => {
  const db = fakeDb({ orders: [mkOrder(1)] });
  const provider = fakeProvider();
  const staffTpl = tpl({ auto_audience: 'staff', auto_staff: ['s1', 's2'], body: '#{제품} #{주문번호} 납기 #{예상출고일}' });
  const first = await go(db, provider, staffTpl);
  assert.equal(first.claimed, 2);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to).sort(), ['01011112222', '01033334444']);
  assert.ok(provider.calls.send[0].messages[0].text.startsWith('쇼케이스 HS-2026-0001'));
  assert.equal((await go(db, provider, staffTpl)).claimed, 0);
  assert.equal((await go(db, provider, staffTpl, { nowMs: NOW + 86400000 })).claimed, 0);
  assert.equal(db.state.sends.length, 2);
  assert.equal(provider.calls.send.length, 1);
});

test('고객 안내는 수신거부·오늘 이미 나간 광고·광고 형식 검사를 적용하지 않는다', async () => {
  const db = fakeDb({ orders: [mkOrder(1)] });
  db.state.sends.push({ id: 99, template_id: 9, dedupe_key: 'x', kst_date: '2026-11-20', status: 'sent' }); // 같은 날 다른 문구가 이미 나갔어도
  const provider = fakeProvider();
  const out = await go(db, provider, tpl());
  assert.equal(out.claimed, 1);
  assert.equal(db.state.sql.some(s => /sms_optouts|sms_auto_sends/.test(s)), false);
  assert.equal(provider.calls.send[0].messages[0].text.includes('(광고)'), false);
});

test('저장 검사: 고객 안내에 광고 낱말·주문 변수 없음은 400(reason), 직원 대상은 검사 없음, 직원 0명은 400', async () => {
  const db = fakeDb();
  _resetTextTemplateSchemaForTest();
  const auto = { kind: 'due_date', offset: -3, audience: 'customer' };
  const adWord = await saveTextTemplate(db, { name: 'a', body: '#{주문번호} 할인 안내', auto }, { staff: STAFF });
  assert.deepEqual([adWord.status, adWord.body.reason], [400, 'info_has_ad_words']);
  const noVar = await saveTextTemplate(db, { name: 'b', body: '납기가 다가옵니다', auto }, { staff: STAFF });
  assert.deepEqual([noVar.status, noVar.body.reason], [400, 'info_needs_order_var']);
  assert.equal((await saveTextTemplate(db, { name: 'c', body: '납기가 다가옵니다', auto: { ...auto, audience: 'staff', staff: [] } }, { staff: STAFF })).status, 400);
  assert.equal((await saveTextTemplate(db, { name: 'd', body: '납기 임박', auto: { ...auto, audience: 'staff', staff: ['s1', 's2'], unless_step: '용접작업' } }, { staff: STAFF })).status, 201);
  assert.equal((await saveTextTemplate(db, { name: 'e', body: '#{주문번호}', auto: { ...auto, unless_step: '없는공정' } }, { staff: STAFF })).status, 400);
  const saved = await saveTextTemplate(db, { name: 'f', body: '#{주문번호} 납기', auto }, { staff: STAFF });
  assert.equal(saved.status, 201);
  assert.deepEqual([saved.body.item.auto_msg_type, saved.body.item.auto_offset, saved.body.item.auto_audience, saved.body.item.auto_days], ['info', -3, 'customer', 0]);
  // 광고 종류는 항상 광고·고객으로 저장(다른 값이 와도 무시)
  const ad = await saveTextTemplate(db, { name: 'g', body: '(광고) x 무료수신거부 080-123-4567', auto: { kind: 'ship_plus_days', days: 20, audience: 'staff', staff: ['s1'], msg_type: 'info', offset: 5 } }, { staff: STAFF });
  assert.deepEqual([ad.body.item.auto_msg_type, ad.body.item.auto_audience, ad.body.item.auto_offset], ['ad', 'customer', 0]);
});

test('변수 치환: 주문 변수 채움, 값의 #{ } 제거, 고객용은 제품 변수 없음', () => {
  const order = mkOrder(1, { client_name: '김#{철}수', quantity: 3 });
  const vars = orderVars(order, 'customer', 'https://x/track/T');
  assert.equal(vars.고객명, '김철수');
  assert.equal(fillVars(CUSTOMER_BODY, vars), '김철수님, 주문 HS-2026-0001(슬라이딩 1200×600×1800mm, 3대) 출고 예정일은 2026-11-26 입니다. https://x/track/T');
  assert.equal(fillVars('#{제품}', vars), '#{제품}');
  assert.equal(fillVars('#{제품}', orderVars(order, 'staff')), '쇼케이스');
});

test('호칭 겹침: 바로 뒤에 대표님이 있을 때만 이름 끝 호칭을 떼고, 알림톡 변수 값에서도 뗀다(2026-12-28)', () => {
  const vars = { 고객명: '홍길동 대표님', 업체명: '홍길동 대표', 제품: '대표님' };
  assert.equal(fillVars('#{고객명} 대표님, #{업체명}대표님. #{제품} 대표님', vars), '홍길동 대표님, 홍길동대표님. 대표님 대표님');
  assert.equal(fillVars('#{고객명}님 #{고객명} 안녕하세요 #{고객명}\n대표님', vars), '홍길동 대표님님 홍길동 대표님 안녕하세요 홍길동 대표님\n대표님');
  const item = { vars: { ...vars } };
  assert.deepEqual(ataSendVars(item, ['고객명', '업체명']), { 고객명: '홍길동', 업체명: '홍길동', 제품: '대표님' });
  assert.deepEqual(item.vars, vars);
});

test('켜진 안내 문구의 새 칸(offset·공정·받는 사람·직원)이 바뀌면 꺼진다', async () => {
  const db = fakeDb();
  _resetTextTemplateSchemaForTest();
  const auto = { kind: 'due_date', offset: -3, audience: 'staff', staff: ['s1'], unless_step: '' };
  const id = (await saveTextTemplate(db, { name: '직원 납기', body: '납기 임박', auto }, { staff: STAFF })).body.item.id;
  for (const change of [{ offset: -2 }, { unless_step: '포장' }, { audience: 'customer' }, { staff: ['s1', 's2'] }]) {
    db.state.templates.find(r => r.id === id).auto_enabled = true;
    const body = change.audience === 'customer' ? '#{주문번호} 납기' : '납기 임박';
    const saved = await saveTextTemplate(db, { id, name: '직원 납기', body, auto: { ...auto, ...change } }, { staff: STAFF });
    assert.equal(saved.body.item.auto_enabled, false, JSON.stringify(change));
    assert.equal(saved.body.item.auto_disabled, true);
    await saveTextTemplate(db, { id, name: '직원 납기', body: '납기 임박', auto }, { staff: STAFF });
  }
});

test('야간·꺼짐이면 아무 동작도 안 한다(조회·선점·업로드·발송 0)', async () => {
  const db = fakeDb({ orders: [mkOrder(1)] });
  const provider = fakeProvider();
  const night = await go(db, provider, tpl({ images: ['AAAA'] }), { nowMs: NIGHT });
  assert.equal(night.reason, 'night');
  const off = await go(db, provider, tpl({ auto_enabled: false }));
  assert.equal(off.reason, 'off');
  assert.equal(db.state.sql.length, 0);
  assert.equal(provider.calls.upload.length + provider.calls.send.length + db.state.sends.length, 0);
});

test('order_plus_days 대상에서 cancelled 제외 · api auto_meta · 생산 표 쓰기 없음 · vercel.json 크론 불변', async () => {
  const auto = fs.readFileSync(new URL('../api/_lib/smsAutoSend.js', import.meta.url), 'utf8');
  assert.ok(auto.includes("COALESCE(status, '') <> 'cancelled'"));
  const code = ['api/_lib/smsEventSend.js', 'api/cron/sms-auto.js'].map(f => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
  assert.equal(/(INSERT\s+INTO|UPDATE|DELETE\s+FROM|ALTER\s+TABLE)\s+(orders|processes|notification_log)\b/i.test(code), false);
  const vercel = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.equal(vercel.crons.length, 11); // 2단계-나: 즉시형 크론 1줄 추가 + 접수 완료 크론 1줄
  assert.deepEqual(vercel.crons[8], { path: '/api/cron/sms-auto', schedule: '0 1 * * *' });
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, setHeader() {}, end() {} };
  await handleSmsConsole({ method: 'GET', query: { resource: 'auto_meta' }, headers: {} }, res, { staff: STAFF, db: fakeDb() });
  assert.equal(res.code, 200);
  assert.equal(res.body.steps.length, 10);
  assert.deepEqual(res.body.staff, [{ id: 's1', name: '직원A' }, { id: 's2', name: '직원B' }]);
});

test('쓸 수 없는 변수: 고객 본문의 #{제품}·모르는 변수는 거절, 직원 본문의 #{제품}은 통과', async () => {
  const { infoCheck } = await import('../api/_lib/smsTextTemplates.js');
  assert.equal(infoCheck('#{주문번호} #{제품}', 'customer'), 'info_unknown_var');
  assert.equal(infoCheck('#{주문번호} #{없는변수}', 'customer'), 'info_unknown_var');
  assert.equal(infoCheck('#{주문번호} 안내', 'customer'), '');
  assert.equal(infoCheck('#{제품} #{주문번호}', 'staff'), '');
  assert.equal(infoCheck('#{없는변수}', 'staff'), 'info_unknown_var');
});

// ---- 2단계-나: 즉시형(주문 등록 시·공정 시작/완료 시) ----
const ENABLED_AT = '2026-11-20T00:00:00.000Z'; // KST 09:00 에 켬
const INSTANT_BODY = '#{주문번호} 포장 완료 안내 #{조회링크}';
function instantDb({ orders = [], processes = [], templates = [] } = {}) {
  const db = fakeDb({ orders, processes, templates });
  const base = db.execute.bind(db);
  db.execute = async ({ sql, args }) => {
    const t = sql.replace(/\s+/g, ' ').trim();
    if (t.includes('FROM orders o WHERE o.created_at >= ?')) {
      db.state.sql.push(t);
      return { rows: db.state.orders.filter(o => o.created_at && o.created_at >= args[0] && o.created_at <= args[1] && o.status !== 'cancelled') };
    }
    if (t.includes('FROM processes p JOIN orders o')) {
      db.state.sql.push(t);
      (db.state.procSql ||= []).push({ t, args });
      const column = /p\.(started_at|completed_at) IS NOT NULL/.exec(t)[1];
      const ids = new Set(db.state.processes.filter(p => p.step_name === args[0] && p[column] && p[column] >= args[1] && p[column] <= args[2]).map(p => p.order_id));
      return { rows: db.state.orders.filter(o => ids.has(o.id) && o.status !== 'cancelled') };
    }
    if (t.startsWith('SELECT dedupe_key FROM sms_event_sends WHERE template_id = ? AND dedupe_key IN')) {
      db.state.sql.push(t);
      return { rows: db.state.sends.filter(r => r.template_id === args[0] && args.slice(1).includes(r.dedupe_key)).map(r => ({ dedupe_key: r.dedupe_key })) };
    }
    if (t.startsWith('SELECT id FROM sms_text_templates WHERE auto_enabled = true')) {
      db.state.sql.push(t);
      return { rows: db.state.templates.filter(r => r.auto_enabled && ['order_created', 'process_started', 'process_completed'].includes(r.auto_kind)).map(r => ({ id: r.id })) };
    }
    if (t.startsWith('SELECT id, name, body, image, images, auto_kind, auto_enabled, auto_offset')) { db.state.sql.push(t); return { rows: db.state.templates.filter(r => r.id === args[0]) }; }
    if (t.startsWith("UPDATE sms_event_sends SET status = 'uncertain'")) { db.state.sql.push(t); return { rows: [] }; }
    if (t.startsWith('UPDATE sms_text_templates SET name = ?, body = ?, auto_enabled = false WHERE id = ?')) {
      db.state.sql.push(t);
      const row = db.state.templates.find(r => r.id === args[2]);
      assert.ok(t.includes('auto_step IS DISTINCT FROM ?'));
      if (row.auto_enabled && (row.body !== args[3] || (row.auto_step ?? null) !== args[13])) { row.auto_enabled = false; return { rows: [{ id: row.id, auto_kind: row.auto_kind }] }; }
      return { rows: [] };
    }
    return base({ sql, args });
  };
  return db;
}
const itpl = (extra = {}) => ({ id: 7, name: '포장 완료', body: INSTANT_BODY, images: [], auto_kind: 'process_completed', auto_enabled: true, auto_step: '포장', auto_enabled_at: ENABLED_AT, auto_offset: 0, auto_unless_step: '', auto_audience: 'customer', auto_staff: [], auto_msg_type: 'info', ...extra });

test('즉시형 ① 공정 완료 사건: 켠 시각 이후 것만 나가고, 두 번 돌려도 1번', async () => {
  const db = instantDb({
    orders: [mkOrder(1), mkOrder(2), mkOrder(3)],
    processes: [
      { order_id: 1, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' }, // 켠 뒤
      { order_id: 2, step_name: '포장', status: 'completed', completed_at: '2026-11-19T23:00:00.000Z' }, // 켜기 전
      { order_id: 3, step_name: '조립작업', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' }, // 다른 공정
    ],
  });
  const provider = fakeProvider();
  const out = await go(db, provider, itpl());
  assert.equal(out.claimed, 1);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000001']);
  assert.ok(provider.calls.send[0].messages[0].text.startsWith('HS-2026-0001'));
  assert.equal((await go(db, provider, itpl())).claimed, 0);
  assert.equal(provider.calls.send.length, 1);
  assert.match(db.state.sends[0].dedupe_key, /:1:process_completed$/);
});

test('즉시형 region=seoul_gyeonggi 는 서울·경기 주소 주문만 보내고 주소를 안 넘기며, region 이 없으면 SQL·대상이 전과 같다', async () => {
  const done = '2026-11-20T00:30:00.000Z';
  const orders = [mkOrder(1, { delivery_address: '서울 강남구 테헤란로 1' }), mkOrder(2, { delivery_address: '부산 해운대구' }), mkOrder(3, { delivery_address: '' })];
  const processes = [1, 2, 3].map(order_id => ({ order_id, step_name: '포장', status: 'completed', completed_at: done }));
  const dbOn = instantDb({ orders, processes });
  const providerOn = fakeProvider();
  const on = await go(dbOn, providerOn, itpl({ auto_chain: { subject: '', from: '', plain: false, region: 'seoul_gyeonggi' } }));
  assert.equal(on.claimed, 1);
  assert.deepEqual(providerOn.calls.send[0].messages.map(m => m.to), ['01000000001']);
  assert.ok(dbOn.state.procSql[0].t.includes('o.delivery_address'));
  assert.equal(JSON.stringify(providerOn.calls.send).includes('테헤란로'), false);
  const dbOff = instantDb({ orders, processes });
  const providerOff = fakeProvider();
  const off = await go(dbOff, providerOff, itpl());
  assert.equal(off.claimed, 3);
  assert.equal(dbOff.state.procSql[0].t.includes('delivery_address'), false);
});

test('즉시형 ② 야간에는 무동작, 아침 첫 실행에서 야간에 생긴 사건이 나간다', async () => {
  const db = instantDb({
    orders: [mkOrder(1)],
    processes: [{ order_id: 1, step_name: '포장', status: 'completed', completed_at: '2026-11-19T15:10:00.000Z' }], // KST 00:10
    templates: [itpl({ auto_enabled_at: '2026-11-19T00:00:00.000Z' })],
  });
  const provider = fakeProvider();
  const night = await go(db, provider, itpl({ auto_enabled_at: '2026-11-19T00:00:00.000Z' }), { nowMs: NIGHT });
  assert.equal(night.reason, 'night');
  assert.equal(provider.calls.send.length + db.state.sends.length, 0);
  const quiet = await runInstantSendAll({ db, provider, env: ENV, nowMs: NIGHT, staff: STAFF }); // 야간 크론: 켜진 문구 SELECT 만
  assert.equal(quiet.templates, 0);
  _resetEventSchemaForTest();
  const total = await runInstantSendAll({ db, provider, env: ENV, nowMs: Date.parse('2026-11-19T23:10:00Z'), staff: STAFF, warn() {} }); // KST 08:10
  assert.equal(total.claimed, 1);
  assert.equal(provider.calls.send.length, 1);
});

test('즉시형 ③ 켜진 즉시형 문구가 없으면 SELECT 1번으로 끝난다', async () => {
  const db = instantDb({ orders: [mkOrder(1)], templates: [itpl({ auto_enabled: false }), itpl({ id: 8, auto_kind: 'due_date' })] });
  const provider = fakeProvider();
  const total = await runInstantSendAll({ db, provider, env: ENV, nowMs: NOW });
  assert.equal(total.templates, 0);
  assert.equal(db.state.sql.length, 1);
  assert.ok(db.state.sql[0].startsWith('SELECT id FROM sms_text_templates WHERE auto_enabled = true'));
  assert.equal(provider.calls.send.length, 0);
});

test('즉시형 ④ cancelled 주문·되돌려진(시각 없음) 공정은 제외, 주문 등록 시는 created_at 창 안만', async () => {
  const db = instantDb({
    orders: [mkOrder(1), mkOrder(2, { status: 'cancelled' }), mkOrder(3)],
    processes: [
      { order_id: 1, step_name: '포장', status: 'in_progress', completed_at: null },
      { order_id: 2, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' },
      { order_id: 3, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:40:00.000Z' },
    ],
  });
  const provider = fakeProvider();
  assert.equal((await go(db, provider, itpl())).claimed, 1);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000003']);
  const created = instantDb({ orders: [mkOrder(1, { created_at: '2026-11-20T00:30:00.000Z' }), mkOrder(2, { created_at: '2026-11-20T00:31:00.000Z', status: 'cancelled' }), mkOrder(3, { created_at: '2026-11-19T23:00:00.000Z' }), mkOrder(4, { created_at: null })] });
  const p2 = fakeProvider();
  assert.equal((await go(created, p2, itpl({ auto_kind: 'order_created', auto_step: '' }))).claimed, 1);
  assert.deepEqual(p2.calls.send[0].messages.map(m => m.to), ['01000000001']);
});

test('즉시형 ⑤ 저장하면 항상 안내(info)로 저장, 공정 없는 process_* 는 400, 직원 대상 가능', async () => {
  const db = instantDb();
  _resetTextTemplateSchemaForTest();
  const ok = await saveTextTemplate(db, { name: '포장 안내', body: INSTANT_BODY, auto: { kind: 'process_completed', step: '포장', msg_type: 'ad', days: 5, offset: 3 } }, { staff: STAFF });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.item.auto_msg_type, ok.body.item.auto_step, ok.body.item.auto_offset, ok.body.item.auto_days], ['info', '포장', 0, 0]);
  assert.equal((await saveTextTemplate(db, { name: '무공정', body: INSTANT_BODY, auto: { kind: 'process_started' } }, { staff: STAFF })).status, 400);
  assert.equal((await saveTextTemplate(db, { name: '엉뚱공정', body: INSTANT_BODY, auto: { kind: 'process_started', step: '없는공정' } }, { staff: STAFF })).status, 400);
  const created = await saveTextTemplate(db, { name: '주문 안내', body: '#{주문번호} 접수', auto: { kind: 'order_created', step: '포장', audience: 'staff', staff: ['s1'] } }, { staff: STAFF });
  assert.deepEqual([created.status, created.body.item.auto_msg_type, created.body.item.auto_step], [201, 'info', undefined]);
  assert.equal((await saveTextTemplate(db, { name: '광고낱말', body: '#{주문번호} 할인', auto: { kind: 'order_created' } }, { staff: STAFF })).body.reason, 'info_has_ad_words');
});

test('즉시형 ⑥ 켜진 문구의 공정을 바꾸면 꺼지고, 켜기는 켠 시각을 NOW() 로 적고 overlap 은 기존 알림과 같은 조건만 true', async () => {
  const db = instantDb();
  _resetTextTemplateSchemaForTest();
  const auto = { kind: 'process_completed', step: '포장' };
  const id = (await saveTextTemplate(db, { name: '포장 안내', body: INSTANT_BODY, auto }, { staff: STAFF })).body.item.id;
  db.state.templates.find(r => r.id === id).auto_enabled = true;
  const saved = await saveTextTemplate(db, { id, name: '포장 안내', body: INSTANT_BODY, auto: { ...auto, step: '조립작업' } }, { staff: STAFF });
  assert.deepEqual([saved.body.item.auto_enabled, saved.body.item.auto_disabled, saved.body.item.auto_step], [false, true, '조립작업']);
  const { eventToggleOn } = await import('../api/_lib/smsEventSend.js');
  const dry = (extra, tail = {}) => eventToggleOn({ dry_run: true }, itpl({ auto_enabled: false, ...extra }), { db, provider: { ...fakeProvider(), estimate: () => ({ total: 0 }) }, env: ENV, nowMs: NOW, staff: STAFF, ...tail });
  assert.deepEqual([(await dry({})).body.targets, (await dry({})).body.overlap], [0, true]);
  assert.equal((await dry({ auto_audience: 'staff', auto_staff: ['s1'] })).body.overlap, false);
  assert.equal((await dry({ auto_audience: 'staff', auto_staff: ['s1'], auto_step: 'V-커팅작업' })).body.overlap, true);
  assert.equal((await dry({ auto_step: '조립작업' })).body.overlap, false);
  const seen = [];
  const res = await eventToggleOn({}, itpl({ auto_enabled: false }), { db: { async execute(q) { seen.push(q.sql); return { rows: [] }; } }, env: ENV, nowMs: NOW });
  assert.equal(res.status, 200);
  assert.ok(seen[0].includes('auto_enabled_at = NOW()'));
});

// ---- 2단계-다: 켜기 전 미리 보기 건수 + 공정 시각 형식(Z 까지) ----
test('즉시형 다① 켜기 전 dry_run·현황 targets 는 최근 24시간 후보 수(읽기만, 기록 INSERT 없음)', async () => {
  const { eventToggleOn, eventStatus } = await import('../api/_lib/smsEventSend.js');
  const db = instantDb({
    orders: [mkOrder(1), mkOrder(2), mkOrder(3)],
    processes: [
      { order_id: 1, step_name: '포장', status: 'completed', completed_at: '2026-11-19T05:00:00.000Z' }, // 24시간 안
      { order_id: 2, step_name: '포장', status: 'completed', completed_at: '2026-11-19T00:30:00.000Z' }, // 24시간 밖
      { order_id: 3, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' }, // 24시간 안
    ],
  });
  const tpl = itpl({ auto_enabled: false, auto_enabled_at: null });
  const inner = db.execute;
  db.execute = async q => (/GROUP BY status|AND status = 'sent'|COUNT\(\*\) AS n FROM sms_event_sends/.test(q.sql) ? { rows: [] } : inner(q)); // 현황의 합계 조회만 빈 값
  const dry = await eventToggleOn({ dry_run: true }, tpl, { db, provider: { ...fakeProvider(), estimate: () => ({ total: 0 }) }, env: ENV, nowMs: NOW, staff: STAFF });
  assert.equal(dry.body.targets, 2);
  _resetEventSchemaForTest();
  assert.equal((await eventStatus(db, tpl, { nowMs: NOW, env: ENV, staff: STAFF })).body.today_targets, 2);
  assert.equal(db.state.sends.length, 0);
});

test('즉시형 다② Z 로 끝나지 않는 공정 시각은 대상에서 빠진다(SQL 형식 검사)', async () => {
  const db = instantDb({
    orders: [mkOrder(1), mkOrder(2)],
    processes: [
      { order_id: 1, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' },
      { order_id: 2, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:40:00' }, // Z 없음
    ],
  });
  const inner = db.execute;
  db.execute = async q => { // 가짜 DB 가 SQL 의 정규식을 그대로 적용하게 한다
    const out = await inner(q);
    const m = /p\.completed_at ~ '([^']+)'/.exec(q.sql);
    if (!m) return out;
    const re = new RegExp(m[1].replace(/\[0-9\]/g, '\\d'));
    const ok = new Set(db.state.processes.filter(p => re.test(p.completed_at || '')).map(p => p.order_id));
    return { rows: (out.rows || []).filter(r => ok.has(r.id)) };
  };
  const provider = fakeProvider();
  assert.equal((await go(db, provider, itpl())).claimed, 1);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000001']);
  assert.ok(db.state.sql.some(s => s.includes("Z$'")));
});

// ---- 3단계-가(설계 17절): 매일 반복 구간·평일만·미착수·영업담당·출고·납기일 기준 ----
function dayDb(opts) { // 새 조건의 orders 조회를 흉내 낸다(기존 fakeDb 는 그대로)
  const db = fakeDb(opts);
  const base = db.execute.bind(db);
  db.execute = async ({ sql, args }) => {
    const t = sql.replace(/\s+/g, ' ').trim();
    if (!t.includes('FROM orders o WHERE') || /LEFT\(o\.\w+, 10\) = \?/.test(t) && !t.includes('COALESCE(NULLIF')) return base({ sql, args });
    db.state.sql.push(t);
    const baseDate = o => (t.includes('COALESCE(NULLIF') ? (o.ship_scheduled_date || o.due_date) : o[/LEFT\(o\.(\w+), 10\)/.exec(t)[1]]);
    const range = t.includes('>= ? AND') ? (d => d >= args[0] && d <= args[1]) : t.includes('<= ?') ? (d => d <= args[0]) : (d => d === args[0]);
    const used = t.includes('>= ? AND') ? 2 : 1;
    let rows = db.state.orders.filter(o => o.status === 'in_production' && baseDate(o) && range(String(baseDate(o)).slice(0, 10)));
    if (t.includes('p.step_name = ?')) {
      const started = t.includes("NOT IN ('in_progress', 'completed')");
      rows = rows.filter(o => db.state.processes.some(p => p.order_id === o.id && p.step_name === args[used] && (started ? !['in_progress', 'completed'].includes(p.status) : p.status !== 'completed')));
    }
    return { rows };
  };
  return db;
}
const dtpl = (extra = {}) => tpl({ auto_kind: 'due_date', auto_daily: '', auto_weekdays: false, auto_unless_mode: 'completed', ...extra });
const DAY = 86400000;

test('3단계 ① until: 범위 안팎·같은 날 두 번 1번·다음 날 다시, 일 전이 아니면 400(offset)', async () => {
  const dates = ['2026-11-19', '2026-11-20', '2026-11-22', '2026-11-23', '2026-11-24'];
  const db = dayDb({ orders: dates.map((d, i) => mkOrder(i + 1, { due_date: d })) });
  const provider = fakeProvider();
  const t = dtpl({ auto_offset: -3, auto_daily: 'until' });
  const first = await go(db, provider, t);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000002', '01000000003', '01000000004']);
  assert.equal(first.claimed, 3);
  assert.equal((await go(db, provider, t)).claimed, 0);
  assert.ok(db.state.sends.every(r => r.dedupe_key.endsWith(':2026-11-20')));
  assert.equal((await go(db, provider, t, { nowMs: NOW + DAY })).claimed, 3); // 11-22·23·24
  assert.ok(db.state.sends.some(r => r.dedupe_key.endsWith(':2026-11-21')));
  _resetTextTemplateSchemaForTest();
  const bad = await saveTextTemplate(fakeDb(), { name: 'u', body: '#{주문번호} 납기', auto: { kind: 'due_date', offset: 0, daily: 'until' } }, { staff: STAFF });
  assert.deepEqual([bad.status, bad.body.reason], [400, 'offset']);
  const ok = await saveTextTemplate(fakeDb(), { name: 'u', body: '#{주문번호} 납기', auto: { kind: 'ship_or_due', offset: -9, daily: 'until', weekdays: true } }, { staff: STAFF });
  assert.deepEqual([ok.status, ok.body.item.auto_daily, ok.body.item.auto_weekdays, ok.body.item.auto_unless_mode], [201, 'until', true, 'completed']);
});

test('3단계 ② ongoing(지난 뒤 계속) + 평일만: 금요일 나가고 토요일 무동작, 월요일 다시', async () => {
  const db = dayDb({ orders: [mkOrder(1, { due_date: '2026-11-19' }), mkOrder(2, { due_date: '2026-11-20' }), mkOrder(3, { due_date: '2026-11-10' })] });
  const provider = fakeProvider();
  const t = dtpl({ auto_offset: 1, auto_daily: 'ongoing', auto_weekdays: true });
  assert.equal((await go(db, provider, t)).claimed, 2); // 11-19·11-10 (11-20 은 아직 지나지 않음)
  const sat = await go(db, provider, t, { nowMs: NOW + DAY });
  assert.deepEqual([sat.reason, sat.ran, provider.calls.send.length], ['weekend', false, 1]);
  assert.equal((await go(db, provider, t, { nowMs: NOW + 3 * DAY })).claimed, 3); // 월요일 11-23: 11-19·11-10·11-20
});

test('3단계 ③ 미착수: 진행 중 공정은 제외(미완료는 진행 중도 포함), ship_or_due 기준일은 출고예정일 우선', async () => {
  const orders = [mkOrder(1), mkOrder(2), mkOrder(3), mkOrder(4, { due_date: '2026-12-31', ship_scheduled_date: '2026-11-23' }), mkOrder(5, { due_date: '2026-11-23', ship_scheduled_date: '2026-12-31' })];
  const processes = [{ order_id: 1, step_name: '용접작업', status: 'waiting' }, { order_id: 2, step_name: '용접작업', status: 'in_progress' }, { order_id: 3, step_name: '용접작업', status: 'completed' }, { order_id: 4, step_name: '용접작업', status: 'waiting' }, { order_id: 5, step_name: '용접작업', status: 'waiting' }];
  const started = await go(dayDb({ orders, processes }), fakeProvider(), dtpl({ auto_kind: 'ship_or_due', auto_offset: -3, auto_unless_step: '용접작업', auto_unless_mode: 'started' }));
  assert.equal(started.claimed, 2); // 1(납기 11-23, 대기)·4(출고예정 11-23, 대기)
  const provider = fakeProvider();
  await go(dayDb({ orders, processes }), provider, dtpl({ auto_kind: 'ship_or_due', auto_offset: -3, auto_unless_step: '용접작업' }));
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), ['01000000001', '01000000002', '01000000004']);
});

test('3단계 ④ 영업담당 수신: 담당 번호로 주문마다 1통, 미지정·모르는 이름은 건너뛰고 건수만 warn', async () => {
  const { ALERT_ROUTES } = await import('../api/_lib/alertRoutes.js');
  const name = Object.keys(ALERT_ROUTES)[0];
  const db = dayDb({ orders: [mkOrder(1, { sales_person: name }), mkOrder(2, { sales_person: '' }), mkOrder(3, { sales_person: '없는사람' }), mkOrder(4, { sales_person: name })] });
  const provider = fakeProvider();
  const warns = [];
  const out = await go(db, provider, dtpl({ auto_audience: 'sales', body: '#{제품} #{주문번호} 납기 #{예상출고일}' }), { warn: (...a) => warns.push(a) });
  assert.equal(out.claimed, 2);
  assert.deepEqual(provider.calls.send[0].messages.map(m => m.to), [ALERT_ROUTES[name].replace(/\D/g, ''), ALERT_ROUTES[name].replace(/\D/g, '')]);
  assert.ok(provider.calls.send[0].messages[0].text.startsWith('쇼케이스 HS-2026-0001'));
  assert.deepEqual(warns.filter(a => String(a[0]).includes('영업담당')).map(a => a[1]), [2]);
});

// ---- 발송 시각(auto_send_time, 설계 28-A) ----
const kstAt = hhmm => Date.parse(`2026-11-20T${hhmm}:00+09:00`);
function timedDb(templates) {
  const db = instantDb({ orders: [mkOrder(1)], templates });
  const base = db.execute.bind(db);
  db.execute = async ({ sql, args }) => {
    const t = sql.replace(/\s+/g, ' ').trim();
    const dateKinds = ['due_date', 'ship_scheduled', 'ship_or_due'];
    if (t.startsWith('SELECT id, auto_kind, auto_send_time FROM sms_text_templates')) return { rows: db.state.templates.filter(r => r.auto_enabled && dateKinds.includes(r.auto_kind) && r.auto_send_time).map(r => ({ id: r.id, auto_kind: r.auto_kind, auto_send_time: r.auto_send_time })) };
    if (t.startsWith("SELECT id FROM sms_text_templates WHERE auto_enabled = true AND auto_kind IN ('due_date'")) return { rows: db.state.templates.filter(r => r.auto_enabled && dateKinds.includes(r.auto_kind) && !r.auto_send_time).map(r => ({ id: r.id })) };
    return base({ sql, args });
  };
  return db;
}
const timedRun = (db, provider, fn, nowMs) => { _resetEventSchemaForTest(); _resetTextTemplateSchemaForTest(); return fn({ db, provider, env: ENV, nowMs, staff: STAFF, warn() {} }); };

test('발송 시각 ① 가입·문의 후 1일 이상 관문은 문구의 시각(없으면 09:30)을 따른다', async () => {
  const lead = (extra = {}) => ({ id: 3, name: '가입 안내', body: '#{고객명}님 안내', images: [], auto_kind: 'lead_plus_days', auto_days: 2, auto_enabled: true, auto_offset: 0, auto_unless_step: '', auto_audience: 'customer', auto_staff: [], auto_msg_type: 'info', auto_enabled_at: ENABLED_AT, ...extra });
  const gate = async (template, hhmm) => { try { return (await go(instantDb(), fakeProvider(), template, { nowMs: kstAt(hhmm) })).reason; } catch { return 'passed'; } };
  assert.equal(await gate(lead(), '09:29'), 'early');
  assert.notEqual(await gate(lead(), '09:30'), 'early');
  assert.equal(await gate(lead({ auto_send_time: '11:00' }), '09:30'), 'early');
  assert.equal(await gate(lead({ auto_send_time: '11:00' }), '10:59'), 'early');
  assert.notEqual(await gate(lead({ auto_send_time: '11:00' }), '11:00'), 'early');
});

test('발송 시각 ② 날짜형: 빈 값이면 10:00 크론이, 값이 있으면 그 시각부터 그날 21:00 전까지 5분 크론이 보내고 두 번 돌려도 1건', async () => {
  const plain = timedDb([tpl()]);
  const p0 = fakeProvider();
  assert.equal((await timedRun(plain, p0, runTimedSendAll, NOW)).templates, 0); // 시각 없는 문구는 5분 크론이 건드리지 않는다
  assert.equal((await timedRun(plain, p0, runEventSendAll, NOW)).claimed, 1); // 10:00 크론이 처리
  const db = timedDb([tpl({ auto_send_time: '10:30' })]);
  const provider = fakeProvider();
  assert.equal((await timedRun(db, provider, runEventSendAll, NOW)).templates, 0); // 10:00 크론은 건너뜀
  assert.equal((await timedRun(db, provider, runTimedSendAll, kstAt('10:29'))).templates, 0); // 시각 전
  assert.equal(provider.calls.send.length, 0);
  assert.equal((await timedRun(db, provider, runTimedSendAll, kstAt('10:30'))).claimed, 1);
  assert.equal((await timedRun(db, provider, runTimedSendAll, kstAt('10:35'))).claimed, 0); // 같은 창에서 다시 돌려도 중복 없음
  assert.equal(provider.calls.send.length, 1);
  const late = timedDb([tpl({ auto_send_time: '10:30' })]);
  assert.equal((await timedRun(late, fakeProvider(), runTimedSendAll, kstAt('21:00'))).templates, 0); // 21:00 부터는 안 보냄
  assert.equal((await timedRun(late, fakeProvider(), runTimedSendAll, kstAt('16:00'))).claimed, 1); // 시각이 한참 지난 뒤 켜도 그날 나간다
});

test('발송 시각 ③ 저장: 09:00~20:00 30분 단위만, 즉시형·가입 당일은 빈 값으로, 목록 응답에 실림', async () => {
  const db = instantDb();
  _resetTextTemplateSchemaForTest();
  const save = (name, auto, body = CUSTOMER_BODY) => saveTextTemplate(db, { name, body, auto }, { staff: STAFF });
  const ok = await save('납기 시각', { kind: 'due_date', offset: -3, send_time: '10:30' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.item.auto_send_time, '10:30');
  assert.equal(db.state.templates[0].auto_send_time, '10:30');
  for (const bad of ['09:15', '08:30', '20:30', '10:3', 'abc']) assert.equal((await save(`x${bad}`, { kind: 'due_date', offset: -3, send_time: bad })).status, 400);
  const post = await save('주문 후', { kind: 'order_plus_days', days: 2, send_time: '20:00' }, '#{고객명}님 안내');
  assert.equal(post.body.item?.auto_send_time, '20:00', JSON.stringify(post.body));
  assert.equal((await save('즉시', { kind: 'order_created', send_time: '10:30' })).body.item.auto_send_time, undefined);
  assert.equal((await save('가입 당일', { kind: 'lead_plus_days', days: 0, send_time: '10:30' }, '#{고객명}님 안내')).body.item.auto_send_time, undefined);
  assert.equal((await save('가입 2일', { kind: 'lead_plus_days', days: 2, send_time: '10:30' }, '#{고객명}님 안내')).body.item.auto_send_time, '10:30');
  assert.equal((await save('빈 값', { kind: 'due_date', offset: -3 })).body.item.auto_send_time, undefined);
});

test('즉시형 공정 조회 SQL: ? 자리표시자 수가 넘기는 값 수와 같다(db.js 가 문자열 안의 ? 도 자리표시자로 바꾼다)', async () => {
  const db = instantDb({ orders: [mkOrder(1)], processes: [{ order_id: 1, step_name: '포장', status: 'completed', completed_at: '2026-11-20T00:30:00.000Z' }] });
  await go(db, fakeProvider(), itpl());
  assert.ok(db.state.procSql?.length >= 1, '공정 조회가 실행돼야 한다');
  for (const { t, args } of db.state.procSql) assert.equal([...t].filter(ch => ch === '?').length, args.length);
});

test('안내·이벤트 문구도 auto_copy_to 가 있으면 발송 성공일 하루 1통 90바이트 이하 단문 요약 SMS 를 보낸다', async () => {
  const db = fakeDb({
    orders: [mkOrder(1, { client_name: '한성상사' }), mkOrder(2, { client_name: '대한유통' })],
  });
  const provider = fakeProvider();
  const copyTo = '01077314237';
  const first = await go(db, provider, tpl({ images: ['AAAA', 'BBBB'], auto_copy_to: copyTo }));
  assert.equal(first.sent, 2);
  assert.equal(first.copy, 'sent');
  assert.equal(provider.calls.send.length, 3); // 고객 2통(사진+본문) + 관리자 확인 단문 1통
  const adminCall = provider.calls.send[2];
  assert.equal(adminCall.messages.length, 1);
  const adminMsg = adminCall.messages[0];
  assert.equal(adminMsg.to, copyTo);
  assert.equal(adminMsg.fileId, undefined);
  assert.equal(adminMsg.subject, undefined);
  assert.equal(classifyText(adminMsg.text, adminMsg.subject).type, 'SMS');
  assert.ok(byteLength(adminMsg.text) <= SMS_MAX_BYTES);
  assert.equal(adminMsg.text, '[납기 안내] 금일 한성상사, 대한유통님에게 발송 완료되었습니다.');

  // 같은 날 새 주문이 추가되어 재실행되어도 관리자 단문은 하루 1통만 발송
  db.state.orders.push(mkOrder(3, { client_name: '서울마트' }));
  const second = await go(db, provider, tpl({ images: ['AAAA', 'BBBB'], auto_copy_to: copyTo }));
  assert.equal(second.sent, 1);
  assert.equal(second.copy, undefined);
  assert.equal(provider.calls.send.length, 5); // 고객 2통 추가, 관리자 추가 발송 없음
});
