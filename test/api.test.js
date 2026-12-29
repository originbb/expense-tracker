/* 전표 API 스모크 테스트.
 *
 * 실행: npm test
 *
 * 삭제가 soft delete(휴지통)로 바뀌면서 "목록 조회에서 deleted_at을 걸러야 한다"는
 * 암묵적 규칙이 생겼다. 이런 조건은 나중에 쿼리를 손볼 때 조용히 빠지기 쉽고,
 * 그러면 삭제한 전표가 목록에 되살아나도 아무도 모른다. 그 회귀를 잡는 것이 목적이다.
 *
 * 실제 서버 프로세스를 임시 SQLite 파일로 띄워 HTTP로 검증한다.
 * 운영 DB(TURSO_DATABASE_URL)는 환경변수를 덮어써서 절대 건드리지 않는다.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_FILE = join(ROOT, 'test-api.db');

let server, BASE, token, otherToken, gateway;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// 서버는 initDb()를 기다리지 않고 listen하므로, 테이블 준비 로그까지 확인해야
// 첫 요청이 "no such table"로 실패하지 않는다.
function waitForReady(proc) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('서버 기동 시간 초과:\n' + out)), 15000);
    const onData = (buf) => {
      out += buf.toString();
      if (out.includes('데이터베이스 테이블 확인 완료') && out.includes('경비 전표 서버 실행')) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => reject(new Error(`서버가 코드 ${code}로 종료됨:\n` + out)));
  });
}

async function api(path, { method = 'GET', body, auth } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) headers['Authorization'] = `Bearer ${auth}`;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML 등 JSON이 아닌 응답 */ }
  return { status: res.status, json, text };
}

const newExpense = (over = {}) => ({
  date: '2026-08-14', account: '(판)복리후생비', debit: 9000, credit: 0,
  memo: '점심', vendor: '김밥천국', department: '개발', employeeName: '테스터', ...over
});

before(async () => {
  await rm(DB_FILE, { force: true });
  const port = await freePort();
  BASE = `http://127.0.0.1:${port}`;
  // 가짜 M365 게이트웨이. login_code 'code-<이름>' → 세션 'sess-<이름>' → GATEWAY_USERS[이름].
  // .env의 실제 게이트웨이 주소·키는 아래 env로 덮어써서 테스트가 운영 게이트웨이를 부르지 않는다.
  gateway = createHttpServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bearer m365_test_key') return send(401, { ok: false, error: '키 오류' });
    if (req.method === 'POST' && req.url === '/api/sessions') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const code = JSON.parse(body || '{}').login_code || '';
        if (!code.startsWith('code-')) return send(400, { ok: false, error: '로그인 코드가 올바르지 않습니다.' });
        send(200, { ok: true, session_id: 'sess-' + code.slice(5), expires_at: new Date(Date.now() + 3600e3).toISOString() });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/me') {
      const user = GATEWAY_USERS[String(req.headers['x-session-id'] || '').slice(5)];
      return user ? send(200, { ok: true, user }) : send(404, { ok: false, error: '세션 없음', session_expired: true });
    }
    send(404, { ok: false, error: 'not found' });
  });
  await new Promise(r => gateway.listen(0, '127.0.0.1', r));
  const gwUrl = `http://127.0.0.1:${gateway.address().port}`;

  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), TURSO_DATABASE_URL: `file:${DB_FILE}`, TURSO_AUTH_TOKEN: '', JWT_SECRET: 'test-secret-for-api-tests',
      M365_GATEWAY_URL: gwUrl, M365_GATEWAY_API_KEY: 'm365_test_key', APP_PUBLIC_URL: '', RENDER_EXTERNAL_URL: '' }
  });
  await waitForReady(server);

  // 레이트 리밋(IP당 15분 20회)에 걸리지 않도록 인증 호출은 최소로 유지한다.
  const cred = { email: 'api-test@example.local', password: 'Test1234!@', name: '테스터' };
  assert.equal((await api('/api/auth/register', { method: 'POST', body: cred })).status, 201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email: cred.email, password: cred.password } });
  assert.equal(login.status, 200);
  token = login.json.token;

  const other = { email: 'api-other@example.local', password: 'Test1234!@', name: '남' };
  await api('/api/auth/register', { method: 'POST', body: other });
  const otherLogin = await api('/api/auth/login', { method: 'POST', body: { email: other.email, password: other.password } });
  otherToken = otherLogin.json.token;
});

after(async () => {
  if (server) server.kill();
  if (gateway) gateway.close();
  await rm(DB_FILE, { force: true });
  await rm(DB_FILE + '-journal', { force: true });
  await rm(DB_FILE + '-wal', { force: true });
  await rm(DB_FILE + '-shm', { force: true });
});

test('인증 없이는 전표 API에 접근할 수 없다', async () => {
  for (const [path, method] of [['/api/expenses', 'GET'], ['/api/expenses/trash', 'GET'], ['/api/expenses/bulk-delete', 'POST']]) {
    const res = await api(path, { method });
    assert.equal(res.status, 401, `${method} ${path}`);
  }
});

test('전표를 만들고 목록에서 조회한다', async () => {
  const created = await api('/api/expenses', { method: 'POST', body: newExpense(), auth: token });
  assert.equal(created.status, 201);
  assert.ok(created.json.id);

  const list = await api('/api/expenses', { auth: token });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.map(e => e.id), [created.json.id]);
  assert.equal(list.json[0].memo, '점심');
});

test('삭제하면 목록에서 빠지고 휴지통에 남는다', async () => {
  const { json: e } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: '삭제대상' }), auth: token });
  await api(`/api/expenses/${e.id}/image`, { method: 'POST', body: { dataUrl: 'data:image/jpeg;base64,AAAA' }, auth: token });

  assert.equal((await api(`/api/expenses/${e.id}`, { method: 'DELETE', auth: token })).status, 200);

  const list = await api('/api/expenses', { auth: token });
  assert.ok(!list.json.some(x => x.id === e.id), '삭제한 전표가 목록에 남아 있다');

  const trash = await api('/api/expenses/trash', { auth: token });
  const item = trash.json.find(x => x.id === e.id);
  assert.ok(item, '삭제한 전표가 휴지통에 없다');
  assert.ok(item.deletedAt, 'deletedAt이 기록되지 않았다');

  // 휴지통에 있는 동안에도 영수증은 보존되어야 복원이 의미가 있다.
  const img = await api(`/api/expenses/${e.id}/image`, { auth: token });
  assert.equal(img.status, 200);
  assert.equal(img.json.dataUrl, 'data:image/jpeg;base64,AAAA');
});

test('복원하면 id와 영수증이 그대로 돌아온다', async () => {
  const { json: e } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: '복원대상' }), auth: token });
  await api(`/api/expenses/${e.id}/image`, { method: 'POST', body: { dataUrl: 'data:image/jpeg;base64,BBBB' }, auth: token });
  await api(`/api/expenses/${e.id}`, { method: 'DELETE', auth: token });

  const restored = await api(`/api/expenses/${e.id}/restore`, { method: 'POST', auth: token });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.id, e.id, '복원 시 id가 바뀌었다');
  assert.equal(restored.json.memo, '복원대상');

  const list = await api('/api/expenses', { auth: token });
  assert.ok(list.json.some(x => x.id === e.id));
  assert.ok(!(await api('/api/expenses/trash', { auth: token })).json.some(x => x.id === e.id));

  const img = await api(`/api/expenses/${e.id}/image`, { auth: token });
  assert.equal(img.json.dataUrl, 'data:image/jpeg;base64,BBBB');
});

test('영구 삭제하면 휴지통에서도 사라지고 복원할 수 없다', async () => {
  const { json: e } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: '파기대상' }), auth: token });
  await api(`/api/expenses/${e.id}`, { method: 'DELETE', auth: token });

  assert.equal((await api(`/api/expenses/${e.id}/purge`, { method: 'DELETE', auth: token })).status, 200);
  assert.ok(!(await api('/api/expenses/trash', { auth: token })).json.some(x => x.id === e.id));
  assert.equal((await api(`/api/expenses/${e.id}/restore`, { method: 'POST', auth: token })).status, 404);
});

test('일괄 삭제·복원·영구삭제가 요청 한 번으로 처리된다', async () => {
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const { json } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: `일괄${i}` }), auth: token });
    ids.push(json.id);
  }

  const del = await api('/api/expenses/bulk-delete', { method: 'POST', body: { ids }, auth: token });
  assert.equal(del.status, 200);
  assert.equal(del.json.affected, 3);
  const afterDelete = await api('/api/expenses', { auth: token });
  assert.ok(!afterDelete.json.some(x => ids.includes(x.id)));

  const restore = await api('/api/expenses/bulk-restore', { method: 'POST', body: { ids }, auth: token });
  assert.equal(restore.status, 200);
  assert.deepEqual(restore.json.restored.map(e => e.id).sort(), [...ids].sort(), '복원된 전표가 요청과 다르다');

  await api('/api/expenses/bulk-delete', { method: 'POST', body: { ids }, auth: token });
  const purge = await api('/api/expenses/bulk-purge', { method: 'POST', body: { ids }, auth: token });
  assert.equal(purge.json.affected, 3);
  assert.equal((await api('/api/expenses/trash', { auth: token })).json.filter(x => ids.includes(x.id)).length, 0);
});

test('일괄 요청의 잘못된 입력을 거부한다', async () => {
  const bad = [
    { ids: [] },
    { ids: 'not-an-array' },
    { ids: ['abc'] },
    { ids: [-1] },
    { ids: Array.from({ length: 501 }, (_, i) => i + 1) }
  ];
  for (const body of bad) {
    const res = await api('/api/expenses/bulk-delete', { method: 'POST', body, auth: token });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
  }
});

test('남의 전표는 조회·삭제·복원할 수 없다', async () => {
  const { json: mine } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: '내것' }), auth: token });

  assert.ok(!(await api('/api/expenses', { auth: otherToken })).json.some(x => x.id === mine.id));
  assert.equal((await api(`/api/expenses/${mine.id}`, { method: 'DELETE', auth: otherToken })).status, 404);
  assert.equal((await api(`/api/expenses/${mine.id}/image`, { auth: otherToken })).status, 404);

  const bulk = await api('/api/expenses/bulk-delete', { method: 'POST', body: { ids: [mine.id] }, auth: otherToken });
  assert.equal(bulk.json.affected, 0, '남의 전표가 일괄 삭제되었다');
  assert.ok((await api('/api/expenses', { auth: token })).json.some(x => x.id === mine.id));
});

test('휴지통에 있는 전표는 수정할 수 없다', async () => {
  const { json: e } = await api('/api/expenses', { method: 'POST', body: newExpense({ memo: '수정대상' }), auth: token });
  await api(`/api/expenses/${e.id}`, { method: 'DELETE', auth: token });
  const put = await api(`/api/expenses/${e.id}`, { method: 'PUT', body: newExpense({ memo: '몰래수정' }), auth: token });
  assert.equal(put.status, 404);
});

test('존재하지 않는 API 경로는 404 JSON을 돌려준다', async () => {
  // catch-all이 가로채면 index.html(HTML 200)이 와서 클라이언트 버그를 찾기 어려워진다.
  const res = await api('/api/expense', { auth: token });   // 오타를 흉내낸 경로
  assert.equal(res.status, 404);
  assert.ok(res.json, 'HTML이 반환되었다 (catch-all이 가로챔)');
  assert.match(res.json.error, /존재하지 않는/);
});

test('영수증 스캔 잠금이 finally에서 해제된다', async () => {
  // 잠금 해제가 finally 밖에 있으면 예외 한 번에 스캔 버튼이 새로고침 전까지 잠긴다.
  const js = await (await fetch(BASE + '/app.js')).text();
  const fn = js.slice(js.indexOf('async function fillFromReceipt'), js.indexOf('async function runReceiptScan'));
  assert.match(fn, /finally\s*\{[\s\S]*receiptBusy\s*=\s*false/, 'receiptBusy 해제가 finally 안에 없다');
  assert.match(fn, /finally\s*\{[\s\S]*receiptBtn\.disabled\s*=\s*false/, '버튼 활성화가 finally 안에 없다');
});

test('저장 버튼에 재진입 가드가 걸려 있다', async () => {
  // 가드가 없으면 응답이 늦을 때 연타로 같은 전표가 두 건 등록되고,
  // pendingReceiptImageId를 두 호출이 함께 읽어 영수증이 한쪽에만 붙는다.
  const js = await (await fetch(BASE + '/app.js')).text();
  const fn = js.slice(js.indexOf('async function runSubmit'), js.indexOf("document.getElementById('addBtn').onclick"));
  assert.match(fn, /if\(savingEntry\)return;\s*savingEntry=true;/, '진입 가드가 없다');
  assert.match(fn, /addBtn\.disabled=true;\s*contBtn\.disabled=true;/, '두 버튼을 함께 잠그지 않는다');
  assert.match(fn, /finally\s*\{[\s\S]*savingEntry=false/, '가드 해제가 finally 안에 없다');
});

test('분리된 app.js / styles.css가 올바른 타입으로 서빙된다', async () => {
  // staticFiles 허용 목록에서 빠지면 catch-all이 index.html(HTML)을 대신 응답한다.
  // 브라우저는 이를 조용히 무시해 스타일이 빠지거나 앱이 아예 뜨지 않는다.
  const cases = [['/app.js', /javascript/, /addEventListener|function/], ['/styles.css', /text\/css/, /:root/]];
  for (const [path, type, content] of cases) {
    const res = await fetch(BASE + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type') || '', type, `${path} content-type`);
    const body = await res.text();
    assert.ok(!body.startsWith('<!DOCTYPE'), `${path}가 index.html로 응답됐다 (staticFiles 누락)`);
    assert.match(body, content, `${path} 내용`);
  }
});

test('app.js와 styles.css는 network-first로 서빙된다', async () => {
  // cache-first로 되돌아가면 배포해도 기존 방문자가 옛 버전에 갇힌다.
  // URL이 /app.js로 고정이라 내용이 바뀌어도 캐시는 알 수 없기 때문이다(실제로 두 번 발생).
  const sw = await (await fetch(BASE + '/sw.js')).text();
  const list = sw.slice(sw.indexOf('const NETWORK_FIRST'), sw.indexOf(';', sw.indexOf('const NETWORK_FIRST')));
  assert.match(list, /'\/app\.js'/, 'NETWORK_FIRST에 app.js가 없다');
  assert.match(list, /'\/styles\.css'/, 'NETWORK_FIRST에 styles.css가 없다');
  // 분기가 실제로 연결돼 있는지 (목록만 있고 안 쓰면 의미가 없다)
  assert.match(sw, /NETWORK_FIRST\.includes\(url\.pathname\)[\s\S]{0,120}networkFirst\(event, req, url\.pathname\)/,
    'NETWORK_FIRST 목록이 fetch 핸들러에 연결돼 있지 않다');
  // 네트워크 실패 시 캐시 폴백이 남아 있어야 오프라인에서 앱이 뜬다
  assert.match(sw, /fromNetwork\.catch\(\(\) => caches\.match\(cacheKey\)/, '오프라인 폴백이 없다');
});

test('index.html은 app.js·styles.css를 내용 해시가 붙은 주소로 부른다', async () => {
  // 주소가 /styles.css로 고정이면 옛 서비스워커(cache-first)를 쓰는 기기가
  // 새 HTML + 옛 CSS를 섞어 화면이 깨진다(홈 화면 앱에서 실제 발생).
  const html = await (await fetch(BASE + '/')).text();
  const css = html.match(/href="\/styles\.css\?v=([0-9a-f]{10})"/);
  const js = html.match(/src="\/app\.js\?v=([0-9a-f]{10})"/);
  assert.ok(css, 'styles.css 주소에 버전 해시가 없다');
  assert.ok(js, 'app.js 주소에 버전 해시가 없다');
  // 해시는 실제 파일 내용에서 나와야 내용이 바뀔 때만 주소가 바뀐다
  const { createHash } = await import('node:crypto');
  const hashOf = async p => createHash('sha256').update(Buffer.from(await (await fetch(BASE + p)).arrayBuffer())).digest('hex').slice(0, 10);
  assert.equal(css[1], await hashOf('/styles.css'), 'styles.css 해시가 파일 내용과 다르다');
  assert.equal(js[1], await hashOf('/app.js'), 'app.js 해시가 파일 내용과 다르다');
  // 버전이 붙은 주소로도 실제 파일이 나와야 한다 (catch-all의 HTML이 오면 안 된다)
  const res = await fetch(BASE + `/styles.css?v=${css[1]}`);
  assert.match(res.headers.get('content-type') || '', /text\/css/);
});

test('서비스워커 셸에 app.js와 styles.css가 포함된다', async () => {
  // 빠지면 오프라인에서 껍데기만 뜨고 앱이 죽는다.
  const sw = await (await fetch(BASE + '/sw.js')).text();
  const shell = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
  assert.match(shell, /'\/app\.js'/, 'SHELL에 app.js가 없다');
  assert.match(shell, /'\/styles\.css'/, 'SHELL에 styles.css가 없다');
});

test('적요 키워드로 계정과목을 우선순위대로 고른다', async () => {
  // 회사 계정과목표의 키워드는 서로 겹친다(택시는 국내출장·해외출장·시내·야근에 모두 있음).
  // 규칙 순서가 바뀌면 '야근 택시'가 시내교통비로 가는 식으로 조용히 틀어진다.
  const js = await (await fetch(BASE + '/app.js')).text();
  const start = js.indexOf('const ACCOUNT_RULES=');
  const end = js.indexOf('// 출장비 전표:', start);
  assert.ok(start > 0 && end > start, 'ACCOUNT_RULES 블록을 찾지 못했다');
  const accountFromMemo = new Function(js.slice(start, end) + '; return accountFromMemo;')();

  const cases = [
    ['야근 택시비',        '(판)여비교통비-(야근교통비)'],   // 택시보다 야근이 우선
    ['해외 출장 항공권',    '(판)여비교통비-(해외출장비)'],   // 항공보다 해외가 우선
    ['제주 항공',          '(판)여비교통비-(국내출장비)'],
    ['부산 출장비 숙박',    '(판)여비교통비-(국내출장비)'],
    ['영월 출장 택시비',    '(판)여비교통비-(시내교통비)'],   // '출장'만으로는 국내출장비가 아니다(당일 외근)
    ['하이패스',           '(판)여비교통비-(통행료)'],
    ['외근 주차',          '(판)여비교통비-(주차료)'],       // 외근보다 주차가 우선
    ['주유',              '(판)여비교통비-(유류대)'],
    ['AI 컨퍼런스 참가비',  null],                          // 교육훈련비는 이 앱 대상이 아니다
    ['KTX',              '(판)여비교통비-(시내교통비)'],
    ['점심 식대',          null],                          // 식대·접대는 이 앱 대상이 아니다
    ['야근 식대',          null],                          // 야근에 걸려 야근교통비가 되면 안 된다
    ['제주 출장 식대',      null],                          // 출장 중 식대도 청구 불가(일비에 포함)
    ['거래처 접대',        null],
    ['거래처 미팅 택시',    '(판)여비교통비-(시내교통비)'],   // '거래처'만으로 접대비가 되면 안 된다
    ['저녁 야근 택시',      '(판)여비교통비-(야근교통비)'],   // '저녁'만으로 식대가 되면 안 된다
    ['점심',              null]                           // 애매하면 고르지 않는다
  ];
  for (const [memo, expected] of cases) {
    assert.equal(accountFromMemo(memo), expected, `'${memo}'`);
  }

  // 규칙이 가리키는 계정과목이 실제 선택지(ACCOUNT_GUIDE)에 있어야 한다. 오타가 나면 빈칸이 된다.
  const targets = [...js.slice(start, end).matchAll(/'(\(판\)[^']+)'/g)].map(m => m[1]);
  for (const t of new Set(targets)) {
    assert.ok(js.includes(`account:'${t}'`), `규칙의 계정과목이 선택지에 없다: ${t}`);
  }
});

test('일괄 스캔에서 계정을 못 정하면 미지급금이 아니라 직접 입력 필요로 저장한다', async () => {
  // 미지급금은 대변 계정이라 차변 행에 들어가면 ERP 전표가 틀어진다. 예전에 이렇게 조용히 저장됐다.
  const js = await (await fetch(BASE + '/app.js')).text();
  const line = (js.match(/account: r\.account \|\| [^\n]+/) || [''])[0];
  assert.ok(line, '일괄 스캔 저장 코드를 찾지 못했다');
  assert.ok(!/PAYABLE_ACCOUNT|미지급금/.test(line), `대체값이 미지급금이다: ${line}`);
  assert.match(line, /NEEDS_ACCOUNT/);
  // 표식이 그대로 ERP 엑셀로 나가지 않도록 내보내기 전에 확인한다
  assert.match(js, /e\.account === NEEDS_ACCOUNT[\s\S]{0,200}showConfirm/, '내보내기 전 확인이 없다');
});

test('밤 11시부터 새벽 6시 전까지가 야근 시간대다', async () => {
  // 택시 영수증의 결제 시각으로 야근교통비를 고른다(가이드: 오후 11시 이후 퇴근 택시비).
  const js = await (await fetch(BASE + '/app.js')).text();
  const start = js.indexOf('const LATE_NIGHT_FROM');
  const end = js.indexOf('\n\n', start);
  assert.ok(start > 0, 'LATE_NIGHT_FROM을 찾지 못했다');
  const isLateNightTime = new Function(js.slice(start, end) + '; return isLateNightTime;')();
  const cases = [['22:59', false], ['23:00', true], ['23:41', true], ['00:00', true], ['01:12', true],
                 ['05:59', true], ['06:00', false], ['14:05', false], ['', false], [undefined, false]];
  for (const [t, expected] of cases) assert.equal(isLateNightTime(t), expected, `시각 ${t}`);
});

test('숙박비 일비 박 수: 영수증 표기 우선, 없으면 13만 5천원부터 2박으로 추정', async () => {
  // 일비는 숙박 1박당 25,000원이고 숙박비와 박 수가 어긋나면 반려된다.
  // 영수증에 박 수가 없어 금액으로 추정하고, 화면에서 사용자가 고칠 수 있다.
  const js = await (await fetch(BASE + '/app.js')).text();
  const start = js.indexOf('const PER_DIEM=');
  const end = js.indexOf('\n\n', start);
  assert.ok(start > 0, 'PER_DIEM을 찾지 못했다');
  const { estimateNights, isLodgingEntry, nightsFromReceipt, PER_DIEM } = new Function(
    js.slice(start, end) + '; return { estimateNights, isLodgingEntry, nightsFromReceipt, PER_DIEM };')();
  assert.equal(PER_DIEM, 25000);
  // 13만 5천원부터 2박, 그 위로 7만원마다 1박씩 (10만원대 1박이 있어서)
  const cases = [[66853, 1], [70000, 1], [100000, 1], [120000, 1], [134999, 1], [135000, 2], [140000, 2],
                 [204999, 2], [205000, 3], [275000, 4], [30000, 1], [0, 1], [9999999, 30]];
  for (const [amount, nights] of cases) assert.equal(estimateNights(amount), nights, `${amount}원`);
  // 영수증에 박 수·체크인/아웃이 있으면 금액보다 그걸 믿는다 (10만원짜리 1박, 2·3박 한 번에 결제)
  const receipts = [
    ['OO호텔\n객실 디럭스 1박\n합계 100,000원', 1],
    ['스탠다드 2박 140,000원', 2],
    ['1박2일 패키지', 1],
    ['체크인 2026-11-10 15:00\n체크아웃 2026-11-13 11:00\n합계 210,000', 3],
    ['입실일\n2026.11.10\n퇴실일\n2026.11.12', 2],
    ['숙박기간 2026.11.10 ~ 2026.11.11', 1],
    ['CHECK-IN 2026/11/20\nCHECK-OUT 2026/11/22', 2],
    ['OO모텔 숙박\n승인일시 2026-11-10 23:10\n합계 120,000원', 0],
  ];
  for (const [text, nights] of receipts) assert.equal(nightsFromReceipt(text), nights, JSON.stringify(text));
  // 국내출장비 + 적요에 '숙박'일 때만 대상 (일비 전표 자신이나 출장 택시비는 아니다)
  assert.equal(isLodgingEntry('(판)여비교통비-(국내출장비)', '출장 숙박비'), true);
  assert.equal(isLodgingEntry('(판)여비교통비-(국내출장비)', '출장 일비 (2박)'), false);
  assert.equal(isLodgingEntry('(판)여비교통비-(국내출장비)', '영월 출장 택시비'), false);
  assert.equal(isLodgingEntry('(판)여비교통비-(해외출장비)', '호텔 숙박비'), false);
});

test('서비스워커가 자바스크립트로 서빙된다', async () => {
  const res = await fetch(BASE + '/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.match(await res.text(), /addEventListener\('fetch'/);
});

/* ---- 회사 계정(MS365) 로그인 ---- */
const GATEWAY_USERS = {
  linked: { name: '게이트웨이 이름', email: 'API-Test@Example.local', department: '개발' },
  fresh: { name: '신입 사원(New Person)', email: 'new.person@example.local', department: null }
};
const cookieOf = (res, name) => {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    if (pair.startsWith(name + '=') && pair.length > name.length + 1) return pair;
  }
  return '';
};
// 로그인 시작 → (게이트웨이) → 콜백까지. 게이트웨이 화면은 건너뛰고 콜백을 직접 부른다.
async function m365Login(who, { tamperState = false } = {}) {
  const start = await fetch(BASE + '/auth/m365/login', { redirect: 'manual' });
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get('location'));
  assert.equal(to.searchParams.get('service_id'), 'expense-tracker');
  assert.match(to.searchParams.get('dev_callback') || '', /^http:\/\/localhost:\d+\/auth\/m365\/callback$/);
  const state = to.searchParams.get('service_state');
  const sent = tamperState ? 'someone-elses-state' : state;
  const cb = await fetch(`${BASE}/auth/m365/callback?login_code=code-${who}&service_state=${encodeURIComponent(sent)}`,
    { redirect: 'manual', headers: { Cookie: cookieOf(start, 'm365_state') } });
  assert.equal(cb.status, 302);
  return { location: cb.headers.get('location'), handoff: cookieOf(cb, 'm365_handoff') };
}
const exchange = (cookie) => fetch(BASE + '/api/auth/m365/exchange', { method: 'POST', headers: cookie ? { Cookie: cookie } : {} });

test('회사 계정 로그인: state가 다르면 거절한다', async () => {
  const r = await m365Login('linked', { tamperState: true });
  assert.match(r.location, /^\/\?login_error=/);
  assert.equal(r.handoff, '');
});

test('회사 계정 로그인: 기존 계정은 이메일(대소문자 무시)로 연결되고 교환 코드는 1회용이다', async () => {
  const r = await m365Login('linked');
  assert.equal(r.location, '/?m365=1');
  assert.ok(r.handoff);
  const res = await exchange(r.handoff);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.email, 'api-test@example.local'); // 기존 계정 그대로
  assert.equal(data.name, '테스터');                   // 직접 넣은 사원명을 덮어쓰지 않는다
  const list = await api('/api/expenses', { auth: data.token });
  assert.equal(list.status, 200);
  assert.ok(list.json.length > 0, '기존 전표가 보여야 한다');
  // 처음 연결될 때 예전 비밀번호 로그인 토큰은 끊긴다
  assert.equal((await api('/api/expenses', { auth: token })).status, 403);
  // 같은 코드로 두 번 받을 수 없다
  assert.equal((await exchange(r.handoff)).status, 400);
  assert.equal((await exchange('')).status, 400);
});

test('회사 계정 로그인: 처음 오는 사람은 계정을 만들고 이름을 채운다', async () => {
  const r = await m365Login('fresh');
  const data = await (await exchange(r.handoff)).json();
  assert.equal(data.email, 'new.person@example.local');
  assert.equal(data.name, '신입 사원');
  const list = await api('/api/expenses', { auth: data.token });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json, []);
  // 비밀번호 로그인으로는 들어갈 수 없다
  const pw = await api('/api/auth/login', { method: 'POST', body: { email: 'new.person@example.local', password: '!m365' } });
  assert.equal(pw.status, 400);
});
