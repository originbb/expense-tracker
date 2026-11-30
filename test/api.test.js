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
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_FILE = join(ROOT, 'test-api.db');

let server, BASE, token, otherToken;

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
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), TURSO_DATABASE_URL: `file:${DB_FILE}`, TURSO_AUTH_TOKEN: '', JWT_SECRET: 'test-secret-for-api-tests' }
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

test('서비스워커 셸에 app.js와 styles.css가 포함된다', async () => {
  // 빠지면 오프라인에서 껍데기만 뜨고 앱이 죽는다.
  const sw = await (await fetch(BASE + '/sw.js')).text();
  const shell = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
  assert.match(shell, /'\/app\.js'/, 'SHELL에 app.js가 없다');
  assert.match(shell, /'\/styles\.css'/, 'SHELL에 styles.css가 없다');
});

test('서비스워커가 자바스크립트로 서빙된다', async () => {
  const res = await fetch(BASE + '/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.match(await res.text(), /addEventListener\('fetch'/);
});
