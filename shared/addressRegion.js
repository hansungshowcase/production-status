// 배송지에서 서울·경기가 확인되는 경우에만 통과한다. 주소 원문은 외부로 보내지 않는다.
import {
  REGION_DISTRICTS, OTHER_DISTRICTS, REGION_TOWNS, QUALIFIED_NAMES, REGION_ROADS,
  SHARED_ROADS, REGION_POSTCODES, OTHER_POSTCODES,
} from './addressRegionData.js';

export const REGION_SEOUL_GYEONGGI = 'seoul_gyeonggi';
const IN = 'in';
const OUT = 'out';
const UNKNOWN = 'unknown';
const CONFLICT = 'conflict';
const SHARED_DISTRICTS = ['강서구', '중구', '광주시'];
const ALIASES = new Set([
  ...[...REGION_DISTRICTS].filter(x => x !== '광주시').map(x => x.slice(0, -1)),
  '분당', '판교', '광교', '동탄', '위례', '일산', '서울역', '서울숲', '용산역', '이태원', '서울권', '경기권',
]);
const OTHER_PROVINCE = /^(?:부산|인천|대구|대전|울산|세종|강원|충북|충남|충청|전북|전남|전라|경북|경남|경상|제주|광주광역시)/;
const OTHER_CITIES = new Set([...OTHER_DISTRICTS].filter(x => /[시군]$/.test(x)).map(x => x.slice(0, -1)));
const REGION_PROVINCE = /^(서울특별시|서울시|서울|경기도|경기)/;
const LABEL = /^(?:대한민국|한국(?=\s)|배송\s*(?:지(?:역)?|주소)|납품\s*(?:지|주소)|설치\s*(?:지|주소)|배달지|수령지|도착지|소재지|주소|우편번호|우(?=\s*[:：]?\s*\d{5}))(?:\s*[:：=\-]\s*|\s+|(?=\d))/;
const NOT_ADDRESS = /^(?:직접\s*(?:수령|방문|픽업)|방문\s*수령|공장\s*(?:수령|상차)|주소\s*(?:미정|미확인|확인)|미정|추후\s*확인)/;

function inRanges(list, number) {
  if (!list) return false;
  return list.split(',').some(entry => {
    const [lo, hi = lo] = entry.split('-');
    return number >= Number(lo) && number <= Number(hi);
  });
}

function parseAddress(value) {
  let text = String(value ?? '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u119E/g, 'ㆍ')
    .replace(/[〒,，;·]/g, ' ').replace(/\s+/g, ' ').trim();
  let postcode = UNKNOWN;
  for (let i = 0; text && i < 8; i += 1) {
    const label = LABEL.exec(text);
    if (label) { text = text.slice(label[0].length).trim(); continue; }
    const bracket = /^(?:\(([^)]*)\)|\[([^\]]*)\])/.exec(text);
    if (bracket) {
      const part = (bracket[1] || bracket[2] || '').trim();
      const tail = text.slice(bracket[0].length).trim();
      // 지역이 든 괄호와 우편번호를 버리지 않는다. 다만 (본사) 등 보조 설명은 건너뛴다.
      const keep = /^(?:우(?:편번호)?\s*[:：]?\s*)?\d{5}$/.test(part) || REGION_PROVINCE.test(part)
        || OTHER_PROVINCE.test(part) || districtOf(part) || ALIASES.has(part) || REGION_TOWNS.has(part) || roadOf(part);
      text = keep ? (part + ' ' + tail).trim() : tail;
      continue;
    }
    const zip = /^(\d{5})(?!\d)|^\d{3}-\d{3}(?!\d)/.exec(text);
    if (!zip) break;
    const tail = text.slice(zip[0].length);
    // '04017호' 등은 우편번호가 아니다. 공백이 없으면 다음 단어도 주소여야 한다.
    if (tail && !/^\s/.test(tail) && !REGION_PROVINCE.test(tail) && !OTHER_PROVINCE.test(tail)
      && !districtOf(tail) && !roadOf(tail) && !REGION_TOWNS.has(tail.split(' ')[0])) break;
    if (zip[1]) {
      const n = Number(zip[1]);
      const area = inRanges(REGION_POSTCODES, n) ? IN : inRanges(OTHER_POSTCODES, n) ? OUT : UNKNOWN;
      if (area !== UNKNOWN && postcode !== UNKNOWN && area !== postcode) return { text: '', postcode: UNKNOWN };
      if (area !== UNKNOWN) postcode = area;
    }
    text = tail.trim();
  }
  return { text, postcode };
}

function districtOf(text) {
  // 지역명 일부가 상호명이나 도로명에 들어간 것만으로는 인정하지 않는다.
  for (let len = 6; len >= 2; len -= 1) {
    const name = text.slice(0, len);
    if (REGION_DISTRICTS.has(name) || OTHER_DISTRICTS.has(name) || SHARED_DISTRICTS.includes(name)) return name;
  }
  return '';
}

function roadOf(text) {
  // 도로명에 숫자가 포함될 수 있다(예: 테헤란로12길). 지선 전체를 먼저 본다.
  const first = text.split(/[\s(,]/, 1)[0];
  if (REGION_ROADS.has(first)) return { name: first, region: IN };
  const match = /^(.+(?:로|길))(\d{1,5}(?:-\d{1,5})?)?$/.exec(first);
  if (!match) return null;
  const name = match[1];
  const number = match[2] || text.slice(first.length).trim().match(/^(\d{1,5}(?:-\d{1,5})?)(?=$|[\s(,])/)?.[1];
  if (REGION_ROADS.has(name)) return { name, region: IN };
  const shared = SHARED_ROADS.get(name);
  if (!shared) return null;
  if (number) {
    const [main, sub = 0] = number.split('-').map(Number);
    const matched = sub ? shared[1].split(',').includes(main + '-' + sub) : inRanges(shared[0], main);
    if (matched) return { name, region: IN };
  }
  return { name, region: UNKNOWN };
}

const firstWord = text => text.split(/[\s(]/, 1)[0];
const withoutLot = word => word.replace(/(?:산)?\d+(?:-\d+)?(?:번지)?$/, '');
const knownTown = word => REGION_TOWNS.has(word) || REGION_TOWNS.has(withoutLot(word));

function outsideRegion(text) {
  const word = firstWord(text);
  if (!word || roadOf(word) || knownTown(word)) return false;
  return OTHER_PROVINCE.test(word) || OTHER_CITIES.has(word) || OTHER_DISTRICTS.has(districtOf(word))
    || /^광주(?:시)?\s*(?:북구|서구|동구|남구|광산구)/.test(text);
}

function localRegion(text) {
  const first = firstWord(text);
  // 공식 명칭 전체가 일치하면 '세종대로', '동구릉로', '부산동' 등의 접두어만으로 타 지역이라 단정하지 않는다.
  const road = roadOf(text);
  // 법정동과 타 지역 도로명이 겹쳐도 건물번호나 행정구역이 없으면 미확정으로 둔다.
  if (road) return road.region;
  if (knownTown(first)) return IN;
  const head = REGION_PROVINCE.exec(first)?.[0];
  if (head) {
    const rest = text.slice(head.length).trim();
    if (outsideRegion(rest)) return CONFLICT;
    const sub = districtOf(rest);
    if (first === head || sub || ALIASES.has(firstWord(rest)) || knownTown(firstWord(rest)) || roadOf(rest)) return IN;
  }
  if (outsideRegion(text)) return OUT;
  // 시도명에 OCR 오자가 있어도 뒤에 확실한 구 이름이 있을 때만 인정한다.
  const misspelled = /^(서률특별시|[서셔][가-힣](?=\s))\s*/.exec(text);
  if (misspelled) {
    const gu = firstWord(text.slice(misspelled[0].length));
    if (gu.endsWith('구') && (REGION_DISTRICTS.has(gu)
      || (misspelled[1] === '서률특별시' && SHARED_DISTRICTS.includes(gu)))) return IN;
  }
  const district = districtOf(first);
  if (district && !SHARED_DISTRICTS.includes(district)) {
    const rest = text.slice(district.length).trim();
    if (outsideRegion(rest)) return CONFLICT;
    // 붙여 쓴 주소와 '고양시스템' 같은 상호명을 구분한다.
    if (first === district || REGION_DISTRICTS.has(districtOf(rest)) || knownTown(firstWord(rest))
      || roadOf(rest) || /^[가-힣0-9]+(?:읍|면|동|리)(?:산?\d+(?:-\d+)?)?$/.test(firstWord(rest))) return IN;
    return UNKNOWN;
  }
  const shared = district || (first === '광주' ? '광주시' : '');
  if (shared) {
    const sub = text.slice(text.startsWith(shared) ? shared.length : first.length).trim();
    const name = firstWord(sub);
    if (!name) return UNKNOWN;
    if (shared === '광주시' && /^(?:북구|서구|동구|남구|광산구)/.test(sub)) return OUT;
    return [name, withoutLot(name), roadOf(sub)?.name].some(value => value && QUALIFIED_NAMES.has(shared + '|' + value))
      ? IN : UNKNOWN;
  }
  if (ALIASES.has(first)) return outsideRegion(text.slice(first.length).trim()) ? CONFLICT : IN;
  // 현장명 뒤에 별도로 표기한 지명만 사용한다. 상호에 포함된 문자열은 근거로 삼지 않는다.
  if (/\((?:서울숲|서울역|용산역|이태원)\)/.test(text)
    && !text.split(/\s+/).some(outsideRegion)) return IN;
  return UNKNOWN;
}

export function deliveryRegion(address) {
  const { text, postcode } = parseAddress(address);
  if (NOT_ADDRESS.test(text)) return UNKNOWN;
  const area = localRegion(text);
  if (area === CONFLICT || (postcode !== UNKNOWN && area !== UNKNOWN && postcode !== area)) return UNKNOWN;
  // 배송 방식과 목적지를 슬래시로 나눠 적은 주문도 지역끼리 모순되면 확인으로 남긴다.
  const parts = text.split(/\s*\/\s*/);
  if (parts.length === 2) {
    const tail = parts[1];
    const district = districtOf(tail);
    const next = localRegion(tail);
    if (next === CONFLICT || (next !== UNKNOWN && [area, postcode].some(a => a !== UNKNOWN && a !== next))) return UNKNOWN;
    if (area === UNKNOWN && (REGION_PROVINCE.test(tail) || REGION_DISTRICTS.has(district))) return next;
  }
  return area === UNKNOWN ? postcode : area;
}

export function isSeoulGyeonggiAddress(address) {
  return deliveryRegion(address) === IN;
}
