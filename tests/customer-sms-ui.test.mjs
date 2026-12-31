import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  canSelectReviewCustomer,
  customerChannelBadge,
  customerDeliveryTone,
  customerHistoryCategory,
  customerRequestLabel,
  formatCustomerSmsTime,
  todayInKst,
} from '../src/components/customerSmsPresentation.js';
import { CONSOLE_MENUS, parseConsoleQuery } from '../shared/smsConsole.js';

const pageSource = readFileSync(new URL('../src/pages/SmsHistoryPage.jsx', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../src/components/CustomerSmsPanel.jsx', import.meta.url), 'utf8');
const panelCss = readFileSync(new URL('../src/components/CustomerSmsPanel.css', import.meta.url), 'utf8');
const apiSource = readFileSync(new URL('../src/api/customerNotifications.js', import.meta.url), 'utf8');

test('사이드바 메뉴(템플릿 기본·보내기·발송 내역·고객/직원 관리) 안에 기존 패널이 함께 유지된다', () => {
  // 메뉴 이름은 shared/smsConsole.js 한 곳에서 관리. 현황판은 각 템플릿 상단에 채널별로 내장.
  assert.match(pageSource, /parseConsoleQuery\(/);
  assert.match(pageSource, /<SmsConsoleSidebar /);
  assert.deepEqual(CONSOLE_MENUS.map(menu => menu.label), ['템플릿', '보내기', '발송 내역', '고객 발송 관리', '직원 발송 관리']);
  assert.equal(parseConsoleQuery(new URLSearchParams('')).menu, 'templates');
  assert.match(pageSource, /<SolapiMessageLog[\s>]/);
  assert.match(pageSource, /<CustomerSmsPanel\b[^>]*\bonOpenLog=/);
  // 고객 메뉴: 고객 자동 문자 등록 현황(고객 대상만) + 발송 내역, 직원 메뉴: 직원 대상만
  assert.match(pageSource, /id="sms-history-audience-panel-customer"[\s\S]*<NotificationOverview group="customer" active=\{state\.menu === 'customer'\} onLogChange=\{setCustomerLog\} \/>[\s\S]*<CustomerSmsPanel\b[^>]*\bonOpenLog=/);
  assert.match(pageSource, /id="sms-history-audience-panel-employee"[\s\S]*<NotificationOverview group="internal" active=\{state\.menu === 'staff'\} onLogChange=\{setStaffLog\} \/>/);
  assert.doesNotMatch(pageSource, /<NotificationOverview\s*\/>/);
  // 직원 발송내역은 미니멀 패널(이름 버튼 + 그날 문자, 2026-11-11 장부 25)
  assert.match(pageSource, /id="sms-history-audience-panel-employee"[\s\S]*<StaffSmsPanel active=/);
});

test('고객 조회 API는 GET 필터만 구성하고 발송 POST를 만들지 않는다', () => {
  assert.match(apiSource, /\/customer-notifications\?/);
  assert.match(apiSource, /params\.set\('date'/);
  assert.match(apiSource, /params\.set\('kind'/);
  assert.match(apiSource, /\/customer-reviews\?/);
  assert.match(apiSource, /params\.set\('campaign'/);
  assert.match(apiSource, /cache:\s*'no-store'/);
  assert.doesNotMatch(apiSource, /method:\s*'POST'/);
});

test('고객 발송이력은 이름, 마스킹 번호, 유형, 상태, 시간과 미보관 본문을 표시한다', () => {
  assert.match(panelSource, /item\.customer_name/);
  assert.match(panelSource, /item\.phone/);
  assert.match(panelSource, /item\.kind_label/);
  assert.match(panelSource, /item\.delivery\?\.label/);
  assert.match(panelSource, /formatCustomerSmsTime\(item\.sent_at\)/);
  assert.match(panelSource, /발송 당시 본문 미보관/);
  assert.match(panelSource, /item\.channel/);
  assert.match(panelSource, /item\.attempts/);
  assert.match(panelSource, /attempt\.channel/);
  assert.match(panelSource, /attempt\.code/);
  assert.doesNotMatch(panelSource, />[^<]*\{item\.order_id\}[^<]*</);
});

test('고객 이력은 한국시간 오늘을 기본값과 초기화값으로 쓰고 리뷰 동기화 상태를 알린다', () => {
  assert.equal(todayInKst(new Date('2026-10-25T15:30:00.000Z')), '2026-10-26');
  assert.match(panelSource, /useState\(todayInKst\)/);
  assert.match(panelSource, /setDate\(todayInKst\(\)\)/);
  assert.match(panelSource, /data\?\.review_sync/);
  assert.match(panelSource, /history\.reviewSync\.notice/);
  assert.match(panelSource, /제작현황 주문·진행 알림 이력/);
  assert.match(panelSource, /onOpenLog\(date \|\| today\)/);
  assert.match(panelSource, /고객 쏠라피 전체 내역/);
  assert.match(panelSource, /date === today && <TodayDelivery log=\{dayLog\} audience="customer" compact/);
  assert.doesNotMatch(panelSource, /history\.counts\.delivery\.received/);
  assert.match(panelSource, /history\.status === 'ready' && <div className="customer-sms-summary"/);
  assert.match(panelSource, /현재 페이지 \{cat\.items\.length\}건/);
  assert.match(panelSource, /role="status"/);
  assert.doesNotMatch(panelSource, /toISOString/);
});

test('리뷰 이벤트 대상 선택은 발송 연결과 적격 상태가 모두 준비된 경우만 허용한다', () => {
  assert.equal(canSelectReviewCustomer({ eligibility: 'ready' }, { canSend: true }), true);
  assert.equal(canSelectReviewCustomer({ eligibility: 'blocked' }, { canSend: true }), false);
  assert.equal(canSelectReviewCustomer({ eligibility: 'ready' }, { canSend: false }), false);
  assert.match(panelSource, /disabled=\{!selectable\}/);
  assert.match(panelSource, /disabled=\{!reviews\.connection\.canSend \|\| selected\.length === 0\}/);
  assert.match(panelSource, /reviews\.connection\.notice/);
  assert.match(panelSource, /스마트스토어를 제외/);
});

test('알 수 없는 상태는 성공으로 꾸미지 않고 접근 가능한 44px 컨트롤을 유지한다', () => {
  assert.equal(customerRequestLabel('future'), '요청 상태 미확인');
  assert.equal(customerDeliveryTone('future'), 'uncertain');
  assert.match(formatCustomerSmsTime('2026-10-26T00:00:00.000Z'), /2026/);
  assert.match(panelCss, /min-height:\s*var\(--control-min-height\)/);
  assert.match(panelCss, /:focus-visible/);
  assert.match(panelCss, /@media \(max-width: 480px\)/);
  assert.match(panelCss, /overflow-wrap:\s*anywhere/);
});

test('고객 발송 이력 수단 배지·카테고리 분류가 브랜드메시지/알림톡/사진문자/리뷰/주문을 구분한다', () => {
  assert.deepEqual(customerChannelBadge('BMS_FREE'), { tone: 'bms', label: '브랜드메시지' });
  assert.deepEqual(customerChannelBadge('alimtalk'), { tone: 'ata', label: '알림톡' });
  assert.deepEqual(customerChannelBadge('ATA'), { tone: 'ata', label: '알림톡' });
  assert.deepEqual(customerChannelBadge('CTA'), { tone: 'bms', label: '친구톡' });
  assert.deepEqual(customerChannelBadge('CTI'), { tone: 'bms', label: '친구톡' });
  assert.deepEqual(customerChannelBadge('BMS_FREE → LMS'), { tone: 'sms', label: '브랜드메시지 → 장문 문자' });
  assert.deepEqual(customerChannelBadge('MMS'), { tone: 'mms', label: '사진 문자' });
  assert.deepEqual(customerChannelBadge('LMS'), { tone: 'sms', label: '장문 문자' });
  assert.equal(customerHistoryCategory({ kind: 'review_blog', kind_label: '블로그 후기', subject: '후기 안내' }).key, 'review');
  assert.equal(customerHistoryCategory({ kind: '', kind_label: '', subject: '소개 혜택 안내' }).key, 'benefit');
  assert.equal(customerHistoryCategory({ kind: 'ordered', kind_label: '주문 접수', subject: '주문 접수 안내' }).key, 'progress');
});
