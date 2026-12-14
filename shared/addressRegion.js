// 배송 주소가 서울·경기인지 판정한다(자동 발송 auto_chain.region = "seoul_gyeonggi", 2026-12-14).
// 주소는 자유 입력이라 앞 두 토큰을 접미(특별시·광역시·도·시·군·구 …)를 뗀 값으로 완전 일치 비교한다. 판정 못 하면 false(보내지 않는다).
const OTHER_REGIONS = ['부산', '인천', '대구', '광주', '대전', '울산', '세종', '강원', '충북', '충남', '충청', '전북', '전남', '전라', '경북', '경남', '경상', '제주'];
const SEOUL_DISTRICTS = ['강남', '서초', '송파', '강동', '마포', '용산', '성동', '광진', '중랑', '동대문', '성북', '강북', '도봉', '노원', '은평', '서대문', '종로', '영등포', '동작', '관악', '금천', '구로', '양천'];
const GYEONGGI_CITIES = ['수원', '성남', '분당', '판교', '용인', '수지', '기흥', '고양', '일산', '부천', '안산', '안양', '남양주', '화성', '동탄', '평택', '의정부', '시흥', '파주', '김포', '광명', '군포', '하남', '오산', '이천', '안성', '의왕', '양평', '여주', '과천', '구리', '포천', '양주', '동두천', '가평', '연천', '광교', '위례'];
const NAMES = new Set([...SEOUL_DISTRICTS, ...GYEONGGI_CITIES]);
const LEADING = /^\s*(?:\([^)]*\)|\[[^\]]*\]|\d{3}-\d{3}|\d{5})\s*/;
const SUFFIX = /(특별자치도|특별자치시|특별시|광역시|도|시|군|구)$/;

export function isSeoulGyeonggiAddress(address) {
  let text = String(address ?? '');
  for (let i = 0; i < 4 && LEADING.test(text); i += 1) text = text.replace(LEADING, '');
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const first = tokens[0];
  if (!first) return false;
  const head = first.match(/^(서울특별시|서울시|서울|경기도|경기)(.*)$/); // '경기장로'·'서울산업' 같은 낱말은 서울·경기로 보지 않는다
  if (head) return head[2] === '' || /(구|시|군)$/.test(head[2]);
  if (OTHER_REGIONS.some(name => first.startsWith(name))) return false;
  return NAMES.has(first.replace(SUFFIX, '')); // 첫 낱말만 본다('나주 금천'·'익산 오산' 오발송 방지)
}

export const REGION_SEOUL_GYEONGGI = 'seoul_gyeonggi';
