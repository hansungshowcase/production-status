import assert from 'node:assert/strict';
import test, { beforeEach, afterEach } from 'node:test';

import { handleSolapiMessages } from '../api/solapi-messages.js';
import { clearSolapiMessageCache } from '../api/_lib/solapiMessageLog.js';
import { clearSolapiGroupCache } from '../api/_lib/solapiGroupLog.js';

const NOW = Date.parse('2026-11-11T06:10:00.000Z');
const PHONE = ['010', '1234', '5678'].join('');
const SENDER = ['031', '9862458'].join('');

let seq = 0;
function msg(over = {}) {
  seq += 1;
  return {
    messageId: `M${seq}`, groupId: `G${seq}0000000000`, to: PHONE, from: SENDER, type: 'LMS',
    statusCode: '4000', dateCreated: '2026-11-11T02:00:00.000Z', dateReported: '2026-11-11T02:00:30.000Z',
    dateReceived: '2026-11-11T02:00:30.000Z', subject: '제목', text: '본문',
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
const fakeDb = ({ notificationRows = [], manualRows = [], autoRows = [] } = {}) => ({
  async execute({ sql }) {
    return { rows: sql.includes('FROM notification_log') ? notificationRows
      : sql.includes('FROM sms_manual_sends') ? manualRows
        : sql.includes('FROM sms_auto_sends') ? autoRows : [] };
  },
});
function fakeFetch(messages, { groups, pages } = {}) {
  let page = 0;
  return async url => {
    if (String(url).includes('/messages/v4/groups')) return { ok: true, status: 200, json: async () => ({ groupList: Object.fromEntries((groups || messages.map(m => ({
      groupId: m.groupId, status: 'COMPLETE', dateCreated: m.dateCreated, count: { total: 1, sentTotal: 1, sentSuccess: 1 },
    }))).map(g => [g.groupId, g])) }) };
    return { ok: true, status: 200, json: async () => (pages ? pages[page++] : { messageList: Object.fromEntries(messages.map(m => [m.messageId, m])) }) };
  };
}
async function call(query, messages = [], options = {}) {
  const response = res();
  await handleSolapiMessages({ method: 'GET', query }, response, {
    db: fakeDb(options), fetchImpl: fakeFetch(messages, options), rateLimitCheck: () => true, nowMs: NOW,
  });
  return response;
}
const sample = () => [
  msg({ type: 'SMS', dateCreated: '2026-11-11T02:00:00.000Z' }), // KST 11시
  msg({ type: 'LMS', dateCreated: '2026-11-11T02:30:00.000Z' }),
  msg({ type: 'ATA', dateCreated: '2026-11-10T15:10:00.000Z' }), // KST 00시
  msg({ type: 'ATA', statusCode: '3000', dateCreated: '2026-11-11T14:59:00.000Z' }), // KST 23시
];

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

test('channel 틀린 값은 400', async () => {
  const r = await call({ channel: 'voice' });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.error, '올바른 종류가 아닙니다.');
});

test('matrix 합계는 counts.all 과 같고 hourly 는 24칸 한국시간', async () => {
  const r = await call({ date: '2026-11-11' }, sample());
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.channel, 'all');
  let sum = 0;
  for (const line of Object.values(r.body.matrix)) for (const cell of Object.values(line)) sum += cell.total;
  assert.equal(sum, r.body.counts.all.total);
  assert.equal(sum, 4);
  assert.equal(r.body.matrix.customer.sms.total, 2);
  assert.equal(r.body.matrix.customer.kakao.total, 2);
  assert.equal(r.body.hourly.length, 24);
  assert.deepEqual(r.body.hourly.map(h => h.hour), Array.from({ length: 24 }, (_, i) => i));
  assert.equal(r.body.hourly[11].total, 2);
  assert.equal(r.body.hourly[0].total, 1);
  assert.equal(r.body.hourly[23].total, 1);
  assert.equal(r.body.hourly.reduce((a, h) => a + h.total, 0), 4);
  assert.equal(r.body.hourly.reduce((a, h) => a + h.failed, 0), r.body.counts.all.failed);
});

test('channel=kakao 는 문자 건 없음, 요청 건수 줄어듦, matrix·hourly 는 전체 기준', async () => {
  const full = await call({ date: '2026-11-11', view: 'messages' }, sample());
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const k = await call({ date: '2026-11-11', view: 'messages', channel: 'kakao' }, sample());
  assert.equal(k.body.channel, 'kakao');
  assert.equal(k.body.items.length, 2);
  assert.ok(k.body.items.every(item => ['ATA', 'CTA', 'CTI'].includes(item.type)));
  assert.equal(k.body.counts.all.total, 2);
  assert.ok(k.body.group_counts.all < full.body.group_counts.all);
  assert.deepEqual(k.body.matrix, full.body.matrix);
  assert.deepEqual(k.body.hourly, full.body.hourly);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const s = await call({ date: '2026-11-11', view: 'messages', channel: 'sms' }, sample());
  assert.equal(s.body.items.length, 2);
  assert.ok(s.body.items.every(item => ['SMS', 'LMS', 'MMS'].includes(item.type)));
});

test('channel=all 응답의 기존 칸은 channel 없이 부른 것과 같다', async () => {
  const fixed = sample();
  const a = await call({ date: '2026-11-11' }, fixed);
  clearSolapiMessageCache(); clearSolapiGroupCache();
  const b = await call({ date: '2026-11-11', channel: 'all' }, fixed);
  for (const key of ['counts', 'group_counts', 'types', 'senders', 'pagination', 'groups']) {
    assert.deepEqual(b.body[key], a.body[key]);
  }
});

test('키 없음 분기도 0으로 채운 matrix·hourly', async () => {
  delete process.env.SOLAPI_API_KEY;
  delete process.env.SOLAPI_API_SECRET;
  const r = await call({});
  assert.equal(r.body.configured, false);
  assert.equal(r.body.channel, 'all');
  assert.equal(r.body.hourly.length, 24);
  assert.equal(r.body.matrix.staff.kakao.failed, 0);
  assert.equal(r.body.matrix.other.other.total, 0);
  assert.deepEqual(r.body.template_counts, {});
  assert.equal(r.body.auto_template_counts, null);
  assert.equal(r.body.catalog_counts, null);
  assert.equal(r.body.delivery_incomplete, false);
});

const group = (groupId, over = {}) => ({
  groupId, status: 'COMPLETE', dateCreated: '2026-11-11T02:00:00.000Z',
  count: { total: 1, sentTotal: 1, sentSuccess: 1 }, ...over,
});

test('실제 요청의 메시지 일부 누락은 해당 템플릿·기본 알림 결과와 날짜 전체에 미확인을 표시한다', async () => {
  const incomplete = msg({ type: 'ATA', kakaoOptions: { templateId: 'KA01-incomplete' } });
  const complete = msg({ type: 'ATA', kakaoOptions: { templateId: 'KA01-complete' } });
  const options = {
    groups: [group(incomplete.groupId, { count: { total: 2, sentTotal: 2, sentSuccess: 1, sentFailed: 1 } }), group(complete.groupId)],
    notificationRows: [
      { milestone: 'ordered', provider_msgid: incomplete.messageId, status: 'success' },
      { milestone: 'packed', provider_msgid: complete.messageId, status: 'success' },
    ],
  };
  const messages = [incomplete, complete];
  for (const channel of ['all', 'kakao', 'sms']) {
    const r = await call({ channel, view: 'messages', status: 'failed' }, messages, options);
    assert.equal(r.body.delivery_incomplete, true);
    assert.equal(r.body.partial, false); // 기존 메시지 페이지 누락 표시는 별도다.
    assert.equal(r.body.template_counts['KA01-incomplete'].success, 1);
    assert.equal(r.body.template_counts['KA01-incomplete'].partial, true);
    assert.equal(r.body.catalog_counts.customer_ordered.partial, true);
    assert.equal(r.body.template_counts['KA01-complete'].partial, undefined);
    assert.equal(r.body.catalog_counts.customer_packed.partial, undefined);
    assert.equal(r.body.items.length, 0);
  }
});

test('실패 또는 발송 기록 없는 그룹의 실제 요청은 모든 채널의 정상 0건 단정을 막는다', async () => {
  const groups = [
    group('GMISSING0001', { count: { total: 3, sentTotal: 3, sentSuccess: 1, sentFailed: 2 } }),
    group('GFAILED00001', { status: 'FAILED', count: { total: 1, sentTotal: 0, registeredFailed: 1 } }),
  ];
  for (const channel of ['all', 'sms', 'kakao']) {
    const r = await call({ channel }, [], { groups });
    assert.equal(r.body.delivery_incomplete, true);
    assert.equal(r.body.counts.all.total, 0);
    assert.deepEqual(r.body.template_counts, {});
    assert.deepEqual(r.body.catalog_counts, {});
    if (channel !== 'all') assert.equal(r.body.groups.length, 0);
  }
});

test('예약·취소·빈 요청과 완전한 문자 대체 그룹, 날짜 밖 요청은 불완전한 발송으로 보지 않는다', async () => {
  const original = msg({ type: 'ATA', statusCode: '3040', kakaoOptions: { templateId: 'KA01-fallback' } });
  const replacement = msg({ groupId: original.groupId, type: 'LMS', replacement: true, dateCreated: '2026-11-11T02:00:05.000Z' });
  const groups = [
    group(original.groupId, { count: { total: 2, sentTotal: 2, sentSuccess: 1, sentFailed: 1, sentReplacement: 1 } }),
    group('GSCHEDULE001', { status: 'SCHEDULED', count: { total: 2, sentTotal: 0, sentPending: 2 } }),
    group('GPENDING0001', { status: 'PENDING', count: { total: 3, sentTotal: 0 } }),
    group('GCANCEL00001', { status: 'FAILED', count: { total: 2, sentTotal: 0, registeredFailed: 2 } }),
    group('GCANCEL00002', { status: 'CANCELLED', count: { total: 2, sentTotal: 0, sentFailed: 2 } }),
    group('GCANCEL00003', { status: 'FAILED', count: { total: 2, sentTotal: 0, sentFailed: 2 }, log: [{ message: '예약 발송 취소 완료' }] }),
    group('GEMPTY000001', { count: { total: 0 } }),
    group('GYESTERDAY01', { dateCreated: '2026-11-10T14:59:59.999Z', count: { total: 3, sentTotal: 3, sentFailed: 3 } }),
    group('GTOMORROW001', { dateCreated: '2026-11-11T15:00:00.000Z', count: { total: 3, sentTotal: 3, sentFailed: 3 } }),
  ];
  const r = await call({}, [original, replacement], { groups, manualRows: [{ group_id: 'GCANCEL00001', status: 'cancelled' }] });
  assert.equal(r.body.delivery_incomplete, false);
  assert.equal(r.body.template_counts['KA01-fallback'].success, 1);
  assert.equal(r.body.template_counts['KA01-fallback'].partial, undefined);
  assert.deepEqual(r.body.groups.find(g => g.group_id === original.groupId).final_counts, { total: 1, success: 1, pending: 0, failed: 0, replaced: 1 });
});

test('메시지 전체 조회가 일부인 경우 날짜 전체 partial과 그룹 수치 불일치를 함께 표시한다', async () => {
  const m = msg({ type: 'ATA', kakaoOptions: { templateId: 'KA01-partial' } });
  const pages = [1, 2, 3].map(n => ({ messageList: { [m.messageId]: m }, nextKey: `key${n}` }));
  const r = await call({ channel: 'sms' }, [m], { pages, groups: [group(m.groupId, { count: { total: 3, sentTotal: 3, sentSuccess: 3 } })] });
  assert.equal(r.body.partial, true);
  assert.equal(r.body.delivery_incomplete, true);
  assert.equal(r.body.template_counts['KA01-partial'].partial, true);
});

test('건별 내역으로 복원한 그룹과 요청 목록 조회 실패를 구별한다', async () => {
  const r = await call({ channel: 'sms' }, [msg()], { groups: [] });
  assert.equal(r.body.groups_partial, true);
  assert.equal(r.body.groups_lookup_partial, false);
  assert.equal(r.body.delivery_incomplete, false);
});

test('빈 요청으로 표시된 그룹에 실제 성공 내역이 있으면 불일치를 숨기지 않는다', async () => {
  const m = msg({ type: 'ATA', kakaoOptions: { templateId: 'KA01-zero' } });
  const r = await call({}, [m], { groups: [group(m.groupId, { count: { total: 0, sentTotal: 0 } })] });
  assert.equal(r.body.delivery_incomplete, true);
  assert.equal(r.body.template_counts['KA01-zero'].partial, true);
});

test('예약 취소 실패를 취소 완료로 간주하지 않는다', async () => {
  const g = group('GCANCELERROR', { status: 'FAILED', count: { total: 2, sentFailed: 2 }, log: [{ message: '예약 취소 실패' }] });
  assert.equal((await call({}, [], { groups: [g] })).body.delivery_incomplete, true);
});
