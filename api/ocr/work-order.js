import Anthropic from '@anthropic-ai/sdk';
import { cors } from '../_lib/cors.js';
import { parseMultipart, getFilePart } from '../_lib/parseBody.js';
import { rateLimitCheck } from '../_lib/rateLimit.js';
import { normalizeOrderMemoForStorage } from '../../src/utils/orderText.js';
import { isCanonicalCalendarDate } from '../../src/utils/dateUtils.js';
import { parseWorkOrderJson } from '../_lib/ocrParse.js';
import { extractIndividualQuantity, parsePositiveIntegerQuantity } from '../../src/utils/quantity.js';
import { validateImageFile } from '../_lib/imageFileValidation.js';
import { normalizeOcrDeliveryAddress, preferDetailedOcrAddress } from '../../src/pages/deliveryAddressOcr.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const CURRENT_YEAR = new Date().getFullYear();
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
// 1순위 읽기 AI. Gemini 2.5 flash 는 낯선 상호를 흔한 말로 바꿔 읽었다
// (눙크→농크, 달틈→달콤, 힉하우스→희하우스 — 2026-11-12 작업지시서 27장 실측).
// 작업지시서 사진은 가로 650픽셀 안팎의 작은 화면 캡처라 글자가 14픽셀쯤이다.
// 전체를 키운 사진과 윗부분만 더 키운 사진을 함께 Opus 5.5 로 읽히면 틀리던 상호 8건을
// 3회 모두 맞혔다(평균 6.0초, 81회 중 1회 16초 초과). 전체 확대만으로는 값진→갑진이 남았고,
// Sonnet 5.5 는 키워도 눙크→농크, 숯토리→숫토리가 남았다(2026-11-12 같은 27장 실측).
// 바꾸려면 Vercel 환경변수 ANTHROPIC_OCR_MODEL.
const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
const CLAUDE_IMAGE_TARGET_EDGE = 1900;
const CLAUDE_IMAGE_ENLARGE_BELOW = 1500;
const CLAUDE_IMAGE_MIN_EDGE = 200;
const CLAUDE_IMAGE_MAX_SCALE = 3;
const CLAUDE_HEADER_ZOOM_PORTION = 0.3;
const CLAUDE_HEADER_ZOOM_MAX_SCALE = 4;
const CLAUDE_HEADER_ZOOM_PROMPT = `
- 두 번째 사진은 첫 번째 사진의 윗부분을 크게 확대한 것이다. 발주처, 발주일, 연락처, 담당자, 품명, 규격, 수량은 두 번째 사진의 글자를 기준으로 읽는다. 두 번째 사진에 없는 칸과 아래쪽 내용은 첫 번째 사진에서 읽는다. 납품주소가 확대 사진에서 잘렸으면 첫 번째 사진에서 전체 주소 칸을 확인한다.`;
// Claude 는 품명이 목록에 없으면 정직하게 null 을 돌려줘 수동 입력으로 빠졌다(27장 중 6장).
const CLAUDE_EXTRA_PROMPT = `
- product_type은 null로 두지 않는다. 품명에 목록의 용도가 적혀 있지 않은 일반 냉장 쇼케이스("앞문 냉장", "냉장쇼케이스" 등)는 "진열"로 한다. 냉동 제품처럼 목록 어디에도 가깝지 않을 때만 품명 칸의 제품 종류 낱말을 적힌 그대로 쓴다(예: "냉동고").`;
// Vercel 함수 한도는 30초. Claude 가 못 읽으면 남은 시간으로 Gemini 를 한 번 더 부른다.
const OCR_TOTAL_BUDGET_MS = 27_000;
const CLAUDE_TIMEOUT_MS = 16_000;
const GEMINI_TIMEOUT_MS = 20_000;
const GEMINI_MIN_TIMEOUT_MS = 5_000;
const CANONICAL_SALES_PERSONS = new Set(['신은철', '이준형', '황보민수']);
const SALES_PERSON_ALIASES = [
  ['신은철', '신은철'],
  ['신은절', '신은철'],
  ['이준형', '이준형'],
  ['황보민수', '황보민수'],
  ['김보수', '이준형'],
];
const EMPTY_OCR_DATA = {
  client_name: '',
  order_date: '',
  due_date: '',
  phone: '',
  delivery_address: '',
  freight_payment: '',
  balance: '',
  sales_person: '',
  product_type: '',
  door_type: '',
  width: '',
  depth: '',
  height: '',
  quantity: '',
  color: '',
  notes: '',
};
const WORK_ORDER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    client_name: { type: ['string', 'null'] },
    order_date: { type: ['string', 'null'] },
    due_date: { type: ['string', 'null'] },
    phone: { type: ['string', 'null'] },
    delivery_address: { type: ['string', 'null'] },
    freight_payment: { type: ['string', 'null'] },
    balance: { type: ['number', 'string', 'null'] },
    sales_person: { type: ['string', 'null'] },
    product_type: { type: ['string', 'null'] },
    door_type: { type: ['string', 'null'] },
    width: { type: ['number', 'string', 'null'] },
    depth: { type: ['number', 'string', 'null'] },
    height: { type: ['number', 'string', 'null'] },
    quantity: { type: ['number', 'null'] },
    color: { type: ['string', 'null'] },
    notes: { type: ['string', 'null'] },
  },
  required: [
    'client_name',
    'order_date',
    'due_date',
    'phone',
    'delivery_address',
    'freight_payment',
    'balance',
    'sales_person',
    'product_type',
    'door_type',
    'width',
    'depth',
    'height',
    'quantity',
    'color',
    'notes',
  ],
};

const PROMPT = `이 이미지는 냉장쇼케이스 제조업체의 작업지시서입니다.
이미지에서 다음 정보를 추출해서 JSON으로 반환하세요.
반드시 아래 필드명을 사용하세요. 값이 없으면 null로 반환하세요.
숫자 필드(width, depth, height, quantity)는 반드시 숫자만 반환하세요.
quantity는 이 작업지시서 한 줄의 개별 제작 수량만 반환하세요. "총 N대" 묶음 합계와 규격 숫자는 무시하세요.
날짜는 반드시 YYYY-MM-DD 형식으로 반환하세요. 연도가 불분명하면 ${CURRENT_YEAR}년으로 설정하세요.

{
  "client_name": "발주처/거래처명",
  "order_date": "발주일 (YYYY-MM-DD 형식, 연도 불분명시 ${CURRENT_YEAR})",
  "due_date": "납기일 (YYYY-MM-DD 형식, 연도 불분명시 ${CURRENT_YEAR})",
  "phone": "연락처/전화번호",
  "delivery_address": "납품주소/배송주소 칸의 전체 주소 (여러 줄이면 모두 포함)",
  "freight_payment": "운임여부 (예: 소비자부담, 본사부담, 27만원)",
  "balance": "잔금여부 칸의 금액 (원 단위 숫자만. 예: ₩ 2,000,000 이면 2000000. 비어있으면 null)",
  "sales_person": "담당자/영업담당",
  "product_type": "품명/사양 (제과/정육/반찬/꽃/와인/오픈/진열/마카롱/샌드위치/음료/밧트/토핑/양념육/유럽형/주류 중 하나)",
  "door_type": "문짝/디자인 (앞문/뒷문/양문/여닫이/오픈/라운드앞문/라운드뒷문/평대 중 하나)",
  "width": "가로 규격 (mm 단위, 숫자만)",
  "depth": "세로 규격 (mm 단위, 숫자만)",
  "height": "높이 규격 (mm 단위, 숫자만)",
  "quantity": "수량 (숫자만)",
  "color": "색상 (화이트/올백색/올스텐/올검정/블랙/골드스텐/골드미러 중 가장 가까운 것)",
  "notes": "비고/특이사항 (LED, 조명, 선반배열 등 기타 정보를 여기에 합쳐서 기재)"
}

JSON만 반환하세요. 다른 텍스트 없이 순수 JSON만 반환하세요.`;

const ESSENTIAL_FIELD_PROMPT = `

필수 정확도 규칙:
- client_name은 발주처 칸에 적힌 글자를 한 글자씩 보이는 그대로 옮긴다. 낯선 상호라도 흔한 단어로 바꾸거나 맞춤법을 고치지 않는다.
- sales_person은 신은철, 이준형 또는 황보민수만 반환한다. 김보수(김보수 팀장 포함)는 이준형으로, 신은절은 신은철로 정규화한다. 판독 불가하면 null로 둔다.
- due_date는 납기/납기일/납기일자 라벨 바로 뒤의 날짜를 우선 읽고 반드시 실제 YYYY-MM-DD 날짜로 반환한다. 연도가 없으면 ${CURRENT_YEAR}년을 사용하며, 읽지 못하면 null로 둔다.
- quantity는 수량 칸의 개별 제작 대수만 반환한다. "1대(급) 총6대"이면 1을 반환하고, 총수량만 보이거나 확실하지 않으면 null로 둔다.
- delivery_address는 납품주소/배송주소 칸의 시도, 시군구, 도로명 및 번호, 상세주소 등 보이는 내용을 줄이 나뉘어도 빠짐없이 옮긴다. 해당 칸 밖의 주소, 이메일 주소를 섞거나 보이지 않는 주소를 추정하지 않는다. 읽을 수 있는 주소가 없으면 null로 둔다.`;

export function validateOcrImageFile(filePart) {
  return validateImageFile(filePart, {
    allowedFormats: ['jpeg', 'png', 'gif', 'webp'],
    unsupportedStatus: 415,
    unsupportedMessage: '이미지 인식은 JPG, PNG, WEBP, GIF 파일만 지원합니다.',
  });
}

function extractResponseText(data) {
  if (typeof data?.output_text === 'string') return data.output_text;
  const chunks = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if (typeof content?.text === 'string') chunks.push(content.text);
    }
  }
  return chunks.join('\n');
}

function extractGeminiText(data) {
  const chunks = [];
  for (const candidate of data?.candidates || []) {
    for (const part of candidate?.content?.parts || []) {
      if (typeof part?.text === 'string') chunks.push(part.text);
    }
  }
  return chunks.join('\n');
}

function parseOcrJson(text) {
  // 잘리거나 깨진 JSON 도 복구해서 읽는다(담당자·납기 등 앞쪽 필드 우선 확보).
  return normalizeOcrResult(parseWorkOrderJson(text));
}

export function extractQuantityFromOcrValue(value) {
  return extractIndividualQuantity(value);
}

export function normalizeOcrSalesPerson(value) {
  const compact = String(value || '').replace(/\s+/g, '');
  for (const [alias, canonical] of SALES_PERSON_ALIASES) {
    if (compact.includes(alias)) return canonical;
  }
  return '';
}

function toIsoDate(year, month, day) {
  const normalizedYear = Number(year);
  const normalizedMonth = Number(month);
  const normalizedDay = Number(day);
  if (!Number.isInteger(normalizedYear) || !Number.isInteger(normalizedMonth) || !Number.isInteger(normalizedDay)) return '';
  const date = new Date(Date.UTC(normalizedYear, normalizedMonth - 1, normalizedDay));
  if (date.getUTCFullYear() !== normalizedYear || date.getUTCMonth() !== normalizedMonth - 1 || date.getUTCDate() !== normalizedDay) return '';
  return `${String(normalizedYear).padStart(4, '0')}-${String(normalizedMonth).padStart(2, '0')}-${String(normalizedDay).padStart(2, '0')}`;
}

export function normalizeOcrDueDate(value) {
  const source = String(value || '').trim();
  const fullDateMatch = source.match(/(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})\s*(?:일)?/);
  if (fullDateMatch) return toIsoDate(fullDateMatch[1], fullDateMatch[2], fullDateMatch[3]);

  const labeledDateMatch = source.match(/납기(?:일자|일)?\s*[:：-]?\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일?/);
  if (labeledDateMatch) return toIsoDate(CURRENT_YEAR, labeledDateMatch[1], labeledDateMatch[2]);
  return '';
}

// 작업지시서 납기일자 칸은 "1월8일"처럼 연도 없이 적힌다(발주일 칸은 연도까지 적힌다).
// 12월에 받은 1월 납기를 올해로 읽으면 이미 지난 날짜가 되므로, 납기가 발주일보다 앞서면
// 발주일 이후가 되는 가장 가까운 해로 넘긴다(2026-12-10 사장님 결정). 발주일을 못 읽었으면 그대로 둔다.
export function rollDueDateAfterOrderDate(dueDate, orderDate) {
  if (!isCanonicalCalendarDate(dueDate) || !isCanonicalCalendarDate(orderDate)) return dueDate;
  if (dueDate >= orderDate) return dueDate;
  const [, month, day] = dueDate.split('-');
  const orderYear = Number(orderDate.slice(0, 4));
  for (const year of [orderYear, orderYear + 1]) {
    const candidate = toIsoDate(year, month, day);
    if (candidate && candidate >= orderDate) return candidate;
  }
  return dueDate;
}

export function hasCompleteOcrEssentials(data) {
  return Boolean(String(data?.client_name || '').trim())
    && isCanonicalCalendarDate(data?.order_date)
    && CANONICAL_SALES_PERSONS.has(data?.sales_person)
    && Boolean(data?.due_date)
    && normalizeOcrDueDate(data?.due_date) === data?.due_date
    && Boolean(String(data?.product_type || '').trim())
    && parsePositiveIntegerQuantity(data?.quantity) !== null;
}

export function normalizeOcrResult(parsed) {
  if (parsed.width) parsed.width = parseInt(String(parsed.width).replace(/[^0-9]/g, ''), 10) || null;
  if (parsed.depth) parsed.depth = parseInt(String(parsed.depth).replace(/[^0-9]/g, ''), 10) || null;
  if (parsed.height) parsed.height = parseInt(String(parsed.height).replace(/[^0-9]/g, ''), 10) || null;
  parsed.quantity = extractQuantityFromOcrValue(parsed.quantity);

  parsed.due_date = rollDueDateAfterOrderDate(normalizeOcrDueDate(parsed.due_date), parsed.order_date);
  parsed.sales_person = normalizeOcrSalesPerson(parsed.sales_person);

  parsed.notes = normalizeOrderMemoForStorage(parsed.notes);
  if (parsed.delivery_address != null) parsed.delivery_address = normalizeOcrDeliveryAddress(parsed.delivery_address);

  return parsed;
}

function isEmptyOcrValue(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

export function fillEmptyOcrFields(primary, secondary) {
  const merged = { ...primary };
  for (const key of Object.keys(EMPTY_OCR_DATA)) {
    if (isEmptyOcrValue(merged[key]) && !isEmptyOcrValue(secondary?.[key])) {
      merged[key] = secondary[key];
    }
  }
  const deliveryAddress = preferDetailedOcrAddress(primary?.delivery_address, secondary?.delivery_address);
  if (deliveryAddress) merged.delivery_address = deliveryAddress;
  merged.due_date = rollDueDateAfterOrderDate(merged.due_date, merged.order_date);
  return merged;
}

// sharp 는 쓸 때만 불러온다. 서버에서 못 불러와도 원본 사진으로 읽고, 키 없는 경로·Gemini 경로는 그대로 돈다.
// 휴대폰 사진은 회전 정보(EXIF)가 있어 바로 세운 뒤의 가로·세로를 쓴다.
async function readUprightImageSize(data) {
  const { default: sharp } = await import('sharp');
  const meta = await sharp(data).metadata();
  return {
    sharp,
    width: meta.autoOrient?.width || meta.width || 0,
    height: meta.autoOrient?.height || meta.height || 0,
  };
}

// 작은 사진만 키운다. 실패하면 원본 그대로 보낸다.
export async function enlargeImageForClaude(data, mimeType) {
  try {
    const { sharp, width, height } = await readUprightImageSize(data);
    const longEdge = Math.max(width, height);
    if (longEdge < CLAUDE_IMAGE_MIN_EDGE || longEdge >= CLAUDE_IMAGE_ENLARGE_BELOW) return { data, mimeType };
    const scale = Math.min(CLAUDE_IMAGE_MAX_SCALE, CLAUDE_IMAGE_TARGET_EDGE / longEdge);
    const enlarged = await sharp(data)
      .rotate()
      .resize({ width: Math.round(width * scale), kernel: 'lanczos3' })
      .jpeg({ quality: 92 })
      .toBuffer();
    return { data: enlarged, mimeType: 'image/jpeg' };
  } catch (err) {
    console.warn('Claude OCR 사진 확대 실패, 원본으로 읽음:', err.message || err);
    return { data, mimeType };
  }
}

// 발주처·연락처·품명·규격이 있는 윗부분만 잘라 크게 만든다. 실패하면 null.
export async function buildHeaderZoomForClaude(data) {
  try {
    const { sharp, width, height } = await readUprightImageSize(data);
    if (!width || !height || Math.max(width, height) < CLAUDE_IMAGE_MIN_EDGE) return null;
    const scale = Math.max(1, Math.min(CLAUDE_HEADER_ZOOM_MAX_SCALE, CLAUDE_IMAGE_TARGET_EDGE / width));
    const zoomed = await sharp(data)
      .rotate()
      .extract({ left: 0, top: 0, width, height: Math.round(height * CLAUDE_HEADER_ZOOM_PORTION) })
      .resize({ width: Math.round(width * scale), kernel: 'lanczos3' })
      .jpeg({ quality: 92 })
      .toBuffer();
    return { data: zoomed, mimeType: 'image/jpeg' };
  } catch (err) {
    console.warn('Claude OCR 윗부분 확대 실패, 전체 사진만 읽음:', err.message || err);
    return null;
  }
}

async function callClaudeOcr({ apiKey, mimeType, filePart }) {
  const [image, headerZoom] = await Promise.all([
    enlargeImageForClaude(filePart.data, mimeType),
    buildHeaderZoomForClaude(filePart.data),
  ]);
  // 재시도 없이 한 번만 부른다. 실패하면 호출부가 남은 시간으로 Gemini 를 쓴다.
  const client = new Anthropic({ apiKey, timeout: CLAUDE_TIMEOUT_MS, maxRetries: 0 });
  const response = await client.beta.messages.create({
    model: process.env.ANTHROPIC_OCR_MODEL || DEFAULT_CLAUDE_MODEL,
    max_tokens: 6000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium' },
    messages: [{
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: image.mimeType, data: image.data.toString('base64') },
        },
        ...(headerZoom ? [{
          type: 'image',
          source: { type: 'base64', media_type: headerZoom.mimeType, data: headerZoom.data.toString('base64') },
        }] : []),
        { type: 'text', text: PROMPT + ESSENTIAL_FIELD_PROMPT + CLAUDE_EXTRA_PROMPT + (headerZoom ? CLAUDE_HEADER_ZOOM_PROMPT : '') },
      ],
    }],
  });

  if (response.stop_reason === 'refusal') {
    const err = new Error(`Claude OCR refused (${response.stop_details?.category || 'unknown'})`);
    err.provider = 'Claude';
    throw err;
  }
  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  return parseOcrJson(text);
}

async function callOpenAiOcr({ apiKey, mimeType, filePart }) {
  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: PROMPT + ESSENTIAL_FIELD_PROMPT },
          {
            type: 'input_image',
            image_url: `data:${mimeType};base64,${filePart.data.toString('base64')}`,
            detail: 'high',
          },
        ],
      }],
      text: {
        format: {
          type: 'json_schema',
          name: 'work_order_ocr',
          schema: WORK_ORDER_SCHEMA,
          strict: false,
        },
      },
      max_output_tokens: 3000,
    }),
    signal: AbortSignal.timeout(20000), // 지연 시 매달리지 않고 폴백(Gemini→수동)으로 넘어감
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const upstreamMessage = errorData?.error?.message || `OpenAI OCR request failed (${response.status})`;
    const err = new Error(upstreamMessage);
    err.status = response.status;
    err.provider = 'OpenAI';
    throw err;
  }

  const responseData = await response.json();
  return parseOcrJson(extractResponseText(responseData));
}

async function callGeminiOcr({ apiKey, mimeType, filePart, timeoutMs = GEMINI_TIMEOUT_MS }) {
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { text: PROMPT + ESSENTIAL_FIELD_PROMPT },
          {
            inline_data: {
              mime_type: mimeType,
              data: filePart.data.toString('base64'),
            },
          },
        ],
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
        maxOutputTokens: 3000,
      },
    }),
    signal: AbortSignal.timeout(timeoutMs), // 지연 시 매달리지 않고 수동입력으로 폴백
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const upstreamMessage = errorData?.error?.message || `Gemini OCR request failed (${response.status})`;
    const err = new Error(upstreamMessage);
    err.status = response.status;
    err.provider = 'Gemini';
    throw err;
  }

  const responseData = await response.json();
  return parseOcrJson(extractGeminiText(responseData));
}

export default cors(async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: { message: 'Method not allowed' } });
  }
  if (!rateLimitCheck(req, res, { windowMs: 60000, max: 120 })) return;

  // 사진 업로드를 받는 시간도 30초 한도에 들어가므로 여기서부터 잰다.
  const startedAt = Date.now();
  let parts;
  try {
    parts = await parseMultipart(req);
  } catch (parseErr) {
    console.error('Multipart parse error:', parseErr);
    const status = parseErr.status || 400;
    return res.status(status).json({ error: { message: status === 413 ? '파일 크기는 10MB 이하여야 합니다.' : '이미지 파싱 실패: ' + parseErr.message, status } });
  }
  const filePart = getFilePart(parts, 'image');

  if (!filePart) {
    return res.status(400).json({ error: { message: '이미지를 업로드해주세요.', status: 400 } });
  }

  let mimeType;
  try {
    ({ mimeType } = validateOcrImageFile(filePart));
  } catch (err) {
    const status = err.status || 400;
    return res.status(status).json({ error: { message: err.message, status } });
  }

  const openAiKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if ((!openAiKey || openAiKey.includes('your-key-here')) && !geminiKey && !anthropicKey) {
    return res.status(500).json({ error: { message: 'OCR API 키가 설정되지 않았습니다. Vercel 환경변수를 확인하세요.', status: 500 } });
  }

  let claudeAttempted = false;
  let claudePartial = null;
  let openAiPartialAddress = '';

  try {
    if (anthropicKey) {
      claudeAttempted = true;
      try {
        const parsed = await callClaudeOcr({ apiKey: anthropicKey, mimeType, filePart });
        if (hasCompleteOcrEssentials(parsed)) {
          return res.json({
            success: true,
            provider: 'claude',
            essentials_complete: true,
            data: parsed,
          });
        }
        claudePartial = parsed;
        console.warn('Claude OCR returned incomplete essentials, trying Gemini fallback');
      } catch (claudeErr) {
        if (claudeErr instanceof Anthropic.AuthenticationError) {
          console.error('Claude OCR 인증 실패 — ANTHROPIC_API_KEY 를 확인하세요');
        } else if (claudeErr instanceof Anthropic.RateLimitError) {
          console.warn('Claude OCR 한도 초과, 예비 AI 로 전환');
        } else if (claudeErr instanceof Anthropic.APIError) {
          console.warn('Claude OCR failed, trying fallback:', claudeErr.status, claudeErr.message);
        } else {
          console.warn('Claude OCR failed, trying fallback:', claudeErr?.message || claudeErr);
        }
      }
      // Claude 에 시간을 쓴 뒤라 OpenAI 까지 거치면 30초를 넘긴다. 남은 시간으로 Gemini 만 부른다.
      if (!geminiKey) {
        return res.json({
          success: false,
          provider: 'manual',
          warning: claudePartial
            ? 'OCR 핵심 항목을 모두 읽지 못해 브라우저 OCR로 다시 인식합니다.'
            : '자동 인식이 지연되어 수동 입력으로 전환했습니다. 작업지시서 이미지는 첨부되었습니다.',
          data: claudePartial || EMPTY_OCR_DATA,
        });
      }
    }

    if (!claudeAttempted && openAiKey && !openAiKey.includes('your-key-here')) {
      try {
        const parsed = await callOpenAiOcr({ apiKey: openAiKey, mimeType, filePart });
        if (hasCompleteOcrEssentials(parsed)) {
          return res.json({
            success: true,
            provider: 'openai',
            essentials_complete: true,
            data: parsed,
          });
        }
        if (!hasCompleteOcrEssentials(parsed) && geminiKey) {
          openAiPartialAddress = parsed.delivery_address || '';
          console.warn('OpenAI OCR returned incomplete essentials, trying Gemini fallback');
        } else {
          return res.json({
            success: false,
            provider: 'manual',
            warning: 'OCR 핵심 항목을 모두 읽지 못해 브라우저 OCR로 다시 인식합니다.',
            data: parsed,
          });
        }
      } catch (openAiErr) {
        console.warn('OpenAI OCR failed, trying Gemini fallback:', openAiErr.status, openAiErr.message);
        if (!geminiKey) {
          return res.json({
            success: false,
            provider: 'manual',
            warning: '자동 인식이 지연되어 수동 입력으로 전환했습니다. 작업지시서 이미지는 첨부되었습니다.',
            data: EMPTY_OCR_DATA,
          });
        }
      }
    }

    const geminiTimeoutMs = claudeAttempted
      ? Math.max(GEMINI_MIN_TIMEOUT_MS, Math.min(GEMINI_TIMEOUT_MS, OCR_TOTAL_BUDGET_MS - (Date.now() - startedAt)))
      : GEMINI_TIMEOUT_MS;
    const geminiParsed = await callGeminiOcr({ apiKey: geminiKey, mimeType, filePart, timeoutMs: geminiTimeoutMs });
    // Claude 가 일부 칸만 못 읽었으면 빈 칸과 확인된 주소 보완만 Gemini 값으로 채운다.
    if (claudePartial) {
      const merged = fillEmptyOcrFields(claudePartial, geminiParsed);
      return res.json({
        success: hasCompleteOcrEssentials(merged),
        provider: hasCompleteOcrEssentials(merged) ? 'claude+gemini' : 'manual',
        essentials_complete: hasCompleteOcrEssentials(merged),
        data: merged,
      });
    }
    const parsed = geminiParsed;
    if (openAiPartialAddress) {
      parsed.delivery_address = preferDetailedOcrAddress(openAiPartialAddress, geminiParsed.delivery_address);
    }
    return res.json({
      success: hasCompleteOcrEssentials(parsed),
      provider: hasCompleteOcrEssentials(parsed) ? 'gemini' : 'manual',
      essentials_complete: hasCompleteOcrEssentials(parsed),
      data: parsed,
    });
  } catch (err) {
    if (claudePartial) {
      console.warn('예비 OCR 실패 → Claude 가 읽은 칸만 전달:', err.provider || 'unknown', err.status || '', err.message || err);
      return res.json({
        success: false,
        provider: 'manual',
        warning: 'OCR 핵심 항목을 모두 읽지 못해 브라우저 OCR로 다시 인식합니다.',
        data: claudePartial,
      });
    }
    // OCR 은 편의 기능 — 어떤 실패(파싱 실패·provider 오류·타임아웃)든 하드 에러(500) 대신
    // '수동입력'으로 우아하게 강등한다. 작업지시서 이미지는 이미 첨부되어 있으므로 작업 흐름은 안 끊긴다.
    console.warn('OCR 실패 → 수동입력 전환:', err.provider || 'unknown', err.status || '', err.message || err);
    return res.json({
      success: false,
      provider: 'manual',
      warning: '자동 인식이 어려워 수동 입력으로 전환했습니다. 작업지시서 이미지는 첨부되었습니다.',
      data: openAiPartialAddress ? { ...EMPTY_OCR_DATA, delivery_address: openAiPartialAddress } : EMPTY_OCR_DATA,
    });
  }
});
