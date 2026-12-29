import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { TEMPLATE_LIMITS, validateTemplateInput } from '../shared/smsConsole.js';
import {
  countChars, emptyFormValues, extraErrors, formValuesFromTemplate, parseTipDraft,
  previewTemplate, tipDraftFormValues, toValidationInput,
} from '../src/components/smsconsole/templateFormModel.js';

const ROOT = 'https://hansungshowcase.kr/article/';
const URL = ROOT + encodeURIComponent('커뮤니티') + '/1/1234/';
const target = { kind: 'channel', id: 'C1', name: '한성쇼케이스' };
const data = {
  v: 1, title: '소상공인 매출 정산 방법', articleNo: 1234, days: 5,
  content: '안녕하세요. 한성쇼케이스입니다.\n\n요청하신 자료를 보내드립니다.\n\n[자료명]\n소상공인 매출 정산 방법\n\n아래 버튼에서 내용을 확인해 주세요.',
  button: '자료 보기', url: URL,
};
const hash = changes => '#tip=' + encodeURIComponent(JSON.stringify({ ...data, ...changes }));

test('신규 화면에서만 꿀팁 초안을 해석하고 기존 수정 양식은 그대로 쓴다', () => {
  assert.deepEqual(parseTipDraft(hash(), 'edit'), { present: false, draft: null });
  assert.deepEqual(parseTipDraft('#other', 'create'), { present: false, draft: null });
  const draft = parseTipDraft(hash(), 'create');
  assert.equal(draft.draft.title, data.title);
  assert.equal(draft.draft.days, 5);
  assert.equal(draft.draft.content, data.content);
  assert.deepEqual(extraErrors({ confirmed: true }), {});
  assert.deepEqual(emptyFormValues([target]).buttons, []);
  const existing = formValuesFromTemplate({ name: '저장된 알림톡', content: '기존 문구', target });
  assert.equal(existing.name, '저장된 알림톡');
  assert.equal(existing.content, '기존 문구');
});

test('한글 경로 또는 정확한 UTF-8 인코딩의 게시글 주소만 통과시키고 표준 주소를 재구성한다', () => {
  assert.equal(parseTipDraft(hash({ url: ROOT + '커뮤니티/1/1234/' })).draft.url, URL);
  assert.equal(parseTipDraft(hash({ url: URL.replace(/%[A-F0-9]{2}/g, p => p.toLowerCase()) })).draft.url, URL);
  for (const url of [
    URL.replace('https://', 'http://'), URL.replace('hansungshowcase.kr', 'evil.example'),
    URL.replace('hansungshowcase.kr', 'hansungshowcase.kr.evil.example'),
    URL.replace('hansungshowcase.kr', 'hansungshowcase.kr:443'),
    URL.replace('https://', 'https://user@'), URL.replace('/1/1234/', '/3/1234/'),
    URL.replace('/1/1234/', '/1/1235/'), URL.replace('/1/1234/', '/1/01234/'),
    URL + '?x=1', URL + '#preview', URL + ' ', URL.replace('/article/', '/article/../article/'),
    URL.replace('/1/1234/', '/1/%31%32%33%34/'), URL.replace('/1/1234/', '/1/1234/extra'),
    'javascript:alert(1)',
  ]) {
    assert.deepEqual(parseTipDraft(hash({ url })), { present: true, draft: null }, url);
  }
});

test('버전·제목·본문·일수·게시글 번호·버튼의 제한과 잘못된 JSON을 확인한다', () => {
  const invalid = [
    { v: 2 }, { title: '' }, { title: '가'.repeat(76) }, { title: 1 },
    { content: ' ' }, { content: '가'.repeat(301) }, { content: [] },
    { days: 0 }, { days: 31 }, { days: 1.1 }, { days: '5' },
    { articleNo: 0 }, { articleNo: -1 }, { articleNo: 1.5 }, { articleNo: '1234' },
    { button: '무료 구매' }, { url: '' },
  ];
  for (const changes of invalid) assert.equal(parseTipDraft(hash(changes)).draft, null, JSON.stringify(changes));
  for (const malformed of ['#tip=', '#tip=%E0%A4%A', '#tip=not-json', '#tip=' + 'A'.repeat(9001)]) {
    assert.deepEqual(parseTipDraft(malformed), { present: true, draft: null });
  }
  assert.ok(parseTipDraft(hash({ title: '가'.repeat(75), content: '나'.repeat(300), days: 1 })).draft);
  assert.ok(parseTipDraft(hash({ days: 30 })).draft);
});

test('초안은 글 제목을 포함하는 이름, 두 동일한 WL 링크, 검수 확인 기본 해제로 채워진다', () => {
  const incoming = parseTipDraft(hash({ confirmed: true, tipRequestConfirmed: true, requestInspection: true }));
  const form = tipDraftFormValues(incoming.draft, [target]);
  assert.ok(form.name.includes(data.title));
  assert.ok(countChars(form.name) <= TEMPLATE_LIMITS.name);
  assert.equal(form.content, data.content);
  assert.equal(form.targetKey, 'channel:C1');
  assert.equal(form.confirmed, false);
  assert.equal(form.tipRequestConfirmed, false);
  assert.equal(form.requestInspection, false);
  assert.deepEqual(form.buttons, [{ type: 'WL', name: '자료 보기', linkMo: URL, linkPc: URL }]);
  const preview = previewTemplate(form, [target]);
  assert.equal(preview.content, data.content);
  assert.equal(preview.buttons[0].name, '자료 보기');
  const validated = validateTemplateInput(toValidationInput(form));
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.value.buttons, form.buttons);
  assert.equal('tipRequestConfirmed' in validated.value, false);
});

test('일반 정보성 확인과 개별 자료 신청 확인을 모두 받아야 하며 꿀팁 버튼과 글자수 변경도 검사한다', () => {
  const incoming = parseTipDraft(hash());
  const form = tipDraftFormValues(incoming.draft, [target]);
  assert.ok(extraErrors(form, incoming).confirmed);
  assert.ok(extraErrors(form, incoming).tipRequestConfirmed);
  assert.ok(extraErrors({ ...form, confirmed: true }, incoming).tipRequestConfirmed);
  assert.ok(extraErrors({ ...form, tipRequestConfirmed: true }, incoming).confirmed);
  const confirmed = { ...form, confirmed: true, tipRequestConfirmed: true, requestInspection: true };
  assert.deepEqual(extraErrors(confirmed, incoming), {});
  assert.ok(extraErrors({ ...confirmed, buttons: [] }, incoming).buttons);
  assert.ok(extraErrors({ ...confirmed, buttons: [{ ...form.buttons[0], linkPc: 'https://evil.example/' }] }, incoming).buttons);
  assert.ok(extraErrors({ ...confirmed, content: '가'.repeat(301) }, incoming).content);
  assert.ok(extraErrors(confirmed, parseTipDraft('#tip=bad')).tipRequestConfirmed);
});

test('실제 폼은 초안을 주소에서 제거하고 확인 전에는 기존 제출 호출에 도달하지 못한다', () => {
  const jsx = readFileSync(new globalThis.URL('../src/components/smsconsole/KakaoTemplateForm.jsx', import.meta.url), 'utf8');
  assert.match(jsx, /parseTipDraft\(location\.hash, mode\)/);
  assert.match(jsx, /navigate\(\{ pathname: location\.pathname, search: location\.search, hash: '' \}, \{ replace: true \}\)/);
  const submit = jsx.slice(jsx.indexOf('async function submit(event)'), jsx.indexOf('async function runInspect('));
  const validation = submit.indexOf('...extraErrors(form, tipState)');
  const block = submit.indexOf('return;', validation);
  const write = submit.indexOf('await onSubmit?.');
  assert.ok(validation > 0 && block > validation && write > block);
  assert.match(jsx, /에어테이블 등록 \{tipDraft\.days\}일 뒤 · 자료 신청자 전용 · 발송 예약 아님/);
  assert.match(jsx, /checked=\{form\.tipRequestConfirmed === true\}/);
  assert.match(jsx, /tipState\.present && \(!tipDraft \|\| !form\.confirmed \|\| !form\.tipRequestConfirmed\)/);
});
