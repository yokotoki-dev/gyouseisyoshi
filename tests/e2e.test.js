// ヨコトキ 自動テスト(画面の動き)
// 本物のSupabaseには接続せず、tests/stub-supabase.js のダミーを差し込んで、
// ブラウザ(Playwright)で、主要な操作を、実際に動かして確かめる。
// 画面の中身(DOM)だけを見ているので、コードの整理(関数の名前や構造の変更)をしても、そのまま使える。
//
// 実行:  node tests/e2e.test.js
//   BASELINE=1  既知の不具合のテストが失敗しても、全体の失敗とは数えない(整理前の確認用)
//   APP_FILE=…  テスト対象のアプリのHTMLを変える(既定は、このフォルダの1つ上の app/index.html)
//   WITH_HEADERS=1  vercel.json の配信ヘッダー(CSPなど)を付けて動かし、ブロックされた通信・スクリプトがないかも調べる
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const http = require('http');

const APP = process.env.APP_FILE || path.resolve(__dirname, '../app/index.html');
// サイトの根(LP=index.html、使い方=guide/、利用規約など、app.js・style.css が置かれる場所)。アプリは、その中の app/ にある
const SITE = path.basename(path.dirname(APP)) === 'app' ? path.dirname(path.dirname(APP)) : path.dirname(APP);
const APP_URL = path.basename(path.dirname(APP)) === 'app' ? 'app/' : '';
const STUB = fs.readFileSync(path.resolve(__dirname, 'stub-supabase.js'), 'utf8');
const BASELINE = process.env.BASELINE === '1';
const ONLY = process.env.ONLY || '';

let browser;
let server = null, serverUrl = '';      // WITH_HEADERS=1 のときの、ヘッダー付きの簡易サーバー
const cspViolations = [];
const tests = [];
const info = [];
function test(name, fn) { tests.push({ name, fn, bug: false }); }
function bugTest(name, fn) { tests.push({ name, fn, bug: true }); } // 見つかっている不具合を確かめるテスト

// ── 道具 ──────────────────────────────────────────
const fmt = v => JSON.stringify(v);
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (fmt(a) !== fmt(b)) throw new Error(`${msg || '値が違います'}\n    期待: ${fmt(b)}\n    実際: ${fmt(a)}`); }

const PAGES = ['index.html', 'app/index.html', 'guide/index.html', 'privacy.html', 'terms.html'];   // 配信される、すべてのHTML
const openContexts = [];
async function open(cfg = {}, vp = { width: 390, height: 740 }, desktop = false) {   // desktop: マウスのあるパソコン(既定は、スマホ)
  const ctx = await browser.newContext(desktop ? { viewport: vp } : { viewport: vp, hasTouch: true, isMobile: true });
  openContexts.push(ctx);   // テストが終わったら、まとめて閉じる(溜まると、終盤で重くなる)
  const page = await ctx.newPage();
  page.errors = []; page.dialogs = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('dialog', d => { page.dialogs.push(d.message()); d.accept(); });
  await page.addInitScript(c => { window.__STUB_CONFIG = c; }, cfg);
  // cfg.sessionStorage: ページを開く前に、sessionStorageへ入れておく値(ログインから戻った状態の再現などに使う)
  if (cfg.sessionStorage) await page.addInitScript(s => { for (const [k, v] of Object.entries(s)) sessionStorage.setItem(k, v); }, cfg.sessionStorage);
  await page.route('**/@supabase/supabase-js@*', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  if (server) {
    page.on('console', m => { if (/Content Security Policy|Refused to/.test(m.text())) cspViolations.push(m.text().slice(0, 200)); });
    await page.goto(serverUrl + APP_URL);
  } else {
    await page.goto('file://' + APP);
  }
  await page.waitForSelector('#theme-list .theme-link', { state: 'attached' });   // 一覧が、隠れていても(ログインから戻ってテーマを開いた状態)、描画されていれば良い
  await pause(page, 100);
  return page;
}
const pause = (page, ms = 120) => page.waitForTimeout(ms);
async function waitFor(page, fn, arg, msg) {
  try { await page.waitForFunction(fn, arg, { timeout: 4000 }); }
  catch (e) { throw new Error('待っても、期待した状態になりませんでした: ' + (msg || '')); }
}
async function openTheme(page, title) {
  await page.locator('.theme-link', { hasText: title }).first().click();
  await waitFor(page, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, 'テーマの読み込み');
  await pause(page, 250);
}
// カテゴリの選択欄: ids の分だけ、チェックを付ける(いま付いているものは、いったん、すべて外す)。選択欄は、開いたまま
async function pickCategories(page, ids) {
  await page.evaluate(() => { if (document.getElementById('category-panel').hidden) document.getElementById('category-toggle').click(); });
  await page.evaluate(() => { const b = document.getElementById('category-clear-btn'); if (!b.disabled) b.click(); });
  for (const id of ids) await page.evaluate(i => document.querySelector(`#category-options input[value="${i}"]`).click(), id);
  await pause(page, 200);
}
const categorySummary = p => p.textContent('#category-summary');
const listHeadings = p => p.locator('.category-heading').allTextContents();
// 座標に依存しない、確実なクリック(固定バーが重なっていても、押せる)
const jsClick = (page, sel) => page.evaluate(s => { const el = document.querySelector(s); if (!el) throw new Error('見つかりません: ' + s); el.click(); }, sel);
const dbRows = (page, table, where = {}) => page.evaluate(([t, w]) => window.__db[t].filter(r => Object.keys(w).every(k => r[k] === w[k])), [table, where]);
const qsOf = (page, themeId) => dbRows(page, 'questions', { theme_id: themeId });
const cardSel = id => `#deck .card[data-question-id="${id}"]`;
const bucketSel = id => `.bucket[data-bucket-id="${id}"]`;
const count = (page, sel) => page.locator(sel).count();
async function bucketOrder(page) { return page.evaluate(() => [...document.querySelectorAll('#buckets .bucket')].map(b => b.dataset.bucketId)); }
async function themeKeys(page) { // 一覧の並び順を、短い記号で返す
  const titles = await page.locator('.theme-link-main span:nth-child(2)').allTextContents();
  return titles.map(t => t.includes('直接請求') ? 't1' : t.includes('並べ替え') ? 't2' : t.includes('有料') ? 'paid' : 'weird');
}
async function place(page, qid, bid) { await jsClick(page, cardSel(qid)); await jsClick(page, bucketSel(bid)); await pause(page, 150); }
const noErrors = p => eq(p.errors, [], 'ページでエラーが出ています');
// 仕分け済みカード自身の文字(子要素の、解説の吹き出しの文字は含めない)
const chipTexts = (page, sel) => page.evaluate(s => [...document.querySelectorAll(s)].map(c => c.firstChild.textContent), sel);
// 固定バーの表示が、「バケツ名が1つでも、画面内(バーの上)に完全に見えていない」かどうかと一致しているか
// (境界ぎりぎりの場合は、判定を保留する)。戻り値: {shown, expected} / expected が null なら保留
async function barState(page) {
  return page.evaluate(() => {
    const bar = document.getElementById('bucket-bar');
    const limit = window.innerHeight - bar.offsetHeight;
    let clearlyOut = false, clearlyIn = true;
    document.querySelectorAll('#buckets .bucket-title').forEach(t => {
      const r = t.getBoundingClientRect();
      const margin = Math.min(r.top - 0, limit - r.bottom);   // 画面内なら、正。外なら、負
      if (margin < -4) clearlyOut = true;
      if (margin < 4) clearlyIn = false;
    });
    return { shown: bar.classList.contains('show'), expected: clearlyOut ? true : clearlyIn ? false : null };
  });
}
async function expectBarMatches(page, label) {
  await pause(page, 450);
  const st = await barState(page);
  if (st.expected !== null) eq(st.shown, st.expected, `固定バーの表示が、バケツ名の見え方と合っていません(${label})`);
  return st;
}

// ── テスト ────────────────────────────────────────
test('一覧: カテゴリごとにテーマが並び、有料テーマにだけ鍵が付く', async () => {
  const p = await open();
  eq(await p.locator('.category-heading').allTextContents(), ['憲法', '民法']);
  eq(await count(p, '.theme-link'), 4);
  eq(await count(p, '.theme-link-lock'), 1);
  eq(await count(p, '.theme-link:has(.theme-link-lock)'), 1);
  ok((await p.locator('.theme-link:has(.theme-link-lock)').textContent()).includes('有料テーマ'), '鍵が、有料テーマに付いていません');
  eq(await p.locator('.theme-link-accuracy').first().textContent(), '未挑戦');
  noErrors(p);
});

test('一覧: お知らせの表示/非表示', async () => {
  const a = await open({ announcement: '重要なお知らせです' });
  eq(await a.locator('#announcement').isVisible(), true);
  eq(await a.textContent('#announcement'), '重要なお知らせです');
  const b = await open({});
  eq(await b.locator('#announcement').isVisible(), false);
});

test('一覧画面でログアウトしても、固定バーは出ない(仕分けして、一覧に戻って、ログアウト)', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  eq(await count(p, '#bucket-bar:not([hidden])'), 1, '前提: 問題画面では、バーがあるはず');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  eq(await count(p, '#bucket-bar:not([hidden])'), 0, '一覧に戻ったのに、バーが出ています');
  await p.click('#logout-btn'); await pause(p, 500);                    // ログアウトで、読み込み直しが走る
  eq(await count(p, '#bucket-bar:not([hidden])'), 0, '一覧画面で、ログアウトしたら、バーが出ました');
  eq(await p.evaluate(() => document.body.classList.contains('has-bucket-bar')), false, '一覧画面に、バー用の余白が残っています');
  eq(await p.evaluate(() => document.getElementById('practice-view').hidden), true);
  // 一覧から開き直せば、普通に問題画面が出る
  await openTheme(p, '直接請求');
  eq(await count(p, '#deck .card'), 24);
  noErrors(p);
});

// ドラッグ&ドロップ(PC向け)。ブラウザの実際のドラッグは自動操作しづらいので、同じイベントを順に発生させる
async function dragCardTo(p, questionId, targetSel) {
  return p.evaluate(([qid, sel]) => {
    const dt = new DataTransfer();
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    fire(document.querySelector(`#deck .card[data-question-id="${qid}"]`), 'dragstart');
    const target = document.querySelector(sel);
    fire(target, 'dragenter');
    fire(target, 'dragover');
    const overClass = target.classList.contains('drag-over');   // ドロップ先の強調
    fire(target, 'drop');
    return overClass;
  }, [questionId, targetSel]);
}

test('ドラッグ&ドロップ: バケツ本体にも、画面下の固定バーのボタンにも、ドロップして仕分けできる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const qs = await qsOf(p, 'c1_t1');
  const a = qs.find(q => q.card_text === '請求先は監査委員');

  // バケツ本体へ(正解)
  eq(await dragCardTo(p, a.id, bucketSel(a.answer_bucket_id)), true, 'ドロップ先が強調されていません');
  eq(await count(p, bucketSel(a.answer_bucket_id) + ' .card.sorted'), 1, 'バケツ本体へのドロップで、仕分けできていません');

  // 固定バーのボタンへ(正解)。バーを出すため、下までスクロールしておく
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await pause(p, 300);
  eq(await count(p, '#bucket-bar.show'), 1, '前提: バーが出ているはず');
  const b = qs.find(q => q.id !== a.id && q.answer_bucket_id !== a.answer_bucket_id && !qs.some(o => o.id !== q.id && o.card_text === q.card_text));
  const chipSel = id => `#bucket-bar .bucket-bar-chip[data-bucket-id="${id}"]`;
  eq(await dragCardTo(p, b.id, chipSel(b.answer_bucket_id)), true, 'バーのボタンが強調されていません');
  eq(await count(p, bucketSel(b.answer_bucket_id) + ' .card.sorted'), 1, 'バーのボタンへのドロップで、仕分けできていません');
  eq(await count(p, '#bucket-bar .drag-over'), 0, 'ドロップのあとも、強調が残っています');

  // バーのボタンへ(不正解)。カードは残り、バーのボタンが揺れる
  const c = qs.find(q => q.id !== a.id && q.id !== b.id && !qs.some(o => o.id !== q.id && o.card_text === q.card_text));
  const wrongB = (await dbRows(p, 'buckets', { theme_id: 'c1_t1' })).map(x => x.id).find(id => id !== c.answer_bucket_id);
  await dragCardTo(p, c.id, chipSel(wrongB)); await pause(p, 200);
  eq(await count(p, `#deck .card[data-question-id="${c.id}"]`), 1, '不正解なのに、カードが消えました');
  eq(await count(p, '#bucket-bar .wrong-flash'), 1);

  // 解答ログ: 3回とも、保存されている
  const logs = await dbRows(p, 'user_answer_logs', { theme_id: 'c1_t1' });
  eq(logs.length, 3);
  eq(logs.filter(l => l.is_correct).length, 2);
  noErrors(p);
});


// ── 検索 ──────────────────────────────────────────
const doSearch = async (p, text) => { await p.fill('#search-input', text); await p.press('#search-input', 'Enter'); await pause(p, 250); };
const listTitles = p => p.locator('.theme-link-main span:nth-child(2)').allTextContents();
const hitTexts = p => p.locator('.theme-link-hit').allTextContents();
const searchStatus = p => p.evaluate(() => { const e = document.getElementById('search-status'); return e.hidden ? '' : e.textContent; });

test('検索: ヒットしたテーマだけが並び、内訳(カード・解説の数)が出る。全角でも同じ結果', async () => {
  const p = await open();
  eq(await count(p, '#search-input'), 1);
  eq(await searchStatus(p), '', '検索前は、案内を出さない');
  await doSearch(p, '50分の1');
  eq(await listTitles(p), ['直接請求']);
  eq(await hitTexts(p), ['ヒット: カード2・解説2']);
  ok((await searchStatus(p)).includes('「50分の1」: 1件のテーマがヒット'), await searchStatus(p));
  await doSearch(p, '５０分の１');
  eq(await listTitles(p), ['直接請求'], '全角でも、同じ結果になるはず');
  noErrors(p);
});

test('検索: 複数の語(半角・全角スペース)は、全部が含まれるテーマだけ。別のカードでもよい', async () => {
  const p = await open();
  await doSearch(p, '50分の1 監査委員');                       // 別々のカードにある
  eq(await listTitles(p), ['直接請求']);
  await doSearch(p, '50分の1　監査委員');                      // 全角スペース
  eq(await listTitles(p), ['直接請求']);
  await doSearch(p, '50分の1 第1条');                          // 別々のテーマにある
  eq(await count(p, '.theme-link'), 0);
  eq(await p.textContent('#theme-list'), '該当するテーマが見つかりません');
  ok((await searchStatus(p)).includes('0件'), await searchStatus(p));
});

test('検索: 1文字だけでは検索せず、案内を出す(一覧は、絞り込まない)。消せば、元の一覧に戻る', async () => {
  const p = await open();
  const before = await p.evaluate(() => window.__calls.rpc || 0);
  await doSearch(p, '法');
  eq(await searchStatus(p), '2文字以上のキーワードを入力してください');
  eq(await count(p, '.theme-link'), 4);
  eq(await p.evaluate(() => window.__calls.rpc || 0), before, '1文字で、検索を呼んでいます');
  await doSearch(p, '50分の1');
  eq(await count(p, '.theme-link'), 1);
  await doSearch(p, '');
  eq(await count(p, '.theme-link'), 4); eq(await count(p, '.theme-link-hit'), 0); eq(await searchStatus(p), '');
  await doSearch(p, '50分の1');
  await p.press('#search-input', 'Escape'); await pause(p, 200);
  eq(await p.inputValue('#search-input'), '', 'Escapeで、入力が消えるはず'); eq(await count(p, '.theme-link'), 4);
});

test('検索: 入力して少し待てば、Enterを押さなくても検索される(1回だけ)。変換の途中では検索しない', async () => {
  const p = await open();
  await p.fill('#search-input', '50分の1'); await pause(p, 700);
  eq(await count(p, '.theme-link'), 1);
  eq(await p.evaluate(() => window.__calls.rpc), 1, '呼び出しの回数');
  // 日本語の変換の途中(isComposing)は、検索しない。確定(compositionend)で、検索する
  const r = await p.evaluate(async () => {
    const el = document.getElementById('search-input'); const n0 = window.__calls.rpc;
    el.value = '解説'; el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    await new Promise(r => setTimeout(r, 600));
    const during = window.__calls.rpc - n0;
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await new Promise(r => setTimeout(r, 600));
    return { during, after: window.__calls.rpc - n0 };
  });
  eq(r, { during: 0, after: 1 });
});

const memoIcons = p => p.locator('.theme-link-memo').count();
const memoIconTitles = p => p.evaluate(() => [...document.querySelectorAll('.theme-link')].filter(l => l.querySelector('.theme-link-memo')).map(l => l.querySelector('.theme-link-main span:nth-child(2)').textContent));

test('メモのアイコン: 一覧で、メモのあるテーマだけに「📝」が出る。未ログインでは出ない', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: 'メモ' } });
  eq(await memoIconTitles(p), ['直接請求']);
  eq(await p.locator('.theme-link-memo').first().getAttribute('title'), 'メモあり');
  eq(await p.locator('.theme-link-memo').first().textContent(), '📝');
  const a = await open({ notes: { c1_t1: 'メモ' } });
  eq(await memoIcons(a), 0);
  noErrors(p); noErrors(a);
});

test('メモのアイコン: メモを書いて一覧へ戻ると出る(書いた直後でも)。削除すると消える', async () => {
  const p = await open({ loggedIn: true });
  eq(await memoIcons(p), 0);
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 100);
  await p.evaluate(() => { window.__noteDelayMs = 300; });   // 保存に時間がかかる通信を、再現する
  await p.type('#memo-textarea', 'すぐ戻る');                 // 自動保存より前に、一覧へ戻る
  await p.click('#back-to-list-btn'); await pause(p, 900);
  eq(await memoIconTitles(p), ['直接請求']);
  await p.evaluate(() => { window.__noteDelayMs = 0; });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await p.click('#memo-delete-btn'); await p.click('#memo-delete-yes'); await pause(p, 300);
  await p.click('#back-to-list-btn'); await pause(p, 400);
  eq(await memoIcons(p), 0, '削除したのに、アイコンが残っています');
});

test('メモあり: 絞り込みボタンで、メモのあるテーマだけが並ぶ。「すべて」で戻る。未ログインでは、何も出ない', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: 'メモ' }, bookmarks: ['c1_t2'] });
  eq((await listTitles(p)).length, 4);
  await p.click('.filter-btn[data-filter="memo"]'); await pause(p, 200);
  eq(await listTitles(p), ['直接請求']);
  eq(await p.evaluate(() => document.querySelector('.filter-btn[data-filter="memo"]').classList.contains('active')), true);
  eq(await p.evaluate(() => document.querySelector('.filter-btn[data-filter="bookmark"]').classList.contains('active')), false, '同時に、ブックマークは選ばれないはず');
  await p.click('.filter-btn[data-filter="bookmark"]'); await pause(p, 200);
  eq(await listTitles(p), ['条文の並べ替え']);
  await p.click('.filter-btn[data-filter="all"]'); await pause(p, 200);
  eq((await listTitles(p)).length, 4);
  const a = await open({ notes: { c1_t1: 'メモ' } });
  await a.click('.filter-btn[data-filter="memo"]'); await pause(a, 200);
  eq(await count(a, '.theme-link'), 0); eq(await count(a, '.list-empty'), 1);
  noErrors(p); noErrors(a);
});

test('メモあり: スマホの幅(360px)でも、絞り込みボタン(未購入は「無料のみ」も含めて4つ)が、折り返さずに収まる', async () => {
  for (const [cfg, n] of [[{ loggedIn: true }, 4], [{ loggedIn: true, premium: true }, 3]]) {
    const p = await open(cfg);
    await p.setViewportSize({ width: 360, height: 700 }); await pause(p, 200);
    const r = await p.evaluate(() => [...document.querySelectorAll('.list-filters .filter-btn')].filter(b => b.offsetParent !== null).map(b => ({ h: b.getBoundingClientRect().height, over: b.scrollWidth > b.clientWidth, right: b.getBoundingClientRect().right })));
    eq(r.length, n);
    r.forEach(b => { ok(b.h < 44, '文字が折り返して、ボタンが高くなっています: ' + JSON.stringify(r)); ok(!b.over && b.right <= 360, '横にはみ出しています: ' + JSON.stringify(r)); });
  }
});

test('メモあり: 検索・カテゴリと組み合わせられる。開いたテーマの「次へ」は、メモのあるテーマの中だけ', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '語呂 ゴロアワセ', c1_t2: '別のメモ' } });
  await p.click('.filter-btn[data-filter="memo"]'); await pause(p, 200);
  eq((await listTitles(p)).length, 2);
  await doSearch(p, 'ゴロアワセ');
  eq(await listTitles(p), ['直接請求'], '検索との組み合わせ');
  await doSearch(p, '');
  eq((await listTitles(p)).length, 2);
  await openTheme(p, '直接請求');
  const crumbs = ['憲法 › 条文の並べ替え', '憲法 › 直接請求', '憲法 › 条文の並べ替え'];   // メモのない3つ目のテーマは、飛ばす
  for (const c of crumbs) {
    await p.click('#next-theme-btn');
    await waitFor(p, t => document.getElementById('theme-breadcrumb').textContent === t, c, 'パンくず: ' + c);
  }
  await p.click('#back-to-list-btn'); await pause(p, 400);
  eq((await listTitles(p)).length, 2, '一覧に戻っても、絞り込みが残るはず');
});

test('検索(メモ): 自分のメモの言葉でも、そのテーマがヒットする。内訳に「メモ」が出て、ほかの場所と組み合わせてもよい', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '語呂合わせ: ゴロアワセ' } });
  await doSearch(p, 'ゴロアワセ');
  eq(await listTitles(p), ['直接請求']);
  eq(await hitTexts(p), ['ヒット: メモ']);
  await doSearch(p, 'ゴロアワセ 50分の1');
  eq(await listTitles(p), ['直接請求']);
  eq(await hitTexts(p), ['ヒット: カード2・解説2・メモ']);
  await doSearch(p, 'ｺﾞﾛｱﾜｾ');
  eq(await listTitles(p), ['直接請求'], '半角でも、同じ結果になるはず');
  noErrors(p);
});

test('検索(メモ): メモの強調(**)をまたいでも、ヒットする', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '語呂は**ゴロ**アワセ' } });
  await doSearch(p, 'ゴロアワセ');
  eq(await listTitles(p), ['直接請求']);
  eq(await hitTexts(p), ['ヒット: メモ']);
  noErrors(p);
});

test('検索(ポイント): ポイントの言葉でも、そのテーマがヒットする。内訳に「ポイント」が出る。強調の記号「**」は、無視して探す。ほかの場所と組み合わせてもよい', async () => {
  const p = await open({ tips: { c1_t1: 'ここがヒミツノコツです。\n\n取消し**訴訟**の期間と、**ヒ**ミツ' } });
  await doSearch(p, 'ヒミツノコツ');
  eq(await listTitles(p), ['直接請求']);
  eq(await hitTexts(p), ['ヒット: ポイント']);
  await doSearch(p, '取消し訴訟');
  eq(await listTitles(p), ['直接請求'], '「**」をまたいでも、ヒットするはず');
  eq(await hitTexts(p), ['ヒット: ポイント']);
  await doSearch(p, 'ヒミツノコツ 50分の1');
  eq(await hitTexts(p), ['ヒット: カード2・解説2・ポイント'], '別の場所の言葉との組み合わせ');
  await doSearch(p, '＊＊');
  eq(await listTitles(p), [], '「**」そのものでは、ヒットしない');
  noErrors(p);
});

test('検索(ポイント): 未購入は、有料テーマのポイントに、ヒットしない(案内に「ポイント」と出る)。購入済みは、ヒットする。無料のテーマのポイントは、未購入・未ログインでもヒットする', async () => {
  const tips = { c1_t1: '無料のヒミツ', c2_t1: '有料のゴクヒ' };
  const p = await open({ tips });
  await doSearch(p, 'ヒミツ');
  eq(await listTitles(p), ['直接請求']); eq(await hitTexts(p), ['ヒット: ポイント']);
  await doSearch(p, 'ゴクヒ');
  eq(await count(p, '.theme-link'), 0, '未購入で、有料のポイントが検索できています');
  ok((await searchStatus(p)).includes('カード・解説・ポイントの本文は、購入後に検索できます'), await searchStatus(p));
  const q = await open({ loggedIn: true, premium: true, tips });
  await doSearch(q, 'ゴクヒ');
  eq(await listTitles(q), ['有料テーマ']); eq(await hitTexts(q), ['ヒット: ポイント']);
  ok(!(await searchStatus(q)).includes('購入後'), '購入済みに、案内が出ています');
  noErrors(p);
});

test('検索(メモ): 未ログインでは、メモは対象外。メモを消せば、検索にも出なくなる', async () => {
  const a = await open({ notes: { c1_t1: '語呂合わせ: ゴロアワセ' } });
  await doSearch(a, 'ゴロアワセ');
  eq(await listTitles(a), []);
  const b = await open({ loggedIn: true, notes: { c1_t1: '消すメモ: カリソメ' } });
  await doSearch(b, 'カリソメ');
  eq(await listTitles(b), ['直接請求']);
  await b.fill('#search-input', ''); await b.press('#search-input', 'Enter'); await pause(b, 200);
  await openTheme(b, '直接請求');
  await b.click('#memo-toggle'); await b.click('#memo-delete-btn'); await b.click('#memo-delete-yes'); await pause(b, 300);
  await b.click('#back-to-list-btn'); await pause(b, 300);
  await doSearch(b, 'カリソメ');
  eq(await listTitles(b), []);
});

test('検索: 遅れて届いた古い検索の結果は、捨てる(新しい検索の結果が、残る)', async () => {
  const p = await open();
  await p.evaluate(() => { window.__searchDelayMs = [600, 0]; });
  await p.fill('#search-input', '請求先'); await p.press('#search-input', 'Enter');   // 1回目: 遅い(直接請求がヒット)
  await p.fill('#search-input', '第1条'); await p.press('#search-input', 'Enter');    // 2回目: すぐ(条文の並べ替えがヒット)
  await pause(p, 1000);
  eq(await listTitles(p), ['条文の並べ替え'], '古い結果で、上書きされました');
  ok((await searchStatus(p)).includes('「第1条」'), await searchStatus(p));
});

test('検索: カード本文のヒットでも、そのカードの答え(バケツ名)は、一覧に出さない', async () => {
  const p = await open();
  await doSearch(p, '監査委員');
  eq(await hitTexts(p), ['ヒット: カード1・解説1']);
  ok(!(await p.textContent('#theme-list')).includes('事務監査請求'), 'カードの答えのバケツ名が、出ています');
});

test('検索: バケツ名・テーマ名にもヒットする。記号入りの名前でも、そのまま表示され、スクリプトは動かない', async () => {
  const p = await open();
  await doSearch(p, '事務監査');
  eq(await hitTexts(p), ['ヒット: バケツ1・解説4']);   // 事務監査請求のバケツ(1)と、その中の4枚の解説
  await doSearch(p, '太字');
  eq(await listTitles(p), ['<b>太字</b>と"引用"']);
  ok((await hitTexts(p))[0].startsWith('ヒット: テーマ名・バケツ1'), (await hitTexts(p))[0]);
  eq(await p.evaluate(() => window.__xss), undefined);
  noErrors(p);
});

test('検索: カテゴリ・ブックマークの絞り込みと、組み合わせられる', async () => {
  const p = await open({ loggedIn: true, bookmarks: ['c1_t2'] });
  await doSearch(p, '解説');                                   // 憲法の3テーマ(有料カテゴリのカードは、未購入には見えない)
  eq((await listTitles(p)).length, 3);
  await p.click('.filter-btn[data-filter="bookmark"]'); await pause(p, 200);
  eq(await listTitles(p), ['条文の並べ替え'], 'ブックマークの中だけに、絞られるはず');
  ok((await searchStatus(p)).includes('1件のテーマがヒット'), await searchStatus(p));
  await p.click('.filter-btn[data-filter="all"]'); await pause(p, 100);
  await pickCategories(p, ['c2']);
  eq(await count(p, '.theme-link'), 0, 'カテゴリを変えると、ヒットしたテーマも、そのカテゴリの分だけ');
  await pickCategories(p, ['c1']);
  eq((await listTitles(p)).length, 3);
});

test('検索: 並べ替えとも組み合わせられる', async () => {
  const logs = [{ theme_id: 'c1_t1', is_correct: true, answered_at: '2026-10-05T12:00:00Z' }, { theme_id: 'c1_t2', is_correct: false, answered_at: '2026-10-06T12:00:00Z' }];
  const p = await open({ loggedIn: true, logs });
  await doSearch(p, '解説');
  await pickSort(p, '#sort-toggle-btn');       // 正答率が低い順
  const titles = await listTitles(p);
  eq(titles.length, 3);
  eq(titles.indexOf('条文の並べ替え') < titles.indexOf('直接請求'), true, '正答率の低い順(0% → 100%)に、並ぶはず');
});

test('検索(権限): 未購入は、有料テーマのカード本文に、ヒットしない(案内が出る)。テーマ名にはヒットし、鍵が付く。購入済みは、本文にもヒットする', async () => {
  const p = await open();
  await doSearch(p, '有料カード');
  eq(await count(p, '.theme-link'), 0, '未購入で、有料のカード本文が検索できています');
  ok((await searchStatus(p)).includes('購入後に検索できます'), await searchStatus(p));
  await doSearch(p, '有料テーマ');
  eq(await listTitles(p), ['有料テーマ']); eq(await hitTexts(p), ['ヒット: テーマ名']); eq(await count(p, '.theme-link-lock'), 1);
  const q = await open({ loggedIn: true, premium: true });
  await doSearch(q, '有料カード');
  eq(await listTitles(q), ['有料テーマ']); eq(await hitTexts(q), ['ヒット: カード2・解説2']);
  ok(!(await searchStatus(q)).includes('購入後'), '購入済みに、案内が出ています');
});

test('検索(案内): 「購入後に検索できます」は、鍵の付いたテーマが、絞り込みの範囲にあるときだけ出す(有料テーマが無い・無料カテゴリだけ・「無料のみ」では、出さない)', async () => {
  const has = async p => (await searchStatus(p)).includes('購入後に検索できます');
  const p = await open();                                      // 無料カテゴリ(憲法)+ 有料カテゴリ(民法・鍵付きテーマ1つ)
  await doSearch(p, '解説');
  eq(await has(p), true, '鍵付きテーマがあるのに、案内が出ていません');
  await pickCategories(p, ['c1']);                             // 無料カテゴリだけに絞る
  eq(await has(p), false, '無料カテゴリだけに絞っているのに、案内が出ています');
  eq(await listTitles(p) .then(t => t.length > 0), true);
  await pickCategories(p, ['c1', 'c2']);                       // 有料カテゴリも含める
  eq(await has(p), true, '有料カテゴリを含めたら、案内が出るはず');
  await p.click('#filter-free-btn'); await pause(p, 250);      // 「無料のみ」
  eq(await has(p), false, '「無料のみ」で、案内が出ています');
  const q = await open({ freeThemes: ['c2_t1'] });             // 鍵付きのテーマが、1つも無い(有料カテゴリの中も、お試しで無料)
  await doSearch(q, '解説');
  eq(await count(q, '.theme-link-lock'), 0);
  eq(await has(q), false, '鍵付きテーマが無いのに、案内が出ています');
  eq((await searchStatus(q)).includes('件のテーマがヒット'), true, '件数の表示は、出るはず');
  noErrors(p); noErrors(q);
});

test('検索: 失敗したときは、案内を出し、一覧は、そのまま使える', async () => {
  const p = await open({ searchError: true });
  await doSearch(p, '請求');
  eq(await searchStatus(p), '検索に失敗しました。時間をおいて、もう一度お試しください');
  eq(await count(p, '.theme-link'), 4);
});

test('検索: ヒットしたテーマを開き、「次のテーマへ」は、ヒットの範囲内だけを巡回する。一覧に戻っても、検索は残る', async () => {
  const p = await open();
  await doSearch(p, '解説');                                   // 憲法の3テーマがヒット(民法の有料テーマは、ヒットしない)
  await openTheme(p, '直接請求');
  const crumbs = ['憲法 › 条文の並べ替え', '憲法 › <b>太字</b>と"引用"', '憲法 › 直接請求', '憲法 › 条文の並べ替え'];   // 有料テーマを飛ばして、1周する
  for (const c of crumbs) {
    await p.click('#next-theme-btn');
    await waitFor(p, t => document.getElementById('theme-breadcrumb').textContent === t, c, 'パンくず: ' + c);
  }
  await p.click('#back-to-list-btn'); await pause(p, 300);
  eq(await p.inputValue('#search-input'), '解説', '検索欄の文字が、消えています');
  eq((await listTitles(p)).length, 3, '一覧に戻ると、検索の絞り込みが、消えています');
});


// ── メモ ──────────────────────────────────────────
const memoWrites = p => p.evaluate(() => window.__noteWrites);
const noteRow = (p, themeId) => dbRows(p, 'user_theme_notes', { theme_id: themeId });
const memoVisible = p => p.locator('#memo').isVisible();
const memoBodyVisible = p => p.locator('#memo-body').isVisible();

test('メモ: 未ログインでは、書けない(ログインの案内だけ)。ログイン済みなら、最初は閉じていて、メモの欄が出る', async () => {
  const a = await open();
  await openTheme(a, '直接請求');
  eq(await memoVisible(a), true); eq(await memoBodyVisible(a), false, '最初は、閉じているはず');
  await a.click('#memo-toggle'); await pause(a, 150);
  eq(await a.textContent('#memo-view'), 'ログインすると自分専用の学習用のメモを残すことができます');
  eq(await a.locator('#memo-edit-btn').isVisible(), false); eq(await a.locator('#memo-textarea').isVisible(), false);
  eq(await memoWrites(a), []);
  const b = await open({ loggedIn: true });
  await openTheme(b, '直接請求');
  eq(await memoBodyVisible(b), false); eq(await b.locator('#memo-badge').isVisible(), false);
  noErrors(a); noErrors(b);
});

test('メモ: 開くと、そのまま書ける。少し待つと自動で保存され、「完了」でURLがリンクになる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await p.locator('#memo-textarea').isVisible(), true, '書いたことのないメモは、開いたら、書ける状態になるはず');
  eq(await p.evaluate(() => document.activeElement.id), 'memo-textarea', '入力欄に、カーソルがあるはず');
  await p.type('#memo-textarea', '要点: 50分の1\nhttps://example.com/law?id=1 を参照'); await pause(p, 1200);
  eq((await noteRow(p, 'c1_t1'))[0].body, '要点: 50分の1\nhttps://example.com/law?id=1 を参照', '自動で、保存されていません');
  eq(await p.textContent('#memo-status'), '保存しました');
  await p.click('#memo-done-btn'); await pause(p, 200);
  eq(await p.locator('#memo-textarea').isVisible(), false);
  eq(await count(p, '#memo-view a'), 1);
  const a = p.locator('#memo-view a');
  eq(await a.getAttribute('href'), 'https://example.com/law?id=1'); eq(await a.getAttribute('target'), '_blank');
  eq((await a.getAttribute('rel')).split(' ').sort(), ['noopener', 'noreferrer']);
  ok((await p.textContent('#memo-view')).includes('要点: 50分の1'), '文字が、表示されていません');
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('memo-view')).whiteSpace), 'pre-wrap', '改行が、保たれるはず');
  await p.click('#memo-toggle'); await pause(p, 100);
  eq(await p.locator('#memo-badge').isVisible(), true, '閉じたあとに、「あり」の印が出るはず');
  noErrors(p);
});

test('メモ: 「完了」が画面の下の端にあっても、押した瞬間に、画面下のバーが重ならず、押せる', async () => {
  const p = await open({ loggedIn: true }, { width: 390, height: 640 });   // 低めの画面(フォントなどの違いに関わらず、「完了」がバーの位置に来る)
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  await p.type('#memo-textarea', '下の端で押す'); await pause(p, 200);
  // 「完了」ボタンが、画面の一番下(バーが出る場所)に来るまで、画面を動かす
  await p.evaluate(() => {
    const r = document.getElementById('memo-done-btn').getBoundingClientRect();
    window.scrollBy(0, r.top + r.height / 2 - (window.innerHeight - 40));
  });
  await pause(p, 250);
  const pos = await p.evaluate(() => { const r = document.getElementById('memo-done-btn').getBoundingClientRect(); return { y: r.top + r.height / 2, h: window.innerHeight, ta: document.body.classList.contains('memo-editing') }; });
  ok(pos.y > pos.h - 100, `「完了」を画面の下の端に置けていません(y=${Math.round(pos.y)} / 高さ${pos.h})`);
  eq(pos.ta, true, '入力中は、バーを隠しているはず');
  // 実際の指に近い、少し長めの押し方(押している途中で、入力欄のカーソルが外れ、画面下のバーが出てくる)
  const box = await p.locator('#memo-done-btn').boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.down(); await pause(p, 250); await p.mouse.up(); await pause(p, 300);
  eq(await p.locator('#memo-textarea').isVisible(), false, '「完了」を押したのに、編集が終わっていません(バーがボタンに重なった)');
  eq(await count(p, '#bucket-bar:not([hidden])') <= 1, true);
  noErrors(p);
});

// ── 文字のコピー(パソコン) ──
const selectedText = p => p.evaluate(() => String(window.getSelection()));
const DESKTOP = { width: 1100, height: 800 };
test('コピー(パソコン): 仕分け済みカードの解説は、クリックしても閉じず、選んでコピーできる', async () => {
  const p = await open({}, DESKTOP, true);
  await openTheme(p, '直接請求');
  await p.click('#mode-toggle-btn'); await pause(p, 300);   // 閲覧モード(全カードが仕分け済み)
  ok(await p.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches), 'このテストは、マウスのある環境で動かす必要があります');
  const chip = p.locator('#buckets .card.sorted').first();
  eq(await chip.evaluate(e => getComputedStyle(e).userSelect), 'text', '仕分け済みカードの文字が、選べません');
  await chip.click(); await pause(p, 250);
  const bubble = p.locator('.explanation-bubble:not(.incorrect)');
  eq(await bubble.count(), 1);
  eq(await bubble.evaluate(e => getComputedStyle(e).userSelect), 'text', '解説の文字が、選べません');
  const text = await bubble.textContent();
  await bubble.click({ clickCount: 3 }); await pause(p, 250);   // 3回クリック = 段落を全部選ぶ
  eq(await bubble.count(), 1, '解説の中をクリックしたら、閉じてしまいました');
  eq((await selectedText(p)).trim(), text.trim(), '解説の文字を、選べていません');
  noErrors(p);
});
test('コピー(パソコン): 仕分け済みカードの文字を、ドラッグで選んでも、解説は開閉せず、選択が残る', async () => {
  const p = await open({}, DESKTOP, true);
  await openTheme(p, '直接請求');
  await p.click('#mode-toggle-btn'); await pause(p, 300);
  const chip = p.locator('#buckets .card.sorted').first();
  const box = await chip.boundingBox();
  await p.mouse.move(box.x + 4, box.y + box.height / 2); await p.mouse.down();
  await p.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 8 }); await p.mouse.up(); await pause(p, 250);
  ok((await selectedText(p)).trim().length > 0, 'カードの文字を、ドラッグで選べていません');
  eq(await count(p, '.explanation-bubble'), 0, '文字を選んだだけなのに、解説が開きました');
  // 普通のクリックは、今までどおり、解説の開閉
  await chip.click(); await pause(p, 200);
  eq(await count(p, '.explanation-bubble'), 1);
  await chip.click(); await pause(p, 200);
  eq(await count(p, '.explanation-bubble'), 0);
  noErrors(p);
});
test('コピー(パソコン): 不正解の解説(未仕分けカードの中)も、ドラッグで選べ、カードはドラッグされない', async () => {
  const p = await open({}, DESKTOP, true);
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(p, q.id, 'c1_t1_b0');
  const bubble = p.locator('.explanation-bubble.incorrect');
  eq(await bubble.count(), 1);
  eq(await bubble.evaluate(e => getComputedStyle(e).userSelect), 'text');
  await pause(p, 500);   // 吹き出しが、出て、位置を整え終わるまで待つ
  await bubble.evaluate(e => e.scrollIntoView({ block: 'center' })); await pause(p, 300);   // 画面の真ん中へ(カードの位置は、毎回違う)
  const box = await bubble.boundingBox();
  await p.mouse.move(box.x + 16, box.y + 16); await p.mouse.down();
  await p.mouse.move(box.x + box.width - 16, box.y + box.height - 12, { steps: 10 }); await p.mouse.up(); await pause(p, 250);
  ok((await selectedText(p)).trim().length > 0, '不正解の解説の文字を、選べていません');
  eq(await count(p, '.explanation-bubble.incorrect'), 1, '文字を選んだら、解説が閉じました');
  // 選ぶとき、吹き出しの外までマウスを動かして離しても、解説は閉じず、選んだ文字も消えない
  await p.evaluate(() => getSelection().removeAllRanges());   // 選択が残っていると、選んだ文字をつかむ操作になってしまう
  await p.mouse.move(box.x + 16, box.y + 16); await p.mouse.down();
  await p.mouse.move(2, box.y + 20, { steps: 10 }); await p.mouse.up(); await pause(p, 250);   // ページ左端の、何もない余白で離す
  eq(await count(p, '.explanation-bubble.incorrect'), 1, '吹き出しの外でマウスを離したら、解説が閉じました');
  // (離した場所が、選べないカードの上だと、ブラウザが選択を外すことがある。ここでは、アプリが閉じないことだけを見る)
  eq(await p.evaluate(() => document.querySelector('#deck .card').draggable), true, '押し終わったら、カードは、またドラッグできるはず');
  noErrors(p);
});
test('コピー: 未仕分けのカードは、ドラッグで仕分けるため、文字は選べないまま。スマホでは、解説の文字も今のまま', async () => {
  const d = await open({}, DESKTOP, true);
  await openTheme(d, '直接請求');
  const card = d.locator('#deck .card').first();
  eq(await card.evaluate(e => getComputedStyle(e).userSelect), 'none');
  eq(await card.evaluate(e => e.draggable), true);
  const m = await open();   // スマホ
  await openTheme(m, '直接請求');
  await m.click('#mode-toggle-btn'); await pause(m, 300);
  eq(await m.locator('#buckets .card.sorted').first().evaluate(e => getComputedStyle(e).userSelect), 'none', 'スマホでは、今までどおりのはず');
  await jsClick(m, '#buckets .card.sorted'); await pause(m, 250);
  eq(await count(m, '.explanation-bubble'), 1);
  await m.locator('.explanation-bubble').tap(); await pause(m, 250);
  eq(await count(m, '.explanation-bubble'), 0, 'スマホでは、解説をタップすると閉じる、今までの動きのはず');
  noErrors(d); noErrors(m);
});

test('メモ: 保存済みのメモは、開くと読み込まれ、編集して保存し直せる。テーマごとに別のメモ', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '最初のメモ https://example.com/a' } });
  await openTheme(p, '直接請求');
  eq(await p.locator('#memo-badge').isVisible(), true);
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await p.locator('#memo-textarea').isVisible(), false, '書いてあるメモは、まず、閲覧で出るはず(誤って書き換えないため)');
  eq(await count(p, '#memo-view a'), 1);
  await p.click('#memo-edit-btn'); await pause(p, 100);
  eq(await p.inputValue('#memo-textarea'), '最初のメモ https://example.com/a');
  await p.fill('#memo-textarea', '書き直し'); await p.click('#memo-done-btn'); await pause(p, 300);
  eq((await noteRow(p, 'c1_t1'))[0].body, '書き直し');
  eq((await noteRow(p, 'c1_t1')).length, 1, '同じテーマの行が、増えています');
  // 別のテーマには、別のメモ(メモ欄は、閉じた状態から始まる)
  await p.click('#next-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.includes('条文の並べ替え'), null, '次のテーマ');
  await pause(p, 200);
  eq(await memoBodyVisible(p), false, 'テーマを移ったら、閉じているはず');
  await p.click('#memo-toggle'); await pause(p, 150);
  ok((await p.textContent('#memo-view')).includes('まだメモはありません'), await p.textContent('#memo-view'));
  eq(await p.locator('#memo-badge').isVisible(), false);
});

test('メモ: 開いたまま一覧へ戻り、同じテーマを開き直すと、メモ欄は閉じている。文言も確認', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: 'あるメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await memoBodyVisible(p), true);
  await p.click('#memo-edit-btn');
  eq(await p.getAttribute('#memo-textarea', 'placeholder'), '学習用のメモを残すことができます');
  await p.click('#memo-done-btn');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '直接請求');
  eq(await memoBodyVisible(p), false, '閉じているはず');
  eq(await p.getAttribute('#memo-toggle', 'aria-expanded'), 'false');
  eq(await p.locator('#memo-badge').isVisible(), true, '「あり」の印は、閉じていても出るはず');
});

test('メモ: リンクにするのは、http・httpsのURLだけ。HTMLや、スクリプトは動かない', async () => {
  const body = '<img src=x onerror="window.__xss=1"> javascript:alert(1) ftp://a.example\nhttps://example.com/a、続きの文 <b>太字</b>';
  const p = await open({ loggedIn: true, notes: { c1_t1: body } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await count(p, '#memo-view a'), 1);
  eq(await p.locator('#memo-view a').getAttribute('href'), 'https://example.com/a', '日本語の手前で、URLが終わるはず');
  eq(await count(p, '#memo-view img'), 0); eq(await count(p, '#memo-view b'), 0);
  eq(await p.evaluate(() => window.__xss), undefined);
  eq(await p.textContent('#memo-view'), body, '書いた文字が、そのまま見えるはず');
  noErrors(p);
});

const selectIn = (p, a, b) => p.evaluate(([x, y]) => { const t = document.getElementById('memo-textarea'); t.focus(); t.setSelectionRange(x, y); }, [a, b]);

test('メモの強調(表示): **で囲んだ部分が、強調(太字+蛍光ペン風の下線)になる。強調の中のURLも、リンクのまま。閉じていない**は、そのまま文字', async () => {
  const body = '前**強調A**後\n**https://example.com/x**を見る\n閉じない**記号\n<b>**太</b>**';
  const p = await open({ loggedIn: true, notes: { c1_t1: body } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await count(p, '#memo-view strong'), 3);
  eq(await p.locator('#memo-view strong').first().textContent(), '強調A');
  eq(await count(p, '#memo-view strong a'), 1, 'URLが、強調の中で、リンクになっていません');
  eq(await p.locator('#memo-view strong a').getAttribute('href'), 'https://example.com/x');
  eq(await count(p, '#memo-view b'), 0, 'HTMLが、解釈されました');
  eq(await p.textContent('#memo-view'), '前強調A後\nhttps://example.com/xを見る\n閉じない**記号\n<b>太</b>', '強調の記号(**)だけが消えて、ほかの文字は、そのまま見えるはず');
  const st = await p.evaluate(() => { const c = getComputedStyle(document.querySelector('#memo-view strong')); return { w: c.fontWeight, bg: c.backgroundImage }; });
  eq(st.w, '700'); ok(st.bg.includes('linear-gradient'), '蛍光ペン風の下線が、付いていません: ' + st.bg);
  await p.click('#memo-edit-btn'); await pause(p, 100);
  eq(await p.inputValue('#memo-textarea'), body, '編集では、**つきの元の文字が見えるはず(書き換わっていない)');
  noErrors(p);
});

test('メモの強調(ボタン): 文字を選んで「強調」を押すと**で囲まれ、入力欄のカーソルは外れない。保存され、完了で強調表示になる。もう一度押すと外れる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  ok((await p.textContent('.memo-hint')).includes('**'), '説明の文が、見えるはず');
  await p.type('#memo-textarea', '法令違反なら無効です');
  await selectIn(p, 0, 4);
  await p.evaluate(() => { window.__blurs = 0; document.getElementById('memo-textarea').addEventListener('blur', () => { window.__blurs++; }); });
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);
  eq(await p.evaluate(() => window.__blurs), 0, 'ボタンを押した瞬間に、入力欄のカーソルが外れました(スマホでキーボードが、一度閉じます)');
  eq(await p.inputValue('#memo-textarea'), '**法令違反**なら無効です');
  eq(await p.evaluate(() => document.activeElement.id), 'memo-textarea', 'ボタンを押して、入力欄のカーソルが外れました(スマホでキーボードが閉じます)');
  eq(await p.evaluate(() => { const t = document.getElementById('memo-textarea'); return [t.selectionStart, t.selectionEnd]; }), [0, 8], '囲んだ文字が、選ばれたままのはず');
  eq(await p.textContent('#memo-count'), '14 / 5000', '文字数の表示が、更新されるはず');
  await pause(p, 1100);
  eq((await noteRow(p, 'c1_t1'))[0].body, '**法令違反**なら無効です', '自動で、保存されるはず');
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);   // もう一度 → 外れる
  eq(await p.inputValue('#memo-textarea'), '法令違反なら無効です');
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);   // もう一度 → また囲まれる
  await p.click('#memo-done-btn'); await pause(p, 200);
  eq(await p.locator('#memo-view strong').textContent(), '法令違反');
  noErrors(p);
});

test('メモの強調(ボタン): 文字を選んでいないときは、何もせず、案内だけ出す。文字数の上限を超えるときも、書き換えない', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  await p.fill('#memo-textarea', 'あいう');
  await selectIn(p, 1, 1);
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);
  eq(await p.inputValue('#memo-textarea'), 'あいう');
  eq(await p.textContent('#memo-status'), '強調したい文字を、先に選んでください');
  const long = 'あ'.repeat(4999);
  await p.fill('#memo-textarea', long);
  await selectIn(p, 0, 2);
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);
  eq((await p.inputValue('#memo-textarea')).length, 4999, '上限(5000文字)を超える書き換えが、行われました');
  ok((await p.textContent('#memo-status')).includes('上限'), await p.textContent('#memo-status'));
  await selectIn(p, 0, 1);   // 1文字だけ選んでも、囲むと +4 文字になり、上限を超える
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);
  eq((await p.inputValue('#memo-textarea')).length, 4999);
  await p.fill('#memo-textarea', 'あ'.repeat(4996));   // ちょうど5000文字になるなら、囲める
  await selectIn(p, 0, 2);
  await p.tap('#memo-emphasis-btn'); await pause(p, 100);
  eq((await p.inputValue('#memo-textarea')).length, 5000, 'ちょうど上限の5000文字になる強調が、できません');
  eq(await p.textContent('#memo-count'), '5000 / 5000');
  noErrors(p);
});

test('メモ: 全部消して空にしても、自動では消えない。保存済みの内容が残る', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '消えてはいけないメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await p.click('#memo-edit-btn');
  await p.fill('#memo-textarea', ''); await pause(p, 1300);          // 自動保存の待ち時間を、過ぎるまで待つ
  ok((await p.textContent('#memo-status')).includes('空のままでは保存されません'), await p.textContent('#memo-status'));
  eq((await noteRow(p, 'c1_t1'))[0].body, '消えてはいけないメモ');
  await p.fill('#memo-textarea', '  \n '); await p.click('#memo-done-btn'); await pause(p, 400);   // 空白だけで「完了」しても同じ
  eq((await noteRow(p, 'c1_t1'))[0].body, '消えてはいけないメモ');
  eq(await memoWrites(p), [], '何も書き込まれていないはず');
  ok((await p.textContent('#memo-view')).includes('消えてはいけないメモ'), '閲覧の表示は、元のメモに戻るはず');
  eq(await p.locator('#memo-badge').isVisible(), true);
});

test('メモ: 一覧へ戻る・次のテーマへ移るときも、空の入力で、メモを消さない', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '残すメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await p.click('#memo-edit-btn');
  await p.fill('#memo-textarea', '');
  await p.click('#back-to-list-btn'); await pause(p, 500);
  eq((await noteRow(p, 'c1_t1'))[0].body, '残すメモ');
  eq(await memoWrites(p), []);
});

test('メモ: 削除は「削除」ボタンから。確認で「やめる」なら消えず、「削除する」で消える', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '消すメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 150);
  eq(await p.locator('#memo-delete-btn').isVisible(), true);
  await p.click('#memo-delete-btn'); await pause(p, 100);
  eq(await p.locator('#memo-delete-confirm').isVisible(), true);
  ok((await p.textContent('#memo-delete-confirm')).includes('元に戻せません'));
  eq(await p.locator('#memo-edit-btn').isVisible(), false, '確認中は、ほかのボタンを出さない');
  await p.click('#memo-delete-cancel'); await pause(p, 100);
  eq(await p.locator('#memo-delete-confirm').isVisible(), false);
  eq((await noteRow(p, 'c1_t1'))[0].body, '消すメモ'); eq(await memoWrites(p), []);
  await p.click('#memo-delete-btn'); await p.click('#memo-delete-yes'); await pause(p, 400);
  eq((await noteRow(p, 'c1_t1')).length, 0);
  eq(await memoWrites(p), [{ op: 'delete', theme_id: 'c1_t1' }]);
  eq(await p.textContent('#memo-status'), '削除しました');
  eq(await p.locator('#memo-badge').isVisible(), false);
  eq(await p.locator('#memo-delete-btn').isVisible(), false, 'メモがなければ、削除ボタンは出ないはず');
  ok((await p.textContent('#memo-view')).includes('まだメモはありません'));
});

test('メモ: 保存済みのメモがないときは、削除ボタンを出さない。保存すると出る', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: 'あるメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await p.click('#memo-delete-btn');
  await p.evaluate(() => document.getElementById('memo-edit-btn').click());   // 確認中は押せないが、念のため
  await pause(p, 100);
  const q = await open({ loggedIn: true });
  await openTheme(q, '直接請求');
  await q.click('#memo-toggle'); await pause(q, 100);
  eq(await q.locator('#memo-delete-btn').isVisible(), false);
  await q.type('#memo-textarea', '新規'); await q.click('#memo-done-btn'); await pause(q, 400);
  eq(await q.locator('#memo-delete-btn').isVisible(), true, '保存後は、出るはず');
});

test('メモ: 削除に失敗したら、メモは消えずに残り、表示も元に戻る', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '消えなかったメモ' } });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await p.evaluate(() => { window.__noteFail = true; });
  await p.click('#memo-delete-btn'); await p.click('#memo-delete-yes'); await pause(p, 400);
  ok((await p.textContent('#memo-status')).includes('削除できませんでした'), await p.textContent('#memo-status'));
  ok((await p.textContent('#memo-view')).includes('消えなかったメモ'), '表示が空になっています');
  eq((await noteRow(p, 'c1_t1'))[0].body, '消えなかったメモ');
  eq(await p.locator('#memo-badge').isVisible(), true);
});

test('メモ: 入力した直後に、次のテーマへ移っても、一覧に戻っても、書いたメモは、失われない', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 100);
  await p.type('#memo-textarea', 'すぐ移動する');         // 自動保存の待ち時間(約1秒)より前に、移動する
  await p.click('#next-theme-btn'); await pause(p, 400);
  eq((await noteRow(p, 'c1_t1'))[0].body, 'すぐ移動する', '次のテーマへ移るときに、保存されていません');
  eq((await noteRow(p, 'c1_t2')).length, 0, '別のテーマに、書かれています');
  await p.click('#memo-toggle'); await pause(p, 100);     // 次のテーマでは、閉じた状態から始まる
  await p.type('#memo-textarea', '一覧へ戻る前のメモ');
  await p.click('#back-to-list-btn'); await pause(p, 400);
  eq((await noteRow(p, 'c1_t2'))[0].body, '一覧へ戻る前のメモ', '一覧へ戻るときに、保存されていません');
});

test('メモ: 同じ内容を、二重に保存しない(入力の直後に「完了」を押しても、1回だけ)', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 100);
  await p.type('#memo-textarea', '二重にしない'); await p.click('#memo-done-btn'); await pause(p, 1300);
  eq((await memoWrites(p)).length, 1, JSON.stringify(await memoWrites(p)));
});

test('メモ: 保存に失敗したら、案内と「再試行」が出て、入力は残る。通信が戻れば、再試行で保存できる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 100);
  await p.evaluate(() => { window.__noteFail = true; });
  await p.type('#memo-textarea', '通信が切れている間のメモ'); await pause(p, 1200);
  ok((await p.textContent('#memo-status')).includes('保存できませんでした'), await p.textContent('#memo-status'));
  eq(await p.locator('#memo-retry-btn').isVisible(), true);
  eq(await p.inputValue('#memo-textarea'), '通信が切れている間のメモ', '入力が、消えています');
  eq((await noteRow(p, 'c1_t1')).length, 0);
  await p.evaluate(() => { window.__noteFail = false; });
  await p.click('#memo-retry-btn'); await pause(p, 400);
  eq((await noteRow(p, 'c1_t1'))[0].body, '通信が切れている間のメモ');
  eq(await p.textContent('#memo-status'), '保存しました'); eq(await p.locator('#memo-retry-btn').isVisible(), false);
});

test('メモ: 読み込みに失敗したときは、編集させない(空のまま上書きして、元のメモを消さないため)', async () => {
  const p = await open({ loggedIn: true, notes: { c1_t1: '大事なメモ' }, noteLoadError: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 200);
  eq(await p.locator('#memo-edit-btn').isVisible(), false); eq(await p.locator('#memo-textarea').isVisible(), false);
  ok((await p.textContent('#memo-status')).includes('読み込めませんでした'), await p.textContent('#memo-status'));
  eq(await memoWrites(p), []);
  eq((await noteRow(p, 'c1_t1'))[0].body, '大事なメモ', '元のメモが、変わっています');
});

test('メモ: 有料テーマがロックされている間は、メモの欄を出さない。一覧画面にも出ない', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '有料テーマ');
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await memoVisible(p), false);
  await p.click('#back-to-list-btn'); await pause(p, 200);
  eq(await memoVisible(p), false);
  const q = await open({ loggedIn: true, premium: true });
  await openTheme(q, '有料テーマ');
  eq(await memoVisible(q), true, '購入済みなら、メモが出るはず');
});

test('メモ: 入力欄にカーソルが残っていても、入力欄が画面の外へスクロールされたら、下部のバケツ(固定バー)が出る', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 200);       // 空のメモ → すぐ入力できる状態(カーソルあり)
  eq(await p.evaluate(() => document.activeElement.id), 'memo-textarea');
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await pause(p, 500);
  eq(await p.evaluate(() => document.activeElement.id), 'memo-textarea', '前提: カーソルは、残ったまま');
  eq(await p.evaluate(() => { const r = document.getElementById('memo-textarea').getBoundingClientRect(); return r.bottom < 0 || r.top > innerHeight; }), true, '前提: 入力欄は、画面の外');
  eq(await count(p, '#bucket-bar.show'), 1, '下までスクロールしたのに、バーが出ていません');
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('bucket-bar')).display !== 'none'), true, 'バーが、隠れたままです');
  // 入力欄が見える位置へ戻ると、また隠れる(キーボードと重ならないように)
  await p.evaluate(() => window.scrollTo(0, 0)); await pause(p, 500);
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('bucket-bar')).display === 'none' || document.getElementById('bucket-bar').hidden), true, '入力欄が見えているのに、バーが出ています');
});

test('メモ: 入力中は、画面下の固定バーを隠す(スマホのキーボードと重ならないように)。文字数の上限は5,000', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#memo-toggle'); await pause(p, 100);
  eq(await p.evaluate(() => document.body.classList.contains('memo-editing')), true);
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('bucket-bar')).display === 'none' || document.getElementById('bucket-bar').hidden), true, '入力中は、バーが見えないはず');
  eq(await p.getAttribute('#memo-textarea', 'maxlength'), '5000');
  await p.fill('#memo-textarea', 'あいう'); eq(await p.textContent('#memo-count'), '3 / 5000');
  await p.click('#memo-done-btn'); await pause(p, 200);
  eq(await p.evaluate(() => document.body.classList.contains('memo-editing')), false, '完了で、元に戻るはず');
});

test('ログイン表示: 未ログインはGoogleログイン、ログイン中はログアウトが出る', async () => {
  const a = await open();
  eq(await count(a, '#google-login-btn'), 1);
  await a.click('#google-login-btn'); await pause(a);
  eq(await a.evaluate(() => window.__oauthCalled), true, 'Googleログインが呼ばれていません');
  const b = await open({ loggedIn: true });
  ok((await b.textContent('#auth-area')).includes('ログイン中'), 'ログイン中の表示がありません');
  await b.click('#logout-btn'); await pause(b, 300);
  eq(await count(b, '#google-login-btn'), 1, 'ログアウト後に、ログインボタンが出ていません');
});

test('ログイン表示: マウスを乗せるとメールアドレスが出る(title)。クリックで画面にも出し、もう一度で隠す。ログアウトで、出しっぱなしにならない', async () => {
  const p = await open({ loggedIn: true });
  eq(await p.getAttribute('#auth-who', 'title'), 'test@example.com');
  eq(await p.locator('#auth-email').isVisible(), false, '最初は、画面に出さない');
  await p.click('#auth-who'); await pause(p, 100);
  eq(await p.locator('#auth-email').isVisible(), true);
  eq(await p.textContent('#auth-email'), 'test@example.com');
  eq(await p.getAttribute('#auth-who', 'aria-expanded'), 'true');
  await p.click('#auth-who'); await pause(p, 100);
  eq(await p.locator('#auth-email').isVisible(), false, 'もう一度で、隠れる');
  eq(await p.getAttribute('#auth-who', 'aria-expanded'), 'false');
  await p.click('#auth-who'); await pause(p, 100);
  await p.evaluate(() => window.__fireAuthChange && window.__fireAuthChange());   // トークンの自動確認などで描き直されても、出したまま
  await pause(p, 100);
  eq(await p.locator('#auth-email').isVisible(), true, '描き直しても、出したままのはず');
  await p.click('#logout-btn'); await pause(p, 300);
  eq(await count(p, '#google-login-btn'), 1);
  noErrors(p);
});

test('ログイン表示: メールアドレスは、HTMLとして解釈されない(タグを含んでいても、文字として出る)', async () => {
  const p = await open({ loggedIn: true, userEmail: '<img src=x onerror="window.__xss=1">@example.com' });
  await p.click('#auth-who'); await pause(p, 150);
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq(await p.textContent('#auth-email'), '<img src=x onerror="window.__xss=1">@example.com');
  eq(await count(p, '#auth-email img'), 0);
});

test('テーマを開く: 初期状態(カード24枚・バケツ6個・仕分けモード)', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  eq(await count(p, '#deck .card'), 24);
  eq(await count(p, '#buckets .bucket'), 6);
  eq(await p.textContent('#theme-breadcrumb'), '憲法 › 直接請求');
  ok((await p.textContent('#theme-instruction')).includes('カードを仕分けましょう'), '指示文がありません');
  eq(await p.textContent('#mode-badge'), '✏️ 仕分け中');
  noErrors(p);
});

test('固定バー: バケツが3個で、名前が全部見えているテーマでは、出ない', async () => {
  const p = await open();
  await openTheme(p, '条文の並べ替え');
  await pause(p, 400);
  eq(await count(p, '#bucket-bar.show'), 0);
  eq(await count(p, '#bucket-bar .bucket-bar-chip'), 3);
  noErrors(p);
});

test('カード→バケツ(正解): バケツに入り、解説の吹き出しが出る', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(p, q.id, q.answer_bucket_id);
  eq(await count(p, '#deck .card'), 23);
  eq(await chipTexts(p, bucketSel(q.answer_bucket_id) + ' .card.sorted'), ['請求先は監査委員']);
  eq(await p.locator('.explanation-bubble:not(.incorrect)').textContent(), q.explanation);
  eq(await count(p, '.card.selected'), 0);
  noErrors(p);
});

test('カード→バケツ(不正解): カードは残り、赤い吹き出しとバケツの揺れが出る', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(p, q.id, 'c1_t1_b0');
  eq(await count(p, '#deck .card'), 24);
  eq(await count(p, '#deck .card.selected'), 1, '不正解のあとも、カードの選択が残るはずです');
  eq(await p.locator('.explanation-bubble.incorrect').textContent(), q.explanation);
  eq(await count(p, bucketSel('c1_t1_b0') + '.wrong-flash'), 1);
  eq(await p.locator(bucketSel('c1_t1_b0') + ' .bucket-wrong-label').textContent(), '✕ 違います');
  noErrors(p);
});

test('バケツ→カード: バケツの選択が続き、連続して仕分けできる', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  const qs = (await qsOf(p, 'c1_t1')).filter(x => x.answer_bucket_id === 'c1_t1_b1');
  await jsClick(p, bucketSel('c1_t1_b1'));
  eq(await count(p, bucketSel('c1_t1_b1') + '.selected'), 1);
  await jsClick(p, cardSel(qs[0].id)); await pause(p);
  await jsClick(p, cardSel(qs[1].id)); await pause(p);
  eq(await count(p, bucketSel('c1_t1_b1') + ' .card.sorted'), 2);
  eq(await count(p, bucketSel('c1_t1_b1') + '.selected'), 1, 'バケツの選択が、解除されています');
  const other = (await qsOf(p, 'c1_t1')).find(x => x.answer_bucket_id === 'c1_t1_b0');
  await jsClick(p, cardSel(other.id)); await pause(p);
  eq(await count(p, bucketSel('c1_t1_b1') + ' .card.sorted'), 2, '間違いは、バケツに入らないはずです');
  eq(await count(p, '.explanation-bubble.incorrect'), 1);
  eq(await count(p, bucketSel('c1_t1_b1') + '.selected'), 1);
  eq(await count(p, '.card.selected'), 0, 'バケツを選んでいるときの間違いで、カードまで選択されています(両方の選択が、残ります)');
  noErrors(p);
});

test('バケツ→カードで間違えたあと: 選択はバケツだけ。そのバケツを押し直すと、判定されずに選択が外れる。別のバケツを押すと、判定されずに選択が移る', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const wrong = (await qsOf(p, 'c1_t1')).find(x => x.answer_bucket_id === 'c1_t1_b0');
  const logCount = () => dbRows(p, 'user_answer_logs').then(r => r.length);
  await jsClick(p, bucketSel('c1_t1_b1'));
  await jsClick(p, cardSel(wrong.id)); await pause(p, 250);   // 間違い
  eq(await logCount(), 1);
  eq(await count(p, '.card.selected'), 0);
  eq(await count(p, '.bucket.selected'), 1);
  eq(await count(p, '.explanation-bubble.incorrect'), 1);
  await jsClick(p, bucketSel('c1_t1_b1')); await pause(p, 250);   // 選択を外すつもりで、同じバケツを押す
  eq(await count(p, '.bucket.selected'), 0, 'バケツの選択が、外れていません');
  eq(await count(p, '.explanation-bubble-wrap.incorrect'), 0, '選択を外したのに、「違います」の解説が残っています');
  eq(await logCount(), 1, '選択を外す操作が、不正解として、記録されました');
  eq(await count(p, '#deck .card'), 24);
  await jsClick(p, bucketSel('c1_t1_b1')); await pause(p, 100);
  await jsClick(p, bucketSel('c1_t1_b2')); await pause(p, 250);   // 選択を移すつもりで、別のバケツを押す
  eq(await count(p, '.bucket.selected'), 1);
  eq(await count(p, bucketSel('c1_t1_b2') + '.selected'), 1, '選択が、別のバケツに移っていません');
  eq(await logCount(), 1, '選択を移す操作が、解答として、記録されました');
  eq(await count(p, '#deck .card'), 24);
  noErrors(p);
});

test('バケツ→カードで間違えたあと: 同じバケツを選び直して、正しいカードを押せば、続けて仕分けできる。間違えたカードを、正しいバケツで仕分け直せる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const qs = await qsOf(p, 'c1_t1');
  const wrong = qs.find(x => x.answer_bucket_id === 'c1_t1_b0');
  const right = qs.find(x => x.answer_bucket_id === 'c1_t1_b1');
  await jsClick(p, bucketSel('c1_t1_b1'));
  await jsClick(p, cardSel(wrong.id)); await pause(p, 250);   // 間違い(バケツの選択は残る)
  await jsClick(p, cardSel(right.id)); await pause(p, 250);   // そのまま、正しいカード → 正解
  eq(await count(p, bucketSel('c1_t1_b1') + ' .card.sorted'), 1);
  await jsClick(p, bucketSel('c1_t1_b1')); await pause(p, 100);   // 選択を外す
  await jsClick(p, bucketSel('c1_t1_b0')); await pause(p, 100);   // 間違えたカードの、正しいバケツを選ぶ
  await jsClick(p, cardSel(wrong.id)); await pause(p, 250);
  eq(await count(p, bucketSel('c1_t1_b0') + ' .card.sorted'), 1, '間違えたカードを、正しいバケツで、仕分け直せません');
  eq((await dbRows(p, 'user_answer_logs')).map(l => l.is_correct), [false, true, true]);
  noErrors(p);
});

test('選択を外しても、正解の解説は閉じない(仕分け済みのカードに付いた学習内容のため)', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const right = (await qsOf(p, 'c1_t1')).find(x => x.answer_bucket_id === 'c1_t1_b1');
  await jsClick(p, bucketSel('c1_t1_b1'));
  await jsClick(p, cardSel(right.id)); await pause(p, 250);   // 正解
  eq(await count(p, '.explanation-bubble-wrap'), 1);
  eq(await count(p, '.explanation-bubble-wrap.incorrect'), 0);
  await jsClick(p, bucketSel('c1_t1_b1')); await pause(p, 250);   // 選択を外す
  eq(await count(p, '.bucket.selected'), 0);
  eq(await count(p, '.explanation-bubble-wrap'), 1, '選択を外したら、正解の解説まで閉じました');
  noErrors(p);
});

test('カード→バケツで間違えたあと: 選択はカードだけ。そのカードを押し直すと、判定されずに選択が外れる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(p, q.id, 'c1_t1_b0');   // 間違い
  eq(await count(p, '.card.selected'), 1);
  eq(await count(p, '.bucket.selected'), 0, 'カードを先に選んだのに、バケツも選択されています');
  eq(await count(p, '.explanation-bubble.incorrect'), 1);
  await jsClick(p, cardSel(q.id)); await pause(p, 250);   // 選択を外すつもりで、同じカードを押す
  eq(await count(p, '.card.selected'), 0, 'カードの選択が、外れていません');
  eq(await count(p, '.explanation-bubble-wrap.incorrect'), 0, '選択を外したのに、「違います」の解説が残っています');
  eq((await dbRows(p, 'user_answer_logs')).length, 1, '選択を外す操作が、解答として、記録されました');
  noErrors(p);
});

test('選択の解除: 同じカードを押し直す/何もない所を押すと解除される', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  const id = (await qsOf(p, 'c1_t1'))[0].id;
  await jsClick(p, cardSel(id)); eq(await count(p, '.card.selected'), 1);
  await jsClick(p, cardSel(id)); eq(await count(p, '.card.selected'), 0, '押し直しで解除されません');
  await jsClick(p, cardSel(id)); eq(await count(p, '.card.selected'), 1);
  await p.locator('header h1').click(); await pause(p);
  eq(await count(p, '.card.selected'), 0, '何もない所を押しても、解除されません');
  await jsClick(p, bucketSel('c1_t1_b2')); eq(await count(p, '.bucket.selected'), 1);
  await jsClick(p, bucketSel('c1_t1_b2')); eq(await count(p, '.bucket.selected'), 0, 'バケツの押し直しで解除されません');
});

test('同じ文言のカード: 別のバケツに入れ分けられ、同じバケツに2枚目は入らない', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const TEXT = '請求先は選挙管理委員会';
  const same = (await qsOf(p, 'c1_t1')).filter(x => x.card_text === TEXT); // b2・b3・b4用の3枚
  eq(same.map(x => x.answer_bucket_id).sort(), ['c1_t1_b2', 'c1_t1_b3', 'c1_t1_b4']);
  const idOf = b => same.find(x => x.answer_bucket_id === b).id;
  const sameDeck = async () => p.locator('#deck .card', { hasText: TEXT }).count();
  const clickFirstSame = async () => p.evaluate(t => { [...document.querySelectorAll('#deck .card')].find(c => c.textContent === t).click(); }, TEXT);

  await clickFirstSame(); await jsClick(p, bucketSel('c1_t1_b3')); await pause(p);
  eq(await sameDeck(), 2, '1枚目が、b3に入っていません');
  eq(await count(p, bucketSel('c1_t1_b3') + ' .card.sorted'), 1);

  await clickFirstSame(); await jsClick(p, bucketSel('c1_t1_b3')); await pause(p);   // 2枚目を、同じバケツへ → 不正解
  eq(await sameDeck(), 2, '同じバケツへの2枚目が、入ってしまいました');
  ok((await p.locator('.explanation-bubble.incorrect').textContent()).includes('すでにこのバケツに入っています'), '「すでに入っています」の案内がありません');

  await jsClick(p, bucketSel('c1_t1_b2')); await pause(p);   // 選択中のまま、正しいバケツへ → 正解
  eq(await sameDeck(), 1);
  eq(await count(p, bucketSel('c1_t1_b2') + ' .card.sorted'), 1);

  await clickFirstSame(); await jsClick(p, bucketSel('c1_t1_b0')); await pause(p);   // 入らないバケツへ → 共通の案内
  ok((await p.locator('.explanation-bubble.incorrect').textContent()).includes('このバケツには入りません'), '共通の案内がありません');
  await jsClick(p, bucketSel('c1_t1_b4')); await pause(p);
  eq(await sameDeck(), 0);

  const logs = await dbRows(p, 'user_answer_logs');
  eq(logs.map(l => l.is_correct), [true, false, true, false, true]);
  eq([logs[0].question_id, logs[2].question_id, logs[4].question_id], [idOf('c1_t1_b3'), idOf('c1_t1_b2'), idOf('c1_t1_b4')], '解答ログのカードが、実際に正解にしたカードになっていません');
  noErrors(p);
});

test('解答ログ: ログイン中だけ保存され、未ログインでもエラーにならない', async () => {
  const a = await open({ loggedIn: true });
  await openTheme(a, '直接請求');
  const q = (await qsOf(a, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(a, q.id, 'c1_t1_b0');                          // 間違い(カードは選択されたまま残る)
  await jsClick(a, bucketSel(q.answer_bucket_id)); await pause(a, 250);   // そのまま、正しいバケツへ
  const logs = await dbRows(a, 'user_answer_logs');
  eq(logs.map(l => [l.theme_id, l.question_id, l.selected_bucket_id, l.is_correct]),
    [['c1_t1', q.id, 'c1_t1_b0', false], ['c1_t1', q.id, q.answer_bucket_id, true]]);
  const b = await open({});
  await openTheme(b, '直接請求');
  await place(b, q.id, q.answer_bucket_id);
  eq((await dbRows(b, 'user_answer_logs')).length, 0);
  noErrors(b);
});

test('一覧: 正答率の表示と、3種類の並べ替え', async () => {
  const logs = [];
  for (let i = 0; i < 10; i++) logs.push({ theme_id: 'c1_t1', is_correct: i < 8, answered_at: '2026-10-05T12:00:00Z' });
  for (let i = 0; i < 4; i++) logs.push({ theme_id: 'c1_t2', is_correct: i < 1, answered_at: '2026-10-10T12:00:00Z' });
  const p = await open({ loggedIn: true, logs });
  const rightOf = async k => p.locator('.theme-link', { hasText: k }).locator('.theme-link-accuracy').textContent();
  eq(await rightOf('直接請求'), '正答率 80%');
  eq(await rightOf('条文の並べ替え'), '正答率 25%');
  eq(await themeKeys(p), ['t1', 't2', 'weird', 'paid']);

  await pickSort(p, '#sort-toggle-btn');       // 正答率が低い順(未挑戦が先頭)
  eq(await themeKeys(p), ['weird', 'paid', 't2', 't1']);
  await pickSort(p, '#sort-none-btn');                     // 「テーマ順」を選ぶと、元の順
  eq(await themeKeys(p), ['t1', 't2', 'weird', 'paid']);

  await pickSort(p, '#sort-by-date-btn');      // 最終回答日が古い順
  eq(await themeKeys(p), ['weird', 'paid', 't1', 't2']);
  eq(await rightOf('直接請求'), '26/10/5に回答');
  noErrors(p);
});

test('閲覧モード: 全カードが仕分け済みで、バケツ名は伏せてあり、タップで開く', async () => {
  const p = await open();
  await p.click('#list-mode-toggle-btn');
  eq(await p.textContent('#list-mode-badge'), '👁 閲覧中');
  await openTheme(p, '直接請求');
  eq(await count(p, '#buckets .bucket-title.masked'), 6);
  eq(await p.locator('#buckets .bucket-title').first().textContent(), 'タップで表示');
  eq(await count(p, '#buckets .card.sorted'), 24);
  eq(await count(p, '#deck .card'), 0);
  eq(await count(p, '#bucket-bar:not([hidden])'), 0, '閲覧モードでは、固定バーは出さないはずです');
  await jsClick(p, '#buckets .bucket-title.masked');
  const bucketTitles = (await dbRows(p, 'buckets', { theme_id: 'c1_t1' })).map(b => b.title);
  ok(bucketTitles.includes(await p.locator('#buckets .bucket-title:not(.masked)').first().textContent()), '伏せた名前が、元の名前に戻りません');
  await jsClick(p, '#buckets .card.sorted');
  eq(await count(p, '.explanation-bubble:not(.incorrect)'), 1, '仕分け済みカードを押しても、解説が出ません');
  await jsClick(p, '#buckets .card.sorted');
  eq(await count(p, '.explanation-bubble'), 0, 'もう一度押しても、吹き出しが閉じません');
  await p.click('#mode-toggle-btn'); await pause(p, 300);   // 問題画面で、仕分けモードへ
  eq(await count(p, '#deck .card'), 24);
  eq(await count(p, '#buckets .card.sorted'), 0);
  eq(await p.textContent('#mode-badge'), '✏️ 仕分け中');
  noErrors(p);
});

test('シャッフル: 対応するテーマだけが入れ替わり、順序型は固定。仕分け済みも消えない', async () => {
  const p = await open();
  await p.click('#list-shuffle-toggle-btn');
  eq(await p.textContent('#list-shuffle-toggle-btn'), '🔀 バケツシャッフルON');
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    await openTheme(p, '直接請求');
    const order = await bucketOrder(p);
    eq([...order].sort(), ['c1_t1_b0', 'c1_t1_b1', 'c1_t1_b2', 'c1_t1_b3', 'c1_t1_b4', 'c1_t1_b5'], 'バケツの集合が変わっています');
    eq(await p.evaluate(() => [...document.querySelectorAll('#bucket-bar .bucket-bar-chip')].map(b => b.dataset.bucketId)), order, '固定バーの並びが、バケツと違います');
    seen.add(order.join(','));
    await p.click('#back-to-list-btn'); await pause(p, 150);
  }
  ok(seen.size > 1, '8回開いても、並びが一度も変わりません');
  for (let i = 0; i < 3; i++) {
    await openTheme(p, '条文の並べ替え');
    eq(await bucketOrder(p), ['c1_t2_b0', 'c1_t2_b1', 'c1_t2_b2'], '順序型の並びが、変わっています');
    await p.click('#back-to-list-btn'); await pause(p, 150);
  }
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1'))[0];
  await place(p, q.id, q.answer_bucket_id);
  await p.click('#shuffle-toggle-btn'); await pause(p, 400);   // 問題画面でシャッフルをOFFに
  eq(await bucketOrder(p), ['c1_t1_b0', 'c1_t1_b1', 'c1_t1_b2', 'c1_t1_b3', 'c1_t1_b4', 'c1_t1_b5'], 'OFFにしても、元の並びに戻りません');
  eq(await count(p, '#buckets .card.sorted'), 1, 'シャッフルの切替で、仕分け済みのカードが消えました');
  noErrors(p);
});

test('固定バー: 下へスクロールすると出て、バーのボタンで仕分け・解説・間違いの知らせが動く', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  await expectBarMatches(p, '先頭');
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await pause(p, 500);
  eq(await count(p, '#bucket-bar.show'), 1, '下へスクロールしても、固定バーが出ません');
  eq(await count(p, '#bucket-bar .bucket-bar-chip'), 6);
  const barH = await p.evaluate(() => document.getElementById('bucket-bar').offsetHeight);

  // 実際の操作と同じように、「いま画面に見えている」カードを選ぶ(画面の外のカードは、押せないため)
  const qid = await p.evaluate(() => {
    const bar = document.getElementById('bucket-bar').offsetHeight;
    const c = [...document.querySelectorAll('#deck .card')].find(c => { const r = c.getBoundingClientRect(); return r.top > 60 && r.bottom < window.innerHeight - bar - 60; });
    return c && c.dataset.questionId;
  });
  ok(qid, '画面内に見えているカードがありません');
  const all = await qsOf(p, 'c1_t1');
  const q = all.find(x => x.id === qid);
  // 同じ文言のカードが入るバケツは、「正解」になってしまうので、間違いに使うバケツから除く
  const wrongB = (await dbRows(p, 'buckets', { theme_id: 'c1_t1' })).map(b => b.id)
    .find(b => b !== q.answer_bucket_id && !all.some(x => x.answer_bucket_id === b && x.card_text === q.card_text));
  await p.locator(cardSel(q.id)).click(); await pause(p, 100);
  const chip = id => p.locator(`.bucket-bar-chip[data-bucket-id="${id}"]`);
  await chip(wrongB).click(); await pause(p, 200);                 // 間違い(バーから)
  eq(await count(p, '.bucket-bar-chip.wrong-flash'), 1);
  eq(await chip(wrongB).textContent(), '✕ 違います');
  eq(await count(p, bucketSel(wrongB) + '.wrong-flash'), 1);
  const ib = await p.locator('.explanation-bubble.incorrect').boundingBox();
  const vh = await p.evaluate(() => window.innerHeight);
  ok(ib && ib.y >= 0 && ib.y + ib.height <= vh - barH + 1, '赤い吹き出しが、画面の外か、固定バーの下に隠れています');

  await chip(q.answer_bucket_id).click(); await pause(p, 250);     // 正解(バーから)
  eq(await count(p, bucketSel(q.answer_bucket_id) + ' .card.sorted'), 1);
  const bb = await p.locator('#bucket-bar .explanation-bubble').boundingBox();
  eq(await p.locator('#bucket-bar .explanation-bubble').textContent(), q.explanation, '正解の解説が、バーから出ていません');
  ok(bb && bb.x >= 0 && bb.x + bb.width <= 390 && bb.y >= 0, 'バーから出た吹き出しが、画面の外にはみ出しています');

  const next = (await qsOf(p, 'c1_t1')).filter(x => x.answer_bucket_id === 'c1_t1_b1' && x.id !== q.id);   // q は、すでに仕分け済み
  await chip('c1_t1_b1').click(); await pause(p);                  // バケツ→カード(バーでバケツを選ぶ)
  eq(await count(p, '.bucket-bar-chip.selected'), 1);
  eq(await count(p, bucketSel('c1_t1_b1') + '.selected'), 1);
  await jsClick(p, cardSel(next[0].id)); await pause(p);
  eq(await count(p, bucketSel('c1_t1_b1') + ' .card.sorted'), q.answer_bucket_id === 'c1_t1_b1' ? 2 : 1);   // 最初のカードも同じバケツなら2枚
  eq(await count(p, '.bucket-bar-chip.selected'), 1, '連続して仕分けるため、バケツの選択が残るはずです');
  await chip('c1_t1_b1').click(); await pause(p);                  // もう一度押すと、選択を解除
  eq(await count(p, '.bucket-bar-chip.selected'), 0);

  for (const y of [0, 250, 500]) {                                // 途中の位置でも、見え方と、バーの出入りが合っている
    await p.evaluate(v => window.scrollTo(0, v), y);
    await expectBarMatches(p, 'スクロール位置 ' + y);
  }
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await pause(p, 400);
  await p.click('#back-to-list-btn'); await pause(p);
  eq(await count(p, '#bucket-bar:not([hidden])'), 0, '一覧画面に、固定バーが残っています');
  noErrors(p);
});

test('有料テーマ: 未購入はロック、解除コードで開く、購入済みは最初から開く', async () => {
  const a = await open({});
  await openTheme(a, '有料テーマ');
  eq(await a.locator('#lock-screen').isVisible(), true);
  eq(await a.locator('#buckets').isVisible(), false);
  eq(await count(a, '#bucket-bar:not([hidden])'), 0);
  // 商品ページのURLが、まだ空なら、「STORES で購入する」は出ない(リンク切れを見せない)。入っているなら、https:// で始まる
  const storesUrl = (fs.readFileSync(path.join(SITE, 'app.js'), 'utf8').match(/const STORES_PRODUCT_URL = '([^']*)'/) || [])[1];
  ok(storesUrl !== undefined && (storesUrl === '' || /^https:\/\//.test(storesUrl)), 'STORES_PRODUCT_URL が、空か https:// で始まる値になっていません');
  eq(await a.locator('#lock-store-link').isVisible(), storesUrl !== '', '購入ボタンの表示が、URLの設定と合っていません');
  if (storesUrl) eq(await a.getAttribute('#lock-store-link', 'href'), storesUrl);
  await a.fill('#redeem-code-input', 'GOOD'); await a.click('#redeem-code-btn'); await pause(a);
  eq(await a.textContent('#redeem-message'), '先にログインしてください。');

  const b = await open({ loggedIn: true });
  await openTheme(b, '有料テーマ');
  await b.fill('#redeem-code-input', 'BAD'); await b.click('#redeem-code-btn'); await pause(b);
  eq(await b.textContent('#redeem-message'), 'コードが正しくありません(1回目)。');
  eq(await b.locator('#redeem-message').evaluate(e => e.classList.contains('error')), true, '失敗は、赤い表示のはず');
  eq(await b.locator('#redeem-code-input').evaluate(e => e.classList.contains('error')), true, '入力欄にも、失敗の印が付くはず');
  // 2回目・3回目: 回数が増え、ヒントと、止まる予告が出る(同じ失敗が続いても、変化が見える)
  await b.fill('#redeem-code-input', 'BAD2'); await b.click('#redeem-code-btn'); await pause(b);
  const m2 = await b.textContent('#redeem-message');
  ok(m2.startsWith('コードが正しくありません(2回目)。') && m2.includes('全角・半角'), '2回目のヒントが出ていません: ' + m2);
  ok(!m2.includes('15分'), '2回目では、まだ止まる予告は出さない');
  await b.fill('#redeem-code-input', 'BAD3'); await b.click('#redeem-code-btn'); await pause(b);
  const m3 = await b.textContent('#redeem-message');
  ok(m3.startsWith('コードが正しくありません(3回目)。') && m3.includes('15分'), '3回目に、止まる予告が出ていません: ' + m3);
  // 空のまま押したら、案内が出る(何も起きないように見せない)
  await b.fill('#redeem-code-input', ''); await b.click('#redeem-code-btn'); await pause(b);
  eq(await b.textContent('#redeem-message'), 'コードを入力してください。');
  // 試行が多すぎる(429)・ログイン切れ(401)・サーバーの不具合(500)は、コードの間違いとは、別の案内にする(回数にも、数えない)
  await b.fill('#redeem-code-input', 'LIMIT'); await b.click('#redeem-code-btn'); await pause(b);
  ok((await b.textContent('#redeem-message')).includes('試行回数が多すぎます'), '429の案内が出ていません');
  await b.fill('#redeem-code-input', 'EXPIRED'); await b.click('#redeem-code-btn'); await pause(b);
  ok((await b.textContent('#redeem-message')).includes('ログインが切れています'), '401の案内が出ていません');
  await b.fill('#redeem-code-input', 'BOOM'); await b.click('#redeem-code-btn'); await pause(b);
  ok((await b.textContent('#redeem-message')).includes('コードの間違いではない可能性'), '500の案内が出ていません');
  await b.fill('#redeem-code-input', 'BAD4'); await b.click('#redeem-code-btn'); await pause(b);
  ok((await b.textContent('#redeem-message')).startsWith('コードが正しくありません(4回目)。'), '429・401・500は、間違いの回数に、数えないはず');
  await b.fill('#redeem-code-input', 'GOOD'); await b.click('#redeem-code-btn'); await pause(b, 500);
  eq(await b.locator('#lock-screen').isVisible(), false, '解除したのに、ロックが残っています');
  eq(await count(b, '#deck .card'), 2);

  const c = await open({ loggedIn: true, premium: true });
  eq(await count(c, '.theme-link-lock'), 0, '購入済みなのに、鍵が出ています');
  await openTheme(c, '有料テーマ');
  eq(await count(c, '#deck .card'), 2);
  noErrors(b);
});

test('テーマ無料: 有料カテゴリの中の無料テーマは「無料」の印が付き、ほかの有料テーマには鍵が付く', async () => {
  const p = await open({ freeThemes: ['c2_t1'], extraPaidTheme: true });
  eq(await count(p, '.theme-link'), 5);
  eq(await count(p, '.theme-link-lock'), 1, '鍵は、ほかの有料テーマの1つだけのはず');
  ok((await p.locator('.theme-link:has(.theme-link-lock)').textContent()).includes('別の有料'), '鍵が、別の有料テーマに付いていません');
  // 無料のテーマには、すべて「無料」の印が付く: 無料カテゴリの3テーマ + 有料カテゴリの中のお試し1テーマ = 4つ
  eq(await count(p, '.theme-link-free'), 4);
  const trial = p.locator('.theme-link:has(.theme-link-free)', { hasText: '有料テーマ' });
  eq(await trial.count(), 1);
  eq(await trial.locator('.theme-link-free').textContent(), '無料');
  eq(await trial.locator('.theme-link-free').getAttribute('title'), 'お試しで、無料で使えるテーマ');
  eq(await count(p, '.theme-link:has(.theme-link-lock):has(.theme-link-free)'), 0, '鍵と無料が、同じテーマに付いています');
  // 無料カテゴリ(憲法)のテーマにも、「無料」の印が付く(科目ごと無料でも、見分けがつくように)。説明文は、お試しとは、別
  const whole = p.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-free');
  eq(await whole.count(), 1);
  eq(await whole.getAttribute('title'), '無料で使えるテーマ');
  noErrors(p);
});

test('テーマ無料: 未ログイン・未購入でも、無料テーマは開け、ほかの有料テーマはロックされる', async () => {
  for (const cfg of [{}, { loggedIn: true }]) {
    const p = await open({ ...cfg, freeThemes: ['c2_t1'], extraPaidTheme: true });
    await openTheme(p, '有料テーマ');
    eq(await p.locator('#lock-screen').isVisible(), false, 'お試しテーマが、ロックされています');
    eq(await count(p, '#deck .card'), 2);
    await p.click('#back-to-list-btn'); await pause(p, 300);
    await openTheme(p, '別の有料');
    eq(await p.locator('#lock-screen').isVisible(), true, '別の有料テーマが、ロックされていません');
    eq(await count(p, '#deck .card'), 0);
    noErrors(p);
  }
});

test('ロック画面: 有料テーマを開いたあと、無料テーマを開くと、読み込み中にロック画面が一瞬出ない', async () => {
  const p = await open({ loggedIn: true, freeThemes: ['c2_t1'], extraPaidTheme: true });
  await openTheme(p, '別の有料');
  eq(await p.locator('#lock-screen').isVisible(), true);
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await p.evaluate(() => { window.__loadDelayMs = 800; });
  await p.locator('.theme-link', { hasText: '有料テーマ' }).first().click();
  // 読み込みの途中(まだ、カードが出ていない間)に、ロック画面が見えていないこと
  await pause(p, 200);
  eq(await count(p, '#deck .card'), 0, 'まだ読み込み中のはず');
  eq(await p.locator('#lock-screen').isVisible(), false, '読み込み中に、前のロック画面が残っています');
  await p.waitForSelector('#deck .card', { timeout: 3000 });
  eq(await p.locator('#lock-screen').isVisible(), false);
  eq(await p.locator('#buckets').isVisible(), true, 'バケツが出ていません');
  eq(await count(p, '#deck .card'), 2);
  // もう一度、有料テーマ(未購入)を開くと、読み込みのあとに、ロック画面が出る
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await p.locator('.theme-link', { hasText: '別の有料' }).click();
  await pause(p, 200);
  eq(await p.locator('#lock-screen').isVisible(), false, '読み込み中なので、まだ出ないはず');
  await p.waitForSelector('#lock-screen:not([hidden])', { timeout: 3000 });
  eq(await count(p, '#deck .card'), 0);
  noErrors(p);
});

// 今日から n 日前の日付('YYYY-MM-DD')。アプリと同じ、端末の時刻で数える
function ymd(daysAgo) {
  const d = new Date(); d.setDate(d.getDate() - daysAgo);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
async function badgeOf(p, title) {
  return await p.locator('.theme-link', { hasText: title }).first().locator('.theme-link-badge').allTextContents();
}

test('登録日・更新日: 一覧に、14日以内の「新規」「更新」の印が付く(日付が空・古いテーマには付かない)', async () => {
  const p = await open({ extraPaidTheme: true, themeDates: {
    c1_t1: { created_on: ymd(3) },                          // 3日前に登録 → 新規
    c1_t2: { updated_on: ymd(5) },                          // 5日前に更新 → 更新
    c1_t3: { created_on: ymd(30), updated_on: ymd(20) },    // どちらも古い → なし
    c2_t1: { created_on: ymd(100), updated_on: ymd(1) },    // 古いテーマの、昨日の更新 → 更新
    c2_t2: { created_on: ymd(13) }                          // 13日前(最後の日)→ 新規(有料でも、印は出る)
  } });
  eq(await badgeOf(p, '直接請求'), ['新規']);
  eq(await badgeOf(p, '条文の並べ替え'), ['更新']);
  eq(await badgeOf(p, '太字'), []);
  eq(await badgeOf(p, '有料テーマ'), ['更新']);
  eq(await badgeOf(p, '別の有料'), ['新規']);
  eq(await p.locator('.theme-link', { hasText: '直接請求' }).first().locator('.theme-link-badge').getAttribute('title'), '最近、追加されたテーマ');
  await p.setViewportSize({ width: 360, height: 700 }); await pause(p, 200);   // スマホの幅でも、横にはみ出さない
  eq(await p.evaluate(() => document.documentElement.scrollWidth <= 360), true, '印を足したことで、横にはみ出しています');
  noErrors(p);
});

test('登録日・更新日: 日付が空のテーマ(公開時のテーマ)には、印が付かない', async () => {
  const p = await open({ extraPaidTheme: true });
  eq(await count(p, '.theme-link-badge'), 0);
});

test('登録日・更新日: 14日たった日付には、印が付かない。未来の日付(入力ミス)にも付かない', async () => {
  const p = await open({ themeDates: { c1_t1: { created_on: ymd(14) }, c1_t2: { updated_on: ymd(-3) } } });
  eq(await count(p, '.theme-link-badge'), 0);
});

test('登録日・更新日: テーマ画面に、更新日(なければ登録日)が出る。空のテーマと、ロック中のテーマには出ない', async () => {
  const p = await open({ extraPaidTheme: true, themeDates: {
    c1_t1: { created_on: '2026-10-01', updated_on: '2026-11-15' },
    c1_t2: { created_on: '2026-10-20' },
    c2_t1: { created_on: '2026-10-01', updated_on: '2026-11-15' }
  } });
  await openTheme(p, '直接請求');
  eq(await p.textContent('#theme-date'), '更新日: 2026年11月15日');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '有料テーマ');   // 日付のあるテーマから、ロック中のテーマへ → 前の日付が、残らない
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await p.locator('#theme-date').isVisible(), false, '前のテーマの日付が、ロック画面に残っています');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '条文の並べ替え');
  eq(await p.textContent('#theme-date'), '登録日: 2026年10月20日');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '太字');   // 日付が空 → 前のテーマの日付が、残らない
  eq(await p.locator('#theme-date').isVisible(), false, '前のテーマの日付が、残っています');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '有料テーマ');   // ロック中(未購入)
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await p.locator('#theme-date').isVisible(), false, 'ロック中のテーマに、日付が出ています');
  noErrors(p);
});

test('非表示: 隠したテーマは、一覧・「次へ」に出ない(隠していないテーマは、そのまま)', async () => {
  const p = await open({ loggedIn: true, premium: true, hiddenThemes: ['c1_t2'] });
  eq(await count(p, '.theme-link'), 3, '一覧は、隠した1つを除いた3テーマのはず(購入済みでも隠れる)');
  ok(!(await p.locator('#theme-list').textContent()).includes('条文の並べ替え'), '隠したテーマが、一覧に出ています');
  await openTheme(p, '直接請求');
  const seen = new Set();
  for (let i = 0; i < 6; i++) { seen.add(await p.textContent('#theme-breadcrumb')); await p.click('#next-theme-btn'); await pause(p, 350); }
  ok(![...seen].some(s => s.includes('条文の並べ替え')), '「次へ」で、隠したテーマに進んでいます: ' + [...seen].join(' / '));
  eq(seen.size, 3, '隠していない3テーマを、すべて回るはず: ' + [...seen].join(' / '));
  noErrors(p);
});

// ── 読み込み直しからの復帰(スマホのブラウザが、裏のページを破棄して、戻ると読み込み直しになる) ──
const deckIds = p => p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId));
const resumeState = (o = {}) => JSON.stringify({ themeId: 'c1_t1', uid: null, viewMode: false, order: [], sorted: [], ts: Date.now(), ...o });
const reloaded = async p => { await p.reload(); await p.waitForSelector('#theme-list .theme-link', { state: 'attached' }); await pause(p, 400); };

test('読み込み直し: テーマを開いて、何枚か仕分けたあとに、読み込み直しになっても、同じテーマ・同じ並び・同じ仕分け済みで、続けられる', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const qs = await qsOf(p, 'c1_t1');
  const a = qs.find(x => x.card_text === '請求先は監査委員'), b = qs.find(x => x.card_text === '署名は有権者の50分の1以上' && x.answer_bucket_id !== a.answer_bucket_id);
  await place(p, a.id, a.answer_bucket_id); await place(p, b.id, b.answer_bucket_id);
  const before = await deckIds(p);
  eq(before.length, 22);
  await reloaded(p);
  eq(await p.locator('#practice-view').isVisible(), true, '問題画面に戻っていません');
  eq(await p.locator('#list-view').isVisible(), false);
  await p.waitForSelector('#deck .card');
  eq(await deckIds(p), before, '残りのカードの並びが、変わっています');
  eq(await chipTexts(p, bucketSel(a.answer_bucket_id) + ' .card.sorted'), ['請求先は監査委員'], '仕分け済みのカードが、バケツに戻っていません');
  eq(await count(p, '.card.sorted'), 2);
  // 続きを、そのまま仕分けられる
  const c = qs.find(x => x.id === before[0]);
  await place(p, c.id, c.answer_bucket_id);
  eq(await count(p, '#deck .card'), 21);
  noErrors(p);
});
test('読み込み直し: 自分で一覧に戻ったあとなら、読み込み直しになっても、一覧のまま', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  await p.click('#back-to-list-btn'); await pause(p, 400);
  eq(await p.evaluate(() => sessionStorage.getItem('yokotoki_resume')), null, '覚えた内容が、残っています');
  await reloaded(p);
  eq(await p.locator('#list-view').isVisible(), true);
  eq(await p.locator('#practice-view').isVisible(), false);
  noErrors(p);
});
test('読み込み直し: 閲覧モードで開いていたなら、閲覧モードのまま(全カードが仕分け済み)で戻る', async () => {
  const p = await open({ loggedIn: true });
  await p.click('#list-mode-toggle-btn');
  await openTheme(p, '直接請求');
  eq(await count(p, '#deck .card'), 0);
  await reloaded(p);
  eq(await p.locator('#practice-view').isVisible(), true);
  eq(await count(p, '#deck .card'), 0);
  eq(await count(p, '.card.sorted'), 24);
  noErrors(p);
});
test('読み込み直し: 使ってはいけない覚え書き(古い・別のユーザー・無いテーマ・壊れた中身)は、使わず、一覧のまま。エラーも出ない', async () => {
  const bad = {
    '7時間前': resumeState({ ts: Date.now() - 7 * 60 * 60 * 1000 }),
    '未来の日時': resumeState({ ts: Date.now() + 60 * 60 * 1000 }),
    '別のユーザー(いまは未ログイン)': resumeState({ uid: 'someone-else' }),
    '無いテーマ': resumeState({ themeId: 'no_such_theme' }),
    '壊れたJSON': '{not json',
    '形がちがう': JSON.stringify({ themeId: 123, order: 'x', sorted: null, ts: Date.now() }),
  };
  for (const [name, value] of Object.entries(bad)) {
    const p = await open({ sessionStorage: { yokotoki_resume: value } });
    eq(await p.locator('#list-view').isVisible(), true, `${name}: 一覧のままのはずが、開いています`);
    eq(await p.locator('#practice-view').isVisible(), false, name);
    eq(await p.evaluate(() => sessionStorage.getItem('yokotoki_resume')), null, `${name}: 使えない覚え書きが、残っています`);
    noErrors(p);
  }
});
test('読み込み直し: 離れている間にカードが増えた・減った場合も、壊れない(減ったカードは無視し、増えたカードは後ろに足す)', async () => {
  const p = await open({ sessionStorage: { yokotoki_resume: resumeState({ order: ['c1_t1_q3', 'gone_card', 'c1_t1_q1'], sorted: ['c1_t1_q3', 'gone_card'] }) } });
  await p.waitForSelector('#deck .card');
  const ids = await deckIds(p);
  eq(ids[0], 'c1_t1_q1', '覚えていた並び(q1が、先頭)が、使われていません');
  eq(ids.includes('c1_t1_q3'), false, '仕分け済みのカードが、デッキに残っています');
  eq(ids.includes('gone_card'), false);
  eq(ids.length, 23, '増えたカード(覚えていなかったもの)が、足されていません');
  eq(await count(p, '.card.sorted'), 1);
  noErrors(p);
});

test('読み込み直し: 未購入でロック画面だったテーマも、読み込み直しのあと、同じテーマのロック画面に戻る(前のテーマのカードは、覚えない)', async () => {
  const p = await open({ loggedIn: true, extraPaidTheme: true });
  await openTheme(p, '直接請求');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '別の有料');
  eq(await p.locator('#lock-screen').isVisible(), true);
  const st = JSON.parse(await p.evaluate(() => sessionStorage.getItem('yokotoki_resume')));
  eq([st.order, st.sorted], [[], []], 'ロック画面のときに、前のテーマのカードを覚えています');
  await reloaded(p);
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await p.locator('#practice-view').isVisible(), true);
  noErrors(p);
});

// ── おすすめ(テーマ単位。正答率・最終回答日・周回数から) ──
const daysAgoIso = d => new Date(Date.now() - d * 86400000 - 3600000).toISOString();
const manyLogs = (themeId, total, correct, days) => Array.from({ length: total }, (_, i) => ({ theme_id: themeId, is_correct: i < correct, answered_at: daysAgoIso(days) }));
const currentCrumb = p => p.textContent('#theme-breadcrumb');
const openNamed = async (p, title) => { await openTheme(p, title); };
// 「直接請求」: 24回答・正答25%・30日前(苦手で、放置)/「条文の並べ替え」: 3回答・全問正解・今日/「太字…」: 未挑戦/「有料テーマ」: 未購入なら開けない
const recLogs = [...manyLogs('c1_t1', 24, 6, 30), ...manyLogs('c1_t2', 3, 3, 0)];

test('おすすめ(一覧): おすすめ順に並べ替え。苦手で放置したものが先頭、未挑戦が次、最近できたものが後ろ、未購入の有料テーマは最後。右側に理由が出る', async () => {
  const p = await open({ loggedIn: true, logs: recLogs });
  eq(await txt(p, '#sort-summary'), 'テーマ順');
  await pickSort(p, '#sort-recommend-btn');
  eq(await themeKeys(p), ['t1', 'weird', 't2', 'paid']);
  const rights = await p.locator('.theme-link-accuracy').allTextContents();
  eq(rights.slice(0, 3), ['正答率 25%・30日前', '未挑戦', '正答率 100%・今日']);
  eq(await txt(p, '#sort-summary'), 'おすすめ順');
  eq(await p.getAttribute('#sort-recommend-btn', 'aria-pressed'), 'true');
  eq(await count(p, '.category-heading'), 0, 'おすすめ順は、カテゴリをまたいで、1つの並びのはず');
  // 「テーマ順」を選ぶと、テーマ順(カテゴリごと)に戻る。ほかの並べ替えとは、同時に、選ばれない
  await pickSort(p, '#sort-none-btn');
  eq(await themeKeys(p), ['t1', 't2', 'weird', 'paid']);
  eq(await txt(p, '#sort-summary'), 'テーマ順');
  await pickSort(p, '#sort-recommend-btn'); await pickSort(p, '#sort-toggle-btn');
  eq(await txt(p, '#sort-summary'), '正答率が低い順');
  eq(await p.getAttribute('#sort-recommend-btn', 'aria-pressed'), 'false', '別の並べ替えを選んでも、おすすめが、選ばれたままです');
  eq(await count(p, '.sort-opt[aria-pressed="true"]'), 1);
  noErrors(p);
});
const firstTryLogs = (n, correct, days) => Array.from({ length: n }, (_, i) => ({ theme_id: 'c1_t1', question_id: 'c1_t1_q1', is_correct: i < correct, is_first_try: true, answered_at: daysAgoIso(days) }));
const retryLogs = (n, days) => Array.from({ length: n }, () => ({ theme_id: 'c1_t1', question_id: 'c1_t1_q1', is_correct: true, is_first_try: false, answered_at: daysAgoIso(days) }));
const accuracyTexts = p => p.locator('.theme-link-accuracy').allTextContents();
test('おすすめ: 正答率は「1回目の解答だけ」で見る(やり直しの正解で、高く見えない)。一覧の「正答率が低い順」の正答率は、これまで通り累計', async () => {
  // 1回目はすべて不正解(4件)→ やり直しで正解(4件)。累計の正答率は50%、1回目だけなら0%
  const p = await open({ loggedIn: true, logs: [...firstTryLogs(4, 0, 5), ...retryLogs(4, 5)] });
  await pickSort(p, '#sort-recommend-btn');
  ok((await accuracyTexts(p)).includes('直近の正答率 0%・5日前'), 'おすすめ順の理由: ' + (await accuracyTexts(p)).join(' / '));
  await pickSort(p, '#sort-toggle-btn');
  ok((await accuracyTexts(p)).includes('正答率 50%'), '正答率順は、累計のまま: ' + (await accuracyTexts(p)).join(' / '));
  noErrors(p);
});
test('おすすめ(一覧): 右側の理由は2行に積む(スマホで、テーマ名が1文字ずつ折り返さない)。文字は、つなげて読むと、従来どおり', async () => {
  const p = await open({ loggedIn: true, logs: firstTryLogs(10, 3, 6), notes: { c1_t1: 'メモ' } });
  await p.setViewportSize({ width: 360, height: 780 });
  await pickSort(p, '#sort-recommend-btn');
  // 長いテーマ名(16文字)にして、いちばん窮屈な行を作る
  await p.evaluate(() => { const row = [...document.querySelectorAll('.theme-link')].find(r => r.querySelector('.theme-link-accuracy.two-line')); row.dataset.t = '1'; row.querySelector('.theme-link-main').children[1].textContent = '財務(予算・支出・決算)を担う機関'; });
  const r = await p.evaluate(() => {
    const row = document.querySelector('.theme-link[data-t]'), acc = row.querySelector('.theme-link-accuracy'), title = row.querySelector('.theme-link-main').children[1];
    const spans = [...acc.children].map(e => e.getBoundingClientRect());
    return { text: acc.textContent, lines: acc.children.length, stacked: spans.length === 2 && spans[1].top >= spans[0].bottom - 1, accW: acc.getBoundingClientRect().width, titleW: title.getBoundingClientRect().width, rowH: row.getBoundingClientRect().height, titleLines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight || 20)) };
  });
  eq(r.text, '直近の正答率 30%・6日前'); eq(r.lines, 2); eq(r.stacked, true, '2行に積まれていません');
  ok(r.accW <= 110, `右側が広すぎます: ${r.accW}px`);
  ok(r.titleW >= 90, `テーマ名の幅が足りません(1文字ずつ折り返します): ${r.titleW}px`);   // 「無料」の印・メモ・2行の理由が、全部そろう、いちばん窮屈な行(印を付けたぶん、120→90)
  ok(r.rowH <= 125, `行が高すぎます: ${r.rowH}px`);   // 「無料」の印が付いたぶん、いちばん窮屈な行は、テーマ名が3行になる(110→125)
  // 未挑戦は、1行のまま
  eq(await p.evaluate(() => [...document.querySelectorAll('.theme-link-accuracy')].filter(e => e.textContent === '未挑戦').every(e => !e.classList.contains('two-line'))), true);
  noErrors(p);
});
test('おすすめ: 正答率は「直近20件」で見る(昔の間違いは数えない)。苦手を克服したら、反映される', async () => {
  // 30日前に、1回目の不正解が20件 → 昨日、1回目の正解が20件。累計は50%、直近20件は100%
  const p = await open({ loggedIn: true, logs: [...firstTryLogs(20, 0, 30), ...firstTryLogs(20, 20, 1)] });
  await pickSort(p, '#sort-recommend-btn');
  ok((await accuracyTexts(p)).includes('直近の正答率 100%・1日前'), (await accuracyTexts(p)).join(' / '));
  noErrors(p);
});
test('おすすめ(問題画面): 「おすすめのテーマへ」で、いま開いているテーマを除いた、点数が一番高いテーマが開く。理由の文は、出さない', async () => {
  const p = await open({ loggedIn: true, logs: recLogs });
  await openNamed(p, '条文の並べ替え');
  eq(await p.locator('#recommend-reason').isVisible(), false);
  await p.click('#recommend-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.includes('直接請求'), null, 'おすすめのテーマが開く');
  await pause(p, 300);
  eq(await p.locator('#recommend-reason').isVisible(), false, '理由の文は、出さない');
  eq(await count(p, '#deck .card') > 0, true);
  noErrors(p);
});
test('おすすめ: 一覧での絞り込み(ブックマーク)の範囲内だけから選ぶ。範囲に、ほかのテーマがなければ、そのまま、案内を出す', async () => {
  const p = await open({ loggedIn: true, logs: recLogs, bookmarks: ['c1_t2', 'c1_t3'] });
  await p.click('.filter-btn[data-filter="bookmark"]'); await pause(p, 200);
  await openNamed(p, '条文の並べ替え');
  await p.click('#recommend-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.includes('太字'), null, '範囲内の、ほかのテーマが開く');   // 範囲外の「直接請求」の方が、点数は高いが、選ばれない
  await p.close();
  const q = await open({ loggedIn: true, logs: recLogs, bookmarks: ['c1_t2'] });
  await q.click('.filter-btn[data-filter="bookmark"]'); await pause(q, 200);
  await openNamed(q, '条文の並べ替え');
  await q.click('#recommend-theme-btn'); await pause(q, 500);
  eq((await q.textContent('#recommend-reason')).includes('おすすめできるテーマがありません'), true);
  eq((await currentCrumb(q)).includes('条文の並べ替え'), true, '開いていたテーマが、変わっています');
  await q.click('#next-theme-btn'); await pause(q, 500);
  eq(await q.locator('#recommend-reason').isVisible(), false, '別のテーマへ移っても、案内が残っています');
  noErrors(q);
});
test('おすすめ: 未購入なら、有料テーマは、点数が一番高くても、すすめない。購入済みなら、すすめる', async () => {
  const logs = [...manyLogs('c2_t1', 10, 0, 30)];   // 有料テーマ: 10回答・正答0%・30日前(点数は、未挑戦より高い)
  const p = await open({ loggedIn: true, logs });
  await openNamed(p, '条文の並べ替え');
  await p.click('#recommend-theme-btn'); await pause(p, 600);
  eq((await currentCrumb(p)).includes('有料テーマ'), false, '未購入なのに、有料テーマをすすめています');
  eq(await p.locator('#lock-screen').isVisible(), false);
  const q = await open({ loggedIn: true, premium: true, logs });
  await openNamed(q, '条文の並べ替え');
  await q.click('#recommend-theme-btn');
  await waitFor(q, () => document.getElementById('theme-breadcrumb').textContent.includes('有料テーマ'), null, '購入済みなら、有料テーマが、すすめられる');
  noErrors(p); noErrors(q);
});
test('おすすめ: 直前に解いたテーマの結果を、反映してから選ぶ(解いたばかりのテーマを、すぐにすすめ直さない)', async () => {
  const p = await open({ loggedIn: true });   // 記録なし(すべて未挑戦で、同点。テーマ順)
  await openNamed(p, '条文の並べ替え');
  await p.click('#recommend-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.includes('直接請求'), null, '同点のときは、テーマ順で、先頭の「直接請求」');
  await pause(p, 300);
  const q = (await qsOf(p, 'c1_t1'))[0];
  await place(p, q.id, 'c1_t1_b' + (q.answer_bucket_id === 'c1_t1_b0' ? 1 : 0));   // 間違えた(記録される)。直接請求は、「今日・正答0%・1回答」になる
  await p.evaluate(() => { window.__db.user_answer_logs.forEach(l => { l.answered_at = new Date().toISOString(); }); });   // スタブの時計は、昔の日付なので、「いま」に直す
  await jsClick(p, '#next-theme-btn'); await pause(p, 400);   // 条文の並べ替えへ(固定のバケツバーが、ボタンに重なることがあるので、座標に依存しないクリックを使う)
  await jsClick(p, '#recommend-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.includes('太字'), null, '直接請求は、解いたばかりで、点数が下がっている。未挑戦の「太字」が選ばれる');
  noErrors(p);
});

test('速さ: テーマを開くときの取得は、直列に増えていない(1回の往復ぶんの待ちで、仕分け画面が出る)', async () => {
  const p = await open({ loggedIn: true, premium: true, freeThemes: ['c1_t1'] });
  const D = 600;   // 1回の通信に、600msかかる想定。往復が、直列で2回なら、1200ms以上かかる
  await p.evaluate(ms => { window.__queryDelayMs = ms; }, D);
  const t0 = Date.now();
  await p.locator('.theme-link').first().click();
  await p.waitForSelector('#deck .card', { timeout: 5000 });
  const ms = Date.now() - t0;
  eq(ms < D * 1.6, true, `テーマを開くのに ${ms}ms かかりました(1回の往復 ${D}ms の、1.6倍未満のはず。取得が直列になっています)`);
  noErrors(p);
});

test('カード非表示: 隠したカードは、デッキに出ない。正答率と延べの解答数も、隠したカードの回答を数えない', async () => {
  const logs = [
    { theme_id: 'c1_t2', question_id: 'c1_t2_q1', is_correct: false, answered_at: '2026-10-10T12:00:00Z' },   // これを隠す
    { theme_id: 'c1_t2', question_id: 'c1_t2_q2', is_correct: true, answered_at: '2026-10-10T12:00:00Z' },
    { theme_id: 'c1_t2', question_id: 'c1_t2_q3', is_correct: true, answered_at: '2026-10-10T12:00:00Z' },
  ];
  const p = await open({ loggedIn: true, logs, hiddenQuestions: ['c1_t2_q1'] });
  const rightOf = async k => p.locator('.theme-link', { hasText: k }).locator('.theme-link-accuracy').textContent();
  eq(await rightOf('条文の並べ替え'), '正答率 100%', '隠したカードの不正解が、数えられています');
  ok((await txt(p, '.record-entry-sub')).startsWith('解答 延べ2枚'), '延べの解答数が、隠したカードの回答まで、数えています(3枚になる): ' + await txt(p, '.record-entry-sub'));
  await openTheme(p, '条文の並べ替え');
  eq(await count(p, '#deck .card'), 2, '隠したカードが、デッキに出ています');
  eq(await count(p, cardSel('c1_t2_q1')), 0);
  eq(await count(p, cardSel('c1_t2_q2')), 1);
  noErrors(p);
});

test('非表示: 開こうとした間に、テーマが隠された場合は、「読み込み中...」のまま止まらず、メッセージが出る。一覧に戻れる', async () => {
  const p = await open({});
  await p.evaluate(() => window.__hideTheme('c1_t1'));
  await p.locator('.theme-link', { hasText: '直接請求' }).first().click();
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '読み込み中の表示が、終わること');
  ok((await p.textContent('#theme-instruction')).includes('読み込めませんでした'), '案内のメッセージが出ていません: ' + await p.textContent('#theme-instruction'));
  eq(await p.locator('#lock-screen').isVisible(), false);
  await p.click('#back-to-list-btn'); await pause(p, 300);
  eq(await count(p, '.theme-link'), 3, '戻った一覧からも、隠したテーマは消えているはず(4テーマ中の1つ)');
  noErrors(p);
});

test('無料のみ: 未購入には「無料のみ」ボタンが出て、押すと、無料のテーマ(無料カテゴリ+お試し)だけが並ぶ', async () => {
  const p = await open({ freeThemes: ['c2_t1'], extraPaidTheme: true });
  eq(await p.locator('#filter-free-btn').isVisible(), true, '「無料のみ」ボタンが出ていません');
  eq(await count(p, '.theme-link'), 5);
  await p.click('#filter-free-btn'); await pause(p, 200);
  eq(await p.evaluate(() => document.getElementById('filter-free-btn').classList.contains('active')), true);
  eq(await count(p, '.theme-link'), 4, '無料のテーマだけ(無料カテゴリ3+お試し1)になるはず');
  eq(await count(p, '.theme-link-lock'), 0, '有料テーマが混ざっています');
  eq(await count(p, '.theme-link-free'), 4, '無料のテーマの「無料」の印は、残るはず');
  ok(!(await p.locator('#theme-list').textContent()).includes('別の有料'), '有料テーマが、残っています');
  await p.click('.filter-btn[data-filter="all"]'); await pause(p, 200);
  eq(await count(p, '.theme-link'), 5, '「すべて」に戻すと、全部出るはず');
  noErrors(p);
});

test('無料のみ: 開いたテーマの「次へ」は、無料のテーマの中だけをたどり、ロック画面に当たらない', async () => {
  const p = await open({ freeThemes: ['c2_t1'], extraPaidTheme: true });
  await p.click('#filter-free-btn'); await pause(p, 200);
  await openTheme(p, '有料テーマ');   // お試しテーマ
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    seen.add(await p.textContent('#theme-breadcrumb'));
    eq(await p.locator('#lock-screen').isVisible(), false, '無料のみのはずが、ロック画面が出ました: ' + [...seen].join(' / '));
    await p.click('#next-theme-btn'); await pause(p, 400);
  }
  ok(![...seen].some(s => s.includes('別の有料')), '有料テーマに進んでいます: ' + [...seen].join(' / '));
  eq(seen.size, 4, '無料の4テーマを、すべて回るはず: ' + [...seen].join(' / '));
  noErrors(p);
});

test('無料のみ: 「すべて」のままなら、「次へ」は有料テーマにも進む(従来どおり)', async () => {
  const p = await open({ freeThemes: ['c2_t1'], extraPaidTheme: true });
  await openTheme(p, '有料テーマ');
  let hitLock = false;
  for (let i = 0; i < 5; i++) { await p.click('#next-theme-btn'); await pause(p, 400); if (await p.locator('#lock-screen').isVisible()) hitLock = true; }
  eq(hitLock, true, '「すべて」のときは、有料テーマ(ロック画面)にも進むはず');
  noErrors(p);
});

test('無料のみ: 購入済み・全部無料のときは、ボタンを出さない', async () => {
  const a = await open({ loggedIn: true, premium: true, freeThemes: ['c2_t1'], extraPaidTheme: true });
  eq(await a.locator('#filter-free-btn').isVisible(), false, '購入済みなのに、ボタンが出ています');
  // 全部無料(有料カテゴリが無い)
  const b = await open({ allFree: true });
  eq(await b.locator('#filter-free-btn').isVisible(), false, '全部無料なのに、ボタンが出ています');
});

test('テーマ無料: 購入済みは、鍵も「無料」の印も出ず、すべて開ける', async () => {
  const p = await open({ loggedIn: true, premium: true, freeThemes: ['c2_t1'], extraPaidTheme: true });
  eq(await count(p, '.theme-link-lock'), 0);
  eq(await count(p, '.theme-link-free'), 0, '購入済みなのに、「無料」の印が出ています');
  await openTheme(p, '別の有料');
  eq(await count(p, '#deck .card'), 2);
  noErrors(p);
});

test('テーマ無料: 無料テーマでも、ログインすればメモが使え、保存される', async () => {
  const p = await open({ loggedIn: true, freeThemes: ['c2_t1'], extraPaidTheme: true });
  await openTheme(p, '有料テーマ');
  eq(await p.locator('#lock-screen').isVisible(), false);
  await p.click('#memo-toggle'); await pause(p, 100);
  await p.type('#memo-textarea', 'お試しテーマのメモ'); await pause(p, 1300);
  eq((await dbRows(p, 'user_theme_notes', { theme_id: 'c2_t1' })).map(r => r.body), ['お試しテーマのメモ']);
  noErrors(p);
});

test('テーマ無料: 検索は、未購入なら無料テーマの本文にだけヒットし、購入済みなら有料テーマの本文にもヒットする', async () => {
  const a = await open({ freeThemes: ['c2_t1'], extraPaidTheme: true });
  await doSearch(a, '有料カード');
  eq(await listTitles(a), ['有料テーマ'], '無料テーマの本文に、ヒットしません');
  await doSearch(a, '別カード');
  eq(await listTitles(a), [], '未購入なのに、有料テーマの本文にヒットしています');
  const b = await open({ loggedIn: true, premium: true, freeThemes: ['c2_t1'], extraPaidTheme: true });
  await doSearch(b, '別カード');
  eq(await listTitles(b), ['別の有料']);
  noErrors(a); noErrors(b);
});

// ── 間違いの報告(Googleフォーム) ──
const REPORT_FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSe22JVe5J4cXIhJT4IPxh3skRX_vM41Zfq_5QXwUvhgLDojjA/viewform';
const reportParams = async p => new URL(await p.getAttribute('#report-link', 'href')).searchParams;
test('報告リンク: 無料テーマに出て、フォームが「テーマ名」「テーマID」入力済みで開く(別タブ・opener遮断)', async () => {
  const p = await open({});
  eq(await p.locator('#report-row').isVisible(), false, '一覧の画面では、出さない');
  await openTheme(p, '直接請求');
  eq(await p.locator('#report-row').isVisible(), true);
  const href = await p.getAttribute('#report-link', 'href');
  ok(href.startsWith(REPORT_FORM + '?usp=pp_url&'), href);
  const q = await reportParams(p);
  eq(q.get('entry.1676490368'), '憲法 › 直接請求');
  eq(q.get('entry.369983301'), 'c1_t1');
  eq(await p.getAttribute('#report-link', 'target'), '_blank');
  ok(/noopener/.test(await p.getAttribute('#report-link', 'rel')), 'noopener がありません');
  noErrors(p);
});
test('報告リンク: 名前に記号やタグを含むテーマでも、値が壊れず、画面にもタグが混ざらない', async () => {
  const p = await open({});
  await openTheme(p, '太字');
  const q = await reportParams(p);
  eq(q.get('entry.1676490368'), '憲法 › <b>太字</b>と"引用"');
  eq(q.get('entry.369983301'), 'c1_t3');
  eq(await count(p, '#report-row b'), 0);
  noErrors(p);
});
test('報告リンク: 次のテーマへ移るとIDが切り替わり、ロック中のテーマでは出ず、前のリンクも残らない', async () => {
  const p = await open({});
  await openTheme(p, '直接請求');
  eq((await reportParams(p)).get('entry.369983301'), 'c1_t1');
  await p.click('#next-theme-btn'); await pause(p, 400);
  ok((await reportParams(p)).get('entry.369983301') !== 'c1_t1', '次のテーマになっても、前のテーマのIDのままです');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '有料テーマ');
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await p.locator('#report-row').isVisible(), false, 'ロック中は、出さない');
  noErrors(p);
});
test('報告リンク: 購入済みなら、有料テーマにも出る。無料のお試しテーマ(テーマ単位の無料)にも出る', async () => {
  const a = await open({ loggedIn: true, premium: true });
  await openTheme(a, '有料テーマ');
  eq(await a.locator('#report-row').isVisible(), true);
  eq((await reportParams(a)).get('entry.369983301'), 'c2_t1');
  const b = await open({ freeThemes: ['c2_t1'] });
  await openTheme(b, '有料テーマ');
  eq(await b.locator('#report-row').isVisible(), true);
  noErrors(a); noErrors(b);
});

// ── 有料テーマのロック画面: 購入からコード入力までの案内と、ログイン ──
test('ロック画面(未ログイン): 3ステップの案内と「Googleでログイン」が出て、押すとログインへ進む', async () => {
  const p = await open({});
  await openTheme(p, '有料テーマ');
  eq(await p.locator('#lock-screen').isVisible(), true);
  const steps = await p.locator('.lock-steps li').allTextContents();
  eq(steps.length, 3);
  ok(steps[1].includes('Google'), 'Googleアカウントでのログインの案内がありません');
  eq(await p.locator('#lock-login').isVisible(), true);
  eq(await p.locator('#lock-login-done').isVisible(), false);
  eq((await p.textContent('#lock-login-btn')).trim(), 'Googleでログイン');
  ok((await p.textContent('#lock-login')).includes('Google アカウントが必要'), '「Googleアカウントが必要」の説明がありません');
  eq(await count(p, '#lock-login-btn svg'), 1, 'Googleのマークが出ていません');
  await p.click('#lock-login-btn'); await pause(p);
  eq(await p.evaluate(() => window.__oauthCalled), true, 'Googleログインが呼ばれていません');
  eq(await p.evaluate(() => sessionStorage.getItem('yokotoki_return_theme')), 'c2_t1', '戻るテーマを、覚えていません');
  noErrors(p);
});
test('ロック画面(ログイン済み・未購入): ログインボタンは出さず、「ログイン済み」の案内。コード入力はそのまま使える', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '有料テーマ');
  eq(await p.locator('#lock-screen').isVisible(), true);
  eq(await p.locator('#lock-login').isVisible(), false);
  eq(await p.locator('#lock-login-done').isVisible(), true);
  ok((await p.textContent('#lock-login-done')).includes('ログイン済み'));
  eq(await p.locator('#redeem-code-input').isVisible(), true);
  eq(await p.evaluate(() => window.__oauthCalled), undefined, 'ログイン済みなのに、ログインが呼ばれています');
  noErrors(p);
});
test('ログインから戻ったとき: ログイン前に開いていたテーマへ自動で戻る。ログインしていない・テーマが無いときは、一覧のまま', async () => {
  const a = await open({ loggedIn: true, sessionStorage: { yokotoki_return_theme: 'c2_t1' } });
  await waitFor(a, () => !document.getElementById('practice-view').hidden, null, 'テーマへ戻る');
  await waitFor(a, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, 'テーマの読み込み');
  eq(await a.locator('#list-view').isVisible(), false);
  eq(await a.locator('#lock-screen').isVisible(), true, '有料テーマ(未購入)なので、ロック画面が出るはず');
  eq(await a.locator('#lock-login-done').isVisible(), true);
  eq(await a.evaluate(() => sessionStorage.getItem('yokotoki_return_theme')), null, '覚えた値が、残っています');

  const b = await open({ loggedIn: false, sessionStorage: { yokotoki_return_theme: 'c2_t1' } });   // ログインせずに戻った(やめた)
  await pause(b, 400);
  eq(await b.locator('#list-view').isVisible(), true, 'ログインしていないのに、テーマが開きました');
  eq(await b.evaluate(() => sessionStorage.getItem('yokotoki_return_theme')), null);

  const c = await open({ loggedIn: true, sessionStorage: { yokotoki_return_theme: 'no_such_theme' } });
  await pause(c, 400);
  eq(await c.locator('#list-view').isVisible(), true, '存在しないテーマが開きました');

  const d = await open({ loggedIn: true });   // 何も覚えていないときは、いつもどおり一覧
  eq(await d.locator('#list-view').isVisible(), true);
  noErrors(a); noErrors(b); noErrors(c); noErrors(d);
});
test('ログイン(上部のボタン): 一覧の画面から押したときは、戻るテーマを覚えない', async () => {
  const p = await open({});
  await p.click('#google-login-btn'); await pause(p);
  eq(await p.evaluate(() => window.__oauthCalled), true);
  eq(await p.evaluate(() => sessionStorage.getItem('yokotoki_return_theme')), null);
  noErrors(p);
});

test('ブックマーク: 一覧と問題画面の両方で切り替えられ、絞り込みに使える', async () => {
  const a = await open({});
  eq(await a.locator('#toast').isVisible(), false, '案内が、最初から出ています');
  await a.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-star').click(); await pause(a);
  eq((await dbRows(a, 'user_bookmarks')).length, 0, '未ログインで保存されています');
  eq(await a.textContent('#toast'), 'ブックマークするには、ログインが必要です。');
  eq(await a.locator('#toast').isVisible(), true, '未ログインで星を押したのに、案内が出ません');
  // 問題画面の「ブックマーク」ボタンでも、同じ案内が出る
  await a.waitForTimeout(3700);
  eq(await a.locator('#toast').isVisible(), false, '案内が、数秒で消えるはず');
  await a.locator('.theme-link', { hasText: '直接請求' }).click(); await pause(a, 300);
  await a.click('#theme-bookmark-btn'); await pause(a);
  eq(await a.locator('#toast').isVisible(), true, '問題画面のボタンでも、案内が出るはず');

  const p = await open({ loggedIn: true });
  await p.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-star').click(); await pause(p, 250);
  eq((await dbRows(p, 'user_bookmarks')).map(b => b.theme_id), ['c1_t1']);
  eq(await p.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-star').textContent(), '★');
  await p.click('.filter-btn[data-filter="bookmark"]'); await pause(p);
  eq(await count(p, '.theme-link'), 1);
  await p.locator('.theme-link').click(); await pause(p, 300);
  eq(await p.textContent('#theme-bookmark-btn'), '★ ブックマーク済み');
  await p.click('#theme-bookmark-btn'); await pause(p, 250);
  eq(await p.textContent('#theme-bookmark-btn'), '☆ このテーマをブックマーク');
  eq((await dbRows(p, 'user_bookmarks')).length, 0);
  noErrors(p);
});

test('次のテーマ: 順番に巡回する', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  const crumbs = ['憲法 › 条文の並べ替え', '憲法 › <b>太字</b>と"引用"', '民法 › 有料テーマ', '憲法 › 直接請求'];
  for (const c of crumbs) {
    await p.click('#next-theme-btn');
    await waitFor(p, t => document.getElementById('theme-breadcrumb').textContent === t, c, 'パンくず: ' + c);
  }
});

test('成績のリセット: ログ・画面・一覧の正答率が元に戻る。未ログインは案内だけ', async () => {
  const logs = [{ theme_id: 'c1_t1', is_correct: true, answered_at: '2026-10-05T12:00:00Z' }, { theme_id: 'c1_t2', is_correct: true, answered_at: '2026-10-06T12:00:00Z' }];
  const p = await open({ loggedIn: true, logs });
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1'))[0];
  await place(p, q.id, q.answer_bucket_id);
  await p.click('#reset-progress-btn'); await pause(p, 300);
  eq((await dbRows(p, 'user_answer_logs', { theme_id: 'c1_t1' })).length, 0, 'ログが消えていません');
  eq((await dbRows(p, 'user_answer_logs', { theme_id: 'c1_t2' })).length, 1, '別のテーマのログまで消えています');
  eq(await count(p, '#buckets .card.sorted'), 0);
  eq(await count(p, '#deck .card'), 24);
  await p.click('#back-to-list-btn'); await pause(p, 300);
  eq(await p.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-accuracy').textContent(), '未挑戦');

  const u = await open({});
  await openTheme(u, '直接請求');
  await u.click('#reset-progress-btn'); await pause(u);
  ok(u.dialogs.some(d => d.includes('ログインしていない')), '未ログイン時の案内が出ていません');
});

test('成績の反映: 解答すると、一覧に戻ったときの正答率が更新される', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const q = (await qsOf(p, 'c1_t1')).find(x => x.card_text === '請求先は監査委員');
  await place(p, q.id, 'c1_t1_b0');                          // 間違い
  await jsClick(p, bucketSel(q.answer_bucket_id)); await pause(p, 250);   // 続けて、正解
  await p.click('#back-to-list-btn'); await pause(p, 400);
  eq(await p.locator('.theme-link', { hasText: '直接請求' }).locator('.theme-link-accuracy').textContent(), '正答率 50%');
});

test('参考: 解答のたびの、認証の問い合わせ回数', async () => {
  const p = await open({ loggedIn: true });
  await openTheme(p, '直接請求');
  const before = await p.evaluate(() => window.__calls.getUser + window.__calls.getSession);
  const qs = (await qsOf(p, 'c1_t1')).slice(0, 6);
  for (const q of qs) await place(p, q.id, q.answer_bucket_id);
  await pause(p, 300);
  const after = await p.evaluate(() => window.__calls.getUser + window.__calls.getSession);
  info.push(`6回解答するあいだの、認証の問い合わせ(getUser+getSession): ${after - before}回`);
  noErrors(p);
});

// ── 見つかっている不具合(整理で直す対象) ───────────────
bugTest('不具合: テーマ名に記号が入っても、一覧に、そのまま表示される', async () => {
  const p = await open();
  const titles = await p.locator('.theme-link-main span:nth-child(2)').allTextContents();
  ok(titles.includes('<b>太字</b>と"引用"'), '記号が、HTMLとして解釈されています: ' + fmt(titles));
});

bugTest('不具合: バケツ名に記号が入っても、スクリプトが動かず、そのまま表示される', async () => {
  const p = await open();
  await openTheme(p, '太字');
  eq(await p.evaluate(() => window.__xss), undefined, 'バケツ名の中のスクリプトが、実行されています');
  const titles = await p.locator('#buckets .bucket-title').allTextContents();
  eq(titles, ['"><img src=x onerror="window.__xss=1">', '<b>太字</b>のバケツ']);
  eq(await count(p, '#buckets img'), 0);
});

bugTest('不具合: 閲覧モードで、記号入りのバケツ名を開いても、全文が表示される', async () => {
  const p = await open();
  await p.click('#list-mode-toggle-btn');
  await openTheme(p, '太字');
  await jsClick(p, '#buckets .bucket-title.masked');
  eq(await p.locator('#buckets .bucket-title:not(.masked)').first().textContent(), '"><img src=x onerror="window.__xss=1">');
});

bugTest('不具合: 閲覧モードで成績をリセットしても、仕分け済みの表示が崩れない', async () => {
  const p = await open({ loggedIn: true });
  await p.click('#list-mode-toggle-btn');
  await openTheme(p, '直接請求');
  eq(await count(p, '#buckets .card.sorted'), 24);
  await p.click('#reset-progress-btn'); await pause(p, 300);
  eq(await count(p, '#buckets .card.sorted'), 24, 'リセットで、バケツのカードが消えました');
  eq(await count(p, '#deck .card'), 0, 'リセットで、カードが山に戻りました');
});

bugTest('不具合: リセットのあと、最終回答日の並べ替えでも、そのテーマが未挑戦として扱われる(一覧に戻ったとき)。開いている間の「次へ」は、開いた時点の並びのまま', async () => {
  const logs = [{ theme_id: 'c1_t1', is_correct: true, answered_at: '2026-10-05T12:00:00Z' }, { theme_id: 'c1_t2', is_correct: true, answered_at: '2026-10-06T12:00:00Z' }];
  const p = await open({ loggedIn: true, logs });
  await pickSort(p, '#sort-by-date-btn');
  const before = await themeKeys(p);
  eq(before, ['weird', 'paid', 't1', 't2'], '最終回答日が古い順(未挑戦が先頭、そのあと直接請求→条文)');
  await openTheme(p, '直接請求');                       // 並び順(最終回答日)を引き継いだまま開く
  await p.click('#reset-progress-btn'); await pause(p, 300);
  // 開いている間は、開いた時点の並びのまま進む(解いたり、リセットしたりして、「次」が、動かない)
  await p.click('#next-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent !== '憲法 › 直接請求', null, '次のテーマ');
  eq(await p.textContent('#theme-breadcrumb'), '憲法 › 条文の並べ替え', '開いた時点の並びと、違うテーマへ進みました');
  // 一覧に戻れば、リセット済みのテーマは、未挑戦として、先頭側に並ぶ
  await jsClick(p, '#back-to-list-btn'); await pause(p, 500);
  eq(await themeKeys(p), ['t1', 'weird', 'paid', 't2'], 'リセット済みのテーマが、まだ「回答済み」の位置にいます');
});

// ── 配信ファイルと、配信ヘッダー(CSP) ──────────────
test('CSP: スクリプトにも、スタイルにも、「unsafe-inline」を許していない(HTMLの中に、直接書かれたものは動かさない)', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8'));
  const csp = cfg.headers[0].headers.find(h => h.key === 'Content-Security-Policy').value;
  const directive = name => (csp.split(';').map(s => s.trim()).find(s => s.startsWith(name + ' ')) || '');
  ok(directive('script-src') && !directive('script-src').includes("'unsafe-inline'"), 'script-src: ' + directive('script-src'));
  ok(directive('style-src') && !directive('style-src').includes("'unsafe-inline'"), 'style-src: ' + directive('style-src'));
  ok(!directive('script-src').includes("'unsafe-eval'"), "unsafe-eval を許しています");
  // HTMLの中に、直接書かれたスクリプト・スタイルが、残っていないこと(あれば、本番で動かなくなる)
  for (const f of PAGES) {
    const html = fs.readFileSync(path.resolve(SITE, f), 'utf8');
    ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), f + ': 直接書かれた <script> があります');
    ok(!/<style[\s>]/i.test(html), f + ': 直接書かれた <style> があります');
    ok(!/\sstyle\s*=/i.test(html), f + ': style="…" があります');
    ok(!/\son[a-z]+\s*=/i.test(html), f + ': onclick="…" などがあります');
  }
});

test('CSP(配信ヘッダー付きの実行のみ): 画面に直接差し込まれたスクリプトは、実行されない', async () => {
  if (!server) return;      // WITH_HEADERS=1 のときだけ、意味がある
  const p = await open();
  const ran = await p.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.__pwn = 1'; document.body.appendChild(s); return window.__pwn === 1; });
  eq(ran, false, '差し込んだスクリプトが、実行されました');
  ok(cspViolations.length > 0, 'ブロックの記録が、ありません');
  cspViolations.length = 0;  // この検査で出るブロックは、想定どおり
});

test('head: 説明文・テーマ色・ファビコンが設定され、画像ファイルが正しい大きさで用意されている', async () => {
  const dir = SITE;
  for (const f of PAGES) {
    const html = fs.readFileSync(path.join(dir, f), 'utf8');
    ok(/<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/.test(html), f + ': SVGのファビコンがありません');
    ok(/<link rel="icon" href="\/favicon\.ico" sizes="48x48">/.test(html), f + ': ICOのファビコンがありません');
    ok(/<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/.test(html), f + ': apple-touch-icon がありません');
    ok(/<meta name="theme-color" content="#1c2e4a">/.test(html), f + ': theme-color がありません');
  }
  for (const f of ['index.html', 'app/index.html', 'guide/index.html']) {
    const idx = fs.readFileSync(path.join(dir, f), 'utf8');
    const desc = (idx.match(/<meta name="description" content="([^"]+)"/) || [])[1] || '';
    ok(desc.length >= 40 && desc.length <= 120, `${f}: 説明文の長さが、40〜120字の範囲ではありません(${desc.length}字)`);
  }
  // 画像ファイルの大きさ(PNGは、先頭の決まった位置に、幅と高さが書かれている)
  const png = f => { const b = fs.readFileSync(path.join(dir, f)); ok(b.slice(1, 4).toString() === 'PNG', f + ' が、PNGではありません'); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
  eq(png('apple-touch-icon.png'), [180, 180]); eq(png('icon-192.png'), [192, 192]); eq(png('icon-512.png'), [512, 512]); eq(png('og-image.png'), [1200, 630]);
  const ico = fs.readFileSync(path.join(dir, 'favicon.ico'));
  eq([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 3], 'favicon.ico が、3サイズ入りのICOではありません');
  ok(/viewBox="0 0 512 512"/.test(fs.readFileSync(path.join(dir, 'favicon.svg'), 'utf8')), 'favicon.svg が壊れています');
  // 本番と同じ配信(WITH_HEADERS=1)のときは、実際に配信されること(状態と種類)を、サーバーへ直接アクセスして確かめる。
  // ページを開くだけでも、アイコンの読み込みがCSP(img-src)に引っかかれば、このテストが失敗する
  if (server) {
    const get = u => new Promise((resolve, reject) => http.get(serverUrl + u, r => { r.resume(); r.on('end', () => resolve([r.statusCode, r.headers['content-type']])); }).on('error', reject));
    eq(await get('favicon.svg'), [200, 'image/svg+xml']); eq(await get('favicon.ico'), [200, 'image/x-icon']); eq(await get('apple-touch-icon.png'), [200, 'image/png']);
    const p = await open({}); await pause(p, 300);
    noErrors(p);
  }
});

test('プライバシーポリシー: 見た目(外部のCSS)が読み込まれ、表が出る', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 740 } });
  const p = await ctx.newPage();
  p.errors = []; p.on('pageerror', e => p.errors.push(e.message));
  if (server) p.on('console', m => { if (/Content Security Policy|Refused to/.test(m.text())) cspViolations.push(m.text().slice(0, 200)); });
  await p.goto(server ? serverUrl + 'privacy' : 'file://' + path.resolve(SITE, 'privacy.html'));
  eq(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(247, 244, 238)', 'CSSが当たっていません');
  ok((await p.locator('table tr').count()) >= 3, '表が出ていません');
  ok((await p.textContent('body')).includes('テーマごとのメモ'));
  ok((await p.textContent('body')).includes('Googleフォーム'), '間違いの報告(Googleフォーム)の記載がありません');
  eq(p.errors, []);
  await ctx.close();
});

test('利用規約: 見た目(外部のCSS)が読み込まれ、運営者名・返金不可・コード共有禁止・Googleアカウントの記載がある', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 740 } });
  const p = await ctx.newPage();
  p.errors = []; p.on('pageerror', e => p.errors.push(e.message));
  if (server) p.on('console', m => { if (/Content Security Policy|Refused to/.test(m.text())) cspViolations.push(m.text().slice(0, 200)); });
  await p.goto(server ? serverUrl + 'terms.html' : 'file://' + path.resolve(SITE, 'terms.html'));
  eq(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(247, 244, 238)', 'CSSが当たっていません');
  const body = await p.textContent('body');
  ['あおたろ', 'yokotoki.app@gmail.com', '返金', '解除コード', '共有', 'Googleアカウント', '保証', '買い切り'].forEach(w => ok(body.includes(w), '利用規約に「' + w + '」の記載がありません'));
  ok(!body.includes('YOUR_') && !body.includes('○○'), '仮の文字が残っています');
  eq(await p.getAttribute('a[href="./privacy.html"]', 'href'), './privacy.html');
  eq(await p.getAttribute('.back-link', 'href'), './app/');
  eq(p.errors, []);
  await ctx.close();
});

test('フッター: 一覧の下に、利用規約とプライバシーポリシーへのリンクがあり、開ける。プライバシーポリシーには運営者名がある', async () => {
  const p = await open();
  const links = await p.locator('.footer-link a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href')]));
  eq(links, [['ヨコトキについて', '../'], ['使い方', '../guide/'], ['利用規約', '../terms.html'], ['プライバシーポリシー', '../privacy.html']]);
  const priv = fs.readFileSync(path.join(SITE, 'privacy.html'), 'utf8');
  ok(priv.includes('あおたろ') && priv.includes('./terms.html'), 'プライバシーポリシーに、運営者名か、利用規約へのリンクがありません');
});

// ── ブラウザの「戻る」 ─────────────────────────────
// 一覧が土台。テーマ・記録の画面は、履歴を1件だけ重ねる。「戻る」1回で一覧、一覧で「戻る」を押すと、アプリの外へ出る
const viewsOf = async p => [!(await isHidden(p, '#list-view')), !(await isHidden(p, '#practice-view')), !(await isHidden(p, '#record-view'))];   // [一覧, テーマ, 記録] のどれが見えているか
const goBackTo = async (p, ms = 350) => { await p.goBack(); await pause(p, ms); };

test('戻る: テーマを開いて「戻る」を押すと一覧に戻る。一覧でもう一度「戻る」を押すと、アプリの外へ出る', async () => {
  const p = await open();
  const url = p.url();
  await openTheme(p, '直接請求');
  eq(await viewsOf(p), [false, true, false]);
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '「戻る」で、一覧に戻りません');
  eq(p.url(), url, '一覧に戻るはずが、アプリの外へ出ました');
  await goBackTo(p);
  ok(p.url() !== url, '一覧で「戻る」を押したのに、アプリの外へ出ていません');
});

test('戻る: 「次のテーマへ」「おすすめ」を何度押しても、履歴は積み上がらず、「戻る」1回で一覧に戻る', async () => {
  const p = await open({ loggedIn: true });
  const url = p.url();
  await openTheme(p, '直接請求');
  await walkNext(p, 3);
  await jsClick(p, '#recommend-theme-btn'); await pause(p, 400);
  eq((await viewsOf(p))[1], true);
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '「戻る」1回で、一覧に戻るはず');
  eq(p.url(), url);
});

test('戻る: 画面の中の「一覧へ戻る」ボタンのあとは、履歴が余らない(「戻る」を押すと、アプリの外へ出る)。そのあと、別のテーマを開いて「戻る」を押しても、一覧に戻る', async () => {
  const p = await open();
  const url = p.url();
  await openTheme(p, '直接請求');
  await jsClick(p, '#back-to-list-btn'); await pause(p, 400);
  eq(await viewsOf(p), [true, false, false]);
  await openTheme(p, '条文の並べ替え');
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], 'ボタンで戻ったあとに開いたテーマからも、「戻る」で一覧に戻るはず');
  eq(p.url(), url);
  await goBackTo(p);
  ok(p.url() !== url, '履歴が余っていて、アプリの外へ出ません');
});

test('戻る: 「一覧へ戻る」を押した直後(戻りの処理が終わる前)に、別のテーマを開いても、一覧に引き戻されない。そのテーマから「戻る」で一覧に戻る', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  await p.evaluate(() => { document.getElementById('back-to-list-btn').click(); document.querySelector('.theme-link').click(); });
  await pause(p, 600);
  eq((await viewsOf(p))[1], true, '開いたテーマから、一覧に引き戻されました');
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '「戻る」で、一覧に戻るはず');
});

test('戻る: 「進む」を押すと、同じテーマが開く', async () => {
  const p = await open();
  await openTheme(p, '条文の並べ替え');
  const crumb = await p.textContent('#theme-breadcrumb');
  await goBackTo(p);
  eq((await viewsOf(p))[0], true);
  await p.goForward(); await pause(p, 600);
  eq(await viewsOf(p), [false, true, false], '「進む」で、テーマが開きません');
  eq(await p.textContent('#theme-breadcrumb'), crumb, '別のテーマが開きました');
});

test('戻る: 学習の記録を開いて「戻る」を押すと一覧に戻る。記録から、テーマを開いても、「戻る」1回で一覧に戻る', async () => {
  const p = await open(progCfg());
  const url = p.url();
  await openRecord(p);
  eq(await viewsOf(p), [false, false, true]);
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '記録画面から、「戻る」で一覧に戻りません');
  await openRecord(p);
  await jsClick(p, '#record-cta'); await pause(p, 600);
  eq((await viewsOf(p))[1], true, '記録画面のボタンで、テーマが開くはず');
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '記録→テーマのあとも、「戻る」1回で一覧に戻るはず');
  eq(p.url(), url);
});

test('戻る: テーマを開いたまま読み込み直しても、復帰したテーマから、「戻る」1回で一覧に戻る。記録画面で読み込み直したときは、一覧になり、「戻る」で外へ出る', async () => {
  const p = await open({ loggedIn: true });
  const url = p.url();
  await openTheme(p, '直接請求');
  await reloaded(p);
  eq((await viewsOf(p))[1], true, '復帰していません(この確認の前提)');
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '復帰したテーマから、「戻る」で、一覧に戻るはず');
  eq(p.url(), url, '一覧に戻るはずが、アプリの外へ出ました');
  const r = await open(progCfg());
  const rurl = r.url();
  await openRecord(r);
  await reloaded(r);
  eq(await viewsOf(r), [true, false, false], '記録画面で読み込み直したときは、一覧になるはず');
  await goBackTo(r);
  ok(r.url() !== rurl, '履歴の印が余っていて、「戻る」1回では、アプリの外へ出ません');
});

test('戻る: ログイン直後の後始末(URLの#のトークンを消す処理)が、テーマを開いたあとに動いても、履歴の印が消えない。そのテーマから、「戻る」で一覧に戻る', async () => {
  const p = await open();
  await openTheme(p, '直接請求');
  // 後始末は、ログイン直後の10秒間、0.5秒ごとに動く。テーマを開いたあとに動く場面を、確実に作る
  await p.evaluate(() => { history.replaceState(history.state, '', location.pathname + '#access_token=zzz&refresh_token=yyy'); clearAuthTokenFromUrl(); });
  eq(await p.evaluate(() => location.hash), '', 'トークンが、URLから消えていません(この確認の前提)');
  eq(await p.evaluate(() => (history.state || {}).yk), 'practice', '履歴の印が、消えました');
  await goBackTo(p);
  eq(await viewsOf(p), [true, false, false], '「戻る」で、一覧に戻るはず');
});

// ── LP・使い方ページ(アプリの入口) ─────────────────────
// サイトの根(/)がLP、アプリは /app/、使い方は /guide/ 。LPの文章は仮でも、入口の配線は、ここで守る
async function openSite(rel, { init, query = '', urls } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 740 }, hasTouch: true, isMobile: true });
  openContexts.push(ctx);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  if (urls) page.on('framenavigated', f => { if (f === page.mainFrame()) urls.push(f.url()); });   // 移動の記録(アプリが、あとから、URLの後ろを消しても、渡った様子を確かめられる)
  if (server) page.on('console', m => { if (/Content Security Policy|Refused to/.test(m.text())) cspViolations.push(m.text().slice(0, 200)); });
  await page.route('**/@supabase/supabase-js@*', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  if (init) await page.addInitScript(init.fn, init.arg);
  await page.goto(server ? serverUrl + rel + query : 'file://' + path.resolve(SITE, (rel === '' || rel.endsWith('/')) ? rel + 'index.html' : rel) + query);
  return page;
}
const AUTH_KEY = 'sb-alrieisjlvvmlsocnjxw-auth-token';
const setAuth = { fn: ([k, v]) => localStorage.setItem(k, v), arg: [AUTH_KEY, JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 9999999999 })] };

test('LP: 見た目(外部のCSS)が読み込まれ、「アプリを開く」「無料で試す」は /app/ へ、「使い方」は /guide/ へつながる。エラーはない', async () => {
  const p = await openSite('');
  eq(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(247, 244, 238)', 'CSSが当たっていません');
  eq(await p.locator('.site-nav a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href')])), [['使い方', './guide/'], ['アプリを開く', './app/']]);
  eq(await p.locator('.hero-buttons a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href')])), [['無料で試す', './app/'], ['使い方を見る', './guide/']]);
  eq(await p.locator('.site-footer a').evaluateAll(as => as.map(a => a.getAttribute('href'))), ['./guide/', './terms.html', './privacy.html']);
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'ページ全体が、横にはみ出しています');
  // ボタンの文字が、背景と同じ色で、読めなくならないこと(リンクの色の指定が、ボタンの白い文字を上書きした不具合の再発防止)
  for (const sel of ['.site-nav .btn-primary', '.hero-buttons .btn-primary']) eq(await p.evaluate(s => getComputedStyle(document.querySelector(s)).color, sel), 'rgb(255, 255, 255)', sel + ' の文字色が、白ではありません');
  eq(p.errors, []);
});

test('LP(配信ヘッダー付きのみ): 「アプリを開く」を押すと /app/ のアプリが開く。使い方のリンクからは /guide/ が開く', async () => {
  if (!server) return;
  const p = await openSite('');
  await p.click('.site-nav .btn-primary');
  await p.waitForSelector('#theme-list .theme-link', { state: 'attached' });
  eq(new URL(p.url()).pathname, '/app/');
  const g = await openSite('');
  await g.click('.site-nav a[href="./guide/"]');
  await g.waitForSelector('#sort');
  eq(new URL(g.url()).pathname, '/guide/');
  eq(p.errors.concat(g.errors), []);
});

test('LP: ログイン済みの人は、LPを見ずに /app/ へ移る。?lp=1 を付けると、LPを見られる。ログインしていない人・保存が壊れている人は、LPのまま', async () => {
  const to = async (opt) => { const p = await openSite('', opt); await pause(p, 400); return p; };
  const a = await to({ init: setAuth });
  ok(/\/app\/$/.test(a.url()), 'ログイン済みなのに、/app/ へ移っていません: ' + a.url());
  const b = await to({ init: setAuth, query: '?lp=1' });
  ok(!/\/app\//.test(b.url()), '?lp=1 でも、移っています: ' + b.url());
  eq(await count(b, '.hero'), 1);
  const c = await to({});
  ok(!/\/app\//.test(c.url()), 'ログインしていないのに、移っています');
  const d = await to({ init: { fn: ([k]) => localStorage.setItem(k, '{こわれたJSON'), arg: [AUTH_KEY] } });
  ok(!/\/app\//.test(d.url()), '保存が壊れているときは、LPのままのはず');
  eq(d.errors, []);
  const e = await to({ init: { fn: ([k, v]) => localStorage.setItem(k, v), arg: [AUTH_KEY, '{}'] } });
  ok(!/\/app\//.test(e.url()), '中身が空の保存では、移らないはず');
});

test('LP(配信ヘッダー付きのみ): ログイン済みでも、サイトの中(アプリの下のリンク・使い方の「トップ」)から来たときは、LPを見られる。外のサイトから来たときは、アプリへ移る', async () => {
  if (!server) return;      // 前のページ(referrer)は、本物のサーバーでないと、付かない
  const a = await openSite('app/', { init: setAuth });
  await a.waitForSelector('#theme-list .theme-link', { state: 'attached' });
  await a.click('.footer-link a[href="../"]');
  await a.waitForSelector('.hero');
  eq(new URL(a.url()).pathname, '/', 'アプリの下のリンクから、LPが開くはず');
  await a.waitForTimeout(400);
  eq(await count(a, '.hero'), 1, 'LPから、アプリへ戻されています');
  const g = await openSite('guide/', { init: setAuth });
  await g.click('.site-nav a[href="../"]');
  await g.waitForSelector('.hero');
  await g.waitForTimeout(400);
  eq(new URL(g.url()).pathname, '/', '使い方の「トップ」から、LPが開くはず');
  // 外のサイトから来たとき(Xのリンクなど)は、これまでどおり、アプリへ移る
  const ctx = await browser.newContext({ viewport: { width: 390, height: 740 } });
  openContexts.push(ctx);
  const x = await ctx.newPage();
  await x.addInitScript(setAuth.fn, setAuth.arg);
  await x.route('**/@supabase/supabase-js@*', r => r.fulfill({ contentType: 'application/javascript', body: STUB }));
  await x.goto(serverUrl, { referer: 'https://x.com/' });
  await x.waitForTimeout(500);
  eq(new URL(x.url()).pathname, '/app/', '外から来たのに、アプリへ移っていません');
});

test('LP: ログインの戻り(?code= / #access_token= / エラー)が、/ に戻ってきても、そのまま /app/ へ渡す(Supabaseの Site URL が、まだ / でも、ログインが途切れない)', async () => {
  const go = async (query, hash) => { const urls = []; const p = await openSite('', { query: query + hash, urls }); await pause(p, 400); return { p, urls: urls.map(u => u.replace(/^.*?(\/app\/)/, '$1')) }; };
  let r = await go('?code=abc123', '');
  ok(r.urls.includes('/app/?code=abc123'), '?code= が、/app/ へ渡っていません: ' + fmt(r.urls));
  r = await go('', '#access_token=tok&refresh_token=ref&token_type=bearer');
  ok(r.urls.includes('/app/#access_token=tok&refresh_token=ref&token_type=bearer'), '#access_token が、/app/ へ渡っていません: ' + fmt(r.urls));
  r = await go('?error=access_denied&error_description=denied', '');
  ok(r.urls.includes('/app/?error=access_denied&error_description=denied'), 'エラーの戻りが、/app/ へ渡っていません: ' + fmt(r.urls));
});

test('LP: lp.js が見るログイン状態の保存名は、アプリが使うSupabaseのプロジェクトと、一致している', async () => {
  const appJs = fs.readFileSync(path.resolve(SITE, 'app.js'), 'utf8');
  const ref = (appJs.match(/https:\/\/([a-z0-9]+)\.supabase\.co/) || [])[1];
  ok(ref, 'app.js から、Supabaseのプロジェクト識別子が読み取れません');
  const lp = fs.readFileSync(path.resolve(SITE, 'lp.js'), 'utf8');
  ok(lp.includes(`sb-${ref}-auth-token`), `lp.js の保存名が、プロジェクト(${ref})と一致しません。プロジェクトを変えたときは、lp.js も直す`);
});

test('使い方ページ: 見た目が読み込まれ、6つの節(ログイン・仕分け・閲覧モード・ポイント・メモ・ほかの機能)・画像・トップ・アプリへのリンクがある。エラーはない', async () => {
  const p = await openSite('guide/');
  eq(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(247, 244, 238)', 'CSSが当たっていません');
  eq(await count(p, 'h1.page-title'), 1);
  eq(await p.locator('section.g-section').evaluateAll(es => es.map(e => e.id)), ['login', 'sort', 'view', 'tip', 'memo', 'others'], '6つの節がありません');
  eq(await p.locator('.g-toc a').evaluateAll(as => as.map(a => a.getAttribute('href'))), ['#login', '#sort', '#view', '#tip', '#memo', '#others']);
  eq(await count(p, '#others .g-table tr'), 10, '「ほかの機能」の表が、10行ではありません');
  await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 400) { scrollTo(0, y); await new Promise(r => setTimeout(r, 60)); } });
  await p.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 10000 });
  eq(await p.evaluate(() => [...document.images].filter(i => i.naturalWidth === 0).length), 0, '読み込めていない画像があります');
  eq(await p.evaluate(() => document.querySelectorAll('[style]').length), 0, 'style属性があります(CSPで止まります)');
  eq(await p.locator('.site-nav a').evaluateAll(as => as.map(a => [a.textContent, a.getAttribute('href')])), [['トップ', '../'], ['アプリを開く', '../app/']]);
  eq(await p.locator('.site-footer a').evaluateAll(as => as.map(a => a.getAttribute('href'))), ['../', '../terms.html', '../privacy.html']);
  eq(p.errors, []);
});

test('利用規約・プライバシーポリシー: 「アプリに戻る」は、/app/ へつながる', async () => {
  if (!server) return;
  for (const f of ['terms.html', 'privacy.html']) {
    const p = await openSite(f);
    await p.click('.back-link');
    await p.waitForSelector('#theme-list .theme-link', { state: 'attached' });
    eq(new URL(p.url()).pathname, '/app/', f);
  }
});

test('ログイン: Googleログインの戻り先は、いま開いているアプリのURL(/app/)。ファイルを直接開いたときは、指定しない', async () => {
  const p = await open();
  await p.click('#google-login-btn'); await pause(p);
  const args = await p.evaluate(() => window.__oauthArgs);
  if (server) eq(args, { provider: 'google', options: { redirectTo: serverUrl + 'app/' } });
  else eq(args, { provider: 'google' });
});

// ── カテゴリの複数選択 ─────────────────────────────
// 並び順(multiCats): 憲法(1)=直接請求・条文の並べ替え・太字 / 行政手続法(12)=G1手続・G1聴聞 / 行政不服審査法(13)=G2審査 / 民法(21,有料)=有料テーマ / 民法総則(22)=M1代理 / 民法物権(23)=M2抵当 / 空のカテゴリ(24)=テーマなし
const MC = { loggedIn: true, multiCats: true };
const crumbTitle = async p => (await p.textContent('#theme-breadcrumb')).split('› ').pop();
async function walkNext(p, n) {   // いまのテーマから「次のテーマへ」を n-1 回押して、開いたテーマ名を順に返す
  const seen = [await crumbTitle(p)];
  for (let i = 1; i < n; i++) {
    const prev = seen[seen.length - 1];
    await p.click('#next-theme-btn');
    await waitFor(p, t => { const x = document.getElementById('theme-breadcrumb').textContent; return !!x && !x.endsWith('› ' + t); }, prev, '次のテーマ');
    await pause(p, 250);
    seen.push(await crumbTitle(p));
  }
  return seen;
}

test('カテゴリ選択: 科目ごとのまとまりで並ぶ。2つ以上あるまとまりだけ「すべて」が付く。テーマが1つもないカテゴリは、出ない', async () => {
  const p = await open(MC);
  eq(await p.locator('#category-panel').isVisible(), false, '最初は、閉じています');
  eq(await categorySummary(p), 'カテゴリ: すべて');
  await p.click('#category-toggle'); await pause(p, 100);
  eq(await p.locator('#category-panel').isVisible(), true);
  eq(await p.getAttribute('#category-toggle', 'aria-expanded'), 'true');
  eq(await p.locator('.category-group-head span').allTextContents(), ['行政法(すべて)', '民法(すべて)']);
  eq(await p.locator('.category-option-name').allTextContents(), ['憲法', '行政手続法', '行政不服審査法', '民法', '民法総則', '民法物権'], '空のカテゴリが出ています');
  eq(await p.locator('.category-option-count').allTextContents(), ['3', '2', '1', '1', '1', '1']);
  eq(await p.locator('#category-clear-btn').isDisabled(), true, '何も選んでいないときは、「すべて解除」は押せない');
  noErrors(p);
});

test('カテゴリ選択: 1つしかないまとまりだけの構成では、「すべて」は出ない(既定のテストデータ)', async () => {
  const p = await open({ loggedIn: true });
  await p.click('#category-toggle'); await pause(p, 100);
  eq(await count(p, '.category-group-head'), 0);
  eq(await p.locator('.category-option-name').allTextContents(), ['憲法', '民法']);
});

test('カテゴリ選択: 開閉・Escで閉じる・要約・すべて解除', async () => {
  const p = await open(MC);
  await p.click('#category-toggle'); await pause(p, 100);
  await jsClick(p, '#category-options input[value="c1"]'); await pause(p, 150);
  eq(await categorySummary(p), 'カテゴリ: 憲法');
  eq(await p.evaluate(() => document.getElementById('category-toggle').classList.contains('active')), true, '絞り込み中の印');
  await jsClick(p, '#category-options input[value="m1"]'); await jsClick(p, '#category-options input[value="g1"]'); await pause(p, 150);
  eq(await categorySummary(p), 'カテゴリ: 憲法 ほか2', '名前の順は、選んだ順ではなく、カテゴリ順');
  await p.keyboard.press('Escape'); await pause(p, 100);
  eq(await p.locator('#category-panel').isVisible(), false, 'Escで閉じます');
  eq(await p.getAttribute('#category-toggle', 'aria-expanded'), 'false');
  await p.click('#category-toggle'); await pause(p, 100);
  await p.click('#category-clear-btn'); await pause(p, 200);
  eq(await categorySummary(p), 'カテゴリ: すべて');
  eq(await listHeadings(p), ['憲法', '行政手続法', '行政不服審査法', '民法', '民法総則', '民法物権'], '解除すると、全カテゴリの一覧に戻る');
  eq(await p.evaluate(() => document.getElementById('category-toggle').classList.contains('active')), false);
  noErrors(p);
});

test('カテゴリ選択: 並べ替えなしのときは、見出しとテーマが、カテゴリ順に並ぶ(選んだ順ではない)。選んだカテゴリだけが出る', async () => {
  const p = await open(MC);
  await pickCategories(p, ['m1', 'c1']);   // 選んだ順は、民法総則 → 憲法
  eq(await listHeadings(p), ['憲法', '民法総則']);
  eq(await listTitles(p), ['直接請求', '条文の並べ替え', '<b>太字</b>と"引用"', 'M1代理']);
  await pickCategories(p, ['g1', 'g2']);
  eq(await listHeadings(p), ['行政手続法', '行政不服審査法']);
  eq(await listTitles(p), ['G1手続', 'G1聴聞', 'G2審査']);
  noErrors(p);
});

test('カテゴリ選択: まとまりのチェックで、まとめて選ぶ・外せる。一部だけのときは「一部」の表示', async () => {
  const p = await open(MC);
  await p.click('#category-toggle'); await pause(p, 100);
  const state = () => p.evaluate(() => { const h = document.querySelector('#category-options input[data-group="1"]'); return { checked: h.checked, indeterminate: h.indeterminate, g1: document.querySelector('input[value="g1"]').checked, g2: document.querySelector('input[value="g2"]').checked }; });
  await jsClick(p, '#category-options input[data-group="1"]'); await pause(p, 150);
  eq(await state(), { checked: true, indeterminate: false, g1: true, g2: true });
  eq(await categorySummary(p), 'カテゴリ: 行政手続法 ほか1');
  eq(await listHeadings(p), ['行政手続法', '行政不服審査法']);
  await jsClick(p, '#category-options input[value="g2"]'); await pause(p, 150);
  eq(await state(), { checked: false, indeterminate: true, g1: true, g2: false }, '一部だけ選んでいる');
  await jsClick(p, '#category-options input[data-group="1"]'); await pause(p, 150);   // 一部のとき押すと、全部になる
  eq(await state(), { checked: true, indeterminate: false, g1: true, g2: true });
  await jsClick(p, '#category-options input[data-group="1"]'); await pause(p, 150);   // 全部のとき押すと、全部外れる
  eq(await state(), { checked: false, indeterminate: false, g1: false, g2: false });
  eq(await categorySummary(p), 'カテゴリ: すべて');
  noErrors(p);
});

test('カテゴリ選択: 民法のまとまり(21〜23)も、まとめて選べる。ほかのまとまりは、巻き込まない', async () => {
  const p = await open(MC);
  await p.click('#category-toggle'); await pause(p, 100);
  await jsClick(p, '#category-options input[data-group="2"]'); await pause(p, 150);
  eq(await listHeadings(p), ['民法', '民法総則', '民法物権']);
  eq(await p.evaluate(() => document.querySelector('input[value="g1"]').checked || document.querySelector('input[value="c1"]').checked), false);
});

test('カテゴリ選択: 並べ替え中は、2つ以上選ぶと、見出しなしの1つの順番になる。1つだけなら、そのカテゴリの見出しの下で並べ替わる', async () => {
  const logs = [...manyLogs('g2_t1', 5, 5, 3), ...manyLogs('g1_t1', 5, 0, 3)];   // G2審査=100% / G1手続=0% / G1聴聞=未挑戦
  const p = await open({ ...MC, logs });
  await pickCategories(p, ['g1', 'g2']);
  await pickSort(p, '#sort-toggle-btn');   // 正答率が低い順(未挑戦が先頭)
  eq(await listHeadings(p), [], '2つ以上選んでいる並べ替え中は、見出しを出さない');
  eq(await listTitles(p), ['G1聴聞', 'G1手続', 'G2審査']);
  await pickCategories(p, ['g1']);
  eq(await listHeadings(p), ['行政手続法'], '1つだけ選んだときは、見出しが出る');
  eq(await listTitles(p), ['G1聴聞', 'G1手続']);
  await pickSort(p, '#sort-none-btn');   // テーマ順に戻す
  eq(await listTitles(p), ['G1手続', 'G1聴聞']);
  noErrors(p);
});

test('カテゴリ選択: 「次のテーマへ」の順番が、一覧の順番と一致する(並べ替えなし・あり)。選んだ範囲の中だけを、ぐるっと回る', async () => {
  const logs = [...manyLogs('g2_t1', 5, 5, 3), ...manyLogs('g1_t1', 5, 0, 3)];
  const p = await open({ ...MC, logs });
  await pickCategories(p, ['g1', 'g2']);
  let list = await listTitles(p);
  eq(list, ['G1手続', 'G1聴聞', 'G2審査']);
  await openTheme(p, list[0]);
  eq(await walkNext(p, 4), ['G1手続', 'G1聴聞', 'G2審査', 'G1手続'], 'テーマ順: 範囲の外(憲法・民法)に出ず、最後からは、最初へ戻る');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await pickSort(p, '#sort-toggle-btn');
  list = await listTitles(p);
  eq(list, ['G1聴聞', 'G1手続', 'G2審査']);
  await openTheme(p, list[0]);
  eq(await walkNext(p, 4), [...list, list[0]], '並べ替え中: 一覧と同じ順番で、進む');
  noErrors(p);
});

test('カテゴリ選択: 「次のテーマへ」は、選んだ範囲の中だけを回る', async () => {
  const p = await open(MC);
  await pickCategories(p, ['g2', 'm1']);
  eq(await listTitles(p), ['G2審査', 'M1代理']);
  await openTheme(p, 'M1代理');
  await p.click('#next-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.endsWith('› G2審査'), null, '次へ');   // 範囲は2つ。1つ進むと、もう1つのほう(一周して、戻ってくる)
  noErrors(p);
});

test('カテゴリ選択: 「おすすめのテーマへ」は、選んだ範囲の外のテーマを、すすめない(外のほうが、点数が高くても)', async () => {
  const p = await open({ ...MC, logs: recLogs });   // 憲法の「直接請求」が、苦手で放置(点数が、いちばん高い)
  await pickCategories(p, ['g1', 'g2']);
  await openTheme(p, 'G2審査');
  await p.click('#recommend-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.endsWith('› G1手続'), null, '範囲内で、いまのテーマを除いた先頭');
  await p.close();
  const q = await open({ ...MC, logs: recLogs });   // 範囲を絞らなければ、「直接請求」がすすめられる
  await openTheme(q, 'G2審査');
  await q.click('#recommend-theme-btn');
  await waitFor(q, () => document.getElementById('theme-breadcrumb').textContent.endsWith('› 直接請求'), null, '絞らないときの、おすすめ');
});

test('カテゴリ選択: ブックマークなど、ほかの絞り込みと、組み合わせられる', async () => {
  const p = await open({ ...MC, bookmarks: ['g1_t1', 'm1_t1'] });
  await p.click('.filter-btn[data-filter="bookmark"]'); await pause(p, 150);
  await pickCategories(p, ['g1']);
  eq(await listTitles(p), ['G1手続']);
  await pickCategories(p, ['g1', 'm1']);
  eq(await listTitles(p), ['G1手続', 'M1代理']);
  await pickCategories(p, ['g2']);
  eq(await count(p, '.theme-link'), 0);
  eq((await p.textContent('#theme-list')).includes('該当するテーマが見つかりません'), true);
  noErrors(p);
});

test('カテゴリ選択: 選んだカテゴリを、読み込み直しても覚えている。開いていたテーマに戻っても、範囲が続く', async () => {
  const p = await open(MC);
  await pickCategories(p, ['g1', 'g2']);
  await openTheme(p, 'G2審査');
  await p.reload();
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.endsWith('› G2審査'), null, '読み込み直しからの復帰');
  await pause(p, 300);
  eq(await p.evaluate(() => sessionStorage.getItem('yokotoki_categories')), '["g1","g2"]');
  await p.click('#next-theme-btn');
  await waitFor(p, () => document.getElementById('theme-breadcrumb').textContent.endsWith('› G1手続'), null, '範囲(行政法の2つ)の中で、ぐるっと回る。範囲が消えていると、有料テーマへ進む');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  eq(await categorySummary(p), 'カテゴリ: 行政手続法 ほか1');
  eq(await listTitles(p), ['G1手続', 'G1聴聞', 'G2審査']);
  noErrors(p);
});

test('カテゴリ選択: 覚えていた選択に、なくなったカテゴリ・空のカテゴリ・壊れた値が混ざっていても、壊れない', async () => {
  let p = await open({ ...MC, sessionStorage: { yokotoki_categories: JSON.stringify(['zzz', 'g1', 'e0', 5, null]) } });
  eq(await categorySummary(p), 'カテゴリ: 行政手続法', '実在して、テーマがあるカテゴリだけが残る');
  eq(await listTitles(p), ['G1手続', 'G1聴聞']);
  noErrors(p); await p.close();
  p = await open({ ...MC, sessionStorage: { yokotoki_categories: JSON.stringify(['zzz', 'e0']) } });
  eq(await categorySummary(p), 'カテゴリ: すべて', '実在しないものだけなら、すべて扱い(一覧が空にならない)');
  eq((await listTitles(p)).length, 9);
  eq(await p.evaluate(() => document.getElementById('category-clear-btn').disabled), true);
  noErrors(p); await p.close();
  for (const bad of ['{{{', '"x"', '{"a":1}', 'null', '']) {
    p = await open({ ...MC, sessionStorage: { yokotoki_categories: bad } });
    eq(await categorySummary(p), 'カテゴリ: すべて', `壊れた値(${bad})は、すべて扱い`);
    eq((await listTitles(p)).length, 9);
    noErrors(p); await p.close();
  }
});

test('カテゴリ選択: 検索と、組み合わせられる(選んだカテゴリの中だけにヒットする)', async () => {
  const p = await open(MC);
  await doSearch(p, 'カード');   // G1・G2・M1・M2のカード文に含まれる
  const all = await listTitles(p);
  ok(all.includes('G1手続') && all.includes('M1代理'), all.join(','));
  await pickCategories(p, ['g1']);
  eq(await listTitles(p), ['G1手続', 'G1聴聞']);
  noErrors(p);
});

test('カテゴリ選択: 「すべて選択」で全部にチェックが入り、そこから外して、除外の絞り込みができる', async () => {
  const p = await open(MC);
  await p.click('#category-toggle'); await pause(p, 100);
  eq(await p.locator('#category-all-btn').isDisabled(), false);
  await p.click('#category-all-btn'); await pause(p, 200);
  eq(await p.locator('#category-options input[value]:checked').count(), 6, '全部にチェックが入る');
  eq(await categorySummary(p), 'カテゴリ: すべて', '全部選んでいるのは、「すべて」と同じ');
  eq(await p.locator('#category-all-btn').isDisabled(), true, '全部選んでいるときは、「すべて選択」は押せない');
  eq(await p.locator('#category-clear-btn').isDisabled(), false);
  eq(await p.evaluate(() => document.getElementById('category-toggle').classList.contains('active')), false, '絞り込み中の印は、出ない');
  eq((await listTitles(p)).length, 9);
  await jsClick(p, '#category-options input[value="m2"]'); await pause(p, 200);   // 民法物権を外す
  eq(await categorySummary(p), 'カテゴリ: 民法物権を除く');
  eq(await p.evaluate(() => document.getElementById('category-toggle').classList.contains('active')), true);
  eq(await listHeadings(p), ['憲法', '行政手続法', '行政不服審査法', '民法', '民法総則']);
  eq(await p.evaluate(() => document.querySelector('#category-options input[data-group="2"]').indeterminate), true, '民法のまとまりは「一部」');
  eq(await p.locator('#category-all-btn').isDisabled(), false);
  await jsClick(p, '#category-options input[value="m1"]'); await pause(p, 200);
  eq(await categorySummary(p), 'カテゴリ: 民法総則・民法物権を除く');
  await jsClick(p, '#category-options input[value="g2"]'); await pause(p, 200);
  eq(await categorySummary(p), 'カテゴリ: 憲法 ほか2', '外したのが3つになると、選んだほうの表示');
  await p.click('#category-all-btn'); await pause(p, 200);   // 途中からでも、全部に戻せる
  eq(await categorySummary(p), 'カテゴリ: すべて');
  eq((await listTitles(p)).length, 9);
  noErrors(p);
});

test('カテゴリ選択: 除外した絞り込みでも、「次のテーマへ」は、残したカテゴリの中だけを回る', async () => {
  const p = await open(MC);
  await p.click('#category-toggle'); await pause(p, 100);
  await p.click('#category-all-btn');
  await jsClick(p, '#category-options input[value="c1"]'); await jsClick(p, '#category-options input[value="c2"]'); await pause(p, 200);   // 憲法・民法を除く
  eq(await categorySummary(p), 'カテゴリ: 憲法・民法を除く');
  eq(await listTitles(p), ['G1手続', 'G1聴聞', 'G2審査', 'M1代理', 'M2抵当']);
  await openTheme(p, 'G2審査');
  eq(await walkNext(p, 5), ['G2審査', 'M1代理', 'M2抵当', 'G1手続', 'G1聴聞']);
  noErrors(p);
});

// ── テーマのポイント ──
const TIPS = { c1_t1: '最初の段落です。\n同じ段落の、2行目です。\n\nただし、例外があります。' };
const tipInfo = p => p.evaluate(() => ({
  shown: !document.getElementById('tip').hidden && getComputedStyle(document.getElementById('tip')).display !== 'none',
  open: document.getElementById('tip-toggle').getAttribute('aria-expanded') === 'true',
  bodyVisible: !document.getElementById('tip-body').hidden,
  paragraphs: [...document.querySelectorAll('#tip-body p')].map(x => { const lines = ['']; x.childNodes.forEach(n => { if (n.nodeName === 'BR') lines.push(''); else lines[lines.length - 1] += n.textContent; }); return lines; })   // 段落ごとの、行の配列
}));

test('ポイント: あるテーマだけ「💡 ポイント」が出る。最初は閉じていて、押すと開き、もう一度押すと閉じる', async () => {
  const p = await open({ tips: TIPS });
  await openTheme(p, '条文の並べ替え');
  eq((await tipInfo(p)).shown, false, 'ポイントのないテーマに、ボタンが出ています');
  await p.click('#back-to-list-btn'); await pause(p, 300);
  await openTheme(p, '直接請求');
  eq(await tipInfo(p), { shown: true, open: false, bodyVisible: false, paragraphs: [['最初の段落です。', '同じ段落の、2行目です。'], ['ただし、例外があります。']] });
  eq((await p.textContent('#tip-toggle')).includes('ポイント'), true);
  eq((await p.textContent('#tip-toggle')).includes('見分け方'), false, '見出しは「ポイント」だけのはず');
  await p.click('#tip-toggle'); await pause(p, 100);
  eq(await p.locator('#tip-body').isVisible(), true);
  eq((await tipInfo(p)).open, true);
  eq(await count(p, '#tip-body p'), 2, '空行で、段落が分かれるはず(改行1つは、同じ段落)');
  await p.click('#tip-toggle'); await pause(p, 100);
  eq(await p.locator('#tip-body').isVisible(), false);
  noErrors(p);
});

test('ポイント: 空行は段落の間をあけ、改行1つは行間のまま詰めて表示する(段落の間 > 行の間)', async () => {
  const p = await open({ tips: { c1_t1: '一行目\n二行目\n三行目\n\n四行目\n\n五行目' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 150);
  eq(await count(p, '#tip-body p'), 3);
  eq(await count(p, '#tip-body p br'), 2, '改行1つは、<br>になるはず');
  const m = await p.evaluate(() => {
    const ps = [...document.querySelectorAll('#tip-body p')];
    const lh = parseFloat(getComputedStyle(ps[0]).lineHeight);
    const r = ps.map(x => x.getBoundingClientRect());
    return { lh, h0: r[0].height, h1: r[1].height, gap01: r[1].top - r[0].bottom, gap12: r[2].top - r[1].bottom };
  });
  ok(Math.abs(m.h0 - 3 * m.lh) < 2, '段落の中の3行が、行間のまま(余分な間なし)になっていません: ' + JSON.stringify(m));
  ok(Math.abs(m.h1 - m.lh) < 2, JSON.stringify(m));
  ok(m.gap01 >= 10 && m.gap12 >= 10, '段落の間が、あいていません: ' + JSON.stringify(m));
  noErrors(p);
});

const tipOpenWith = async (body) => {
  const p = await open({ tips: { c1_t1: body } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 150);
  return p;
};
const tipChildTags = p => p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.tagName));

test('ポイント(表): 「|」で区切った行が表になる。1行目が見出し(太字・背景色つき)。1列目は、ふつうのセルで、**を付けたセルだけが太字', async () => {
  const p = await tipOpenWith('表の前の文章です。\n\n|訴えの種類|傷の重さ|期間の制限|\n|**取消しの訴え**|軽い(手続・定款の違反)|決議から3か月以内|\n|無効確認の訴え|重い(内容が法令に違反)|なし|\n\n表のあとの文章です。');
  eq(await tipChildTags(p), ['P', 'DIV', 'P'], '文章・表・文章の順に並ぶはず');
  eq(await count(p, '#tip-body table'), 1);
  eq(await p.locator('#tip-body thead th').allTextContents(), ['訴えの種類', '傷の重さ', '期間の制限']);
  eq(await count(p, '#tip-body tbody tr'), 2);
  eq(await p.locator('#tip-body tbody tr').first().locator('td').allTextContents(), ['取消しの訴え', '軽い(手続・定款の違反)', '決議から3か月以内']);
  eq(await count(p, '#tip-body tbody th'), 0, '1列目は、見出し(th)にならず、ふつうのセル(td)のはず');
  eq(await p.locator('#tip-body table strong').allTextContents(), ['取消しの訴え'], '**を付けたセルだけが、太字のはず');
  const st = await p.evaluate(() => {
    const w = e => getComputedStyle(e).fontWeight;
    const rows = [...document.querySelectorAll('#tip-body tbody tr')];
    return { head: w(document.querySelector('#tip-body thead th')), headBg: getComputedStyle(document.querySelector('#tip-body thead th')).backgroundColor,
      strong: w(document.querySelector('#tip-body tbody strong')), plainFirst: w(rows[1].querySelector('td')), border: getComputedStyle(rows[1].querySelector('td')).borderTopWidth };
  });
  eq(st.head, '700'); ok(st.headBg !== 'rgba(0, 0, 0, 0)' && st.headBg !== 'transparent', '見出し行に、背景色が付いていません: ' + st.headBg);
  eq(st.strong, '700'); ok(st.plainFirst !== '700', '**のない1列目が、太字になっています');
  eq(st.border, '1px', 'セルの枠線が、ありません');
  eq(await count(p, '#tip-body p'), 2);
  noErrors(p);
});

test('ポイント(表): 列が足りない行は、空のセルで補う。表が最後でも、下の余白は残らない。表の前後に空行がなくても、文章と表は分かれる', async () => {
  const p = await tipOpenWith('前の文章\n|a|b|c|\n|d|\n|e|f|g|');
  eq(await tipChildTags(p), ['P', 'DIV']);
  eq(await p.evaluate(() => [...document.querySelectorAll('#tip-body tbody tr')].map(tr => [...tr.children].map(c => c.textContent))), [['d', '', ''], ['e', 'f', 'g']]);
  eq(await p.evaluate(() => getComputedStyle(document.querySelector('#tip-body .tip-table-wrap')).marginBottom), '0px', '最後のブロックの下に、余白が残っています');
  noErrors(p);
});

test('ポイント(表): 幅が足りない表(4列以上)だけが、横にスクロールする。3列は、収まる。ページ全体は、横にはみ出さない', async () => {
  const p = await tipOpenWith('|a|b|c|\n|あ|い|う|\n\n|甲|乙|丙|丁|戊|\n|1|2|3|4|5|');
  const m = await p.evaluate(() => {
    const ws = [...document.querySelectorAll('#tip-body .tip-table-wrap')];
    return { wraps: ws.map(w => ({ ox: getComputedStyle(w).overflowX, sw: w.scrollWidth, cw: w.clientWidth })), page: document.documentElement.scrollWidth, vw: window.innerWidth };
  });
  eq(m.wraps.length, 2);
  ok(m.wraps[0].sw <= m.wraps[0].cw + 1, '3列の表が、はみ出しています: ' + JSON.stringify(m));
  ok(m.wraps[1].sw > m.wraps[1].cw + 1, '5列の表が、横にスクロールできる幅になっていません: ' + JSON.stringify(m));
  eq(m.wraps[1].ox, 'auto');
  ok(m.page <= m.vw + 1, 'ページ全体が、横にはみ出しています: ' + JSON.stringify(m));
  noErrors(p);
});

test('ポイント(表): 4列以上の表は、1列目(行の名前)が左に固定され、横にスクロールしても残る。列の幅には、下限と上限がある。3列以下の表は、固定しない', async () => {
  const long = 'あ'.repeat(60);
  const p = await tipOpenWith('|制度|取り上げるもの|行政不服審査|行政事件訴訟|\n|**職権探知主義**|当事者が主張していない**事実**|認められると解されている|**認められない**|\n|職権証拠調べ|' + long + '|できる|できる|\n\n|a|b|c|\n|d|e|f|');
  const m = await p.evaluate(() => {
    const [wide, narrow] = [...document.querySelectorAll('#tip-body .tip-table-wrap')];
    const w = wide.querySelector('table');
    const widths = [...w.rows[0].cells].map(c => Math.round(c.getBoundingClientRect().width));
    const pos = el => getComputedStyle(el).position;
    const longCell = w.rows[2].cells[1].getBoundingClientRect().width, firstMax = Math.max(...[...w.rows].map(r => r.cells[0].getBoundingClientRect().width));
    wide.scrollLeft = wide.scrollWidth;
    const wl = wide.getBoundingClientRect().left;
    return {
      widths, longCell, firstMax, sw: wide.scrollWidth, cw: wide.clientWidth, scrolled: wide.scrollLeft,
      posWideFirst: pos(w.rows[0].cells[0]), posWideBody: pos(w.rows[1].cells[0]), posWideSecond: pos(w.rows[1].cells[1]), posNarrow: pos(narrow.querySelector('td')),
      firstLeftAfterScroll: Math.round(w.rows[1].cells[0].getBoundingClientRect().left - wl),
      bg: getComputedStyle(w.rows[1].cells[0]).backgroundColor, bgHead: getComputedStyle(w.rows[0].cells[0]).backgroundColor,
      page: document.documentElement.scrollWidth, vw: window.innerWidth
    };
  });
  eq([m.posWideFirst, m.posWideBody, m.posWideSecond, m.posNarrow], ['sticky', 'sticky', 'static', 'static'], '固定するのは、4列以上の表の1列目だけのはず');
  ok(m.sw > m.cw + 1 && m.scrolled > 0, '横にスクロールできていません: ' + JSON.stringify(m));
  ok(Math.abs(m.firstLeftAfterScroll) <= 1, '右端までスクロールしても、1列目が、左端に残るはず: ' + JSON.stringify(m));
  ok(m.bg !== 'rgba(0, 0, 0, 0)' && m.bgHead !== 'rgba(0, 0, 0, 0)', '固定した列が、透けています(後ろの文字が、見えてしまう)');
  m.widths.forEach(w => ok(w >= 58, '列の幅が、下限より狭い: ' + JSON.stringify(m.widths)));
  ok(m.widths.slice(1).every(w => w >= 70), '2列目以降は、4文字が1行に収まる幅があるはず: ' + JSON.stringify(m.widths));
  ok(m.longCell <= 16 * 13 + 1, '長い文章の列が、上限(16em)を超えて広がっています: ' + m.longCell);
  ok(m.firstMax <= 8 * 13 + 1, '1列目が、上限(8em)を超えて広がっています: ' + m.firstMax);
  ok(m.page <= m.vw + 1, 'ページ全体が、横にはみ出しています');
  noErrors(p);
});

test('ポイント(表): 記号やHTMLの文字、閉じていない**は、文字として出る(スクリプトは動かない)。表の行が1行だけなら、表にしない', async () => {
  const p = await tipOpenWith('|見出し|<img src=x onerror="window.__xss=1">|\n|<b>太字</b>|閉じない**|\n\n|ひとつだけ|');
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq(await count(p, '#tip-body img, #tip-body b'), 0);
  eq(await p.locator('#tip-body tbody td').allTextContents(), ['<b>太字</b>', '閉じない**']);
  eq(await p.locator('#tip-body thead th').allTextContents(), ['見出し', '<img src=x onerror="window.__xss=1">']);
  eq(await count(p, '#tip-body table'), 1, '1行だけの「|」の行は、表にならないはず');
  eq(await p.locator('#tip-body p').last().textContent(), '|ひとつだけ|');
  noErrors(p);
});

const FLOW = '占有者が即時取得の要件を満たす場合に、次の順に確かめます。\n\n？盗品か遺失物か\nいいえ → だまし取られた物は、取り戻せません。\nはい ↓\n？盗難や遺失の時から**2年以内**か\nいいえ → 過ぎていれば、取り戻せません。\nはい ↓\n？占有者が**どこで買ったか**\n一般の個人から → **無償**で取り戻せる\n競売・公の市場から、善意で → **代価を弁償**すれば取り戻せる\n\n後の文章です。';
test('ポイント(フロー): 「？」の行が枠になり、番号(①②③)が自動で付く。答えの行は、ラベルの札・矢印・結果の枠で並ぶ。前後の文章と並ぶ', async () => {
  const p = await tipOpenWith(FLOW);
  eq(await tipChildTags(p), ['P', 'DIV', 'P'], '文章・フロー・文章の順に並ぶはず');
  eq(await p.locator('#tip-body .flow-node').allTextContents(), ['①盗品か遺失物か', '②盗難や遺失の時から2年以内か', '③占有者がどこで買ったか']);
  eq(await count(p, '#tip-body .flow-node.flow-q'), 3);
  eq(await p.locator('#tip-body .flow-chip').allTextContents(), ['いいえ', 'はい', 'いいえ', 'はい', '一般の個人から', '競売・公の市場から、善意で']);
  eq(await p.locator('#tip-body li.exit .flow-res').allTextContents(), ['だまし取られた物は、取り戻せません。', '過ぎていれば、取り戻せません。', '無償で取り戻せる', '代価を弁償すれば取り戻せる']);
  eq(await count(p, '#tip-body li.go'), 2); eq(await count(p, '#tip-body li.exit'), 4);
  eq(await p.locator('#tip-body .tip-flow strong').allTextContents(), ['2年以内', 'どこで買ったか', '無償', '代価を弁償'], '**の部分が、強調になる');
  eq(await count(p, '#tip-body .flow-link'), 0, '「↓」の答えがあるので、自動のつなぎの矢印は、出ない');
  eq(await p.locator('#tip-body li .flow-arrow').allTextContents(), ['→', '↓', '→', '↓', '→', '→']);
  eq(await p.locator('#tip-body p').last().textContent(), '後の文章です。');
  noErrors(p);
});

test('ポイント(フロー): 答えの行がない枠(■ 手順)は、矢印でつながる(一直線)。質問と手順は混ぜられ、番号は通しで振る', async () => {
  const p = await tipOpenWith('■戒告\n■代執行令書による通知\n■**代執行**\n■費用の徴収');
  eq(await tipChildTags(p), ['DIV']);
  eq(await p.locator('#tip-body .flow-node').allTextContents(), ['①戒告', '②代執行令書による通知', '③代執行', '④費用の徴収']);
  eq(await count(p, '#tip-body .flow-step'), 4); eq(await count(p, '#tip-body .flow-q'), 0);
  eq(await count(p, '#tip-body .flow-link'), 3, '枠と枠の間(3か所)に、矢印');
  eq(await count(p, '#tip-body .flow-br'), 0);
  const q = await tipOpenWith('？確かめる\nはい ↓\n■手順A\n■手順B');
  eq(await q.locator('#tip-body .flow-node').allTextContents(), ['①確かめる', '②手順A', '③手順B']);
  eq(await count(q, '#tip-body .flow-q'), 1); eq(await count(q, '#tip-body .flow-step'), 2);
  eq(await count(q, '#tip-body .flow-link'), 1, '「↓」の答えのない手順Aの下だけ、自動の矢印');
  noErrors(p); noErrors(q);
});

test('ポイント(フロー): ラベルなしの答え・枠が1つだけのフロー。枠だけで答えの行もない「？」は、ふつうの文字のまま', async () => {
  const p = await tipOpenWith('？そうでしょうか\n\n？a\n→ 結論\n\n？b');
  eq(await tipChildTags(p), ['P', 'DIV', 'P']);
  eq(await p.locator('#tip-body p').allTextContents(), ['？そうでしょうか', '？b']);
  eq(await count(p, '#tip-body .flow-chip'), 0, 'ラベルなしなら、札は出ない');
  eq(await p.locator('#tip-body .flow-res').allTextContents(), ['結論']);
  noErrors(p);
});

test('ポイント(フロー): 記号やHTMLの文字は、文字として出る(スクリプトは動かない)。位置のstyle属性も使わない(CSPのため)', async () => {
  const p = await tipOpenWith('？<img src=x onerror="window.__xss=1">\n<b>はい</b> → <i>結論</i>\nいいえ ↓\n■閉じない**');
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq(await count(p, '#tip-body img, #tip-body b, #tip-body i'), 0);
  eq(await p.locator('#tip-body .flow-node').allTextContents(), ['①<img src=x onerror="window.__xss=1">', '②閉じない**']);
  eq(await p.locator('#tip-body .flow-chip').allTextContents(), ['<b>はい</b>', 'いいえ']);
  eq(await p.locator('#tip-body .flow-res').allTextContents(), ['<i>結論</i>']);
  eq(await count(p, '#tip-body .tip-flow [style]'), 0, 'style属性が、使われています');
  noErrors(p);
});

test('ポイント(フロー): スマホの幅(390px)でも、横にはみ出さない(長い語も折り返す)。矢印は、読み上げの対象にしない', async () => {
  const long = 'a'.repeat(90);
  const p = await tipOpenWith('？' + long + 'の場合は、どうなるでしょうか、とても長い質問の文です、とても長い質問の文です\n' + long + 'ラベル → ' + long + '\nはい ↓\n■次の手順');
  const w = await p.evaluate(() => { const b = document.getElementById('tip-body'); return { scroll: b.scrollWidth, client: b.clientWidth, flow: document.querySelector('.tip-flow').getBoundingClientRect().right, body: b.getBoundingClientRect().right }; });
  ok(w.scroll <= w.client + 1, `横にはみ出しています: scroll=${w.scroll} client=${w.client}`);
  ok(w.flow <= w.body + 1, 'フローが、ポイントの枠からはみ出しています');
  eq(await count(p, '#tip-body .flow-arrow[aria-hidden="true"], #tip-body .flow-link[aria-hidden="true"]'), await count(p, '#tip-body .flow-arrow, #tip-body .flow-link'), '矢印は、すべて aria-hidden');
  noErrors(p);
});

test('ポイント(フロー): 表・文章と、同じポイントの中で混ぜられる。フローの前後・間の並び順が、書いた順になる', async () => {
  const p = await tipOpenWith('はじめに\n\n？a\nはい → b\n\n|訴え|期間|\n|取消し|3か月|\n\n■x\n■y\n\n終わり');
  eq(await tipChildTags(p), ['P', 'DIV', 'DIV', 'DIV', 'P']);
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className)), ['', 'tip-flow', 'tip-table-wrap', 'tip-flow', '']);
  noErrors(p);
});

const TREE = '行政行為は、まず2つに分けます。\n\n◆行政行為\n- 法律行為的行政行為\n-- 命令的行為\n--- **下命**・禁止\n--- **許可**・免除\n-- 形成的行為\n--- **特許**・認可・代理\n- 準法律行為的行政行為\n-- 確認・公証・通知・受理\n\n後の文章です。';
const treeShape = p => p.evaluate(() => {
  const rec = li => ({ t: li.querySelector(':scope > .tree-node').textContent, c: [...li.querySelectorAll(':scope > ul > li')].map(rec) });
  return [...document.querySelectorAll('#tip-body .tip-tree > ul > li')].map(rec);
});
test('ポイント(ツリー図): 「◆」が根、「-」の数が深さ。入れ子の一覧で、書いた順に並ぶ。根・1段目に色の印、強調が効く', async () => {
  const p = await tipOpenWith(TREE);
  eq(await tipChildTags(p), ['P', 'DIV', 'P'], '文章・ツリー・文章の順に並ぶはず');
  eq(await treeShape(p), [{ t: '行政行為', c: [
    { t: '法律行為的行政行為', c: [{ t: '命令的行為', c: [{ t: '下命・禁止', c: [] }, { t: '許可・免除', c: [] }] }, { t: '形成的行為', c: [{ t: '特許・認可・代理', c: [] }] }] },
    { t: '準法律行為的行政行為', c: [{ t: '確認・公証・通知・受理', c: [] }] }] }]);
  eq(await p.locator('#tip-body .tree-node.d0').allTextContents(), ['行政行為']);
  eq(await p.locator('#tip-body .tree-node.d1').allTextContents(), ['法律行為的行政行為', '準法律行為的行政行為']);
  eq(await count(p, '#tip-body .tree-node'), 9);
  eq(await p.locator('#tip-body .tip-tree strong').allTextContents(), ['下命', '許可', '特許']);
  eq(await p.locator('#tip-body p').last().textContent(), '後の文章です。');
  noErrors(p);
});

test('ポイント(ツリー図): 根だけの「◆」は、ふつうの文字。木の外の「-」の行も、ふつうの文字。枝が飛んでも、1段下に直る', async () => {
  const p = await tipOpenWith('◆根だけ\n\n- 木の外の行\n\n◆A\n--- 飛ばした枝\n- B');
  eq(await tipChildTags(p), ['P', 'P', 'DIV']);
  eq(await p.locator('#tip-body p').allTextContents(), ['◆根だけ', '- 木の外の行']);
  eq(await treeShape(p), [{ t: 'A', c: [{ t: '飛ばした枝', c: [] }, { t: 'B', c: [] }] }]);
  noErrors(p);
});

test('ポイント(ツリー図): 記号やHTMLの文字は、文字として出る(スクリプトは動かない)。位置のstyle属性も使わない(CSPのため)', async () => {
  const p = await tipOpenWith('◆<img src=x onerror="window.__xss=1">\n- <b>枝</b>\n-- 閉じない**');
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq(await count(p, '#tip-body img, #tip-body b'), 0);
  eq(await treeShape(p), [{ t: '<img src=x onerror="window.__xss=1">', c: [{ t: '<b>枝</b>', c: [{ t: '閉じない**', c: [] }] }] }]);
  eq(await count(p, '#tip-body .tip-tree [style]'), 0, 'style属性が、使われています');
  noErrors(p);
});

test('ポイント(ツリー図): スマホの幅(390px)でも、深い木と長い語が、横にはみ出さない', async () => {
  const long = 'a'.repeat(80);
  const p = await tipOpenWith('◆' + long + '\n- 1段目の長い文です、とても長い文です、とても長い文です、とても長い文です\n-- ' + long + '\n--- 3段目\n---- 4段目\n----- 5段目\n------ 6段目 ' + long + '\n------- 7段目(6段目に並ぶ)');
  const w = await p.evaluate(() => { const b = document.getElementById('tip-body'); return { scroll: b.scrollWidth, client: b.clientWidth, right: Math.max(...[...document.querySelectorAll('.tree-node')].map(e => e.getBoundingClientRect().right)), body: b.getBoundingClientRect().right }; });
  ok(w.scroll <= w.client + 1, `横にはみ出しています: scroll=${w.scroll} client=${w.client}`);
  ok(w.right <= w.body + 1, '枠が、ポイントの枠からはみ出しています');
  eq(await count(p, '#tip-body .tree-node'), 8);
  eq(await p.evaluate(() => { let d = 0; document.querySelectorAll('#tip-body .tip-tree li').forEach(li => { let n = 0, e = li; while (e && !e.classList.contains('tip-tree')) { if (e.tagName === 'LI') n++; e = e.parentElement; } d = Math.max(d, n); }); return d; }), 7, '根を含めて、7段(根+6段)まで');
  noErrors(p);
});

test('ポイント(ツリー図): 文章・表・フローと、同じポイントの中で混ぜられる。書いた順に並ぶ', async () => {
  const p = await tipOpenWith('はじめに\n\n◆A\n- B\n\n？質問\nはい → 結果\n\n|訴え|期間|\n|取消し|3か月|\n\n◆C\n- D\n\n終わり');
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className)), ['', 'tip-tree', 'tip-flow', 'tip-table-wrap', 'tip-tree', '']);
  noErrors(p);
});

const REL3 = '代理では、**本人**に効果が帰属します。\n\n◎相関図：三角形\n本人\n代理人\n相手方\n本人 → 代理人：代理権を授与\n代理人 → 相手方：契約\n相手方 ⇢ 本人：**効果**が帰属\n\n後の文章です。'.replace(/\\n/g, '\n');
const relInfo = p => p.evaluate(() => {
  const svg = document.querySelector('#tip-body .tip-relation svg');
  if (!svg) return null;
  const t = e => e.textContent;
  return {
    nodes: [...svg.querySelectorAll('.rel-node text')].map(t),
    roots: [...svg.querySelectorAll('.rel-node.root text')].map(t),
    labels: [...svg.querySelectorAll('.rel-label text')].map(t),
    arrows: svg.querySelectorAll('.rel-arrow').length, dotted: svg.querySelectorAll('.rel-arrow.dotted').length,
    both: [...svg.querySelectorAll('.rel-arrow')].filter(a => a.hasAttribute('marker-start')).length,
    marks: svg.querySelectorAll('.rel-mark').length, aria: svg.getAttribute('aria-label'), role: svg.getAttribute('role'),
  };
});
test('ポイント(相関図): 「◎相関図：型」の行と、人物・矢印の行が、図になる(SVG)。前後の文章は、そのまま', async () => {
  const p = await tipOpenWith(REL3);
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className || e.tagName)), ['P', 'tip-relation', 'P']);
  const r = await relInfo(p);
  eq(r.nodes, ['本人', '代理人', '相手方']);
  eq(r.roots, ['本人'], '1人目だけ、濃い色');
  eq(r.labels, ['代理権を授与', '契約', '効果が帰属']);
  eq(r.arrows, 3); eq(r.dotted, 1, '点線は「⇢」の1本だけ'); eq(r.both, 0);
  eq(r.marks, 1, '「**効果**」の、マーカー');
  eq(r.role, 'img');
  ok(r.aria.startsWith('相関図。本人から代理人へ。代理権を授与。'), r.aria);
  ok(!r.aria.includes('**'), '読み上げに、**が混ざっています');
  eq(await p.locator('#tip-body p').last().textContent(), '後の文章です。');
  eq(await count(p, '#tip-body .tip-relation [style]'), 0, 'style属性が、使われています');
  noErrors(p);
});

test('ポイント(相関図): 「⇄」は両向きの矢印(両端に矢じり)。横一列・中心型も図になる。矢じりの定義は、図ごとに別のid', async () => {
  const p = await tipOpenWith('◎相関図：横一列\n賃貸人\n賃借人\n転借人\n賃貸人 ⇄ 賃借人：賃貸借契約\n賃借人 ↔ 転借人：転貸借契約\n賃貸人 ..> 転借人：**直接**請求\n\n◎相関図：中心型\n審査庁\n審理員\n処分庁\n審査会\n審査庁 -> 審理員：指名\n処分庁 -> 審理員：弁明書\n審査庁 -> 審査会：諮問');
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className)), ['tip-relation', 'tip-relation']);
  const first = await p.evaluate(() => { const s = document.querySelectorAll('#tip-body .tip-relation svg')[0]; return { both: [...s.querySelectorAll('.rel-arrow')].filter(a => a.hasAttribute('marker-start')).length, dotted: s.querySelectorAll('.rel-arrow.dotted').length, arrows: s.querySelectorAll('.rel-arrow').length }; });
  eq(first, { both: 2, dotted: 1, arrows: 3 });
  const ids = await p.evaluate(() => [...document.querySelectorAll('#tip-body marker')].map(m => m.id));
  eq(ids.length, 2); ok(ids[0] !== ids[1], '矢じりのidが、図の間で重なっています');
  // 矢じりの参照先が、同じ図の中にある
  eq(await p.evaluate(() => [...document.querySelectorAll('#tip-body svg')].every(s => [...s.querySelectorAll('.rel-arrow')].every(a => { const m = /#([^)]+)\)/.exec(a.getAttribute('marker-end')); return m && s.querySelector('marker#' + m[1]); }))), true);
  eq(await p.evaluate(() => document.querySelectorAll('#tip-body svg')[1].querySelectorAll('.rel-node').length), 4);
  noErrors(p);
});

test('ポイント(相関図): 決まりに合わない書き方は、図にせず、書いたままの文字で出す(コンソールに理由)。ほかの図・文章は、ふつうに出る', async () => {
  const p = await open({ tips: { c1_t1: '◎相関図：五角形\nA\nB\nA → B：x\n\n◎相関図：三角形\n甲\n乙\n甲 → 乙：2人しかいない\n\n◎相関図：横一列\n売主\n買主\n売主 → 買主：引渡し' } });
  const warns = []; p.on('console', m => { if (m.type() === 'warning') warns.push(m.text()); });
  await openTheme(p, '直接請求'); await p.click('#tip-toggle'); await pause(p, 150);
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className || e.tagName)), ['P', 'P', 'tip-relation']);
  eq(await p.locator('#tip-body p').first().innerText(), '◎相関図：五角形\nA\nB\nA → B：x');
  eq((await relInfo(p)).nodes, ['売主', '買主']);
  ok(warns.filter(w => w.includes('相関図を図にできませんでした')).length === 2, '理由の警告が2件: ' + JSON.stringify(warns));
});

test('ポイント(相関図): 記号やHTMLの文字は、文字として出る(スクリプトは動かない)。SVGの中に、script・foreignObjectが入らない', async () => {
  const p = await tipOpenWith('◎相関図：横一列\n<甲>\n"乙"\n<甲> → "乙"：<img onerror=__xss=1>\n\n終わり');
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  const r = await relInfo(p);
  eq(r.nodes, ['<甲>', '"乙"']);
  ok(r.labels.join('').includes('<img'), 'ラベルが、文字として出ていません: ' + JSON.stringify(r.labels));
  eq(await count(p, '#tip-body img, #tip-body script, #tip-body foreignObject'), 0);
  noErrors(p);
});

test('ポイント(相関図): スマホの幅(360px)でも、図が横にはみ出さない。3つの型とも、人物の箱・ラベルが、図の枠の中に収まる', async () => {
  const p = await tipOpenWith(REL3 + '\n\n◎相関図：横一列\n賃貸人\n賃借人\n転借人\n賃貸人 ⇄ 賃借人：賃貸借契約\n賃借人 ⇄ 転借人：転貸借契約\n賃貸人 ⇢ 転借人：**直接**、賃料を請求\n\n◎相関図：中心型\n審査庁\n審理員\n処分庁\n審査会\n審査請求人\n審査庁 → 審理員：指名\n処分庁 → 審理員：弁明書を提出\n審査庁 → 審査会：諮問\n審査請求人 → 審査庁：審査請求');
  await p.setViewportSize({ width: 360, height: 700 }); await pause(p, 200);
  const w = await p.evaluate(() => {
    const b = document.getElementById('tip-body').getBoundingClientRect();
    return { scroll: document.getElementById('tip-body').scrollWidth, client: document.getElementById('tip-body').clientWidth, svgs: [...document.querySelectorAll('#tip-body .tip-relation svg')].map(s => {
      const r = s.getBoundingClientRect(), vb = s.viewBox.baseVal;
      const inside = [...s.querySelectorAll('rect, text')].every(e => { const q = e.getBoundingClientRect(); return q.left >= r.left - 1 && q.right <= r.right + 1 && q.top >= r.top - 1 && q.bottom <= r.bottom + 1; });
      return { left: r.left - b.left, right: r.right - b.right, w: r.width, h: r.height, vbw: vb.width, inside };
    }) };
  });
  ok(w.scroll <= w.client + 1, `横にはみ出しています: scroll=${w.scroll} client=${w.client}`);
  eq(w.svgs.length, 3);
  w.svgs.forEach((s, i) => { ok(s.left >= -1 && s.right <= 1, `図${i + 1}が、枠からはみ出しています ${JSON.stringify(s)}`); ok(s.inside, `図${i + 1}: 箱・ラベルが、図の枠からはみ出しています`); ok(s.w <= 328.5, `図${i + 1}: 幅が広すぎます ${s.w}`); });
  noErrors(p);
});

test('ポイント(相関図): 表・フロー・ツリーと、同じポイントの中で混ぜられる。書いた順に並ぶ', async () => {
  const p = await tipOpenWith('はじめに\n\n◎相関図：横一列\nA\nB\nA → B：x\n\n◆根\n- 枝\n\n？質問\nはい → 結果\n\n|訴え|期間|\n|取消し|3か月|\n\n終わり');
  eq(await p.evaluate(() => [...document.getElementById('tip-body').children].map(e => e.className)), ['', 'tip-relation', 'tip-tree', 'tip-flow', 'tip-table-wrap', '']);
  noErrors(p);
});

test('ポイント: カードの下、「次のテーマへ」などのボタンの上に出る', async () => {
  const p = await open({ tips: TIPS });
  await openTheme(p, '直接請求');
  const y = async sel => (await p.locator(sel).first().boundingBox()).y;
  const deckBottom = await p.evaluate(() => { const r = document.getElementById('buckets').getBoundingClientRect(); return r.bottom + window.scrollY; });
  const tipTop = await p.evaluate(() => document.getElementById('tip').getBoundingClientRect().top + window.scrollY);
  const nextTop = await p.evaluate(() => document.getElementById('next-theme-btn').getBoundingClientRect().top + window.scrollY);
  ok(deckBottom <= tipTop + 1, `ポイントが、バケツより上にあります(${deckBottom} / ${tipTop})`);
  ok(tipTop < nextTop, `ポイントが、「次のテーマへ」より下にあります(${tipTop} / ${nextTop})`);
});

test('ポイント: 別のテーマへ移ると、閉じる。ポイントのないテーマでは消え、あるテーマへ戻ると、また閉じた状態で出る', async () => {
  const p = await open({ tips: { c1_t1: '一つ目', c1_t3: '三つ目' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 100);
  eq((await tipInfo(p)).open, true);
  await p.click('#next-theme-btn'); await pause(p, 500);   // 条文の並べ替え(ポイントなし)
  eq(await currentCrumb(p), '憲法 › 条文の並べ替え');
  eq(await tipInfo(p), { shown: false, open: false, bodyVisible: false, paragraphs: [] }, '前のテーマのポイントが、残っています');
  await p.click('#next-theme-btn'); await pause(p, 500);   // <b>太字</b>と"引用"(ポイントあり)
  eq(await tipInfo(p), { shown: true, open: false, bodyVisible: false, paragraphs: [['三つ目']] }, '別のテーマのポイントが、開いたまま・古いまま、出ています');
  await p.click('#tip-toggle'); await pause(p, 100);
  eq((await tipInfo(p)).open, true, '1回押せば開くはず(前のテーマの開閉の状態を、引きずっています)');
  noErrors(p);
});

test('ポイント: 次のテーマの読み込み中に、前のテーマのポイントが、残らない', async () => {
  const p = await open({ tips: { c1_t1: '一つ目', c1_t2: '二つ目' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 100);
  await p.evaluate(() => { window.__loadDelayMs = 800; });
  await p.click('#next-theme-btn'); await pause(p, 200);   // まだ、読み込み中
  eq(await p.textContent('#theme-instruction'), '読み込み中...', '前提: 読み込み中のはず');
  eq((await tipInfo(p)).shown, false, '読み込み中に、前のテーマのポイントが、出たままです');
  eq(await p.locator('#tip-body').isVisible(), false);
});

test('ポイント: 有料のテーマは、未購入だと、ボタンも本文も出ない(ロック画面のみ)。購入済みなら、出る', async () => {
  const cfg = { tips: { c2_t1: '有料のポイントです', c1_t1: '無料のポイントです' } };
  const a = await open({ ...cfg, loggedIn: true });
  await openTheme(a, '有料テーマ');
  eq(await a.locator('#lock-screen').isVisible(), true, '前提: ロック画面のはず');
  eq(await tipInfo(a), { shown: false, open: false, bodyVisible: false, paragraphs: [] });
  eq((await a.content()).includes('有料のポイントです'), false, '有料のポイントが、画面の中に入っています');
  await a.close();
  const b = await open({ ...cfg, loggedIn: true, premium: true });
  await openTheme(b, '有料テーマ');
  eq(await tipInfo(b), { shown: true, open: false, bodyVisible: false, paragraphs: [['有料のポイントです']] });
});

test('ポイント: **で囲んだ部分が太字になる。ボタンの「ポイント」も太字。閉じていない**は、そのまま文字で出る', async () => {
  const p = await open({ tips: { c1_t1: '**強迫**は、**善意無過失の第三者にも**主張できます。\n\n閉じていない**は、そのまま出ます。\n\n太字なしの段落です。' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 150);
  eq(await p.locator('#tip-body strong').allTextContents(), ['強迫', '善意無過失の第三者にも']);
  eq(await p.evaluate(() => [...document.querySelectorAll('#tip-body p')].map(x => x.textContent)), ['強迫は、善意無過失の第三者にも主張できます。', '閉じていない**は、そのまま出ます。', '太字なしの段落です。']);
  eq(await p.evaluate(() => getComputedStyle(document.querySelector('#tip-body strong')).fontWeight), '700');
  eq(await p.evaluate(() => getComputedStyle(document.querySelector('#tip-body p:last-child')).fontWeight !== '700'), true, '太字でない段落が、太字になっています');
  eq(await p.evaluate(() => getComputedStyle(document.getElementById('tip-toggle')).fontWeight), '700', 'ボタンの文字が、太字ではありません');
  noErrors(p);
});

test('ポイント: 太字の中に、HTMLの文字があっても、文字として出る(スクリプトは動かない)', async () => {
  const p = await open({ tips: { c1_t1: '**<img src=x onerror="window.__xss=1">**と<b>x</b>' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 150);
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq(await p.locator('#tip-body strong').allTextContents(), ['<img src=x onerror="window.__xss=1">']);
  eq(await count(p, '#tip-body img, #tip-body b'), 0);
});

test('ポイント: 記号やHTMLの文字を含んでいても、文字として出る(スクリプトは動かない)', async () => {
  const p = await open({ tips: { c1_t1: '<img src=x onerror="window.__xss=1">\n<b>太字</b> & "引用"' } });
  await openTheme(p, '直接請求');
  await p.click('#tip-toggle'); await pause(p, 150);
  eq(await p.evaluate(() => !!window.__xss), false, 'スクリプトが動いています');
  eq((await tipInfo(p)).paragraphs, [['<img src=x onerror="window.__xss=1">', '<b>太字</b> & "引用"']]);
  eq(await count(p, '#tip-body img, #tip-body b'), 0);
});

test('ポイント: 閲覧モードでも出る。ポイントの取得に失敗しても、テーマは普通に開け、ボタンだけ出ない', async () => {
  const p = await open({ tips: TIPS });
  await p.click('#list-mode-toggle-btn'); await pause(p, 150);
  await openTheme(p, '直接請求');
  eq((await tipInfo(p)).shown, true);
  await p.close();
  const q = await open({ tips: TIPS, tipLoadError: true });
  await openTheme(q, '直接請求');
  eq((await tipInfo(q)).shown, false);
  eq(await count(q, '#deck .card'), 24, 'テーマが、開けていません');
  eq((await q.textContent('#theme-instruction')).includes('読み込めませんでした'), false);
});

test('ポイント: 空白だけの本文は、ボタンを出さない。テーマを開く通信は、これまでと同じ往復の回数のまま(並列)', async () => {
  const p = await open({ tips: { c1_t1: '  \n \n' } });
  await openTheme(p, '直接請求');
  eq((await tipInfo(p)).shown, false);
  await p.close();
  const q = await open({ tips: TIPS, queryDelayMs: 0 });
  await q.evaluate(() => { window.__queryDelayMs = 300; });
  const t0 = Date.now();
  await q.locator('.theme-link', { hasText: '直接請求' }).first().click();
  await waitFor(q, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, 'テーマの読み込み');
  ok(Date.now() - t0 < 480, `テーマを開くのに、${Date.now() - t0}ms かかりました(1回の往復300msの、ほぼ1回分のはず。ポイントの取得が、直列になっている可能性)`);
});

// ── 学習の記録(周回・連続正解・シェア) ──
// 無料の範囲(憲法)は、29枚(直接請求24・条文の並べ替え3・太字2)。有料テーマ(民法)は、未購入には見えない。
//   条文の並べ替え: q1=1回目で2回正解(連続正解) / q2=1回正解 / q3=解答なし   太字: 2枚とも2回ずつ正解(連続正解)
const dayAgo = n => new Date(Date.now() - n * 86400000).toISOString();
const PROG_LOGS = () => {
  const now = new Date().toISOString(), old = dayAgo(10);
  const L = (t, q, at) => ({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: at });
  return [L('c1_t2', 'c1_t2_q1', now), L('c1_t2', 'c1_t2_q1', now), L('c1_t2', 'c1_t2_q2', now),
    L('c1_t3', 'c1_t3_q1', old), L('c1_t3', 'c1_t3_q1', old), L('c1_t3', 'c1_t3_q2', old), L('c1_t3', 'c1_t3_q2', old)];
};
const progCfg = (extra = {}) => ({ loggedIn: true, logs: PROG_LOGS(), ...extra });
const txt = (page, sel) => page.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
const isHidden = (page, sel) => page.evaluate(s => { const el = document.querySelector(s); return !el || el.hidden || el.offsetParent === null; }, sel);
// 並べ替えの選択欄: 開いて、選ぶ(選ぶと閉じる)
async function openSortPanel(page) {
  if (await page.evaluate(() => document.getElementById('sort-panel').hidden)) await jsClick(page, '#sort-select');
  await pause(page, 50);
}
async function pickSort(page, sel) { await openSortPanel(page); await jsClick(page, sel); await pause(page, 150); }
const sortOptHidden = async (page, sel) => { await openSortPanel(page); return isHidden(page, sel); };
async function openRecord(page) {
  await jsClick(page, '#record-entry');
  await waitFor(page, () => !document.getElementById('record-view').hidden && !!document.getElementById('record-round'), null, '記録画面');
  await pause(page, 250);
}

test('学習の記録: 入口は、ログイン中で集計が取れているときだけ、一覧の上に出る(周回・延べ・今日・今週)', async () => {
  const out = await open();
  eq(await isHidden(out, '#record-entry'), true, '未ログインに、入口が出ています');
  const p = await open(progCfg());
  eq(await isHidden(p, '#record-entry'), false);
  eq(await txt(p, '.record-entry-main'), '1周目 ・ 13%');   // 29枚のうち、1回以上正解したのは、4枚(13%)
  eq(await txt(p, '.record-entry-sub'), '解答 延べ7枚 ・ 今日 3枚 ・ 今週 1日');
  const args = await p.evaluate(() => window.__calls.lastProgressArgs);
  ok(args, '集計の関数が、呼ばれていません');
  noErrors(p);
});

test('学習の記録: 集計の関数に、連続正解の回数(2)と、端末のタイムゾーンを渡している', async () => {
  const p = await open(progCfg());
  await pause(p, 300);
  const seen = await p.evaluate(() => window.__calls.progressRpc);
  ok(seen >= 2, '2つの関数が、呼ばれていません');
  const tz = await p.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  // 最後に呼ばれたほう(日ごとの解答数)の引数
  const last = await p.evaluate(() => window.__calls.lastProgressArgs);
  ok(last.name === 'get_daily_counts' ? last.args.tz === tz && last.args.days === 14 : last.args.target === 2, '引数が違います: ' + fmt(last));
  const target = await p.evaluate(async () => (await window.supabase.createClient().rpc('get_progress_summary', { target: 2 })).data.length);
  eq(target > 0, true);
});

test('学習の記録: 記録画面に、周回・延べ・今週・連続正解・分野別が出る。戻るボタンで、一覧に戻る', async () => {
  const p = await open(progCfg());
  await openRecord(p);
  eq(await isHidden(p, '#list-view'), true);
  eq(await txt(p, '#record-round'), '1周目');
  eq(await txt(p, '#record-pct'), '13%');
  eq(await txt(p, '.record-detail'), '1回以上解いたカード 4 / 29枚');
  eq(await txt(p, '.record-card-note'), '1周目の途中です');
  eq(await txt(p, '#record-total .record-tile-v'), '7枚');
  eq(await txt(p, '#record-total .record-tile-n'), '今日 3枚 ・ 昨日 0枚');
  eq(await txt(p, '#record-week .record-tile-v'), '1日 / 7日');
  // 連続正解: 条文の並べ替えq1(2回)・太字2枚(2回ずつ)の3枚。学習中=解答のある残り1枚。未着手=25枚
  eq(await txt(p, '#record-mastery .record-count'), '3 枚 / 29枚');
  eq(await txt(p, '#record-mastery .record-legend'), '2連続正解 3学習中 1未着手 25');
  eq(await txt(p, '#record-mastery .record-remaining'), '2連続正解をめざすカード 26枚 が、残っています');
  eq(await txt(p, '#record-cta'), '2連続正解をめざすカードが、いちばん多いテーマを解く直接請求(憲法) ・ 24枚が残り');
  const widths = await p.evaluate(() => [...document.querySelectorAll('#record-mastery .record-stack i')].map(i => Math.round(parseFloat(i.style.width))));
  eq(widths, [10, 3], '連続正解・学習中のバーの長さ');
  eq(await txt(p, '#record-groups .record-group-row:nth-child(1)'), '憲法1周目13%');
  eq((await txt(p, '#record-groups .record-group-row:nth-child(2)')).replace(/\s/g, ''), '民法有料1周目0%');
  ok((await txt(p, '.record-note')).includes('「有料」の分野は'), '有料分野の説明がありません');
  await jsClick(p, '#record-back-btn');
  await pause(p, 300);
  eq(await isHidden(p, '#record-view'), true); eq(await isHidden(p, '#list-view'), false);
  noErrors(p);
});

test('学習の記録: 全カードを1回ずつ解くと、2周目に進む。進み具合は「2回以上」の割合(100%には、ならない)', async () => {
  const logs = [];
  const p0 = await open(progCfg());
  const ids = await p0.evaluate(() => window.__db.questions.filter(q => ['c1_t1', 'c1_t2', 'c1_t3'].includes(q.theme_id)).map(q => [q.theme_id, q.id]));
  const now = new Date().toISOString();
  ids.forEach(([t, q]) => logs.push({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: now }));
  logs.push(...ids.slice(0, 5).map(([t, q]) => ({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: now })));   // 5枚だけ、2回目
  const p = await open({ loggedIn: true, logs });
  eq(await txt(p, '.record-entry-main'), '2周目 ・ 17%');   // 5 / 29
  await openRecord(p);
  eq(await txt(p, '#record-round'), '2周目');
  eq(await txt(p, '.record-card-note'), '1周目を、終えました');
  eq(await txt(p, '.record-rule'), '周回数は目安です(全カードの95%以上を正解すると、1周と数えます)');
  eq(await txt(p, '.record-detail'), '2回以上解いたカード 5 / 29枚');
  eq(await txt(p, '#record-mastery .record-legend'), '2連続正解 5学習中 24未着手 0');
});

test('学習の記録: 周回は「ほぼ全部(95%)」で数える。29枚のうち1枚だけ未着手でも、2周目に進む。2枚の未着手が残ると、1周目のまま', async () => {
  const p0 = await open(progCfg());
  const ids = await p0.evaluate(() => window.__db.questions.filter(q => ['c1_t1', 'c1_t2', 'c1_t3'].includes(q.theme_id)).map(q => [q.theme_id, q.id]));
  const at = new Date().toISOString();
  const L = ([t, q]) => ({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: at });
  const p = await open({ loggedIn: true, logs: ids.slice(0, 28).map(L) });
  eq(await txt(p, '.record-entry-main'), '2周目 ・ 0%');
  const q = await open({ loggedIn: true, logs: ids.slice(0, 27).map(L) });
  eq(await txt(q, '.record-entry-main'), '1周目 ・ 93%');
});

test('学習の記録: 集計が取れないとき(SQL未実行など)は、入口・連続正解の表示・スイッチ・並べ替えを出さない。一覧と出題は、これまで通り', async () => {
  const p = await open(progCfg({ progressError: true }));
  eq(await isHidden(p, '#record-entry'), true);
  eq(await count(p, '.mastery-pill'), 0);
  eq(await sortOptHidden(p, '#sort-mastery-btn'), true);
  await openTheme(p, '条文の並べ替え');
  eq(await isHidden(p, '#focus-row'), false === true, '集計だけが取れないときでも、カードごとの取得ができれば、スイッチは出せる');
  eq(await count(p, '#deck .card'), 3);
  await place(p, 'c1_t2_q1', 'c1_t2_b0');
  eq(await count(p, '#deck .card'), 2, '仕分けが、できなくなっています');
  noErrors(p);
});

test('学習の記録: 日ごとの数だけ取れないときは、入口に「今日・今週」を出さず、記録画面の今週は「―」', async () => {
  const p = await open(progCfg({ dailyError: true }));
  eq(await txt(p, '.record-entry-sub'), '解答 延べ7枚');
  await openRecord(p);
  eq(await txt(p, '#record-week .record-tile-v'), '―日 / 7日');
  eq(await txt(p, '#record-week .record-tile-n'), '取得できませんでした');
  eq(await txt(p, '#record-total .record-tile-n'), '');
});

test('学習の記録: 記録画面のボタンから、いちばん残りの多いテーマを、「めざすカードだけ」ONで開く', async () => {
  const p = await open(progCfg());
  await openRecord(p);
  await jsClick(p, '#record-cta');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...' && !document.getElementById('practice-view').hidden, null, 'テーマ');
  await pause(p, 250);
  eq(await txt(p, '#theme-breadcrumb'), '憲法 › 直接請求');
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true');
  eq(await txt(p, '#focus-title'), '2連続正解をめざすカードだけ解く');
  eq(await txt(p, '#focus-sub'), '残り 24枚 / 24枚');
  eq(await count(p, '#deck .card'), 24);
  eq(await isHidden(p, '#record-view'), true);
});

test('めざすカードだけ解く: 一覧から開いたときは、OFF。ONにすると、連続正解のカードが外れ、OFFに戻すと、全カードが出る', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'false');
  eq(await txt(p, '#focus-sub'), '2連続正解のカード 1/3枚');
  eq(await count(p, '#deck .card'), 3);
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true');
  eq(await txt(p, '#focus-sub'), '残り 2枚 / 3枚');
  eq(await p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId).sort()), ['c1_t2_q2', 'c1_t2_q3']);
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  eq(await count(p, '#deck .card'), 3);
  eq(await txt(p, '#focus-sub'), '2連続正解のカード 1/3枚');
  noErrors(p);
});

test('めざすカードだけ解く: 仕分けると、残りが減る。仕分け済みのカードは、ONとOFFを切り替えても、仕分け済みのまま', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  await place(p, 'c1_t2_q2', 'c1_t2_b1');
  eq(await txt(p, '#focus-sub'), '残り 1枚 / 3枚');
  await jsClick(p, '#focus-switch'); await pause(p, 200);   // OFF: 仕分け済みのq2は、そのまま。残りは、q1(連続正解)とq3
  eq(await p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId).sort()), ['c1_t2_q1', 'c1_t2_q3']);
  eq(await count(p, '#buckets .bucket-cards .card.sorted'), 1);
});

test('めざすカードだけ解く: 出すカードを仕分け終えると、連続正解の数を取り直して、案内を出す(あと◯枚・もう一度・次のテーマへ・解き直す)', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  await place(p, 'c1_t2_q2', 'c1_t2_b1');
  eq(await isHidden(p, '#focus-done'), true, 'まだ残りがあるのに、案内が出ています');
  await place(p, 'c1_t2_q3', 'c1_t2_b2');
  await waitFor(p, () => !!document.getElementById('focus-again'), null, '解き終わりの案内');
  // q2は、1回目の正解で、連続が2になった。q3は、1になっただけ → あと1枚
  eq(await txt(p, '.focus-done-title'), 'ひととおり、解き終えました');
  eq(await txt(p, '.focus-done-sub'), '2連続正解がまだのカードが、あと1枚あります');
  eq(await txt(p, '#focus-next'), '次の、2連続正解をめざすカードが多いテーマへ直接請求(憲法) ・ 24枚が残り');
  const rows = await dbRows(p, 'user_answer_logs', { question_id: 'c1_t2_q3' });
  eq(rows.map(r => [r.is_correct, r.is_first_try]), [[true, true]]);
  // もう一度: 残りのq3だけ
  await jsClick(p, '#focus-again'); await pause(p, 400);
  eq(await p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId)), ['c1_t2_q3']);
  eq(await isHidden(p, '#focus-done'), true);
  eq(await txt(p, '#focus-sub'), '残り 1枚 / 3枚');
});

test('めざすカードだけ解く: 案内の「次のテーマへ」は、次のテーマをONで開く。「解き直す」は、全カードをOFFで開く', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  await place(p, 'c1_t2_q2', 'c1_t2_b1'); await place(p, 'c1_t2_q3', 'c1_t2_b2');
  await waitFor(p, () => !!document.getElementById('focus-next'), null, '案内');
  await jsClick(p, '#focus-next'); await pause(p, 450);
  eq(await txt(p, '#theme-breadcrumb'), '憲法 › 直接請求');
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true');
  eq(await count(p, '#deck .card'), 24);
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  await jsClick(p, '#back-to-list-btn'); await pause(p, 400);
  await openTheme(p, '条文の並べ替え');
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  await place(p, 'c1_t2_q3', 'c1_t2_b2');   // 残りは、q3のみ → 解き終わり
  await waitFor(p, () => !!document.getElementById('focus-all'), null, '案内');
  await jsClick(p, '#focus-all'); await pause(p, 400);
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'false');
  eq(await count(p, '#deck .card'), 3, '解き直しで、全カードが出ていません');
});

test('めざすカードだけ解く: すべて連続正解のテーマは、ONにすると、すぐに「すべて2連続正解しました」。バケツは出さない', async () => {
  const p = await open(progCfg());
  await openTheme(p, '太字');
  eq(await txt(p, '#focus-sub'), '2連続正解のカード 2/2枚');
  await jsClick(p, '#focus-switch');
  await waitFor(p, () => document.querySelector('.focus-done-title') && document.querySelector('.focus-done-title').textContent.includes('すべて'), null, '案内');
  eq(await txt(p, '.focus-done-title'), 'すべて2連続正解しました');
  eq(await txt(p, '.focus-done-sub'), '2枚すべてが、間違えずに、2回続けて正解です');
  eq(await count(p, '#buckets .bucket'), 0, 'カードのないバケツが出ています');
  eq(await isHidden(p, '#focus-again'), true);
  await jsClick(p, '#focus-switch'); await pause(p, 250);   // OFFに戻すと、カードもバケツも出る
  eq(await count(p, '#deck .card'), 2);
  eq(await isHidden(p, '#focus-done'), true);
});

test('連続正解: 間違えたあとの「やり直し」の正解は、1回目ではない印(is_first_try=false)で保存する', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await place(p, 'c1_t2_q3', 'c1_t2_b0');   // 不正解(カードは選択されたまま残る)
  await jsClick(p, bucketSel('c1_t2_b2')); await pause(p, 150);   // やり直しで、正解
  await pause(p, 200);
  const rows = await dbRows(p, 'user_answer_logs', { question_id: 'c1_t2_q3' });
  eq(rows.map(r => [r.is_correct, r.is_first_try]), [[false, true], [true, false]]);
});

test('連続正解: 連続正解のカードを間違えたら、記録が戻ることを、1回目の間違いのときだけ、短く伝える', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await place(p, 'c1_t2_q1', 'c1_t2_b1');   // q1(正解は①=b0)は、連続正解のカード。b1に入れて、不正解
  await pause(p, 250);
  const bubble = await txt(p, '#deck .explanation-bubble.incorrect');
  ok(bubble && bubble.includes('2連続正解の記録が、0に戻りました。もう一度、確かめよう。'), 'ヒントが出ていません: ' + bubble);
  await jsClick(p, bucketSel('c1_t2_b2')); await pause(p, 250);   // 同じカードを、もう一度間違える
  ok(!(await txt(p, '#deck .explanation-bubble.incorrect')).includes('0に戻りました'), '2回目以降の間違いにも、出ています');
  await jsClick(p, bucketSel('c1_t2_b0')); await pause(p, 250);   // 正解して、選択を終える
  await place(p, 'c1_t2_q2', 'c1_t2_b0'); await pause(p, 250);   // q2は、連続正解ではない → ヒントなし
  ok(!(await txt(p, '#deck .explanation-bubble.incorrect')).includes('0に戻りました'), '連続正解でないカードに、出ています');
});

test('連続正解: DBに is_first_try の列がまだ無くても(SQL未実行)、解答の記録は、保存される(印だけ、付かない)', async () => {
  const p = await open(progCfg({ noFirstTryColumn: true }));
  await openTheme(p, '条文の並べ替え');
  await place(p, 'c1_t2_q3', 'c1_t2_b2'); await pause(p, 250);
  const rows = await dbRows(p, 'user_answer_logs', { question_id: 'c1_t2_q3' });
  eq(rows.length, 1, '解答が、保存されていません');
  eq('is_first_try' in rows[0], false);
  eq(await p.evaluate(() => window.__rejectedLogs), 1);
});

test('一覧: 連続正解の数を、テーマ名の下に小さく出す。すべて達成のテーマは「✓ すべて」。有料(未購入)には出さない', async () => {
  const p = await open(progCfg());
  eq(await p.locator('.theme-link:has-text("直接請求") .mastery-pill').textContent(), '2連続正解 0/24');
  eq(await p.locator('.theme-link:has-text("条文の並べ替え") .mastery-pill').textContent(), '2連続正解 1/3');
  eq(await p.locator('.theme-link:has-text("引用") .mastery-pill').textContent(), '✓ 2/2 すべて');
  eq(await count(p, '.theme-link:has-text("引用") .mastery-pill.complete'), 1);
  eq(await count(p, '.theme-link:has(.theme-link-lock) .mastery-pill'), 0);
  const out = await open();
  eq(await count(out, '.mastery-pill'), 0, '未ログインに出ています');
});

test('一覧: 「連続正解をめざすカードが多い順」の並べ替え。右側に「あと◯枚」。「テーマ順」で、元に戻る。未ログインでは、選択肢が無い', async () => {
  const p = await open(progCfg());
  eq(await sortOptHidden(p, '#sort-mastery-btn'), false);
  eq(await txt(p, '#sort-mastery-btn'), '2連続正解をめざすカードが多い順');
  await pickSort(p, '#sort-mastery-btn');
  eq(await txt(p, '#sort-summary'), '2連続正解をめざすカードが多い順');
  eq(await themeKeys(p), ['t1', 't2', 'weird', 'paid'], '並び順(めざすカードが多い順)');
  eq(await p.locator('.theme-link-accuracy').allTextContents(), ['あと24枚', 'あと2枚', 'すべて達成', '']);
  await pickSort(p, '#sort-none-btn');
  eq(await p.locator('.theme-link-accuracy').allTextContents(), ['未挑戦', '正答率 100%', '正答率 100%', '未挑戦']);
  const out = await open();
  eq(await sortOptHidden(out, '#sort-mastery-btn'), true);
});

test('一覧: 「めざすカードが多い順」は、実際に並びを変える(直接請求を達成済みにすると、条文の並べ替えが先頭に来る)', async () => {
  const p0 = await open(progCfg());
  const ids = await p0.evaluate(() => window.__db.questions.filter(q => q.theme_id === 'c1_t1').map(q => q.id));
  const at = new Date().toISOString();
  const logs = PROG_LOGS();
  ids.forEach(q => { for (let i = 0; i < 2; i++) logs.push({ theme_id: 'c1_t1', question_id: q, is_correct: true, is_first_try: true, answered_at: at }); });
  const p = await open({ loggedIn: true, logs });
  await pickSort(p, '#sort-mastery-btn'); await pause(p, 100);
  eq(await themeKeys(p), ['t2', 't1', 'weird', 'paid']);
  eq(await p.locator('.theme-link-accuracy').allTextContents(), ['あと2枚', 'すべて達成', 'すべて達成', '']);
});

test('並べ替えの選択欄: 初期は「テーマ順」で、閉じている。開くと一覧が出て、選ぶと閉じて、✓と表示が変わる。Escでも閉じる', async () => {
  const p = await open(progCfg());
  eq(await txt(p, '#sort-summary'), 'テーマ順');
  eq(await isHidden(p, '#sort-panel'), true);
  eq(await p.getAttribute('#sort-select', 'aria-expanded'), 'false');
  await jsClick(p, '#sort-select');
  eq(await isHidden(p, '#sort-panel'), false);
  eq(await p.getAttribute('#sort-select', 'aria-expanded'), 'true');
  eq(await txt(p, '#sort-none-btn .sort-ck'), '✓');
  eq(await p.evaluate(() => [...document.querySelectorAll('.sort-opt:not([hidden])')].map(b => b.id)),
    ['sort-none-btn', 'sort-recommend-btn', 'sort-round-btn', 'sort-mastery-btn', 'sort-toggle-btn', 'sort-by-date-btn']);
  await jsClick(p, '#sort-by-date-btn'); await pause(p, 150);
  eq(await isHidden(p, '#sort-panel'), true, '選んだのに、開いたままです');
  eq(await txt(p, '#sort-summary'), '最終回答日が古い順');
  eq(await txt(p, '#sort-by-date-btn .sort-ck'), '✓');
  eq(await txt(p, '#sort-none-btn .sort-ck'), '');
  await jsClick(p, '#sort-select');
  await p.focus('#sort-select'); await p.keyboard.press('Escape'); await pause(p, 100);
  eq(await isHidden(p, '#sort-panel'), true, 'Escで閉じません');
  eq(await p.evaluate(() => document.activeElement.id), 'sort-select');
  noErrors(p);
});

test('並べ替え: 「周回の未消化が多い順」。1周目のあいだは、未着手の数で並ぶ。右側に「未消化 ◯枚」。未ログインでは、選択肢が無い', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  eq(await sortOptHidden(p, '#sort-round-btn'), false);
  eq(await txt(p, '#sort-round-btn'), '周回の未消化が多い順');
  await pickSort(p, '#sort-round-btn');
  eq(await txt(p, '#sort-summary'), '周回の未消化が多い順');
  eq(await themeKeys(p), ['t2', 't1', 'weird', 'paid']);   // 条文の並べ替え(2枚) → 直接請求(1枚) → 太字(0枚) → 有料(集計なし)
  eq(await p.locator('.theme-link-accuracy').allTextContents(), ['未消化 2枚', '未消化 1枚', '消化済み', '']);
  await pickSort(p, '#sort-none-btn');
  eq(await themeKeys(p), ['t1', 't2', 'weird', 'paid']);
  const out = await open();
  eq(await sortOptHidden(out, '#sort-round-btn'), true);
});

test('並べ替え: 「周回の未消化が多い順」は、2周目になると、「まだ2回目に届いていないカード」の数で並ぶ', async () => {
  const p0 = await open(progCfg());
  const all = await p0.evaluate(() => window.__db.questions.filter(q => ['c1_t1', 'c1_t2', 'c1_t3'].includes(q.theme_id)).map(q => [q.theme_id, q.id]));
  const at = new Date().toISOString();
  const L = ([t, q]) => ({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: at });
  const logs = [...all.map(L), ...all.filter(([t]) => t === 'c1_t1').map(L), L(['c1_t2', 'c1_t2_q1'])];   // 全カード1回 + 直接請求は全部2回 + 条文q1も2回
  const p = await open({ loggedIn: true, logs });
  eq(await txt(p, '.record-entry-main'), '2周目 ・ 86%');   // 2回以上: 直接請求24 + q1 = 25 / 29
  await pickSort(p, '#sort-round-btn');
  eq(await themeKeys(p), ['t2', 'weird', 't1', 'paid']);   // 条文(2枚)・太字(2枚)は同じ枚数で、元の順。直接請求は0枚
  eq(await p.locator('.theme-link-accuracy').allTextContents(), ['未消化 2枚', '未消化 2枚', '消化済み', '']);
});

test('並べ替え: 「周回の未消化が多い順」を選んだまま「次のテーマへ」を押すと、一覧と同じ順に進む', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  await pickSort(p, '#sort-round-btn');
  const list = await listTitles(p);
  await openTheme(p, list[0]);
  eq(await walkNext(p, 3), [list[0], list[1], list[2]].map(t => t), '一覧と同じ順に、進みます');
});

test('並べ替え: 並べ替えを選んで、テーマを開いて解いても、「次のテーマへ」は、最初の一覧で、次に表示されていたテーマへ進む', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  await pickSort(p, '#sort-round-btn');
  const list = await listTitles(p);
  await openTheme(p, list[0]);
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  const rem = await p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId));
  ok(rem.length > 0, '解くカードが、ありません');
  for (const q of rem) {
    const b = await p.evaluate(qid => window.__db.questions.find(x => x.id === qid).answer_bucket_id, q);
    await place(p, q, b);
  }
  await pause(p, 600);
  eq(await walkNext(p, 3), [list[0], list[1], list[2]], '一覧で、次に出ていたテーマへ進みません');
  // 一覧に戻ると、解いた結果で並びが変わる。開き直せば、新しい並びで進む
  await jsClick(p, '#back-to-list-btn'); await pause(p, 500);
  const list2 = await listTitles(p);
  ok(JSON.stringify(list2) !== JSON.stringify(list), '解いたのに、一覧の並びが、変わっていません(テストの前提)');
  await openTheme(p, list2[0]);
  eq(await walkNext(p, 2), [list2[0], list2[1]], '開き直したのに、古い並びのままです');
});

test('一覧: 並べ替えを選んだまま、ログアウトすると、ボタンごと消えて、テーマ順に戻る(落ちない)', async () => {
  const p = await open(progCfg());
  await pickSort(p, '#sort-mastery-btn'); await pause(p, 100);
  await p.evaluate(() => document.getElementById('logout-btn').click());
  await pause(p, 500);
  eq(await sortOptHidden(p, '#sort-mastery-btn'), true);
  eq(await count(p, '.mastery-pill'), 0);
  eq(await isHidden(p, '#record-entry'), true);
  noErrors(p);
});

test('練習画面: 閲覧モード・ロック画面・未ログインでは、「めざすカードだけ」のスイッチを出さない', async () => {
  const p = await open(progCfg());
  await jsClick(p, '#list-mode-toggle-btn');   // 閲覧モード
  await openTheme(p, '条文の並べ替え');
  eq(await isHidden(p, '#focus-row'), true, '閲覧モードに出ています');
  const q = await open(progCfg());
  await openTheme(q, '有料テーマ');
  eq(await isHidden(q, '#focus-row'), true, 'ロック画面に出ています');
  const out = await open();
  await openTheme(out, '条文の並べ替え');
  eq(await isHidden(out, '#focus-row'), true, '未ログインに出ています');
});

test('練習画面: 読み込み直しの前に「めざすカードだけ」がONなら、復帰したあとも、ONのまま(覚えておく)', async () => {
  const p = await open(progCfg());
  await openTheme(p, '条文の並べ替え');
  await jsClick(p, '#focus-switch'); await pause(p, 250);
  const saved = await p.evaluate(() => JSON.parse(sessionStorage.getItem('yokotoki_resume')));
  eq(saved.focus, true);
  eq(saved.themeId, 'c1_t2');
  await jsClick(p, '#focus-switch'); await pause(p, 250);
  eq((await p.evaluate(() => JSON.parse(sessionStorage.getItem('yokotoki_resume')))).focus, false);
  const resumed = await open(progCfg({ sessionStorage: { yokotoki_resume: JSON.stringify({ themeId: 'c1_t2', uid: 'u1', viewMode: false, order: ['c1_t2_q2', 'c1_t2_q3', 'c1_t2_q1'], sorted: [], focus: true, ts: Date.now() }) } }));
  await waitFor(resumed, () => !document.getElementById('practice-view').hidden && document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '復帰');
  await pause(resumed, 300);
  eq(await resumed.getAttribute('#focus-switch', 'aria-checked'), 'true');
  eq(await resumed.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId)), ['c1_t2_q2', 'c1_t2_q3']);
});

test('シェア画像: 記録画面を開くと、1200×675の画像が描かれ、周回・延べ・連続正解・今週の数字が入る(個人の情報は入らない)', async () => {
  const p = await open(progCfg());
  await p.evaluate(() => {
    window.__drawn = [];
    const f = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t, ...a) { window.__drawn.push(String(t)); return f.call(this, t, ...a); };
  });
  await openRecord(p);
  eq(await p.evaluate(() => [document.getElementById('share-canvas').width, document.getElementById('share-canvas').height]), [1200, 675]);
  const drawn = await p.evaluate(() => window.__drawn);
  for (const t of ['ヨコトキ', '1', '周目', '13', '%', '1周目の途中です', '解答したカード(延べ)', '7', '2連続正解のカード', '3', '今週の学習日数']) ok(drawn.includes(t), `画像に「${t}」が描かれていません: ${fmt(drawn)}`);
  ok(drawn.join('').includes('月火水木金土日'), '曜日が描かれていません');
  ok(!drawn.some(t => /test@example\.com|u1/.test(t)), 'メールアドレス・ユーザーIDが、画像に入っています');
  const px = await p.evaluate(() => { const c = document.getElementById('share-canvas'); const d = c.getContext('2d').getImageData(5, 5, 1, 1).data; return [d[0], d[1], d[2]]; });
  eq(px, [28, 46, 74], '背景の色(#1c2e4a)が、描かれていません');
});

test('シェア: 画像つきの共有に対応した端末(スマホ)では、画像と文面を、共有メニューに渡す。自分で閉じても、何も起きない', async () => {
  const p = await open(progCfg());
  await openRecord(p);
  eq(await txt(p, '#record-share-btn'), '画像をシェアする');
  await pause(p, 300);
  await p.evaluate(() => {
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: d => !!(d && d.files && d.files.length) });
    Object.defineProperty(navigator, 'share', { configurable: true, value: async d => { window.__shared = { n: d.files.length, type: d.files[0].type, name: d.files[0].name, size: d.files[0].size, text: d.text }; } });
    window.__opened = [];
    window.open = (...a) => { window.__opened.push(a); return null; };
  });
  await jsClick(p, '#record-share-btn'); await pause(p, 250);
  const shared = await p.evaluate(() => window.__shared);
  eq([shared.n, shared.type, shared.name], [1, 'image/png', 'yokotoki-record.png']);
  ok(shared.size > 5000, '画像が、空に近いです: ' + shared.size);
  ok(shared.text.includes('1周目 13%まで進みました。') && shared.text.includes('#行政書士 #行政書士試験 #ヨコトキ'), '文面: ' + shared.text);
  eq(await p.evaluate(() => window.__opened.length), 0, '共有できたのに、投稿画面も開いています');
  await p.evaluate(() => { Object.defineProperty(navigator, 'share', { configurable: true, value: async () => { const e = new Error('cancel'); e.name = 'AbortError'; throw e; } }); });
  await jsClick(p, '#record-share-btn'); await pause(p, 250);
  eq(await p.evaluate(() => window.__opened.length), 0, '自分で閉じたのに、投稿画面が開きました');
  eq(await isHidden(p, '#record-share-status'), true);
});

test('シェア: 共有に対応していない端末(主にパソコン)では、画像を保存して、Xの投稿画面を開く。共有が失敗したときも、同じ', async () => {
  const p = await open(progCfg(), { width: 900, height: 800 }, true);
  await openRecord(p);
  await pause(p, 300);
  await p.evaluate(() => { window.__opened = []; window.open = (...a) => { window.__opened.push(a); return null; }; });
  const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 4000 }), jsClick(p, '#record-share-btn')]);
  eq(dl.suggestedFilename(), 'yokotoki-record.png');
  await pause(p, 200);
  const opened = await p.evaluate(() => window.__opened);
  eq(opened.length, 1);
  ok(opened[0][0].startsWith('https://twitter.com/intent/tweet?text='), 'URL: ' + opened[0][0]);
  ok(decodeURIComponent(opened[0][0]).includes('1周目 13%まで進みました。'), '文面が入っていません');
  eq(opened[0][2], 'noopener');
  eq(await txt(p, '#record-share-status'), '画像を保存しました。Xの投稿画面で、保存した画像を添付してください。');
  // 共有に対応していても、失敗(中断以外)したら、保存+投稿画面に切り替える
  await p.evaluate(() => {
    window.__opened = [];
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    Object.defineProperty(navigator, 'share', { configurable: true, value: async () => { const e = new Error('nope'); e.name = 'NotAllowedError'; throw e; } });
  });
  const [dl2] = await Promise.all([p.waitForEvent('download', { timeout: 4000 }), jsClick(p, '#record-share-btn')]);
  eq(dl2.suggestedFilename(), 'yokotoki-record.png');
  await pause(p, 200);
  eq(await p.evaluate(() => window.__opened.length), 1);
});

test('記録画面: 購入済みなら、有料の分野にも、進み具合が出て、「有料」の印と説明は出ない', async () => {
  const p = await open(progCfg({ premium: true }));
  await openRecord(p);
  eq(await count(p, '.record-lock'), 0);
  eq(await count(p, '.record-note:has-text("「有料」の分野は")'), 0);
  const rows = await p.locator('#record-groups .record-group-row').allTextContents();
  eq(rows.map(r => r.replace(/\s/g, '')), ['憲法1周目13%', '民法1周目0%']);
  eq(await txt(p, '#record-mastery .record-count'), '3 枚 / 31枚');
});

test('めざすカードだけ解く: シャッフルONでも、スイッチを切り替えて、バケツの並びは変わらない(固定バーも同じ)。シャッフルのボタンは、並べ直す', async () => {
  const p = await open(progCfg());
  await p.click('#list-shuffle-toggle-btn');
  await openTheme(p, '直接請求');
  const first = await bucketOrder(p);
  for (let i = 0; i < 6; i++) {
    await jsClick(p, '#focus-switch'); await pause(p, 150);
    eq(await bucketOrder(p), first, `${i + 1}回目の切替で、バケツの並びが変わりました`);
  }
  eq(await p.evaluate(() => [...document.querySelectorAll('#bucket-bar .bucket-bar-chip')].map(b => b.dataset.bucketId)), first, '固定バーの並びが違います');
  const seen = new Set([first.join(',')]);
  for (let i = 0; i < 10; i++) { await jsClick(p, '#shuffle-toggle-btn'); await pause(p, 100); await jsClick(p, '#shuffle-toggle-btn'); await pause(p, 100); seen.add((await bucketOrder(p)).join(',')); }
  ok(seen.size > 1, 'シャッフルのボタンで、並べ直されません');
});

test('めざすカードだけ解く: ONのまま「次のテーマへ」「おすすめ」で移ると、ONを引き継ぐ。OFFなら、OFFのまま', async () => {
  for (const btn of ['#next-theme-btn', '#recommend-theme-btn']) {
    const p = await open(progCfg());
    await openTheme(p, '条文の並べ替え');
    await jsClick(p, '#focus-switch'); await pause(p, 200);
    await jsClick(p, btn);
    await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '次のテーマ');
    await pause(p, 400);
    const title = await txt(p, '#theme-breadcrumb');
    ok(!title.includes('条文の並べ替え'), btn + ': 別のテーマに移っていません: ' + title);
    eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true', btn + ': ONを引き継いでいません');
    const q = await open(progCfg());
    await openTheme(q, '条文の並べ替え');
    await jsClick(q, btn);
    await waitFor(q, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '次のテーマ');
    await pause(q, 400);
    eq(await q.getAttribute('#focus-switch', 'aria-checked'), 'false', btn + ': OFFのはずが、ONになっています');
  }
});

// 未着手のカード(一度も解答していない)。直接請求は23枚解答済み(残り1枚)・条文の並べ替えは1枚だけ解答済み(残り2枚)
async function partialCfg() {
  const p0 = await open(progCfg());
  const t1 = await p0.evaluate(() => window.__db.questions.filter(q => q.theme_id === 'c1_t1').map(q => q.id));
  const at = new Date().toISOString();
  const logs = t1.slice(0, 23).map(q => ({ theme_id: 'c1_t1', question_id: q, is_correct: true, is_first_try: true, answered_at: at }));
  logs.push({ theme_id: 'c1_t2', question_id: 'c1_t2_q1', is_correct: true, is_first_try: true, answered_at: at });
  logs.push(...['c1_t3_q1', 'c1_t3_q2'].map(q => ({ theme_id: 'c1_t3', question_id: q, is_correct: true, is_first_try: true, answered_at: at })));
  return { loggedIn: true, logs, last: t1[23] };
}

test('未着手: 一覧のテーマ名の下に「未着手 ◯枚」。0枚のテーマ・有料(未購入)・未ログインには、出ない', async () => {
  const p = await open(progCfg());
  eq(await p.locator('.theme-link:has-text("直接請求") .untouched-pill').textContent(), '未着手 24枚');
  eq(await p.locator('.theme-link:has-text("条文の並べ替え") .untouched-pill').textContent(), '未着手 1枚');
  eq(await count(p, '.theme-link:has-text("引用") .untouched-pill'), 0);
  eq(await count(p, '.theme-link:has(.theme-link-lock) .untouched-pill'), 0);
  const out = await open();
  eq(await count(out, '.untouched-pill'), 0);
  const e = await open(progCfg({ progressError: true }));
  eq(await count(e, '.untouched-pill'), 0);
});

test('未着手: 一部だけ解いたテーマも探せる。記録画面のボタンは、未着手の枚数が、いちばん多いテーマを開く', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  eq(await p.locator('.theme-link:has-text("直接請求") .untouched-pill').textContent(), '未着手 1枚');
  eq(await p.locator('.theme-link:has-text("条文の並べ替え") .untouched-pill').textContent(), '未着手 2枚');
  await openRecord(p);
  eq(await txt(p, '#record-cta-untouched'), 'まだ解いていないカードが、いちばん多いテーマを解く条文の並べ替え(憲法) ・ 未着手 2枚');
  await jsClick(p, '#record-cta-untouched');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...' && !document.getElementById('practice-view').hidden, null, 'テーマ');
  await pause(p, 300);
  eq(await txt(p, '#theme-breadcrumb'), '憲法 › 条文の並べ替え');
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true');
  eq(await txt(p, '#focus-title'), '未着手のカードだけ解く');
  eq(await txt(p, '#focus-sub'), '残り 2枚 / 3枚');
  eq(await p.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId).sort()), ['c1_t2_q2', 'c1_t2_q3']);
  // OFF→ONしても、中身(未着手)は変わらない。OFFのときの表示も、未着手の数
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  eq(await count(p, '#deck .card'), 3);
  eq(await txt(p, '#focus-sub'), '未着手のカード 2/3枚');
  eq(await txt(p, '#focus-title'), '未着手のカードだけ解く');
  await jsClick(p, '#focus-switch'); await pause(p, 200);
  eq(await count(p, '#deck .card'), 2);
});

test('未着手: すべて解いたら、2連続正解の案内とは別の案内。「続けて2連続正解をめざす」「次の未着手のテーマ」「解き直す」', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  await openRecord(p);
  await jsClick(p, '#record-cta-untouched');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...' && !document.getElementById('practice-view').hidden, null, 'テーマ');
  await pause(p, 250);
  await place(p, 'c1_t2_q2', 'c1_t2_b1');
  eq(await isHidden(p, '#focus-done'), true);
  await place(p, 'c1_t2_q3', 'c1_t2_b2');
  await waitFor(p, () => !!document.getElementById('focus-next'), null, '解き終わりの案内');
  eq(await txt(p, '.focus-done-title'), '未着手のカードは、すべて解きました');
  eq(await txt(p, '.focus-done-sub'), 'このテーマに、一度も解いていないカードは、ありません');
  eq(await count(p, '#focus-again'), 0);
  eq(await txt(p, '#focus-next'), '次の、未着手のカードが多いテーマへ直接請求(憲法) ・ 未着手 1枚');
  eq(await txt(p, '#focus-to-streak'), '続けて、2連続正解をめざすカードだけ解く');
  // 次のテーマへ: 未着手のまま引き継ぐ(直接請求の、未着手は1枚)
  await jsClick(p, '#focus-next'); await pause(p, 450);
  eq(await txt(p, '#theme-breadcrumb'), '憲法 › 直接請求');
  eq(await txt(p, '#focus-title'), '未着手のカードだけ解く');
  eq(await count(p, '#deck .card'), 1);
  eq(await p.evaluate(() => document.querySelector('#deck .card').dataset.questionId), last);
});

test('未着手: 解き終わったあと「続けて2連続正解をめざす」で、同じテーマが、2連続正解モードで開き直る', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  await openRecord(p);
  await jsClick(p, '#record-cta-untouched');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...' && !document.getElementById('practice-view').hidden, null, 'テーマ');
  await pause(p, 250);
  await place(p, 'c1_t2_q2', 'c1_t2_b1'); await place(p, 'c1_t2_q3', 'c1_t2_b2');
  await waitFor(p, () => !!document.getElementById('focus-to-streak'), null, '案内');
  await jsClick(p, '#focus-to-streak'); await pause(p, 450);
  eq(await txt(p, '#theme-breadcrumb'), '憲法 › 条文の並べ替え');
  eq(await txt(p, '#focus-title'), '2連続正解をめざすカードだけ解く');
  eq(await p.getAttribute('#focus-switch', 'aria-checked'), 'true');
  ok(await count(p, '#deck .card') >= 1, '2連続正解をめざすカードが出ていません');
});

test('未着手: 「次のテーマへ」でも、未着手のカードだけの中身を、引き継ぐ。読み込み直しの前の中身も、覚えている', async () => {
  const { last, ...cfg } = await partialCfg();
  const p = await open(cfg);
  await openRecord(p);
  await jsClick(p, '#record-cta-untouched');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...' && !document.getElementById('practice-view').hidden, null, 'テーマ');
  await pause(p, 250);
  eq((await p.evaluate(() => JSON.parse(sessionStorage.getItem('yokotoki_resume')))).focusKind, 'untouched');
  await jsClick(p, '#next-theme-btn');
  await waitFor(p, () => document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '次');
  await pause(p, 400);
  eq(await txt(p, '#focus-title'), '未着手のカードだけ解く');
  const q = await open({ ...cfg, sessionStorage: { yokotoki_resume: JSON.stringify({ themeId: 'c1_t2', uid: 'u1', viewMode: false, order: ['c1_t2_q2', 'c1_t2_q3'], sorted: [], focus: true, focusKind: 'untouched', ts: Date.now() }) } });
  await waitFor(q, () => !document.getElementById('practice-view').hidden && document.getElementById('theme-instruction').textContent !== '読み込み中...', null, '復帰');
  await pause(q, 300);
  eq(await txt(q, '#focus-title'), '未着手のカードだけ解く');
  eq(await q.evaluate(() => [...document.querySelectorAll('#deck .card')].map(c => c.dataset.questionId).sort()), ['c1_t2_q2', 'c1_t2_q3']);
});

test('未着手: 未着手のカードが、1枚もなければ、記録画面にボタンを出さない。一覧から開いたときは、2連続正解モード(これまで通り)', async () => {
  const p0 = await open(progCfg());
  const all = await p0.evaluate(() => window.__db.questions.filter(q => ['c1_t1', 'c1_t2', 'c1_t3'].includes(q.theme_id)).map(q => [q.theme_id, q.id]));
  const at = new Date().toISOString();
  const p = await open({ loggedIn: true, logs: all.map(([t, q]) => ({ theme_id: t, question_id: q, is_correct: true, is_first_try: true, answered_at: at })) });
  eq(await count(p, '.untouched-pill'), 0);
  await openRecord(p);
  eq(await count(p, '#record-cta-untouched'), 0);
  const q = await open(progCfg());
  await openTheme(q, '条文の並べ替え');
  eq(await txt(q, '#focus-title'), '2連続正解をめざすカードだけ解く');
});

test('記録画面: ログアウトすると、一覧に戻る(落ちない)。入口も消える', async () => {
  const p = await open(progCfg());
  await openRecord(p);
  await p.evaluate(() => document.getElementById('logout-btn') ? document.getElementById('logout-btn').click() : window.supabase.createClient().auth.signOut());
  await waitFor(p, () => document.getElementById('record-view').hidden && !document.getElementById('list-view').hidden, null, '一覧に戻る');
  eq(await isHidden(p, '#record-entry'), true);
  noErrors(p);
});

// ── 実行 ──────────────────────────────────────────
(async () => {
  browser = await chromium.launch();
  if (process.env.WITH_HEADERS === '1') {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8'));
    const headers = Object.fromEntries(cfg.headers[0].headers.map(h => [h.key, h.value]));
    // 本番(Vercel)と同じく、フォルダの中のファイルを、そのまま配信する(/ は index.html、/privacy は privacy.html)
    const root = SITE;
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
    server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]);
      // /app/ や / のように、フォルダを指すときは、その中の index.html を返す(Vercelと同じ)
      let rel = urlPath === '/privacy' ? 'privacy.html' : urlPath.replace(/^\/+/, '');
      if (rel === '' || rel.endsWith('/')) rel += 'index.html';
      const f = path.resolve(root, rel);
      if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404, headers); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', ...headers });
      res.end(fs.readFileSync(f));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    serverUrl = `http://127.0.0.1:${server.address().port}/`;
    console.log('(配信ヘッダー付き: ' + serverUrl + ')');
  }
  let pass = 0, fail = 0, knownBug = 0, fixed = 0;
  for (const t of tests) {
    if (ONLY && !t.name.includes(ONLY)) continue;
    cspViolations.length = 0;
    try {
      await t.fn();
      if (cspViolations.length) throw new Error('配信ヘッダー(CSP)で、ブロックされました: ' + cspViolations.join(' | '));
      if (t.bug) { fixed++; console.log(`  ✓ (修正済み) ${t.name}`); } else { pass++; console.log(`  ✓ ${t.name}`); }
    } catch (e) {
      if (t.bug && BASELINE) { knownBug++; console.log(`  △ (既知の不具合) ${t.name}\n      ← ${String(e.message).split('\n')[0]}`); }
      else { fail++; console.log(`  ✗ ${t.name}\n    ${String(e.message).split('\n').join('\n    ')}`); }
    } finally {
      await Promise.all(openContexts.splice(0).map(c => c.close().catch(() => {})));
    }
  }
  await browser.close();
  if (server) server.close();
  info.forEach(s => console.log('  [参考] ' + s));
  console.log(`\n結果: 成功 ${pass} / 失敗 ${fail} / 不具合テスト: 修正済み ${fixed}, 既知の不具合 ${knownBug}`);
  process.exit(fail ? 1 : 0);
})();
