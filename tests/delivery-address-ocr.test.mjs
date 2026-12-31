import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { confirmedOcrDeliveryAddress, extractOcrDeliveryAddress, preferDetailedOcrAddress } from '../src/pages/deliveryAddressOcr.js';
import { fillEmptyOcrFields, normalizeOcrResult } from '../api/ocr/work-order.js';

test('delivery labels take precedence over other address fields', () => {
  assert.equal(extractOcrDeliveryAddress('전자우편주소: example@example.test\n주소: 인천 중구 예시로 10\n납품주소: 서울 마포구 동교로 12\n연락처 010-0000-0000'), '서울 마포구 동교로 12');
  assert.equal(extractOcrDeliveryAddress('이메일 주소: example@example.test\n배송지 주소: 경기 고양시 예시로 10 운임여부 본사부담'), '경기 고양시 예시로 10');
  assert.equal(extractOcrDeliveryAddress('전자우편주소: example@example.test\n이메일 주소: example@example.test'), '');
  assert.equal(extractOcrDeliveryAddress('Address: example@example.test'), '');
  assert.equal(extractOcrDeliveryAddress('주소: 서울 마포구 동교로 12'), '서울 마포구 동교로 12');
});

test('joins clear consecutive address rows and stops at unrelated fields', () => {
  assert.equal(extractOcrDeliveryAddress('납품주소: 서울 마포구\n동교로 12\n101동 2층\n연락처 010-0000-0000'), '서울 마포구 동교로 12 101동 2층');
  assert.equal(extractOcrDeliveryAddress('배송주소:\n경기도\n고양시 일산동구\n예시로\n10-2\n비고: 오전 배송'), '경기도 고양시 일산동구 예시로 10-2');
  assert.equal(extractOcrDeliveryAddress('배송주소: 서울 마포구 서교동\n123-4\n2층'), '서울 마포구 서교동 123-4 2층');
  assert.equal(extractOcrDeliveryAddress('납품주소: 서울 마포구\n참고로 다음 주 출고\n동교로 12'), '서울 마포구');
  assert.equal(extractOcrDeliveryAddress('납품주소: 서울 마포구 동교로 12\n다른 고객 101호'), '서울 마포구 동교로 12');
  assert.equal(extractOcrDeliveryAddress('납품주소: 동교로\n서울 마포구 예시로 10'), '동교로');
  assert.equal(extractOcrDeliveryAddress('납품주소: 서울 마포구 동교로 12\n경기 고양시 예시로 10'), '서울 마포구 동교로 12');
  assert.equal(extractOcrDeliveryAddress('납품주소: 서울 마포구 동교로 12\n배송주소: 경기 고양시 예시로 10'), '서울 마포구 동교로 12');
});

test('selects a more complete OCR address only when the recognized address agrees', () => {
  const short = '동교로';
  const complete = '서울 마포구 동교로 12';
  assert.equal(preferDetailedOcrAddress(complete, short), complete);
  assert.equal(preferDetailedOcrAddress(short, complete), complete);
  assert.equal(preferDetailedOcrAddress('', complete), complete);
  assert.equal(preferDetailedOcrAddress(complete, '서울 마포구 동교로 123'), complete);
  assert.equal(preferDetailedOcrAddress(complete, '경기 고양시 예시로 10'), complete);
  assert.equal(preferDetailedOcrAddress(complete, ''), complete);
  assert.equal(preferDetailedOcrAddress('서울 마포구\n동교로 12', `${complete} 2층`), `${complete} 2층`);
});

test('preserves a manually entered delivery address until OCR confirmation explicitly changes it', () => {
  assert.equal(confirmedOcrDeliveryAddress('서울 마포구 동교로 12', '동교로', false), '서울 마포구 동교로 12');
  assert.equal(confirmedOcrDeliveryAddress('', '서울 마포구\n동교로 12', false), '서울 마포구 동교로 12');
  assert.equal(confirmedOcrDeliveryAddress('서울 마포구 동교로 12', '경기 고양시 예시로 10', true), '경기 고양시 예시로 10');
  assert.equal(confirmedOcrDeliveryAddress('서울 마포구 동교로 12', '', true), '');
});

test('server normalization and provider fallback preserve the full agreed address', () => {
  const complete = '서울 마포구 동교로 12';
  assert.equal(normalizeOcrResult({ delivery_address: '서울 마포구\n동교로 12' }).delivery_address, complete);
  assert.equal(fillEmptyOcrFields({ delivery_address: complete }, { delivery_address: '동교로' }).delivery_address, complete);
  assert.equal(fillEmptyOcrFields({ delivery_address: '동교로' }, { delivery_address: complete }).delivery_address, complete);
  assert.equal(fillEmptyOcrFields({ delivery_address: complete }, { delivery_address: '경기 고양시 예시로 10' }).delivery_address, complete);
  assert.equal(fillEmptyOcrFields({ client_name: '기존 거래처', delivery_address: '동교로' }, { client_name: '다른 값', delivery_address: complete }).client_name, '기존 거래처');
});

test('order-entry confirmation and browser fallback use the address-specific logic', async () => {
  const source = await readFile(new URL('../src/pages/OrderEntryPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /delivery_address: extractOcrDeliveryAddress\(text\)/);
  assert.equal([...source.matchAll(/delivery_address: preferDetailedOcrAddress\(serverAddress, browserData.delivery_address\)/g)].length, 2);
  assert.match(source, /delivery_address: preferDetailedOcrAddress\(serverAddress, ''\)/);
  assert.match(source, /delivery_address: confirmedOcrDeliveryAddress\(form.delivery_address, ocrResult.data.delivery_address, ocrResult.deliveryAddressEdited\)/);
  assert.match(source, /delivery_address: confirmedOcrDeliveryAddress\(prev.delivery_address, d.delivery_address, ocrResult.deliveryAddressEdited\)/);
  assert.match(source, /field === 'delivery_address' \? \{ deliveryAddressEdited: true \}/);
});
