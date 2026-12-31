import assert from 'node:assert/strict';
import test from 'node:test';
import { REGION_ROADS, REGION_TOWNS, SHARED_ROADS } from '../shared/addressRegionData.js';
import { isSeoulGyeonggiAddress } from '../shared/addressRegion.js';

const SEOUL_DISTRICTS = [
  '종로구', '중구', '용산구', '성동구', '광진구', '동대문구', '중랑구', '성북구', '강북구',
  '도봉구', '노원구', '은평구', '서대문구', '마포구', '양천구', '강서구', '구로구', '금천구',
  '영등포구', '동작구', '관악구', '서초구', '강남구', '송파구', '강동구',
];
const GYEONGGI_MUNICIPALITIES = [
  '수원시', '성남시', '의정부시', '안양시', '부천시', '광명시', '평택시', '동두천시',
  '안산시', '고양시', '과천시', '구리시', '남양주시', '오산시', '시흥시', '군포시',
  '의왕시', '하남시', '용인시', '파주시', '이천시', '안성시', '김포시', '화성시',
  '광주시', '양주시', '포천시', '여주시', '연천군', '가평군', '양평군',
];

function expectRegion(address, expected) {
  assert.equal(isSeoulGyeonggiAddress(address), expected, JSON.stringify(address));
}

test('서울 25구 및 경기 31시군은 명시된 지역명·약칭·붙여쓰기에서 빠짐없이 포함한다', () => {
  assert.equal(SEOUL_DISTRICTS.length, 25);
  assert.equal(GYEONGGI_MUNICIPALITIES.length, 31);
  for (const [regions, municipalities] of [
    [['서울특별시', '서울시', '서울'], SEOUL_DISTRICTS],
    [['경기도', '경기'], GYEONGGI_MUNICIPALITIES],
  ]) {
    for (const region of regions) {
      for (const municipality of municipalities) {
        expectRegion(`${region} ${municipality}`, true);
        expectRegion(`${region}${municipality}`, true);
        expectRegion(`${region} ${municipality.slice(0, -1)}`, true);
      }
    }
  }
});

test('광역 지역명 없이 공식 구·시군이 확정되는 경우를 포함하고 동명 지역은 구분한다', () => {
  for (const district of SEOUL_DISTRICTS.filter(name => !['중구', '강서구'].includes(name))) {
    expectRegion(district, true);
  }
  for (const municipality of GYEONGGI_MUNICIPALITIES.filter(name => name !== '광주시')) {
    expectRegion(municipality, true);
  }
  for (const address of ['중구', '강서구', '광주시', '광주']) expectRegion(address, false);
  for (const address of [
    '중구 을지로', '중구 명동', '강서구 마곡동',
    '광주시 오포읍', '광주시 경안동', '광주시 초월읍', '광주시 오포로',
    '경기 광주시', '서울 강서구', '서울 중구',
  ]) expectRegion(address, true);
  for (const address of [
    '강서구 명지동', '부산 강서구 명지동', '인천 중구',
    '광주 북구', '광주시 북구', '광주광역시 동구', '광주 광산구 하남산단로',
    '충청남도 서천군 판교면', '울산 동구 일산동', '전남 장흥군 안양면',
  ]) expectRegion(address, false);
});

test('배송 주소의 붙여쓰기와 표기 변형에서 시군구·도로명 단서를 유지한다', () => {
  for (const address of [
    '서울강남구테헤란로1',
    '경기도성남시분당구판교로1',
    '성남시분당구 정자동',
    '수원시영통구 광교로',
    '서울, 강남구 테헤란로 1',
    '경기도, 광주시 오포로',
    '(경기) 광주시 오포로',
    '[서울특별시 강서구] 마곡동',
    '배송지: 서울 강남구 테헤란로',
    '  서울\t강남구\n테헤란로 1  ',
    '\u200b서울 강남구 테헤란로',
    '경기도 성남시 분당구 판교로'.normalize('NFD'),
  ]) expectRegion(address, true);
});

test('도로명 단독은 전국에서 서울·경기로 확정될 때만 포함한다', () => {
  for (const address of [
    '테헤란로', '테헤란로 1', '판교로', '판교로 1',
    '마포구 동교로', '포천시 동교로', '서울 동교로', '경기 동교로',
    '(04017) 동교로', '04017 동교로', '[04017] 동교로',
  ]) expectRegion(address, true);
  for (const address of [
    '동교로', '동교로 1', '장흥군 동교로', '전남 장흥군 동교로',
  ]) expectRegion(address, false);
});

test('다른 광역 지역·주소 아닌 상호·불명 배송지는 서울·경기로 단정하지 않는다', () => {
  for (const address of [
    '부산광역시 강서구 명지동', '인천광역시 서구 청라동', '인천 서구 청라',
    '광주광역시 북구', '대구 남구 이천동', '전라남도 장흥군 동교로',
    '경상남도 창원시', '강원특별자치도 춘천시', '제주특별자치도 제주시',
    '서울산업시', '강남광역시', '고양이카페 2층', '경기상회', '서울산업',
    '직접수령', '직접 수령', '주소 미확인', '', '   ', null,
  ]) expectRegion(address, false);
});

test('동일 도로명은 우편번호나 전국 건물번호 일치 여부로 확인하며 불확실한 번호를 추정하지 않는다', () => {
  for (const address of ['동교로 171', '동교로171', '동교로 171 (연남동)', '서울숲', '서울역 근처', '이태원', '용산역', '서률특별시 마포구', '화물 발송 / 부천시 원미구', '신사동', '철산동', '대치동']) expectRegion(address, true);
  for (const address of ['동교로 7', '동교로 97', '동교로 171-9999', '동교로 1711', '장흥군 동교로 171', '세종시 / 부천시 원미구', '목동', '상암동', '대전 중구 목동', '인천 부평구 마장로', '서률특별시', '서률특별시 북구']) expectRegion(address, false);
});

test('행정명 접두가 있는 공식 도로명·동명은 정확한 명칭을 우선한다', () => {
  for (const road of REGION_ROADS) expectRegion(road, true);
  for (const town of REGION_TOWNS) if (!SHARED_ROADS.has(town)) expectRegion(town, true);
  for (const [road, [ranges, subs]] of SHARED_ROADS) {
    expectRegion(road, false);
    const main = ranges.split(/[,-]/)[0];
    const sub = subs.split(',')[0];
    if (main) expectRegion(road + main, true);
    if (sub) expectRegion(road + ' ' + sub, true);
  }
});

test('우편번호와 지번 표기를 인식하고 상호·호수·모순되는 지역 표기를 보류한다', () => {
  for (const address of [
    '서우 동작구', '납품 현장 (서울숲) - 지하', '세종대로', '동구릉로103번길', '부산동', '세종로2', '강서구 마곡동123-1', '중구명동123-1',
    '광주시경안동123-1', '(우편번호: 04017) 동교로', '우:04017동교로', '04017서울시마포구',
  ]) expectRegion(address, true);
  for (const address of [
    '서산 동작구', '부산 (서울숲)', '서울숲산업', '현장 (서울숲) 부산', '서울 부산 강서구', '서울 인천 연수구', '경기 부산 해운대구', '서울 광주 북구', '서울 / 부산',
    '종로 2', '고양시스템', '성남시스템', '강남구카페', '04017호', '04017번', '04017-1',
    '04017호 부산 강서구', '04017/부산', '04017 부산 강서구', '04017 서울 부산 강서구',
  ]) expectRegion(address, false);
});
