import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  extractQuantityFromOcrValue,
  hasCompleteOcrEssentials,
  normalizeOcrResult,
  normalizeOcrDueDate,
  normalizeOcrSalesPerson,
  fillEmptyOcrFields,
  rollDueDateAfterOrderDate,
} from '../api/ocr/work-order.js';

test('normalizes known OCR sales-person aliases to canonical owners', () => {
  // Given: names and common OCR variants that appear on work orders.
  const variants = [
    ['신은철', '신은철'],
    ['신은절', '신은철'],
    ['김보수 팀장', '이준형'],
    [' 이준형 ', '이준형'],
    ['황보민수', '황보민수'],
    ['황보민수 담당', '황보민수'],
  ];

  // When / Then: only canonical order owners are returned.
  for (const [ocrValue, expected] of variants) {
    assert.equal(normalizeOcrSalesPerson(ocrValue), expected);
  }
  assert.equal(normalizeOcrSalesPerson('홍길동'), '');
});

test('normalizes labeled Korean due-date OCR text to a real ISO date', () => {
  // Given: yearless and dotted Korean due-date labels from work orders.
  const currentYear = new Date().getFullYear();

  // When / Then: the label is removed and a canonical date is returned.
  assert.equal(normalizeOcrDueDate('납기일자 07월 22일'), `${currentYear}-07-22`);
  assert.equal(normalizeOcrDueDate('납기 2026. 7. 2 오후 출고'), '2026-07-02');
  assert.equal(normalizeOcrDueDate('납기일 7월 32일'), '');
});

test('prefers the individual line quantity over a grouped total', () => {
  // Given: an OCR value with an item count and an explicit total.
  const ocrValue = '1대(급) 총 2대';

  // When: quantity is normalized.
  const quantity = extractQuantityFromOcrValue(ocrValue);

  // Then: the individual work-order line quantity is preserved.
  assert.equal(quantity, 1);
});

test('preserves an explicitly recognized historical order date', () => {
  const normalized = normalizeOcrResult({
    client_name: 'OK정육점2',
    order_date: '2025-12-31',
    due_date: '2026-01-07',
    sales_person: '이준형',
    product_type: '정육',
    quantity: 2,
  });

  assert.equal(normalized.order_date, '2025-12-31');
});

test('marks OCR data usable only when every essential field is canonical', () => {
  // Given: complete and incomplete OCR outputs.
  const complete = {
    client_name: 'OK정육점2',
    order_date: '2026-07-20',
    sales_person: '이준형',
    due_date: '2026-07-22',
    product_type: '정육',
    quantity: 2,
  };

  // When / Then: the caller can distinguish data safe to prefill from manual-review data.
  assert.equal(hasCompleteOcrEssentials(complete), true);
  assert.equal(hasCompleteOcrEssentials({ ...complete, sales_person: '황보민수' }), true);
  assert.equal(hasCompleteOcrEssentials({ ...complete, due_date: '' }), false);
  assert.equal(hasCompleteOcrEssentials({ ...complete, sales_person: '김보수' }), false);
  assert.equal(hasCompleteOcrEssentials({ ...complete, quantity: 0 }), false);
  assert.equal(hasCompleteOcrEssentials({ ...complete, client_name: '' }), false);
  assert.equal(hasCompleteOcrEssentials({ ...complete, order_date: '2026-02-29' }), false);
  assert.equal(hasCompleteOcrEssentials({ ...complete, product_type: '  ' }), false);
});

test('retries the configured secondary OCR provider when OpenAI returns incomplete essentials', async () => {
  const source = await readFile(new URL('../api/ocr/work-order.js', import.meta.url), 'utf8');

  assert.match(
    source,
    /if \(!hasCompleteOcrEssentials\(parsed\) && geminiKey\)/,
    'an HTTP-success OpenAI response with incomplete essentials must continue to Gemini',
  );
  assert.match(
    source,
    /success: hasCompleteOcrEssentials\(parsed\),[\s\S]*provider: hasCompleteOcrEssentials\(parsed\) \? 'gemini' : 'manual'/,
    'an incomplete Gemini result must trigger browser OCR instead of being reported as success',
  );
});

test('rolls a year-less due date forward when it would fall before the order date', () => {
  // Given: 12월 발주, 납기 칸은 연도 없이 "1월8일" 이라 올해로 읽힌 경우.
  assert.equal(rollDueDateAfterOrderDate('2026-01-08', '2026-12-09'), '2027-01-08');
  // 같은 해 안에서 납기가 발주일 뒤면 그대로 둔다.
  assert.equal(rollDueDateAfterOrderDate('2026-12-22', '2026-12-09'), '2026-12-22');
  assert.equal(rollDueDateAfterOrderDate('2026-12-09', '2026-12-09'), '2026-12-09');
  assert.equal(rollDueDateAfterOrderDate('2027-01-19', '2026-12-09'), '2027-01-19');
  // 해가 바뀐 뒤(1월)에 작년 12월 발주서를 읽어 납기가 내년으로 잡힌 경우는 건드리지 않는다.
  assert.equal(rollDueDateAfterOrderDate('2027-01-08', '2026-12-30'), '2027-01-08');
  // 발주일이나 납기를 못 읽었으면 그대로 둔다.
  assert.equal(rollDueDateAfterOrderDate('2026-01-08', ''), '2026-01-08');
  assert.equal(rollDueDateAfterOrderDate('', '2026-12-09'), '');
  assert.equal(rollDueDateAfterOrderDate('2026-01-08', '12월 9일'), '2026-01-08');
  // 다음 해에 없는 날짜(2월 29일)는 넘기지 않는다.
  assert.equal(rollDueDateAfterOrderDate('2028-02-29', '2028-12-01'), '2028-02-29');

  // When: 실제 읽기 결과 정규화 경로와 두 AI 결과를 합치는 경로.
  const normalized = normalizeOcrResult({ order_date: '2026-12-09', due_date: '2026-01-08', quantity: 2 });
  const merged = fillEmptyOcrFields({ due_date: '2026-01-08', order_date: '' }, { order_date: '2026-12-09' });

  // Then: 두 경로 모두 납기가 다음 해로 넘어간다.
  assert.equal(normalized.due_date, '2027-01-08');
  assert.equal(merged.due_date, '2027-01-08');
});
