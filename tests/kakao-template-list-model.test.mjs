import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ataLightState, templateDeliveryStats, usageSuccess, defaultStatusFilter, filterTemplates, statusCounts, statusPills, usageCount, usageBadge, availableActions,
  deleteDecision, deleteConfirmed, formatDate, isValidRename, kakaoTemplatePage, splitVariables,
} from '../src/components/smsconsole/templateListModel.js';

const items = [
  { id: 'KA01A', name: '배송 안내', status: 'APPROVED', supported: true, editable: false },
  { id: 'KA01B', name: '견적 Quote', status: 'PENDING', supported: true, editable: true },
  { id: 'KA01C', name: '반려됨', status: 'REJECTED', supported: false, editable: false },
  { id: 'KA01D', name: '검수중', status: 'INSPECTING' },
];

test('알림톡 직접 링크와 비동기 재정렬 시 선택된 조건이 있는 쪽을 즉시 표시', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `ata-${i}`);
  const first = kakaoTemplatePage(rows, 1, 'ata-40');
  assert.equal(first.page, 3);
  assert.equal(first.rows[0], 'ata-40');
  const next = kakaoTemplatePage(['bms-1', ...rows], 2, 'ata-39');
  assert.equal(next.page, 3);
  assert.ok(next.rows.includes('ata-39'));
  assert.equal(kakaoTemplatePage(['bms-1', ...rows], 3, 'bms-1').page, 1);
});

test('수동 쪽 이동과 검색으로 기존 선택이 사라지면 요청한 쪽을 표시', () => {
  const rows = Array.from({ length: 42 }, (_, i) => `ata-${i}`);
  assert.equal(kakaoTemplatePage(rows, 2, '').rows[0], 'ata-20');
  assert.equal(kakaoTemplatePage(rows, 1, 'ata-hidden').page, 1);
  assert.deepEqual(kakaoTemplatePage([], 2, ''), { page: 1, pages: 1, rows: [] });
});

test('검색은 이름·ID, 대소문자 무시, 상태 거르기와 함께', () => {
  assert.equal(filterTemplates(items, { query: 'quote' }).length, 1);
  assert.equal(filterTemplates(items, { query: 'ka01' }).length, 4);
  assert.equal(filterTemplates(items, { query: '', status: 'APPROVED' }).length, 1);
  assert.equal(filterTemplates(items, { query: '배송', status: 'PENDING' }).length, 0);
  assert.deepEqual(filterTemplates(null), []);
});

test('상태 건수와 알약', () => {
  assert.deepEqual(statusCounts(items), { all: 4, APPROVED: 1, INSPECTING: 1, PENDING: 1, REJECTED: 1 });
  const pills = statusPills(items);
  assert.equal(pills[0].label, '전체');
  assert.equal(pills[1].label, '승인');
  assert.equal(pills.length, 5);
});

test('사용량 건수·배지', () => {
  const usage = { partial: false, by_template: { KA01A: { count: 3 } } };
  assert.equal(usageCount(usage, 'KA01A'), 3);
  assert.equal(usageCount(usage, 'KA01B'), 0);
  assert.equal(usageCount(null, 'KA01A'), null);
  assert.equal(usageBadge(usage, 'KA01A').text, '최근 7일 3건');
  assert.equal(usageBadge(usage, 'KA01B'), null);
  assert.equal(usageBadge(null, 'KA01B').text, '사용 여부 확인 못 함');
  assert.equal(usageCount({ partial: true, by_template: {} }, 'X'), null);
});

test('⋮ 동작은 상태별', () => {
  assert.deepEqual(availableActions(items[0]), ['rename', 'today_log', 'delete']);
  assert.deepEqual(availableActions(items[1]), ['inspect', 'edit', 'rename', 'today_log', 'delete']);
  assert.deepEqual(availableActions(items[2]), ['inspect', 'rename', 'today_log', 'delete']);
  assert.deepEqual(availableActions(items[3]), ['cancel_inspect', 'rename', 'today_log', 'delete']);
  assert.deepEqual(availableActions(null), []);
});

test('삭제 판정', () => {
  const ok = { by_template: {} };
  assert.equal(deleteDecision(items[1], ok).allowed, true);
  assert.equal(deleteDecision(items[1], { by_template: { KA01B: { count: 1 } } }).reason, 'in_use');
  assert.equal(deleteDecision(items[1], null).reason, 'unknown');
  assert.equal(deleteConfirmed(items[0], '배송 안내'), true);
  assert.equal(deleteConfirmed(items[0], '배송안내'), false);
  assert.equal(deleteConfirmed(null, 'x'), false);
});

test('날짜는 한국 시간 YYYY.MM.DD', () => {
  assert.equal(formatDate('2026-11-10T16:00:00Z'), '2026.11.11');
  assert.equal(formatDate('2026-11-10T14:00:00.000Z'), '2026.11.10');
  assert.equal(formatDate(''), '');
  assert.equal(formatDate('abc'), '');
});

test('이름 변경 길이와 변수 쪼개기', () => {
  assert.equal(isValidRename(''), false);
  assert.equal(isValidRename('a'.repeat(100)), true);
  assert.equal(isValidRename('a'.repeat(101)), false);
  assert.deepEqual(splitVariables('안녕 #{이름}님'), [
    { text: '안녕 ', variable: false }, { text: '#{이름}', variable: true }, { text: '님', variable: false }]);
  assert.deepEqual(splitVariables(''), []);
});

test('deleteDecision: 프로그램 알림에 쓰는 템플릿(program_use)은 사용량 0이어도 지울 수 없다', async () => {
  const { deleteDecision } = await import('../src/components/smsconsole/templateListModel.js');
  const usage = { by_template: {}, partial: false };
  assert.deepEqual(deleteDecision({ id: 'A', program_use: true }, usage), { allowed: false, reason: 'program', count: 0 });
  assert.equal(deleteDecision({ id: 'A' }, usage).allowed, true);
});

test('발송 중 알약·필터(최근 7일 1건 이상)', () => {
  const usage = { partial: false, by_template: { KA01A: { count: 3 }, KA01B: { count: 0 } } };
  const pills = statusPills(items, usage);
  assert.equal(pills[0].id, 'in_use');
  assert.equal(pills[0].label, '발송 중');
  assert.equal(pills[0].count, 1);
  assert.equal(pills[1].id, 'all');
  assert.deepEqual(filterTemplates(items, { status: 'in_use', usage }).map((i) => i.id), ['KA01A']);
  assert.equal(defaultStatusFilter(pills), 'in_use');
  // 사용량을 모르면 알약이 없고, 발송 중이 0개면 전체가 처음 선택
  assert.equal(statusPills(items, null)[0].id, 'all');
  assert.equal(defaultStatusFilter(statusPills(items, null)), 'all');
  assert.equal(defaultStatusFilter(statusPills(items, { by_template: {} })), 'all');
});

test('주소에 tpl 이 있고 발송 중이 아니면 전체로 시작', () => {
  const usage = { partial: false, by_template: { KA01A: { count: 3 } } };
  const pills = statusPills(items, usage);
  assert.equal(defaultStatusFilter(pills, '', usage), 'in_use');
  assert.equal(defaultStatusFilter(pills, 'KA01A', usage), 'in_use');
  assert.equal(defaultStatusFilter(pills, 'KA01B', usage), 'all');
});

// ---------- 대상(고객 전용 / 직원 전용) 묶기 ----------
import { buttonLinksOf, resolvePreviewButtonUrl, templateAudienceKind, templateAudienceSections, readOnlyAudienceSections } from '../src/components/smsconsole/templateListModel.js';
import { KAKAO_TEMPLATE_AUDIENCE } from '../shared/smsTemplateKinds.js';

test('미리보기 CTA 버튼 URL 해석: 브랜드메시지(link/linkPc)·알림톡(linkMo/linkPc)·변수 치환·비링크 버튼', () => {
  assert.equal(
    resolvePreviewButtonUrl({ name: '리뷰 남기고 7만원 받기', link: 'https://m.cafe.naver.com/01027857623/1848', linkPc: 'https://cafe.naver.com/01027857623/1848' }),
    'https://cafe.naver.com/01027857623/1848',
  );
  assert.equal(
    resolvePreviewButtonUrl({ name: '구글 리뷰 쓰기', link: 'https://search.google.com/local/writereview?placeid=TEST' }),
    'https://search.google.com/local/writereview?placeid=TEST',
  );
  assert.equal(
    resolvePreviewButtonUrl({ type: 'WL', name: '자세히 보기', linkMo: 'https://blog.hansungshowcase.kr/85099', linkPc: '' }),
    'https://blog.hansungshowcase.kr/85099',
  );
  assert.equal(
    resolvePreviewButtonUrl({ type: 'WL', name: '주문 진행상황 보기', linkMo: 'https://production-status.vercel.app/track/#{토큰}' }),
    'https://production-status.vercel.app/track/EXAMPLE',
  );
  assert.equal(
    resolvePreviewButtonUrl({ type: 'WL', name: '주문 진행상황 보기', linkMo: 'https://production-status.vercel.app/track/#{토큰}' }, { 토큰: 'ABC123' }),
    'https://production-status.vercel.app/track/ABC123',
  );
  assert.equal(resolvePreviewButtonUrl({ type: 'AC', name: '채널 추가' }), '');
  assert.equal(resolvePreviewButtonUrl({ type: 'DS', name: '배송조회' }), '');
  assert.equal(resolvePreviewButtonUrl({ type: 'WL', name: '잘못된 링크', linkMo: 'javascript:alert(1)' }), '');

  const links = buttonLinksOf([
    { type: 'AC', name: '채널 추가' },
    { type: 'WL', name: '쇼핑몰 바로가기', linkMo: 'https://hansungshowcase.kr/' },
  ]);
  assert.equal(links.length, 1);
  assert.equal(links[0].name, '쇼핑몰 바로가기');
  assert.equal(links[0].href, 'https://hansungshowcase.kr/');
});

test('알림톡 대상 묶기: 합계 = 입력 수, 모르는 템플릿은 분류 안 됨, 빈 묶음 없음', () => {
  const tpls = [
    { id: 'KA01TP260708084934111VLwWvP3SNic' }, // 제작현황 고객 표
    { id: 'KA01TP260106022745294EhNvcRBVHm1' }, // EXTERNAL 직원
    { id: Object.keys(KAKAO_TEMPLATE_AUDIENCE)[0] }, // 새 표
    { id: 'KA01TPunknown' },
  ];
  const sections = templateAudienceSections(tpls);
  assert.equal(sections.reduce((n, s) => n + s.count, 0), tpls.length);
  assert.deepEqual(sections.map((s) => s.group), ['고객 전용', '직원 전용', '분류 안 됨']);
  assert.ok(sections.every((s) => s.kinds.every((k) => k.items.length > 0)));
  const unassigned = sections.find((s) => s.group === '분류 안 됨');
  assert.deepEqual(unassigned.kinds, [{ kind: '', items: [{ id: 'KA01TPunknown' }] }]);
  assert.deepEqual(templateAudienceSections([tpls[3]]).map((s) => s.group), ['분류 안 됨']);
  assert.deepEqual(templateAudienceSections([]), []);
});

test('알림톡 대상·종류 순서: 보낸 묶음 > 표 > 새 표 > 없음, 출고 문의 안내는 고객', () => {
  assert.deepEqual(templateAudienceKind('KA01TP260701025852899CSGPYIaCwGQ'), { audience: '고객', kind: '주문·출고 안내' });
  assert.deepEqual(templateAudienceKind('KA01TP260701025852899CSGPYIaCwGQ', [{ key: 'ship_inquiry', audience: '직원', kind: '직원 작업 알림' }]), { audience: '직원', kind: '직원 작업 알림' });
  assert.deepEqual(templateAudienceKind('nope'), { audience: '', kind: '' });
  for (const row of Object.values(KAKAO_TEMPLATE_AUDIENCE)) assert.ok(['고객', '직원'].includes(row.audience));
});

test('읽기 전용 구역 대상 나누기: 순서 유지', () => {
  const rows = [{ id: 'a', audience: '직원' }, { id: 'b', audience: '고객' }, { id: 'c', audience: '고객' }];
  assert.deepEqual(readOnlyAudienceSections(rows).map((s) => [s.group, s.items.map((i) => i.id)]), [['고객 전용', ['b', 'c']], ['직원 전용', ['a']]]);
});

test('같은 분류의 LMS 실적을 미사용 알림톡에 더하지 않고 처리 규칙과 프로그램 설정을 따로 확인한다', () => {
  const item = { id: 'KA01TP260708084934111VLwWvP3SNic', status: 'APPROVED' };
  const usage = { configured: true, by_template: {} };
  const opt = { usage, cardExtras: { count7: 18 } };
  assert.equal(ataLightState(item, opt).active, false);
  assert.equal(ataLightState({ ...item, program_use: true, program_active: false }, opt).active, false);
  assert.equal(ataLightState({ ...item, program_use: true, program_active: true }, { ...opt, linkedCount: 1 }).active, true);
  assert.equal(ataLightState(item, { ...opt, linkedCount: 1, activeLinkedCount: 1 }).active, true);
  usage.by_template[item.id] = { count: 9, success: 0, pending: 9 };
  assert.equal(usageSuccess(usage, item.id), 0);
  assert.equal(ataLightState(item, opt).label, '결과 대기');
});

test('오늘·7일 실적은 정확한 ID만 집계하고 이전 날짜·부분 조회·조회 실패는 0건으로 표시하지 않는다', () => {
  const now = Date.parse('2026-12-30T11:00:00+09:00');
  const usage = { configured: true, by_template: { X: { count: 43, success: 39, failed: 4, replaced: 5, replaced_success: 1 } } };
  const log = { configured: true, date: '2026-12-30', template_counts: { X: { success: 12, staff_success: 1, customer_success: 11 } } };
  const stats = templateDeliveryStats(usage, log, 'X', now);
  assert.deepEqual([stats.day.success, stats.week.success, stats.week.total, stats.week.failed], [12, 39, 43, 4]);
  assert.equal(templateDeliveryStats(usage, log, 'Y', now).day.success, 0);
  assert.equal(templateDeliveryStats(usage, { ...log, date: '2026-12-29' }, 'X', now).day, null);
  for (const flag of [{ configured: false }, { partial: true }, { stale: true }]) {
    const unavailable = templateDeliveryStats({ ...usage, ...flag }, { ...log, ...flag }, 'X', now);
    assert.equal(unavailable.week, null);
    assert.equal(unavailable.day, null);
    assert.equal(deleteDecision({ id: 'Y' }, { ...usage, ...flag }).allowed, false);
  }
});
