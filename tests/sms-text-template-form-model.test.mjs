import assert from 'node:assert/strict';
import test from 'node:test';
import { autoConditionLine, autoConditionParts, buildSaveBody, autoTargetText, mergeLayout, imageFromItem, myTextSection, normalizeKind, textFormStopText, validateTextForm, autoVariables, previewFill } from '../src/components/smsconsole/smsTextTemplateFormModel.js';

test('종류: 없거나 모르는 값은 문자, kakao 만 알림톡', () => {
  assert.equal(normalizeKind(undefined), 'sms');
  assert.equal(normalizeKind(null), 'sms');
  assert.equal(normalizeKind('x'), 'sms');
  assert.equal(normalizeKind('kakao'), 'kakao');
});

test('양식 검사: 이름 1~40자, 내용 있음, SMS/LMS 판정은 보내기 화면과 같다', () => {
  assert.equal(validateTextForm({ name: '', body: '가' }).ok, false);
  assert.equal(validateTextForm({ name: 'a'.repeat(41), body: '가' }).ok, false);
  assert.equal(validateTextForm({ name: 'a', body: '  ' }).ok, false);
  const sms = validateTextForm({ name: 'a', body: '가'.repeat(45) });
  assert.equal(sms.ok, true);
  assert.equal(sms.info.type, 'SMS');
  assert.equal(validateTextForm({ name: 'a', body: '가'.repeat(46) }).info.type, 'LMS');
  assert.equal(validateTextForm({ name: 'a', body: '가'.repeat(1001) }).ok, false);
});

test('저장 본문: 사진이 없으면 image 칸이 없다', () => {
  assert.deepEqual(buildSaveBody({ name: ' 이름 ', body: '내용' }), { name: '이름', body: '내용' });
  assert.deepEqual(buildSaveBody({ name: 'a', body: 'b', image: { data: 'AAA', url: 'blob:x' } }), { name: 'a', body: 'b', image: { data: 'AAA' } });
});

test('내 문구 묶음: 0개면 없음, 미리보기 한 줄 60자, 사진 표시', () => {
  assert.equal(myTextSection([]), null);
  assert.equal(myTextSection(undefined), null);
  const section = myTextSection([{ id: 1, name: 'A', body: `첫 줄\n둘째 줄 ${'가'.repeat(80)}`, has_image: true }, { id: 2, name: 'B', body: 'x' }]);
  assert.equal(section.count, 2);
  assert.equal(section.items[0].hasImage, true);
  assert.equal(section.items[1].hasImage, false);
  assert.ok(!section.items[0].preview.includes('\n'));
  assert.ok([...section.items[0].preview].length <= 60);
});

test('단건 사진 → 미리보기 주소', () => {
  assert.equal(imageFromItem({ id: 1 }), null);
  const photo = imageFromItem({ image: 'QUJD' });
  assert.equal(photo.url, 'data:image/jpeg;base64,QUJD');
  assert.equal(photo.data, 'QUJD');
});

test('등록 막힘 안내: name·body·long 에 문구, 그 밖은 빈 글', () => {
  assert.equal(textFormStopText('name'), '이름을 입력해 주세요');
  assert.equal(textFormStopText('body'), '내용을 입력해 주세요');
  assert.equal(textFormStopText('long'), '내용이 너무 깁니다');
  assert.equal(textFormStopText(''), '');
  assert.equal(textFormStopText(undefined), '');
  assert.equal(textFormStopText('x'), '');
});

test('광고 표기: (광고)·080 수신거부 줄이 없을 때만 붙이고 서버 광고 검사 모양을 맞춘다', async () => {
  const { withAdFormat, moveImageEarlier, isAdKind, autoConfirmLine } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  const out = withAdFormat('안녕하세요 #{고객명}님');
  assert.equal(out, '(광고) 안녕하세요 #{고객명}님\n\n무료수신거부 080-500-4233');
  assert.equal(withAdFormat(out), out);
  assert.equal(withAdFormat('(광고) 본문\n무료 수신거부 080-123-4567'), '(광고) 본문\n무료 수신거부 080-123-4567');
  assert.equal(withAdFormat('  '), '  ');
  assert.equal(isAdKind('ship_plus_days'), true);
  assert.equal(isAdKind('due_date'), false);
  assert.match(autoConfirmLine({ parts: 2, cost: 220 }, 2), /1명당 2통\(사진 2장\)/);
  assert.match(autoConfirmLine({ parts: 1, cost: 110 }, 1), /1명당 1통 ·/);
  const a = { data: 'a' }; const b = { data: 'b' }; const c = { data: 'c' };
  assert.deepEqual(moveImageEarlier([a, b, c], 2), [a, c, b]);
  assert.deepEqual(moveImageEarlier([a, b, c], 0), [a, b, c]);
  const body = buildSaveBody({ name: 'n', body: 'x', images: moveImageEarlier([a, b], 1) });
  assert.deepEqual(body.images, [{ data: 'b' }, { data: 'a' }]);
});

test('사진 합치기 배치: 세로 사진은 가로 나란히·높이 같음, 가로 사진이 있으면 세로 쌓기, 한도 안', () => {
  const row = mergeLayout([{ width: 1000, height: 1414 }, { width: 1000, height: 1414 }], { maxEdge: 1500 });
  assert.equal(row.mode, 'row');
  assert.equal(row.rects[0].h, row.rects[1].h);
  assert.equal(row.rects[1].x, row.rects[0].w);
  assert.ok(row.width <= 1500 && row.height <= 1500);
  const col = mergeLayout([{ width: 1000, height: 1414 }, { width: 1500, height: 800 }], { maxEdge: 1500 });
  assert.equal(col.mode, 'column');
  assert.equal(col.rects[0].w, col.rects[1].w);
  assert.equal(col.rects[1].y, col.rects[0].h);
  assert.ok(col.width <= 1500 && col.height <= 1500);
});

test('발송 조건 조각: 11가지 조건 모두 조각을 이으면 autoConditionLine 과 같다', () => {
  const entries = [
    { autoKind: 'ship_plus_days', autoDays: 20, autoSendFrom: '2026-12-05', autoRepeat: 3, autoInterval: 30 },
    { autoKind: 'order_plus_days', autoDays: 7 },
    { autoKind: 'due_date', autoOffset: -3, autoDaily: '', autoAudience: 'customer' },
    { autoKind: 'ship_scheduled', autoOffset: 0, autoWeekdays: true, autoAudience: 'staff', autoStaffCount: 2 },
    { autoKind: 'ship_or_due', autoOffset: 2, autoDaily: 'ongoing', autoAudience: 'sales', autoUnlessStep: '조립작업', autoUnlessMode: 'started' },
    { autoKind: 'order_created', autoAudience: 'staff', autoStaffCount: 1 },
    { autoKind: 'process_started', autoStep: '재단' },
    { autoKind: 'process_completed', autoStep: '조립작업', autoAudience: 'staff', autoStaffCount: 3 },
    { autoKind: 'member_joined' },
    { autoKind: 'lead_plus_days', autoDays: 0 },
    { autoKind: 'lead_plus_days', autoDays: 3, autoAtaTemplate: 'tpl_1' },
  ];
  entries.forEach((entry) => {
    const parts = autoConditionParts(entry);
    const joined = [parts.when, parts.who, parts.via, ...parts.extras].filter(Boolean).sort();
    assert.deepEqual(joined, autoConditionLine(entry).split(' · ').sort());
    assert.ok(parts.when);
  });
  const lead = autoConditionParts(entries[10]);
  assert.deepEqual(lead, { when: '가입·문의 후 3일 뒤', who: '고객', via: '알림톡', extras: ['오전 9시 30분'] });
  const staff = autoConditionParts(entries[3]);
  assert.equal(staff.who, '직원 2명');
  assert.deepEqual(staff.extras, ['오전 10시', '평일만']);
  assert.deepEqual(autoConditionParts({ autoKind: 'x' }), { when: '', who: '', via: '', extras: [] });
});

test('발송 시각: 저장 본문 auto_send_time(날짜형은 값, 즉시형·빈 값은 빈 값)과 조건 글의 시각', async () => {
  const { sendTimeLabel, SEND_TIMES } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  assert.equal(SEND_TIMES.length, 23);
  assert.equal(sendTimeLabel('09:00'), '오전 9:00');
  assert.equal(sendTimeLabel('14:30'), '오후 2:30');
  const lead = { kind: 'lead_plus_days', days: '3', sendTime: '14:30' };
  assert.equal(buildSaveBody({ name: 'a', body: 'b', auto: lead }).auto.auto_send_time, '14:30');
  assert.equal(buildSaveBody({ name: 'a', body: 'b', auto: { ...lead, days: '0' } }).auto.auto_send_time, '');
  assert.equal(buildSaveBody({ name: 'a', body: 'b', auto: { kind: 'due_date', offsetDir: 'before', offsetDays: '3', sendTime: '' } }).auto.auto_send_time, '');
  assert.equal(buildSaveBody({ name: 'a', body: 'b', auto: { kind: 'process_started', step: '용접', sendTime: '10:00' } }).auto.auto_send_time, '');
  const base = { autoKind: 'ship_plus_days', autoDays: 20 };
  assert.equal(autoConditionLine(base), '출고 완료 후 20일 뒤 · 오전 10시 · 고객');
  assert.equal(autoConditionLine({ ...base, autoSendTime: '15:00' }), '출고 완료 후 20일 뒤 · 오후 3:00 · 고객');
  assert.equal(autoConditionLine({ autoKind: 'lead_plus_days', autoDays: 2 }), '가입·문의 후 2일 뒤 · 오전 9시 30분 · 고객');
});

test('같은 일수의 단계는 이름으로 구분하고 등록 ID는 별도로 유지한다', async () => {
  const { duplicateStages, bootStages, formValuesFromItem, stageLabel } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  const mk = (id, days) => ({ id, name: `n${id}`, body: 'b', autoKind: 'lead_plus_days', days: String(days) });
  assert.deepEqual([...duplicateStages([mk(1, 0), mk(2, 3), mk(3, 3)].map(formValuesFromItem))], [1, 2]);
  assert.equal(duplicateStages([mk(1, 0), mk(2, 3)].map(formValuesFromItem)).size, 0);
  assert.equal(stageLabel(formValuesFromItem(mk(1, 0))), '당일');
  assert.equal(stageLabel(formValuesFromItem(mk(1, 7))), '7일');
  const sameDay = bootStages(mk(3, 3), [mk(2, 3), mk(3, 3)], false);
  assert.deepEqual(sameDay.stages.map(s => s.id), [2, 3]);
  assert.equal(sameDay.activeKey, 's3');
  const single = bootStages(undefined, undefined, false);
  assert.equal(single.stages.length, 1);
  assert.equal(single.stages[0].base, null);
  const boot = bootStages(mk(2, 3), [mk(1, 0), mk(2, 3)], false);
  assert.equal(boot.stages.length, 2);
  assert.equal(boot.activeKey, 's2');
  const added = bootStages(undefined, [mk(1, 0), mk(2, 3)], true);
  assert.equal(added.stages.length, 3);
  assert.equal(added.values.autoKind, 'lead_plus_days');
  assert.equal(added.values.name, '');
});

test('변수: 종류 없음이면 고객명 단추, 예시 값 미리보기, 쓸 수 없는 변수는 저장 전에 거절', () => {
  assert.deepEqual(autoVariables('', 'customer'), ['고객명']);
  assert.deepEqual(autoVariables('member_joined', 'customer'), []);
  assert.equal(previewFill('#{고객명}님 안녕하세요 #{모름}'), '홍길동님 안녕하세요 #{모름}');
  assert.equal(validateTextForm({ name: 'a', body: '#{고객명}님' }).ok, true);
  const bad = validateTextForm({ name: 'a', body: '#{주문번호} 안내' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'info_unknown_var');
  assert.equal(validateTextForm({ name: 'a', body: '#{주문번호} 안내', autoKind: 'due_date', audience: 'customer', offsetDir: 'before', offsetDays: '1' }).reason === 'info_unknown_var', false);
});

test('브랜드메시지 문구도 일괄 발송 표기가 나오고, 멈춤 문구는 문자·브랜드메시지 모두 같은 글이다', async () => {
  const { BMS_TEMPLATE_ID, catchupPausedText } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  const base = { autoKind: 'ship_plus_days', autoDays: 2, autoCatchupAt: '2026-11-18T13:00', autoCatchupFrom: '2026-11-01' };
  const sms = autoConditionLine(base);
  assert.match(sms, /일괄 2026-11-18 13:00 · 출고일 2026-11-01 ~ 발송일 2일 전/);
  const bms = autoConditionLine({ ...base, autoAtaTemplate: BMS_TEMPLATE_ID });
  assert.match(bms, /일괄 2026-11-18 13:00/);
  assert.equal(autoConditionLine({ ...base, autoAtaTemplate: 'OTHER_ATA' }).includes('일괄'), false);
  const paused = catchupPausedText({ catchup_paused: true, catchup_error: '보유 잔액이 부족' });
  assert.equal(paused, '일괄 발송이 멈췄습니다: 보유 잔액이 부족. 확인 후 다시 저장하면 이어서 보냅니다.');
  assert.equal(catchupPausedText({ catchup_paused: false }), '');
});

test('실시간 예상 단가: 단문·장문·사진합치기·사진분리·알림톡·브랜드메시지', async () => {
  const { estimateFormSendCost, BMS_TEMPLATE_ID } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  assert.equal(estimateFormSendCost({ body: '안녕하세요' }).unit, 18);
  assert.equal(estimateFormSendCost({ body: '가'.repeat(50) }).unit, 45);
  assert.equal(estimateFormSendCost({ body: '가', imageCount: 1 }).unit, 110);
  assert.equal(estimateFormSendCost({ body: '가', imageCount: 2, merge: true }).unit, 110);
  assert.equal(estimateFormSendCost({ body: '가', imageCount: 2, merge: false }).unit, 220);
  assert.equal(estimateFormSendCost({ body: '가', ataTemplate: 'KA01TP' }).unit, 13);
  const bms = estimateFormSendCost({ body: '가', ataTemplate: BMS_TEMPLATE_ID });
  assert.equal(bms.unit, 100);
  assert.equal(bms.fallbackUnit, 45);
});

test('추가 옵션(auto_chain)과 BMS linkPc 읽기·저장·지우기 및 기존 호환', async () => {
  const { formInitialFromItem } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  // chain 인자가 없으면 auto_chain 키를 싣지 않는다
  const plain = buildSaveBody({ name: 'a', body: 'b', auto: { kind: 'ship_plus_days', days: '2' } });
  assert.equal('auto_chain' in plain, false);

  // 설정값이 있고 hadChain 이 false 여도 auto_chain 전송
  const withChain = buildSaveBody({
    name: '주의사항',
    body: '안내',
    auto: { kind: 'order_plus_days', days: '0' },
    chain: { subject: '제목입니다', from: '031-986-2458', plain: true, sales: '이준형', daysOff: ['sun'] },
  });
  assert.deepEqual(withChain.auto_chain, { subject: '제목입니다', from: '0319862458', plain: true });

  // 날짜형 기준일 조건에서는 sales 와 days_off 도 함께 실린다
  const dueChain = buildSaveBody({
    name: '출고일정',
    body: '#{주문번호}',
    auto: { kind: 'ship_or_due', offsetDir: 'before', offsetDays: '5' },
    chain: { sales: '이준형', daysOff: ['sun', 'sat'], after: 9 },
  });
  assert.deepEqual(dueChain.auto_chain, { after: 9, sales: '이준형', days_off: ['sun', 'sat'] });

  // 배송 주소 지역: 즉시형 종류에서만 싣고, 없으면 기존 본문 그대로
  const regionOn = buildSaveBody({ name: 'r', body: 'b', auto: { kind: 'process_completed', step: '조립작업' }, chain: { region: 'seoul_gyeonggi', hadChain: false } });
  assert.deepEqual(regionOn.auto_chain, { region: 'seoul_gyeonggi' });
  assert.equal(buildSaveBody({ name: 'r', body: 'b', auto: { kind: 'lead_plus_days', days: '1' }, chain: { region: 'seoul_gyeonggi' } }).auto_chain, undefined); // 주소 없는 종류는 싣지 않는다(2차: 날짜 기준 4종은 싣는다)
  assert.equal(formInitialFromItem({ id: 1, name: 'n', body: 'b', auto_kind: 'process_completed', auto_chain: { region: 'seoul_gyeonggi' } }).chainRegion, 'seoul_gyeonggi');
  for (const kind of ['ship_plus_days', 'order_plus_days', 'process_started_plus_days', 'process_completed_plus_days']) assert.deepEqual(buildSaveBody({ name: 'r', body: 'b', auto: { kind, days: '2', step: '설비작업' }, chain: { region: 'seoul_gyeonggi' } }).auto_chain, { region: 'seoul_gyeonggi' }, kind); // 날짜 기준 4종도 region 을 싣는다
  assert.match(autoTargetText({ autoKind: 'process_completed_plus_days', autoDays: 0, autoStep: '조립작업', autoRegion: 'seoul_gyeonggi' }), /배송 주소 서울·경기만/);
  assert.doesNotMatch(autoTargetText({ autoKind: 'process_completed_plus_days', autoDays: 0, autoStep: '조립작업' }), /배송 주소/);
  assert.equal(formInitialFromItem({ id: 1, name: 'n', body: 'b', auto_kind: 'process_completed', auto_chain: { subject: 's' } }).chainRegion, '');

  // 기존에 hadChain 이 true 였는데 모두 비우면 auto_chain: null 로 명시 삭제
  const cleared = buildSaveBody({
    name: 'n',
    body: 'b',
    auto: { kind: 'order_plus_days', days: '0' },
    chain: { subject: '', from: '', plain: false, hadChain: true },
  });
  assert.equal(cleared.auto_chain, null);

  // linkPc 가 있을 때만 싣고, 없으면 키 자체를 생략한다
  const init = formInitialFromItem({
    id: 5,
    name: 'n',
    body: 'b',
    auto_kind: 'ship_plus_days',
    auto_ata_template: 'BMS_FREE',
    auto_bms_buttons: [{ name: '버튼1', link: 'https://m.example', linkPc: 'https://pc.example' }, { name: '버튼2', link: 'https://m2.example' }],
    auto_chain: { subject: '제목', from: '0319862458', sales: '이준형', days_off: ['sun'], plain: true, after: 4 },
  });
  assert.deepEqual(init.bmsButtons, [{ name: '버튼1', link: 'https://m.example', linkPc: 'https://pc.example' }, { name: '버튼2', link: 'https://m2.example' }]);
  assert.equal(init.chainSubject, '제목');
  assert.equal(init.chainFrom, '0319862458');
  assert.equal(init.chainSales, '이준형');
  assert.deepEqual(init.chainDaysOff, ['sun']);
  assert.equal(init.chainPlain, true);
  assert.equal(init.chainAfter, 4);
  assert.equal(init.hadChain, true);

  assert.equal(validateTextForm({ name: 'a', body: 'b', chainSubject: '가'.repeat(41) }).reason, 'chain_subject');
  assert.equal(validateTextForm({ name: 'a', body: 'b', chainFrom: '1234' }).reason, 'chain_from');
  assert.equal(validateTextForm({ name: 'a', body: 'b', chainSales: '가'.repeat(21) }).reason, 'chain_sales');
});

test('같은 문구로 조건 추가: 이름 조건 괄호 교체·중복 회피·내용/사진/BMS 버튼 보존·안전 필드 초기화', async () => {
  const { stripConditionSuffix, suggestCloneName, cloneConditionInitial, formInitialFromItem } = await import('../src/components/smsconsole/smsTextTemplateFormModel.js');
  assert.equal(stripConditionSuffix('블로그 리뷰 이벤트(출고+1일)'), '블로그 리뷰 이벤트');
  assert.equal(stripConditionSuffix('구글 리뷰 안내(출고 2일 후)'), '구글 리뷰 안내');
  assert.equal(stripConditionSuffix('블로그 리뷰 이벤트(설비 진입)'), '블로그 리뷰 이벤트');
  assert.equal(stripConditionSuffix('소개 혜택 안내'), '소개 혜택 안내');

  assert.equal(
    suggestCloneName('블로그 리뷰 이벤트(출고+1일)', { autoKind: 'ship_plus_days', days: '2' }, ['블로그 리뷰 이벤트(출고+1일)']),
    '블로그 리뷰 이벤트(출고+2일)',
  );
  assert.equal(
    suggestCloneName('블로그 리뷰 이벤트(출고+1일)', { autoKind: 'ship_plus_days', days: '2' }, ['블로그 리뷰 이벤트(출고+1일)', '블로그 리뷰 이벤트(출고+2일)']),
    '블로그 리뷰 이벤트(출고+2일) 2',
  );
  assert.ok(
    [...suggestCloneName('매우긴제목의리뷰이벤트안내문구테스트입니다정말길어요(출고+1일)', { autoKind: 'ship_plus_days', days: '12' }, [])].length <= 40,
  );

  const srcItem = formInitialFromItem({
    id: 20,
    name: '블로그 리뷰 이벤트(출고+1일)',
    body: '#{고객명}님 블로그 리뷰 남기고 현금 7만원 받기',
    images: ['AAAABBBB'],
    auto_kind: 'ship_plus_days',
    auto_days: 1,
    auto_send_time: '12:00',
    auto_ata_template: 'BMS_FREE',
    auto_bms_buttons: [{ name: '리뷰 남기기', link: 'https://m.cafe.naver.com/1', linkPc: 'https://cafe.naver.com/1' }],
    auto_catchup_from: '2026-10-01',
    auto_catchup_at: '2026-11-18T10:00',
    auto_catchup_daily: 50,
    auto_chain: { after: 4, from: '01077314237' },
  });

  // +2일이 이미 있으면 +3일을 자동 제안하고 본문·사진·BMS 버튼(linkPc 포함)·발신시간/번호는 그대로 복사한다
  const cloned = cloneConditionInitial(srcItem, ['블로그 리뷰 이벤트(출고+1일)', '블로그 리뷰 이벤트(출고+2일)']);
  assert.equal(cloned.id, undefined);
  assert.equal(cloned.autoKind, 'ship_plus_days');
  assert.equal(cloned.days, '3');
  assert.equal(cloned.name, '블로그 리뷰 이벤트(출고+3일)');
  assert.equal(cloned.body, '#{고객명}님 블로그 리뷰 남기고 현금 7만원 받기');
  assert.equal(cloned.images.length, 1);
  assert.equal(cloned.images[0].data, 'AAAABBBB');
  assert.equal(cloned.ataTemplate, 'BMS_FREE');
  assert.deepEqual(cloned.bmsButtons, [{ name: '리뷰 남기기', link: 'https://m.cafe.naver.com/1', linkPc: 'https://cafe.naver.com/1' }]);
  assert.equal(cloned.sendTime, '12:00');
  assert.equal(cloned.chainFrom, '01077314237');
  assert.equal(cloned.catchupOn, false);
  assert.equal(cloned.catchupAt, '');
  assert.equal(cloned.catchupFrom, '');
  assert.equal(cloned.catchupDaily, '');
  assert.equal(cloned.chainAfter, null);
  assert.equal(cloned.hadChain, false);

  // 즉시 발송 또는 수동 문구를 복제할 때는 출고+1일 자동 발송을 기본 제안한다
  const immCloned = cloneConditionInitial(formInitialFromItem({
    id: 24,
    name: '블로그 리뷰 이벤트(설비 진입)',
    body: '설비 진입 안내',
    auto_kind: 'process_started',
    auto_step: '설비작업',
    auto_ata_template: 'BMS_FREE',
  }), ['블로그 리뷰 이벤트(설비 진입)']);
  assert.equal(immCloned.autoKind, 'ship_plus_days');
  assert.equal(immCloned.days, '1');
  assert.equal(immCloned.name, '블로그 리뷰 이벤트(출고+1일)');
});
