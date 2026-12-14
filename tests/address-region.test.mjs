import assert from 'node:assert/strict';
import test from 'node:test';
import { isSeoulGyeonggiAddress } from '../shared/addressRegion.js';

test('배송 주소 서울·경기 판정 표', () => {
  const table = [
    ['서울 강남구 테헤란로 1', true],
    ['서울특별시 송파구 올림픽로', true],
    ['경기도 성남시 분당구 판교로', true],
    ['성남시 분당구 판교로', true],
    ['강남구 역삼동 123', true],
    ['경기 광주시 오포로', true],
    ['(06236) 서울 강남구 역삼동', true],
    ['12345 경기 화성시 동탄대로', true],
    ['부산 강서구 명지동', false],
    ['인천 서구 청라', false],
    ['광주 북구 용산동', false],
    ['광주 광산구 하남산단로', false],
    ['대구 남구 이천동', false],
    ['고양이카페 2층', false],
    ['직접수령', false],
    ['직접 수령', false],
    ['', false],
    [null, false],
  ];
  for (const [address, expected] of table) assert.equal(isSeoulGyeonggiAddress(address), expected, String(address));
});
