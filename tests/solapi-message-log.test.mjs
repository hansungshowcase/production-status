import assert from 'node:assert/strict';
import test, { beforeEach, afterEach } from 'node:test';

import { handleSolapiMessages } from '../api/solapi-messages.js';
import { clearSolapiMessageCache } from '../api/_lib/solapiMessageLog.js';
import { clearSolapiGroupCache } from '../api/_lib/solapiGroupLog.js';
import { INTERNAL_ALERT_CONTACTS } from '../api/_lib/internalProductionAlerts.js';

const NOW = Date.parse('2026-11-11T06:10:00.000Z');
const CUSTOMER_PHONE = ['010', '1234', '5678'].join('');
const OTHER_PHONE = ['010', '9999', '0001'].join('');
const SENDER = ['031', '9862458'].join('');
const BLOG_LINK = 'https://m.cafe.naver.com/01027857623/1657';
const MUTATION = /\b(?:ALTER|CREATE|DELETE|DROP|GRANT|INSERT|RENAME|REVOKE|TRUNCATE|UPDATE)\b/i;

let seq = 0;
function msg(over = {}) {
  seq += 1;
  return {
    messageId: `M${seq}`, groupId: `G${seq}`, to: CUSTOMER_PHONE, from: SENDER, type: 'LMS',
    statusCode: '4000', dateCreated: '2026-11-11T02:00:00.000Z', dateReported: '2026-11-11T02:00:30.000Z',
    dateReceived: '2026-11-11T02:00:30.000Z', subject: '제목', text: '본문', customFields: { secret: 'x' },
    ...over,
  };
}
function res() {
  return {
    statusCode: 200, body: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name] = value; },
  };
}
function fakeDb(rows = []) {
  const statements = [];
  return {
    statements,
    async execute(query) {
      const sql = String(query.sql).replace(/\s+/g, ' ').trim();
      statements.push(sql);
      assert.match(sql, /^SELECT\b/i);
      assert.doesNotMatch(sql, MUTATION);
      return { rows };
    },
  };
}
function fakeFetch(messages, { ok = true, status = 200, pages, groups = [], groupsOk = true } = {}) {
  const calls = [];
  const listCalls = [];
  const groupCalls = [];
  const impl = async url => {
    const text = String(url);
    calls.push(text);
    if (text.includes('/messages/v4/groups')) {
      groupCalls.push(text);
      if (!groupsOk) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ groupList: Object.fromEntries(groups.map(g => [g.groupId, g])) }) };
    }
    listCalls.push(text);
    if (!ok) return { ok, status: status, json: async () => ({}) };
    const body = pages ? pages[listCalls.length - 1] : { messageList: Object.fromEntries(messages.map(m => [m.messageId, m])) };
    return { ok: true, status: 200, json: async () => body };
  };
  impl.calls = listCalls;
  impl.allCalls = calls;
  impl.groupCalls = groupCalls;
  return impl;
}
async function call(query, { messages = [], rows = [], fetchOpts, db } = {}) {
  const response = res();
  const fetchImpl = fakeFetch(messages, fetchOpts);
  const database = db || fakeDb(rows);
  await handleSolapiMessages({ method: 'GET', query }, response, { db: database, fetchImpl, rateLimitCheck: () => true, nowMs: NOW });
  return { response, fetchImpl, db: database };
}

beforeEach(() => {
  clearSolapiMessageCache();
  clearSolapiGroupCache();
  process.env.SOLAPI_API_KEY = 'test-key';
  process.env.SOLAPI_API_SECRET = 'test-secret';
});
afterEach(() => {
  delete process.env.SOLAPI_API_KEY;
  delete process.env.SOLAPI_API_SECRET;
});

test('구분 규칙: DB 직원·DB 고객·직원 번호·리뷰·외부·분체 영업/기타', async () => {
  const laser = INTERNAL_ALERT_CONTACTS.laser;
  const staffDb = msg({ to: INTERNAL_ALERT_CONTACTS.welding.phone });
  const customerDb = msg({ to: CUSTOMER_PHONE });
  const staffNoDb = msg({ to: laser.phone });
  const review = msg({
    to: CUSTOMER_PHONE, type: 'BMS_FREE', statusCode: '3120', text: '블로그 리뷰 7만원',
    kakaoOptions: { disableSms: false },
  });
  const reviewLms = msg({ to: CUSTOMER_PHONE, groupId: review.groupId, type: 'LMS', replacement: true,
    text: `블로그 리뷰 7만원 ${BLOG_LINK}`, dateCreated: '2026-11-11T02:00:05.000Z' });
  const external = msg({ to: OTHER_PHONE, text: '외부'.repeat(40) });
  const chonbeSales = msg({ to: laser.phone });
  const chonbeOther = msg({ to: OTHER_PHONE });
  const rows = [
    { milestone: 'internal_welding_due', recipient_name: '최우석 이사', provider_msgid: staffDb.messageId, to_phone: '' },
    { milestone: 'ordered', recipient_name: '홍길동', provider_msgid: customerDb.messageId, to_phone: '' },
    { milestone: 'chonbe_alert', recipient_name: null, provider_msgid: chonbeOther.messageId, to_phone: '' },
  ];
  const { response } = await call({ date: '2026-11-11', view: 'messages' }, {
    messages: [staffDb, customerDb, staffNoDb, review, reviewLms, external, chonbeSales, chonbeOther], rows,
  });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[staffDb.messageId].audience, 'staff');
  assert.equal(byId[staffDb.messageId].category, '생산 알림');
  assert.equal(byId[staffDb.messageId].recipient_name, '최우석 이사');
  assert.equal(byId[customerDb.messageId].audience, 'customer');
  assert.equal(byId[customerDb.messageId].category, '주문 접수');
  assert.equal(byId[staffNoDb.messageId].audience, 'staff');
  assert.equal(byId[staffNoDb.messageId].category, '직원 문자(기록 없음)');
  assert.equal(byId[staffNoDb.messageId].recipient_name, laser.name);
  assert.equal(byId[reviewLms.messageId].audience, 'customer');
  assert.equal(byId[reviewLms.messageId].category, '리뷰 이벤트(블로그)');
  assert.equal(byId[external.messageId].category, '기타 고객 문자(외부 발송)');
  assert.equal(byId[chonbeOther.messageId].audience, 'other');
  assert.equal(byId[chonbeOther.messageId].category, '분체 알림(기타 수신)');
  assert.equal(response.body.items.length, 7);
});

test('우리 기록에 없는 고객 문자는 본문으로 종류, 연동 표시로 발송처를 붙인다', async () => {
  const order = msg({ to: OTHER_PHONE, type: 'ATA', text: '안녕하세요 대표님 한성입니다 주문이 정상 접수되었습니다 예상 출고일 안내', customFields: { hookId: 'H1' } });
  const ship = msg({ to: OTHER_PHONE, type: 'ATA', text: '안녕하세요 대표님 구매하신 제품의 출고일 안내드립니다', customFields: { storeId: 'S1', productOrderId: 'P1' } });
  const free = msg({ to: OTHER_PHONE, type: 'BMS_FREE', subject: '(광고)한성쇼케이스그룹', text: '[한성쇼케이스 무료 지원 이벤트] 안녕하세요', customFields: {} });
  const ad = msg({ to: OTHER_PHONE, text: '(광고) 신제품 소개', customFields: {} });
  const { response } = await call({ date: '2026-11-11', view: 'messages' }, { messages: [order, ship, free, ad] });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[order.messageId].category, '주문 안내(쏠라피 자동발송)');
  assert.equal(byId[ship.messageId].category, '출고 안내(스마트스토어 연동)');
  assert.equal(byId[free.messageId].category, '무료 지원 이벤트(메이크)');
  assert.equal(byId[ad.messageId].category, '광고 문자(외부 발송)');
  assert.ok(!JSON.stringify(response.body).includes('customFields'));
});

test('분체 알림은 영업 번호면 직원', async () => {
  const sales = msg({ to: ['010', '7346', '7407'].join('') });
  const { response } = await call({ view: 'messages' }, {
    messages: [sales], rows: [{ milestone: 'chonbe_alert', recipient_name: null, provider_msgid: sales.messageId, to_phone: '' }],
  });
  assert.equal(response.body.items[0].audience, 'staff');
  assert.equal(response.body.items[0].category, '분체 알림(영업)');
});

test('provider_msgid=groupId 대조는 가린 번호로 2차 대조', async () => {
  const a = msg({ groupId: 'GSAME', to: CUSTOMER_PHONE });
  const b = msg({ groupId: 'GSAME', to: INTERNAL_ALERT_CONTACTS.design.phone });
  const rows = [
    { milestone: 'packed', recipient_name: '고객A', provider_msgid: 'GSAME', to_phone: `${CUSTOMER_PHONE.slice(0, 3)}****${CUSTOMER_PHONE.slice(-4)}` },
    { milestone: 'internal_overdue_unshipped', recipient_name: '김보수 팀장', provider_msgid: 'GSAME',
      to_phone: INTERNAL_ALERT_CONTACTS.design.phone.replace(/\D/g, '').replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') },
  ];
  const { response } = await call({ view: 'messages' }, { messages: [a, b], rows });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[a.messageId].category, '포장 완료');
  assert.equal(byId[a.messageId].audience, 'customer');
  assert.equal(byId[b.messageId].category, '지연 알림');
  assert.equal(byId[b.messageId].audience, 'staff');
});

test('응답에 원번호와 customFields 가 없고 번호는 가려진다', async () => {
  const m = msg({ text: `문의 ${CUSTOMER_PHONE.slice(0, 3)}-${CUSTOMER_PHONE.slice(3, 7)}-${CUSTOMER_PHONE.slice(7)} 입니다` });
  const { response } = await call({ view: 'messages' }, { messages: [m] });
  const json = JSON.stringify(response.body);
  assert.ok(!json.includes(CUSTOMER_PHONE));
  assert.ok(!json.includes(SENDER));
  assert.ok(!json.includes('customFields'));
  assert.ok(!json.includes('secret'));
  assert.equal(response.body.items[0].to, '010****5678');
  assert.equal(response.body.items[0].from, '031****2458');
});

test('상태 6분류', async () => {
  const codes = ['1011', '2000', '2100', '3000', '3040', '4000'];
  const messages = codes.map(code => msg({ statusCode: code, to: OTHER_PHONE }));
  const { response } = await call({ view: 'messages' }, { messages });
  const byCode = Object.fromEntries(response.body.items.map(item => [item.status_code, item]));
  assert.equal(byCode['1011'].status, 'failed');
  assert.match(byCode['1011'].status_label, /접수 실패/);
  assert.equal(byCode['2000'].status, 'pending');
  assert.equal(byCode['2000'].status_label, '발송대기');
  assert.equal(byCode['2100'].status, 'failed');
  assert.match(byCode['2100'].status_label, /검토 실패/);
  assert.equal(byCode['3000'].status, 'pending');
  assert.equal(byCode['3000'].status_label, '발송중');
  assert.equal(byCode['3040'].status, 'failed');
  assert.match(byCode['3040'].status_label, /발송 실패/);
  assert.equal(byCode['4000'].status, 'success');
  assert.deepEqual(response.body.counts.all, { total: 6, success: 1, pending: 2, failed: 3, replaced: 0 });
});

test('대체 발송은 한 건으로 묶이고 최종 상태는 대체 문자 기준', async () => {
  const ata = msg({ type: 'ATA', statusCode: '3120', groupId: 'GREP', to: OTHER_PHONE, kakaoOptions: { disableSms: false } });
  const lms = msg({ type: 'LMS', statusCode: '4000', groupId: 'GREP', to: OTHER_PHONE, replacement: true, dateCreated: '2026-11-11T02:00:05.000Z' });
  const { response } = await call({ view: 'messages' }, { messages: [ata, lms] });
  assert.equal(response.body.items.length, 1);
  const item = response.body.items[0];
  assert.equal(item.type_label, 'ATA → LMS');
  assert.equal(item.replaced_from, 'ATA');
  assert.equal(item.status, 'success');
  assert.equal(response.body.counts.all.total, 1);
});

test('대체 발송 10분 유예: 최근 3xxx 는 pending, 오래되면 failed', async () => {
  const recent = msg({ type: 'ATA', statusCode: '3120', to: OTHER_PHONE, kakaoOptions: { disableSms: false },
    dateReported: new Date(NOW - 120000).toISOString() });
  const old = msg({ type: 'ATA', statusCode: '3120', to: OTHER_PHONE, kakaoOptions: { disableSms: false },
    dateReported: new Date(NOW - 1200000).toISOString() });
  const { response } = await call({ view: 'messages' }, { messages: [recent, old] });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[recent.messageId].status, 'pending');
  assert.equal(byId[old.messageId].status, 'failed');
});

test('외부 발송 본문도 자르지 않고 전체를 준다(2026-11-16 사장님: 어떤 메시지인지 정확히)', async () => {
  const m = msg({ to: OTHER_PHONE, text: 'ㄱ'.repeat(100), subject: 'S'.repeat(80) });
  const { response } = await call({ view: 'messages' }, { messages: [m] });
  assert.equal(response.body.items[0].text, 'ㄱ'.repeat(100));
  assert.equal(response.body.items[0].subject, 'S'.repeat(80));
});

test('쪽 크기(기본 50·20/50/100), counts 는 status·type 필터 전 값, 보기=groups 면 items=[]', async () => {
  const messages = Array.from({ length: 55 }, (_, i) => msg({
    to: OTHER_PHONE, groupId: `GP${String(i % 5).padStart(10, '0')}`, statusCode: i < 5 ? '3040' : '4000', type: i % 2 ? 'SMS' : 'LMS',
  }));
  const first = await call({ view: 'messages', page: '1' }, { messages });
  assert.equal(first.response.body.items.length, 50);
  assert.equal(first.response.body.pagination.page_size, 50);
  assert.equal(first.response.body.pagination.total_pages, 2);
  assert.equal(first.response.body.groups.length, 0);
  clearSolapiMessageCache();
  const second = await call({ view: 'messages', page: '2' }, { messages });
  assert.equal(second.response.body.items.length, 5);
  clearSolapiMessageCache();
  const small = await call({ view: 'messages', page_size: '20' }, { messages });
  assert.equal(small.response.body.items.length, 20);
  assert.equal(small.response.body.pagination.total_pages, 3);
  clearSolapiMessageCache();
  const failed = await call({ view: 'messages', status: 'failed', type: 'SMS' }, { messages });
  assert.equal(failed.response.body.counts.all.total, 55);
  assert.equal(failed.response.body.counts.all.failed, 5);
  assert.ok(failed.response.body.items.length < 5);
  assert.ok(failed.response.body.items.every(item => item.status === 'failed' && item.type === 'SMS'));
  clearSolapiMessageCache();
  clearSolapiGroupCache();
  const slim = Array.from({ length: 5 }, (_, i) => ({ groupId: `GP${String(i).padStart(10, '0')}`, status: 'COMPLETE', dateCreated: '2026-11-11T02:00:00.000Z', count: { total: 11, sentTotal: 11 }, app: {} }));
  const groups = await call({}, { messages, fetchOpts: { groups: slim } });
  assert.deepEqual(groups.response.body.items, []);
  assert.equal(groups.response.body.groups.length, 5);
  assert.equal(groups.response.body.groups[0].total, 11);
  assert.ok(groups.response.body.groups[0].recipients_preview.length >= 1);
  assert.equal(groups.response.body.group_counts.all, 5);
});

test('잘못된 파라미터 400', async () => {
  const badQueries = [{ date: '2026-13-40' }, { audience: 'x' }, { status: 'x' }, { view: 'x' }, { page_size: '30' }, { group_status: 'x' },
    { to4: '12' }, { from: 'abc' }, { group_id: 'short' }, { template_id: 'a b' }, { message_id: 'x y' }, { min_total: '-1' }, { min_sent: '100001' }];
  for (const query of badQueries) {
    const { response } = await call(query);
    assert.equal(response.statusCode, 400, JSON.stringify(query));
    assert.equal(typeof response.body.error, 'string');
  }
});

test('화면이 보낼 수 있는 값은 400 이 아니다(긴 타입명·건수 상한 100000)', async () => {
  const okQueries = [{ view: 'messages', type: 'BMS_CAROUSEL_FEED' }, { min_total: '100000' }, { min_sent: '0' }];
  for (const query of okQueries) {
    clearSolapiMessageCache(); clearSolapiGroupCache();
    const { response } = await call(query);
    assert.notEqual(response.statusCode, 400, JSON.stringify(query));
  }
  const { response } = await call({ type: 'A'.repeat(31) });
  assert.equal(response.statusCode, 400);
});

test('키 없으면 configured:false 빈 목록, 쏠라피 호출 없음', async () => {
  delete process.env.SOLAPI_API_KEY;
  const { response, fetchImpl, db } = await call({});
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.configured, false);
  assert.deepEqual(response.body.items, []);
  assert.deepEqual(response.body.group_counts, { all: 0, customer: 0, staff: 0, other: 0 });
  assert.equal(fetchImpl.allCalls.length, 0);
  assert.equal(db.statements.length, 0);
});

test('쏠라피 실패는 502', async () => {
  const { response } = await call({ view: 'messages' }, { fetchOpts: { ok: false, status: 500 } });
  assert.equal(response.statusCode, 502);
  assert.equal(response.body.error, '쏠라피 발송내역을 불러오지 못했습니다');
});

test('같은 날짜 두 번째 호출은 쏠라피 fetch 0회, DB 는 호출마다 SELECT 2번(기록·보내기 화면 발송)', async () => {
  const messages = [msg({ to: OTHER_PHONE })];
  const fetchImpl = fakeFetch(messages, { groups: [] });
  const db = fakeDb();
  for (let i = 0; i < 2; i += 1) {
    const response = res();
    await handleSolapiMessages({ method: 'GET', query: { date: '2026-11-11' } }, response, { db, fetchImpl, rateLimitCheck: () => true, nowMs: NOW + 1000 * i });
    assert.equal(response.body.checked_at, new Date(NOW).toISOString());
  }
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.groupCalls.length, 1);
  assert.equal(db.statements.length, 6);
  assert.match(fetchImpl.calls[0], /limit=500/);
});

test('nextKey 가 3쪽을 넘으면 partial:true', async () => {
  const page = n => ({ messageList: { [`P${n}`]: msg({ messageId: `P${n}`, to: OTHER_PHONE }) }, nextKey: `k${n}` });
  const { response, fetchImpl } = await call({ view: 'messages' }, { fetchOpts: { pages: [page(1), page(2), page(3)] } });
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(response.body.partial, true);
});

test('GET 이외는 405, 호출 제한 20회/분', async () => {
  const post = res();
  await handleSolapiMessages({ method: 'POST', query: {} }, post, { db: fakeDb(), rateLimitCheck: () => true });
  assert.equal(post.statusCode, 405);
  const seen = [];
  await handleSolapiMessages({ method: 'GET', query: {} }, res(), { db: fakeDb(), rateLimitCheck: (_req, _res, options) => { seen.push(options); return false; } });
  assert.deepEqual(seen, [{ windowMs: 60000, max: 40 }]);
});

const SLIM = (groupId, over = {}) => ({
  groupId, status: 'COMPLETE', dateCreated: '2026-11-11T02:00:00.000Z', dateUpdated: '2026-11-11T02:01:00.000Z',
  count: { total: 2, sentTotal: 2, sentSuccess: 2, sentFailed: 0, sentPending: 0 }, app: {}, log: [{ createAt: '2026-11-11T02:01:00.000Z', message: '발송 완료' }],
  ...over,
});

test('그룹 보기: 출처·구분 필터·그룹 필터·group_counts(혼합은 양쪽에 셈)', async () => {
  const laser = INTERNAL_ALERT_CONTACTS.laser;
  const a = msg({ groupId: 'GAUTO000001', to: OTHER_PHONE });
  const b = msg({ groupId: 'GMIX0000001', to: OTHER_PHONE });
  const c = msg({ groupId: 'GMIX0000001', to: laser.phone });
  const groups = [
    SLIM('GAUTO000001', { app: { appId: 'JfpLPhLYJqGV' } }),
    SLIM('GMIX0000001', { count: { total: 5, sentTotal: 5, sentSuccess: 4, sentFailed: 1, sentPending: 0 } }),
  ];
  const { response } = await call({ date: '2026-11-11' }, { messages: [a, b, c], fetchOpts: { groups } });
  const body = response.body;
  assert.equal(body.groups_partial, false);
  assert.deepEqual(body.group_counts, { all: 2, customer: 2, staff: 1, other: 0 });
  const byId = Object.fromEntries(body.groups.map(g => [g.group_id, g]));
  assert.equal(byId.GAUTO000001.source, 'AUTO');
  assert.equal(byId.GMIX0000001.source, 'API');
  assert.equal(byId.GMIX0000001.audience, 'mixed');
  assert.equal(byId.GMIX0000001.status_label, '처리완료');
  assert.equal(byId.GMIX0000001.failed, 1);
  assert.equal(byId.GMIX0000001.final_counts, null, '접수 5건 중 2건만 확인되면 최종 결과를 확정하지 않는다');
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const staff = await call({ audience: 'staff' }, { messages: [a, b, c], fetchOpts: { groups } });
  assert.deepEqual(staff.response.body.groups.map(g => g.group_id), ['GMIX0000001']);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const min = await call({ min_total: '3', group_status: 'COMPLETE' }, { messages: [a, b, c], fetchOpts: { groups } });
  assert.deepEqual(min.response.body.groups.map(g => g.group_id), ['GMIX0000001']);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const one = await call({ group_id: 'GAUTO000001' }, { messages: [a, b, c], fetchOpts: { groups } });
  assert.deepEqual(one.response.body.groups.map(g => g.group_id), ['GAUTO000001']);
});

test('우리 기록에 없는 고객 문자 종류는 그룹 출처 이름으로, 건별 필드 추가·group_map·senders', async () => {
  const m = msg({
    groupId: 'GAUTO000002', to: OTHER_PHONE, type: 'ATA', text: '안녕하세요 주문이 정상 접수되었습니다', statusCode: '4000',
    networkName: 'KT', country: '82', autoTypeDetect: true, dateUpdated: '2026-11-11T02:00:40.000Z', dateProcessed: '2026-11-11T02:00:10.000Z',
    kakaoOptions: { templateId: 'KA01TP-abc', disableSms: false },
    log: [{ createAt: '2026-11-11T02:00:11.000Z', message: `접수 ${CUSTOMER_PHONE}` }],
    customFields: { hookId: 'H1' },
  });
  const groups = [SLIM('GAUTO000002', { app: { appId: 'JfpLPhLYJqGV' } })];
  const { response } = await call({ view: 'messages', template_id: 'KA01TP-abc' }, { messages: [m], fetchOpts: { groups } });
  const item = response.body.items[0];
  assert.equal(item.category, '주문 안내(쏠라피 자동화)');
  assert.equal(item.source, 'AUTO');
  assert.equal(item.status_text, '발송완료');
  assert.equal(item.reason, null);
  assert.equal(item.network_name, 'KT');
  assert.equal(item.country, '82');
  assert.equal(item.auto_type_detect, true);
  assert.equal(item.disable_sms, false);
  assert.equal(item.replacement, false);
  assert.equal(item.template_id, 'KA01TP-abc');
  assert.equal(item.type_name, '알림톡');
  assert.equal(item.bytes, 2 * '안녕하세요 주문이 정상 접수되었습니다'.replace(/ /g, '').length + 3);
  assert.equal(item.processed_at, '2026-11-11T02:00:10.000Z');
  assert.equal(item.updated_at, '2026-11-11T02:00:40.000Z');
  assert.equal(item.log.length, 1);
  assert.ok(!JSON.stringify(response.body).includes(CUSTOMER_PHONE));
  assert.deepEqual(response.body.senders, [{ from: '031****2458', count: 1 }]);
  assert.equal(response.body.group_map.GAUTO000002.source, 'AUTO');
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const none = await call({ view: 'messages', template_id: 'other' }, { messages: [m], fetchOpts: { groups } });
  assert.equal(none.response.body.items.length, 0);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const sender = await call({ view: 'messages', from: '031****2458', to4: '0001' }, { messages: [m, msg({ to: CUSTOMER_PHONE })], fetchOpts: { groups } });
  assert.equal(sender.response.body.items.length, 1);
});

test('그룹 조회 실패해도 메시지만으로 계속(groups_partial:true, 대체 그룹)', async () => {
  const messages = [msg({ groupId: 'GFALLBACK01', to: OTHER_PHONE }), msg({ groupId: 'GFALLBACK01', to: OTHER_PHONE })];
  const { response } = await call({}, { messages, fetchOpts: { groupsOk: false } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.groups_partial, true);
  assert.equal(response.body.groups.length, 1);
  assert.equal(response.body.groups[0].total, 2);
  assert.equal(response.body.group_counts.all, 1);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const items = await call({ view: 'messages' }, { messages, fetchOpts: { groupsOk: false } });
  assert.equal(items.response.body.items.length, 2);
  assert.equal(items.response.body.items[0].source, null);
});

test('알림톡 실패 + 대체 문자 성공: "문자대체 발송"·실패 이유·replaced 숫자, 합계는 그대로', async () => {
  const ata = msg({ type: 'ATA', statusCode: '3120', groupId: 'GREP2', to: OTHER_PHONE, reason: '카카오톡 미사용자', kakaoOptions: { disableSms: false } });
  const lms = msg({ type: 'LMS', statusCode: '4000', groupId: 'GREP2', to: OTHER_PHONE, replacement: true, dateCreated: '2026-11-11T02:00:05.000Z' });
  const plain = msg({ type: 'LMS', statusCode: '4000', to: CUSTOMER_PHONE });
  const { response } = await call({ view: 'messages' }, { messages: [ata, lms, plain] });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[lms.messageId].status_text, '문자대체 발송');
  assert.equal(byId[lms.messageId].replaced_reason, '카카오톡 미사용자');
  assert.equal(byId[plain.messageId].status_text, '발송완료');
  assert.equal(byId[plain.messageId].replaced_reason, null);
  assert.equal(response.body.counts.all.replaced, 1);
  assert.equal(response.body.counts.all.total, 2);
  assert.equal(response.body.counts.all.success, 2);
});

test('KST 하루 템플릿 성공 12건(고객 11·직원 1)은 조회 탭·채널·페이지와 무관하다', async () => {
  const templateId = 'KA01TP241203032306319qTEW1CUj8Hl';
  const opts = { type: 'ATA', kakaoOptions: { templateId }, dateCreated: '2026-11-10T15:00:00.000Z' };
  const messages = Array.from({ length: 11 }, () => msg(opts));
  const staffMessage = msg({ ...opts, to: INTERNAL_ALERT_CONTACTS.laser.phone, dateCreated: '2026-11-11T14:59:59.999Z' });
  messages.push(staffMessage, messages[0],
    msg({ ...opts, dateCreated: '2026-11-10T14:59:59.999Z' }),
    msg({ ...opts, dateCreated: '2026-11-11T15:00:00.000Z' }),
    msg({ ...opts, kakaoOptions: { templateId: '__proto__' } }),
    msg({ ...opts, kakaoOptions: { templateId: 'constructor' } }),
    msg({ ...opts, kakaoOptions: { templateId: 'invalid id' } }));
  const expected = {
    total: 12, success: 12, pending: 0, failed: 0, replaced: 0,
    customer_success: 11, staff_success: 1, other_success: 0, replaced_success: 0,
    last_success_at: staffMessage.dateCreated,
  };
  const { response: groups } = await call({ channel: 'sms' }, { messages });
  assert.equal(groups.body.groups.length, 0);
  assert.deepEqual(groups.body.template_counts, { [templateId]: expected });
  const { response: filtered } = await call({ view: 'messages', audience: 'staff', channel: 'kakao', template_id: templateId, page: '2' }, { messages });
  assert.deepEqual(filtered.body.template_counts, { [templateId]: expected });
  assert.equal(filtered.body.items.length, 1);
  assert.equal(filtered.body.filtered_counts.success, 1);
  assert.equal(filtered.body.pagination.total_items, 1);
  assert.equal(filtered.body.pagination.page, 1);
});

test('정확한 템플릿 집계는 대체 성공·대기·그룹 실패를 구분하고 원본 ID로 검색할 수 있다', async () => {
  const templateId = 'KA01TP-example';
  const options = { templateId, disableSms: false };
  const ata = msg({ type: 'ATA', statusCode: '3120', groupId: 'GFALLBACK20', kakaoOptions: options });
  const lms = msg({ groupId: ata.groupId, type: 'LMS', replacement: true, dateCreated: '2026-11-11T02:00:05.000Z' });
  const pending = msg({ type: 'ATA', statusCode: '3000', kakaoOptions: options });
  const failed = msg({ type: 'ATA', statusCode: '3000', groupId: 'GFAILED00001', kakaoOptions: options });
  const direct = msg({ type: 'ATA', kakaoOptions: options, dateCreated: '2026-11-11T02:30:00.000Z' });
  const messages = [ata, lms, pending, failed, direct];
  const groups = [SLIM(failed.groupId, { status: 'FAILED', count: { total: 1, registeredFailed: 1, sentTotal: 0 } })];
  const { response } = await call({ view: 'messages', template_id: templateId, status: 'success' }, { messages, fetchOpts: { groups } });
  assert.deepEqual(response.body.template_counts[templateId], {
    total: 4, success: 2, pending: 1, failed: 1, replaced: 1,
    customer_success: 2, staff_success: 0, other_success: 0, replaced_success: 1,
    last_success_at: direct.dateCreated,
  });
  assert.deepEqual(response.body.filtered_counts, { total: 2, success: 2, pending: 0, failed: 0, replaced: 1 });
  assert.equal(response.body.counts.all.total, 4);
  assert.equal(response.body.types.find(t => t.type === 'ATA').count, 4);
  assert.equal(response.body.types.find(t => t.type === 'LMS').count, 1);
  const { response: original } = await call({ view: 'messages', message_id: ata.messageId }, { messages, fetchOpts: { groups } });
  assert.equal(original.body.items[0].message_id, lms.messageId);
  assert.equal(original.body.items[0].original_message_id, ata.messageId);
  const { response: sms } = await call({ view: 'messages', channel: 'sms', template_id: templateId }, { messages, fetchOpts: { groups } });
  assert.deepEqual(sms.body.template_counts, response.body.template_counts);
  assert.equal(sms.body.filtered_counts.success, 1);
  assert.equal(sms.body.items[0].type_label, 'ATA → LMS');
});

test('요청 조회가 일부 빠져도 건별 내역 그룹을 표시하고 혼합 그룹의 실제 구분만 센다', async () => {
  const groupId = 'GPROVIDER001';
  const inferredId = 'GINFERRED001';
  const customer = msg({ type: 'ATA', groupId });
  const staff = msg({ type: 'SMS', groupId, to: INTERNAL_ALERT_CONTACTS.laser.phone });
  const other = msg({ type: 'SMS', groupId, to: OTHER_PHONE });
  const inferredCustomer = msg({ type: 'ATA', groupId: inferredId });
  const inferredOther = msg({ type: 'SMS', groupId: inferredId, to: OTHER_PHONE });
  const messages = [customer, staff, other, inferredCustomer, inferredOther];
  const rows = [other, inferredOther].map(item => ({ provider_msgid: item.messageId, milestone: 'chonbe_alert' }));
  const groups = [SLIM(groupId)];
  const options = { messages, rows, fetchOpts: { groups } };
  const { response } = await call({}, options);
  assert.equal(response.body.groups_partial, true);
  assert.deepEqual(response.body.group_counts, { all: 2, customer: 2, staff: 1, other: 2 });
  const inferred = response.body.groups.find(group => group.group_id === inferredId);
  assert.ok(inferred.inferred);
  assert.equal(inferred.audience, 'mixed');
  assert.equal(inferred.sent_total, null);
  assert.deepEqual(new Set(inferred.audiences), new Set(['customer', 'other']));
  const { response: staffKakao } = await call({ audience: 'staff', channel: 'kakao' }, options);
  assert.equal(staffKakao.body.pagination.total_items, 0);
  assert.deepEqual(staffKakao.body.group_counts, { all: 2, customer: 2, staff: 0, other: 0 });
  const { response: otherSms } = await call({ audience: 'other', channel: 'sms' }, options);
  assert.equal(otherSms.body.pagination.total_items, 2);
  const { response: detail } = await call({ view: 'messages', group_id: inferredId }, options);
  assert.equal(detail.body.group_map[inferredId].inferred, true);
});

test('sender_label: DB 맞음은 제작현황, 외부 표 템플릿은 그 이름, 아무것도 없으면 기존 이름', async () => {
  const inDb = msg({ to: CUSTOMER_PHONE });
  const make = msg({ to: OTHER_PHONE, type: 'ATA', text: '유튜브 인터뷰 촬영 혜택 안내', kakaoOptions: { templateId: 'KA01TP260427071128256TBi5mAg9hvT' } });
  const unknown = msg({ to: OTHER_PHONE, type: 'LMS', text: '아무 문구', groupId: 'GAPI0000001' });
  const { response } = await call({ view: 'messages' }, {
    messages: [inDb, make, unknown],
    rows: [{ milestone: 'shipped', recipient_name: '고객', provider_msgid: inDb.messageId, to_phone: CUSTOMER_PHONE }],
    fetchOpts: { groups: [SLIM('GAPI0000001', { app: { appId: 'NOT-A-KNOWN-APP' } })] },
  });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[inDb.messageId].sender_label, '제작현황');
  assert.equal(byId[make.messageId].sender_label, '메이크');
  assert.equal(byId[unknown.messageId].sender_label, { AUTO: '쏠라피 자동화', COMM: '스마트스토어 연동', API: '다른 API 프로그램', APP: '쏠라피 앱' }[byId[unknown.messageId].source] || '확인 안 됨');
  for (const item of response.body.items) assert.ok(item.sender_label);
});

test('sender_label: sms_auto_sends 그룹 id 가 있는 항목은 제작현황, 없는 항목은 기존 라벨 그대로', async () => {
  const auto = msg({ to: OTHER_PHONE, type: 'LMS', text: '아무 문구', groupId: 'GAUTOSEND01' });
  const other = msg({ to: OTHER_PHONE, type: 'LMS', text: '아무 문구', groupId: 'GAPI0000002' });
  const { response } = await call({ view: 'messages' }, {
    messages: [auto, other],
    rows: [{ group_ids: '["GAUTOSEND01"]' }],
    fetchOpts: { groups: [SLIM('GAPI0000002', { app: { appId: 'NOT-A-KNOWN-APP' } })] },
  });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[auto.messageId].sender_label, '제작현황');
  assert.notEqual(byId[other.messageId].sender_label, '제작현황');
});

test('유튜브 인터뷰 본문은 "유튜브 인터뷰(…)", 블로그 리뷰는 예전 분류 그대로', async () => {
  const youtube = msg({ to: OTHER_PHONE, type: 'ATA', text: '안녕하세요, 대표님.\n문의주신 유튜브 인터뷰 촬영 혜택 안내드립니다.', customFields: { hookId: 'H1' } });
  const blog = msg({ to: OTHER_PHONE, type: 'BMS_FREE', text: '안녕하세요 대표님 한 달 동안만 진행되는 블로그 리뷰 이벤트입니다 리뷰를', customFields: { hookId: 'H1' } });
  const { response } = await call({ view: 'messages' }, { messages: [youtube, blog] });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.match(byId[youtube.messageId].category, /^유튜브 인터뷰\(/);
  assert.match(byId[blog.messageId].category, /^리뷰 안내\(/);
});

test('category: sms_auto_sends·보내기 화면 groupId 가 있으면 (메이크)/(다른 API 프로그램) 대신 (제작현황)/(보내기 화면)으로 표시한다', async () => {
  const cautionAuto = msg({ to: OTHER_PHONE, type: 'MMS', subject: '한성쇼케이스 주의사항 안내', text: '한성쇼케이스 주의사항 안내', groupId: 'GAUTOCAUTION' });
  const ytAuto = msg({ to: OTHER_PHONE, type: 'ATA', text: '문의주신 유튜브 인터뷰 촬영 혜택 안내드립니다.', kakaoOptions: { templateId: 'KA01TP260427071128256TBi5mAg9hvT' }, groupId: 'GAUTOYOUTUBE' });
  const manualAd = msg({ to: OTHER_PHONE, type: 'MMS', subject: '(광고) 특별 안내', text: '(광고) 본문', groupId: 'GMANUALSEND' });
  const { response } = await call({ view: 'messages' }, {
    messages: [cautionAuto, ytAuto, manualAd],
    rows: [
      { group_ids: '["GAUTOCAUTION","GAUTOYOUTUBE"]' },
      { group_id: 'GMANUALSEND' },
    ],
  });
  const byId = Object.fromEntries(response.body.items.map(item => [item.message_id, item]));
  assert.equal(byId[cautionAuto.messageId].sender_label, '제작현황');
  assert.equal(byId[cautionAuto.messageId].category, '주의사항 안내(제작현황)');
  assert.equal(byId[ytAuto.messageId].sender_label, '제작현황');
  assert.equal(byId[ytAuto.messageId].category, '유튜브 인터뷰(제작현황)');
  assert.equal(byId[manualAd.messageId].sender_label, '보내기 화면');
  assert.equal(byId[manualAd.messageId].category, '광고 문자(보내기 화면)');
});

test('대체 발송은 접수 횟수를 보존하고 요청별 최종 결과와 선택한 범위에서는 한 건으로 센다', async () => {
  const id = 'GTEST1111111';
  const messages = [
    msg({ groupId: id, type: 'ATA', statusCode: '3040' }),
    msg({ groupId: id, type: 'LMS', replacement: true, dateCreated: '2026-11-11T02:00:01.000Z' }),
    msg({ groupId: id, type: 'ATA', statusCode: '3040', to: OTHER_PHONE }),
    msg({ groupId: id, type: 'LMS', statusCode: '2012', replacement: true, to: OTHER_PHONE, dateCreated: '2026-11-11T02:00:01.000Z' }),
    msg({ groupId: id, type: 'ATA', to: INTERNAL_ALERT_CONTACTS.laser.phone, statusCode: '3000' }),
  ];
  const groups = [SLIM(id, { count: { total: 5, sentTotal: 5, sentSuccess: 1, sentFailed: 3, sentPending: 1, sentReplacement: 2 } })];
  const args = { messages, fetchOpts: { groups } };
  const { response } = await call({ min_total: '5' }, args);
  const [group] = response.body.groups;
  assert.deepEqual([group.total, group.failed, group.replacement], [5, 3, 2]);
  assert.deepEqual(group.final_counts, { total: 3, success: 1, failed: 1, pending: 1, replaced: 2 });
  const { response: scoped } = await call({ audience: 'staff', channel: 'kakao' }, args);
  const { response: detail } = await call({ view: 'messages', group_id: id, audience: 'staff', channel: 'kakao' }, args);
  assert.deepEqual(scoped.body.groups[0].scoped_final_counts, { total: 1, success: 0, failed: 0, pending: 1, replaced: 0 });
  assert.deepEqual(scoped.body.groups[0].scoped_final_counts, detail.body.filtered_counts);
  assert.deepEqual(detail.body.group_map[id].final_counts, group.final_counts);
});

test('건별 내역 없는 예약 요청은 최종 성공·실패 0건으로 단정하지 않는다', async () => {
  const { response } = await call({}, { fetchOpts: { groups: [SLIM('GSCHEDULE01', { status: 'SCHEDULED' })] } });
  assert.equal(response.body.groups[0].final_counts, null);
});

function autoRow(templateId, groupIds, status = 'sent', date = '2026-11-11') {
  return { template_id: templateId, group_ids: groupIds, status, kst_date: date };
}

test('자동 문구 ID 별 오늘 실제 최종 건수는 중복 DB 행·대체 발송·다른 보기와 무관하게 센다', async () => {
  const templateId = 'KA01TP-example';
  const fallbackGroup = 'GAUTO1111111';
  const failedGroup = 'GAUTO2222222';
  const pendingGroup = 'GAUTO3333333';
  const midnightGroup = 'GAUTO4444444';
  const messages = [
    msg({ groupId: fallbackGroup, type: 'ATA', statusCode: '3040', kakaoOptions: { templateId } }),
    msg({ groupId: fallbackGroup, type: 'LMS', replacement: true, dateCreated: '2026-11-11T02:00:05.000Z' }),
    msg({ groupId: failedGroup, statusCode: '3040' }),
    msg({ groupId: pendingGroup, type: 'ATA', statusCode: '3000', kakaoOptions: { templateId } }),
    msg({ groupId: midnightGroup, dateCreated: '2026-11-10T15:00:00.000Z' }), // KST 자정, 선점은 전날
    msg({ type: 'ATA', kakaoOptions: { templateId } }), // 같은 카카오 템플릿이지만 자동 문구 귀속 정보 없음
    msg({ groupId: midnightGroup, dateCreated: '2026-11-10T14:59:59.999Z' }), // 전날 실제 기록
  ];
  const rows = [
    autoRow(7, JSON.stringify([fallbackGroup, failedGroup, pendingGroup])),
    autoRow('7', JSON.stringify([fallbackGroup, failedGroup, pendingGroup]), 'failed'), // 동일 발송 묶음의 여러 대상 DB 행
    autoRow(7, JSON.stringify([midnightGroup]), 'sent', '2026-11-10'),
    autoRow(8, '["GOLD11111111"]', 'sent', '2026-11-10'), // 전날 그룹은 오늘 미연결로 보지 않는다
  ];
  const groups = [
    SLIM(fallbackGroup, { count: { total: 2, sentTotal: 2, sentSuccess: 1, sentFailed: 1, sentReplacement: 1 } }),
    SLIM(failedGroup, { count: { total: 1, sentTotal: 1, sentFailed: 1 } }),
    SLIM(pendingGroup, { status: 'SENDING', count: { total: 1, sentTotal: 1, sentPending: 1 } }),
    SLIM(midnightGroup, { count: { total: 1, sentTotal: 1, sentSuccess: 1 } }),
  ];
  const seen = [];
  const db = { async execute(query) {
    seen.push(query);
    return { rows: query.sql.includes('FROM sms_auto_sends') ? rows : [] };
  } };
  const args = { messages, fetchOpts: { groups }, db };
  const { response } = await call({}, args);
  const expected = { 7: { total: 4, success: 2, pending: 1, failed: 1, replaced: 1 } };
  assert.deepEqual(response.body.auto_template_counts, expected);
  const query = seen.find(q => q.sql.includes('FROM sms_auto_sends'));
  assert.deepEqual(query.args, ['2026-11-11', '2026-11-10', '2026-11-11', '2026-11-10']);
  assert.match(query.sql, /COALESCE\(reason, ''\) <> 'make_migrated'/);
  assert.match(query.sql, /FROM sms_event_sends/);
  const { response: scoped } = await call({ view: 'messages', audience: 'staff', channel: 'kakao', status: 'failed', page: '3' }, args);
  assert.equal(scoped.body.items.length, 0);
  assert.deepEqual(scoped.body.auto_template_counts, expected);
  assert.doesNotMatch(JSON.stringify(response.body.auto_template_counts), /GAUTO/);
});

test('자동 문구의 오늘 미연결 시도 및 모호한 그룹은 확인 불가, 전날 빈 값은 제외', async () => {
  const gid = 'GAMBIGUOUS01';
  const justKnown = 'GVALID000001';
  const messages = [msg({ groupId: gid }), msg({ groupId: justKnown })];
  const groups = [gid, justKnown].map(groupId => SLIM(groupId, { count: { total: 1, sentTotal: 1, sentSuccess: 1 } }));
  const rows = [
    autoRow(10, JSON.stringify([gid])), autoRow(11, JSON.stringify([gid])), // 서로 다른 문구
    autoRow(12, null, 'sent'), autoRow(13, '[]', 'failed'), autoRow(14, '{bad', 'claimed'),
    autoRow(15, '["GMISSING0001"]', 'uncertain'),
    autoRow(16, JSON.stringify([justKnown, null])), // 일치한 건도 있으나 연결 정보 일부 결손
    autoRow(17, null, 'sent', '2026-11-10'),
  ];
  const db = { async execute(query) { return { rows: query.sql.includes('FROM sms_auto_sends') ? rows : [] }; } };
  const { response } = await call({ view: 'messages' }, { messages, fetchOpts: { groups }, db });
  const counts = response.body.auto_template_counts;
  for (const id of [10, 11, 12, 13, 14, 15]) {
    assert.deepEqual(counts[id], { total: 0, success: 0, pending: 0, failed: 0, replaced: 0, partial: true });
  }
  assert.deepEqual(counts[16], { total: 1, success: 1, pending: 0, failed: 0, replaced: 0, partial: true });
  assert.equal(Object.hasOwn(counts, '17'), false);
  assert.equal(response.body.counts.all.success, 2);
});

test('자동 문구 그룹 연결 조회 실패시 건별 내역 유지, 자동 문구 건수는 미확인', async () => {
  const db = { async execute(query) {
    if (query.sql.includes('FROM sms_auto_sends')) throw new Error('lookup failed');
    return { rows: [] };
  } };
  const { response } = await call({ view: 'messages' }, { messages: [msg()], db });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.auto_template_counts, null);
  assert.equal(response.body.counts.all.success, 1);
});

test('자동 문구 건수는 메시지 일부 조회 및 그룹 결손 대기 상태를 부분 결과로 표시', async () => {
  const gid = 'GAUTOPARTIAL1';
  const m = msg({ groupId: gid, statusCode: '3000' });
  const db = { async execute(query) {
    return { rows: query.sql.includes('FROM sms_auto_sends') ? [autoRow(21, JSON.stringify([gid]))] : [] };
  } };
  const { response } = await call({}, { messages: [m], db });
  assert.equal(response.body.auto_template_counts[21].partial, true); // 그룹 메타데이터를 확인 못한 대기 메시지
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const pages = [1, 2, 3].map(n => ({ messageList: { [m.messageId]: m }, nextKey: `key${n}` }));
  const { response: partial } = await call({}, { db, fetchOpts: { pages } });
  assert.equal(partial.body.partial, true);
  assert.equal(partial.body.auto_template_counts[21].partial, true);
});

test('같은 번호·문구·승인 템플릿도 별도 등록 ID의 두 발송은 각각 한 건으로 집계한다', async () => {
  const templateId = 'KA01TP-same';
  const groupIds = ['GREG11111111', 'GREG22222222'];
  const messages = groupIds.map(groupId => msg({ groupId, type: 'ATA', kakaoOptions: { templateId } }));
  const rows = groupIds.map((groupId, i) => autoRow(15 + i, JSON.stringify([groupId])));
  const groups = groupIds.map(id => SLIM(id, { count: { total: 1, sentTotal: 1, sentSuccess: 1 } }));
  const db = { async execute({ sql }) { return { rows: sql.includes('FROM sms_auto_sends') ? rows : [] }; } };
  const { response } = await call({ view: 'messages' }, { messages, db, fetchOpts: { groups } });
  assert.equal(response.body.template_counts[templateId].success, 2);
  assert.equal(response.body.auto_template_counts[15].success, 1);
  assert.equal(response.body.auto_template_counts[16].success, 1);
  assert.equal(response.body.items.length, 2);
});

test('같은 그룹·번호에 접수된 알림톡 두 건의 대체 문자도 한 건씩만 연결한다', async () => {
  const groupId = 'GPAIR1111111';
  const original = () => msg({ groupId, type: 'ATA', statusCode: '3040', kakaoOptions: { templateId: 'KA01TP-pair' } });
  const fallback = (statusCode) => msg({ groupId, type: 'LMS', replacement: true, statusCode, dateCreated: '2026-11-11T02:00:02.000Z' });
  const first = original(), second = original();
  const messages = [first, second, fallback('4000'), fallback('2012')];
  const groups = [SLIM(groupId, { count: { total: 4, sentTotal: 4, sentSuccess: 1, sentFailed: 3, sentReplacement: 2 } })];
  const { response } = await call({ view: 'messages' }, { messages, fetchOpts: { groups } });
  assert.deepEqual(response.body.counts.all, { total: 2, success: 1, failed: 1, pending: 0, replaced: 2 });
  assert.deepEqual(new Set(response.body.items.map(m => m.original_message_id)), new Set([first.messageId, second.messageId]));
  assert.deepEqual(response.body.group_map[groupId].final_counts, response.body.counts.all);
});
