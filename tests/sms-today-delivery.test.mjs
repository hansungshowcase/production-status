import test from 'node:test';
import assert from 'node:assert/strict';
import { todayDelivery } from '../src/components/smsconsole/todayDelivery.js';
import { buildItems, countCatalogDeliveries } from '../api/_lib/solapiMessageLog.js';

const now = new Date('2026-12-30T15:00:00Z');
const log = { configured: true, date: '2026-12-31', auto_template_counts: {}, template_counts: {}, catalog_counts: {} };
const row = { total: 4, success: 4, failed: 0, pending: 0, replaced: 0 };
const read = (props, data = {}) => todayDelivery({ log: { ...log, ...data }, ...props }, now);

test('한국시간 오늘만 표시하고 발송 없음·조회 중·조회 실패를 구분한다', () => {
  const source = { autoId: 35 };
  assert.equal(read(source).text, '오늘 발송 없음');
  assert.equal(read({ ...source, log: undefined }).text, '오늘 발송 확인 중…');
  for (const flag of [
    { date: '2026-12-30' }, { configured: false }, { partial: true }, { stale: true },
    { auto_template_counts: null }, { auto_template_counts: { 35: { ...row, partial: true } } },
    { auto_template_counts: { 35: { ...row, success: 3 } } },
  ]) assert.equal(read(source, flag).tone, 'unknown');
  assert.equal(read({ ...source, log: null }).tone, 'unknown');
});

test('같은 키의 문구·카카오 템플릿·기본 알림을 섞지 않고 대체 문자는 한 번만 더한다', () => {
  const data = {
    auto_template_counts: { 35: row }, catalog_counts: { 35: { ...row, success: 2, pending: 1, failed: 1 } },
    template_counts: { 35: { ...row, replaced: 1, customer_success: 3, staff_success: 1 } },
  };
  assert.equal(read({ autoId: 35 }, data).text, '오늘 4건 발송 성공');
  assert.equal(read({ catalogKey: '35' }, data).text, '오늘 성공 2건 · 실패 1건 · 대기 1건');
  assert.equal(read({ templateId: '35' }, data).note, '고객 3건 · 직원 1건 · 문자 대체 1건 포함');
  const pending = { auto_template_counts: { 35: { ...row, success: 0, pending: 4 } } };
  assert.equal(read({ autoId: 35 }, pending).text, '오늘 대기 4건');
  assert.equal(read({ autoId: 35 }, { ...pending, groups_partial: true }).tone, 'unknown');
  assert.equal(read({ catalogKey: 'cafe24_ata_member_auth_request' }).text, '카페24에서 확인');
});

test('기본 알림은 제공사 원본 ID를 확인하고 외부·직접 발송과 분리한다', () => {
  const msg = { type: 'LMS', dateCreated: '2026-12-30T16:01:00Z', statusCode: '4000', to: '01000000000' };
  const rows = [
    { provider_msgid: 'M1', milestone: 'ordered', status: 'success' },
    { provider_msgid: 'M2', milestone: 'rescheduled:1', status: 'success' },
    { provider_msgid: 'M3', milestone: 'internal_packing_due', status: 'success' },
    { provider_msgid: 'missing', milestone: 'packed', status: 'success' },
  ];
  const items = buildItems([
    { ...msg, messageId: 'M1' }, { ...msg, messageId: 'M2', type: 'ATA', groupId: 'G2', statusCode: '3040' },
    { ...msg, messageId: 'R2', groupId: 'G2', replacement: true, dateCreated: '2026-12-30T16:02:00Z' },
    { ...msg, messageId: 'M3', statusCode: '2012' },
    { ...msg, messageId: 'M4', groupId: 'MANUAL', text: '[한성쇼케이스] 주문 접수 안내' },
    { ...msg, messageId: 'M5', type: 'ATA', kakaoOptions: { templateId: 'KA01TP241203032306319qTEW1CUj8Hl' } },
  ], rows, { nowMs: +now, manualGroupIds: new Set(['MANUAL']) });
  const counts = countCatalogDeliveries(items, rows);
  assert.equal(counts.customer_ordered.success, 1);
  assert.equal(counts.customer_rescheduled.replaced, 1);
  assert.equal(counts.customer_rescheduled.total, 1);
  assert.equal(counts.internal_overdue_packing.failed, 1);
  assert.equal(counts.inquiry_received.success, 1);
  assert.equal(counts.customer_packed.partial, true);
  assert.doesNotMatch(JSON.stringify(counts), /010000|M1|주문 접수 안내/);
});

test('불확실한 발송과 그룹의 일부 수신자만 확인된 경우 발송 없음이나 전체 성공을 단정하지 않는다', () => {
  const rows = [
    { provider_msgid: 'G', milestone: 'ordered', to_phone: '010****1234', status: 'success' },
    { provider_msgid: 'G', milestone: 'ordered', to_phone: '010****5678', status: 'success' },
    { milestone: 'started', status: 'uncertain' }, { milestone: 'packed', status: 'dry_run' },
  ];
  const items = [{ group_id: 'G', catalog_key: 'customer_ordered', status: 'success', to: '010****1234' }];
  const result = countCatalogDeliveries(items, rows);
  assert.equal(result.customer_ordered.partial, true);
  assert.equal(result.customer_started.partial, true);
  assert.equal(result.customer_packed, undefined);
  assert.equal(read({ catalogKey: 'customer_ordered' }, { catalog_counts: result }).tone, 'unknown');
});

test('출처가 확인되지 않는 외부 문구의 단어 일치만으로 성공을 표시하지 않는다', () => {
  const message = { messageId: 'M', groupId: 'G', type: 'LMS', statusCode: '4000', text: '주문해주셔서 대단히 감사합니다' };
  const totals = source => countCatalogDeliveries(buildItems([message], [], {
    manualGroupIds: new Set(), programGroupIds: new Set(), groupSources: new Map([['G', source]]),
  }), []).smartstore_thanks;
  assert.equal(totals('COMM').success, 1);
  assert.equal(totals('API').partial, true);
});

test('발송 요청 집계가 불완전하면 누락된 키를 0건으로 확정하지 않는다', () => {
  for (const id of [{ autoId: 35 }, { templateId: 'T' }, { catalogKey: 'customer_ordered' }]) {
    assert.equal(read(id, { delivery_incomplete: true }).tone, 'unknown');
    assert.equal(read(id, { groups_partial: true }).tone, 'unknown');
  }
  assert.equal(read({ autoId: 35 }, { groups_partial: true, groups_lookup_partial: false }).text, '오늘 발송 없음');
  assert.match(read({ autoId: 35 }, { delivery_incomplete: true, auto_template_counts: { 35: row } }).text, /일부 확인/);
  const entry = { autoId: 35, autoStatus: { effective: true, region_miss: { date: log.date, basis: '2026-12-30' } } };
  assert.match(read(entry).note, /12\/30.*서울·경기/);
  assert.match(read(entry, { partial: true }).note, /12\/30.*서울·경기/);
  assert.equal(read(entry, { auto_template_counts: { 35: row } }).note, '');
  entry.autoStatus.region_miss.date = '2026-12-30';
  assert.equal(read(entry).note, undefined);
});

test('번호가 없어 제외된 주문은 제공사 실패나 실제 발송에 더하지 않는다', () => {
  const source = { catalogKey: 'customer_ordered' };
  const skips = [{ milestone: 'ordered', status: 'skipped', missing_phone: true }];
  const empty = countCatalogDeliveries([], skips);
  assert.equal(empty.customer_ordered.total, 0);
  assert.match(read(source, { catalog_counts: empty }).text, /발송 없음.*수신번호/);
  const mixed = countCatalogDeliveries([{ catalog_key: source.catalogKey, status: 'success' }], skips);
  assert.equal(read(source, { catalog_counts: mixed }).text, '오늘 1건 발송 성공');
  assert.match(read(source, { catalog_counts: mixed }).note, /수신번호/);
});

test('고객·직원 전체 내역은 제한된 주문·생산 기록이 아닌 해당 수신자 전체의 오늘 건별 결과를 쓴다', () => {
  const counts = { customer: { ...row, total: 48, success: 47, pending: 1 }, staff: { ...row, total: 50, success: 50 } };
  assert.equal(read({ audience: 'customer' }, { counts }).text, '오늘 성공 47건 · 대기 1건');
  assert.equal(read({ audience: 'staff' }, { counts }).text, '오늘 50건 발송 성공');
  assert.equal(read({ audience: 'staff' }, { counts: {} }).tone, 'unknown');
});

test('같은 날 실제 발송이 있어도 주소 불명과 번호 누락은 문구 상세에만 안내한다', () => {
  const autoStatus = { effective: true, region_review: { date: log.date, unknown: true, missing_phone: true } };
  const source = { autoId: 35, autoStatus };
  const success = read(source, { auto_template_counts: { 35: row } });
  assert.equal(success.text, '오늘 4건 발송 성공');
  assert.match(success.note, /우편번호.*휴대폰/);
  assert.match(read(source).note, /시·군·구/);
  assert.match(read(source, { partial: true }).note, /우편번호/);
  autoStatus.region_review.date = '2026-12-30';
  assert.equal(read(source).note, undefined);
});

test('같은 본문을 각각 등록한 두 공정은 자기 등록의 실적만 표시한다', () => {
  const counts = { auto_template_counts: { 34: { ...row, total: 1, success: 1 }, 35: row } };
  assert.equal(read({ autoId: 34 }, counts).text, '오늘 1건 발송 성공');
  assert.equal(read({ autoId: 35 }, counts).text, '오늘 4건 발송 성공');
  delete counts.auto_template_counts[35];
  assert.equal(read({ autoId: 35 }, counts).text, '오늘 발송 없음');
  assert.equal(read({ autoId: 35 }, counts).note, undefined);
});
