const DELIVERY_LABEL = /(?:^|[ \t|｜])(?:납품[ \t]*(?:주소|지(?:[ \t]*주소)?)|배송[ \t]*(?:주소|지(?:[ \t]*주소)?)|Delivery[ \t]+Address|Shipping[ \t]+Address)(?=$|[ \t:：|｜])[ \t]*(?:[:：][ \t]*)?/i;
const ADDRESS_LABEL = /^[ \t]*(?:주소|Address)(?=$|[ \t:：|｜])[ \t]*(?:[:：][ \t]*)?/i;
const NEXT_FIELD = /(?:^|[ \t|｜])(?:발주일(?:자)?|주문일(?:자)?|작성일|등록일|납기(?:일자|일)?|납품일(?:자)?|출고일(?:자)?|연락처|전화(?:번호)?|휴대폰|핸드폰|담당(?:자)?|거래처|발주처|상호|업체명|고객명|품명|제품|사양|문짝|디자인|색상|비고|특이사항|요청사항|메모|운임(?:여부)?|배송비|잔금(?:여부)?|수량|가로|세로|높이|규격|납품주소|배송주소|납품지|배송지|주소|전자우편주소|이메일(?:주소)?|Email(?:[ \t]+Address)?|E-mail|Delivery[ \t]+Address|Shipping[ \t]+Address|Address|Phone|Tel|Mobile|Customer|Client|Product|Quantity|Note|Notes|Memo)(?=$|[ \t:：|｜])/i;
const PROVINCE = /^(?:서울(?:특별시|시)?|경기(?:도)?|인천(?:광역시)?|부산(?:광역시)?|대구(?:광역시)?|광주광역시|대전(?:광역시)?|울산(?:광역시)?|세종(?:특별자치시)?|강원(?:특별자치도|도)?|충북|충남|충청[남북]도|전북|전남|전라[남북]도|전북특별자치도|경북|경남|경상[남북]도|제주(?:특별자치도|도)?)$/;
const ROAD = /(?:^|\s)[가-힣A-Za-z0-9·.-]+(?:대로|로|길)(?=$|[\s,\d])/;
const ROAD_START = /^[가-힣A-Za-z0-9·.-]+(?:대로|로|길)(?=$|[\s,\d])/;
const STREET_OR_LOT_NUMBER = /(?:대로|로|길|읍|면|동|리)\s*\d/;
const ADDRESS_NUMBER = /^\d{1,5}(?:-\d{1,5})?(?:번지)?(?=$|\s)/;
const UNIT = /^(?:(?:[가-힣A-Za-z0-9-]+\s*)?(?:아파트|빌딩|타워|상가|센터)\s+)?(?:지하\s*\d+층|[A-Za-z]\s*동|\d+\s*(?:동|층|호))(?=$|\s)/;

export function normalizeOcrDeliveryAddress(value) {
  const address = String(value ?? '').replace(/[\s|｜]+/g, ' ').trim();
  return /^(?:mailto:)?[^\s@]+@[^\s@]+$/i.test(address) ? '' : address;
}

function adminRank(token) {
  const word = token.replace(/[,，]$/, '');
  if (PROVINCE.test(word)) return 0;
  if (!/^[가-힣]{2,12}$/.test(word)) return -1;
  if (/(시|군)$/.test(word)) return 1;
  if (/구$/.test(word)) return 2;
  if (/(읍|면|동)$/.test(word)) return 3;
  return /리$/.test(word) ? 4 : -1;
}

function addressLine(text) {
  const field = text.match(NEXT_FIELD);
  return {
    value: normalizeOcrDeliveryAddress(field ? text.slice(0, field.index) : text),
    ended: Boolean(field),
  };
}

function isAddressContinuation(address, line, followingLine) {
  const lineRank = adminRank(line.split(' ')[0]);
  const lastRank = Math.max(-1, ...address.split(' ').map(adminRank));
  if (!address) return lineRank >= 0 || ROAD_START.test(line);
  if (lineRank >= 0) {
    return lastRank >= 0 && lineRank > lastRank && !ROAD.test(address) && !STREET_OR_LOT_NUMBER.test(address);
  }
  if (ROAD_START.test(line)) {
    return lastRank >= 0 && !ROAD.test(address) && !STREET_OR_LOT_NUMBER.test(address)
      && (STREET_OR_LOT_NUMBER.test(line) || ADDRESS_NUMBER.test(followingLine));
  }
  if (ADDRESS_NUMBER.test(line)) {
    return (ROAD.test(address) || lastRank >= 3) && !STREET_OR_LOT_NUMBER.test(address);
  }
  return STREET_OR_LOT_NUMBER.test(address) && UNIT.test(line);
}

// 작업지시서의 실제 주소 칸에서만 읽고, 다른 칸이나 두 번째 주소는 이어 붙이지 않는다.
export function extractOcrDeliveryAddress(rawText) {
  const lines = String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const labeled = lines.map(line => line.match(DELIVERY_LABEL));
  const labels = labeled.some(Boolean) ? labeled : lines.map(line => line.match(ADDRESS_LABEL));
  for (let index = 0; index < lines.length; index += 1) {
    const label = labels[index];
    if (!label) continue;
    const initial = addressLine(lines[index].slice(label.index + label[0].length));
    let address = initial.value;
    if (!initial.ended) {
      for (let next = index + 1; next < lines.length; next += 1) {
        if (labels[next] || lines[next].match(DELIVERY_LABEL) || lines[next].match(ADDRESS_LABEL)) break;
        const part = addressLine(lines[next]);
        if (!part.value || !isAddressContinuation(address, part.value, addressLine(lines[next + 1] || '').value)) break;
        address = normalizeOcrDeliveryAddress(`${address} ${part.value}`);
        if (part.ended) break;
      }
    }
    if (address) return address;
  }
  return '';
}

// 두 OCR 결과를 조립하지 않는다. 정확한 주소 토큰 포함 관계가 확인되면 이미 읽은 더 자세한 값만 고른다.
export function preferDetailedOcrAddress(primary, secondary) {
  const first = normalizeOcrDeliveryAddress(primary);
  const second = normalizeOcrDeliveryAddress(secondary);
  if (!first) return second;
  if (!second) return first;
  const words = value => ` ${value.replace(/[,，]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  return words(second).includes(words(first)) && words(second).length > words(first).length ? second : first;
}

export function confirmedOcrDeliveryAddress(existing, recognized, edited) {
  if (edited) return String(recognized ?? '');
  return String(existing ?? '').trim() ? String(existing) : normalizeOcrDeliveryAddress(recognized);
}
