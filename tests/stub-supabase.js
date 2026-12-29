// テスト用の Supabase ダミー。本物のSupabaseの代わりに、ブラウザの中で動く。
// 使い方: tests/e2e.test.js が、CDNの supabase-js の代わりに、このファイルを差し込む。
// 設定は、ページを開く前に window.__STUB_CONFIG で渡す(loggedIn / premium / logs / bookmarks / announcement / notes / noteLoadError / searchError)。
// メモの保存を失敗させたいときは、window.__noteFail = true。保存を遅らせたいときは、window.__noteDelayMs = ミリ秒。保存・削除の履歴は window.__noteWrites に残る。テーマの読み込みを遅らせたいときは、window.__loadDelayMs = ミリ秒。すべての取得を遅らせたいときは、window.__queryDelayMs = ミリ秒(通信の往復の再現)。画面を開いたあとにテーマを隠すときは、window.__hideTheme('テーマID')(最初から隠すなら、cfg.hiddenThemes)。
(function () {
  const cfg = window.__STUB_CONFIG || {};
  const T0 = Date.parse('2026-10-01T09:00:00Z');
  let clock = 0;
  const nextTime = () => new Date(T0 + (++clock) * 3600000).toISOString();

  // ── 固定のテストデータ ─────────────────────────
  const categories = [
    { id: 'c1', name: '憲法', is_free: true, sort_order: 1 },
    { id: 'c2', name: '民法', is_free: false, sort_order: 21 },   // 並び順番号の十の位で、科目のまとまりに分ける(憲法=0 / 行政法=1 / 民法=2 …)
  ];
  const themes = [
    { id: 'c1_t1', category_id: 'c1', title: '直接請求', instruction: 'カードを仕分けましょう。\n(2行目)', sort_order: 1, shuffle_buckets: true },
    { id: 'c1_t2', category_id: 'c1', title: '条文の並べ替え', instruction: '順番に並べましょう', sort_order: 2, shuffle_buckets: false },
    { id: 'c1_t3', category_id: 'c1', title: '<b>太字</b>と"引用"', instruction: '記号を含む名前のテスト', sort_order: 3, shuffle_buckets: false },
    { id: 'c2_t1', category_id: 'c2', title: '有料テーマ', instruction: '有料', sort_order: 1, shuffle_buckets: false },
  ];
  const buckets = [];
  const questions = [];
  function addTheme(themeId, bucketDefs) { // bucketDefs: [[タイトル, [カード文言...]], ...]
    let n = 0;
    bucketDefs.forEach(([title, cards], bi) => {
      const bid = themeId + '_b' + bi;
      buckets.push({ id: bid, theme_id: themeId, title, sort_order: bi });
      cards.forEach(text => {
        n++;
        questions.push({ id: themeId + '_q' + n, theme_id: themeId, card_text: text, answer_bucket_id: bid,
          explanation: `解説${n}: ${text}(${title})`, sort_order: n });
      });
    });
  }
  addTheme('c1_t1', [
    ['条例の制定改廃請求', ['請求先は長', '署名は有権者の50分の1以上', '議会に付議して結果を公表', '地方税・手数料の条例は対象外']],
    ['事務監査請求', ['請求先は監査委員', '署名は有権者の50分の1以上', '監査結果は代表者へ送付・公表', '住民投票は行われない']],
    ['議会の解散請求', ['請求先は選挙管理委員会', '署名は有権者の3分の1(要件あり)', '住民投票で過半数の同意があれば成立', '選挙後1年間は請求できない']],
    ['議員の解職請求', ['請求先は選挙管理委員会', '署名は有権者の3分の1(要件あり)', '住民投票で過半数の同意があれば成立', '当選後1年間は請求できない']],
    ['長の解職請求', ['請求先は選挙管理委員会', '署名は有権者の3分の1(要件あり)', '住民投票で過半数の同意があれば成立', '就任後1年間は請求できない']],
    ['副知事等の解職請求', ['請求先は長', '署名は有権者の3分の1(要件あり)', '議会で3分の2以上出席・4分の3以上の同意', '就任後1年間は請求できない']],
  ]);
  addTheme('c1_t2', [['①', ['第1条の内容']], ['②', ['第2条の内容']], ['③', ['第3条の内容']]]);
  addTheme('c1_t3', [['"><img src=x onerror="window.__xss=1">', ['カードA']], ['<b>太字</b>のバケツ', ['カードB']]]);
  addTheme('c2_t1', [['甲', ['有料カード1']], ['乙', ['有料カード2']]]);
  // テーマ単位の無料のテスト用: cfg.extraPaidTheme で、有料カテゴリに2つ目のテーマを足す(既定では足さない)。cfg.freeThemes で、指定テーマを無料にする
  if (cfg.extraPaidTheme) {
    themes.push({ id: 'c2_t2', category_id: 'c2', title: '別の有料', instruction: '別の有料', sort_order: 2, shuffle_buckets: false });
    addTheme('c2_t2', [['丙', ['別カード1']], ['丁', ['別カード2']]]);
  }
  // cfg.multiCats: カテゴリを増やす(複数選択・まとまりのテスト用)。行政法系(12・13)と、民法系(22・23)と、テーマが1つもない空のカテゴリ(24)。すべて無料
  if (cfg.multiCats) {
    categories.push(
      { id: 'g1', name: '行政手続法', is_free: true, sort_order: 12 },
      { id: 'g2', name: '行政不服審査法', is_free: true, sort_order: 13 },
      { id: 'm1', name: '民法総則', is_free: true, sort_order: 22 },
      { id: 'm2', name: '民法物権', is_free: true, sort_order: 23 },
      { id: 'e0', name: '空のカテゴリ', is_free: true, sort_order: 24 },
    );
    [['g1_t1', 'g1', 'G1手続', 1], ['g1_t2', 'g1', 'G1聴聞', 2], ['g2_t1', 'g2', 'G2審査', 1], ['m1_t1', 'm1', 'M1代理', 1], ['m2_t1', 'm2', 'M2抵当', 1]].forEach(([id, cat, title, so]) => {
      themes.push({ id, category_id: cat, title, instruction: title, sort_order: so, shuffle_buckets: false });
      addTheme(id, [['甲', [title + 'のカード1']], ['乙', [title + 'のカード2']]]);
    });
  }
  questions.forEach(q => { q.is_hidden = (cfg.hiddenQuestions || []).includes(q.id); });   // cfg.hiddenQuestions: 非表示のカードのID
  themes.forEach(t => { t.is_free = (cfg.freeThemes || []).includes(t.id); t.is_hidden = (cfg.hiddenThemes || []).includes(t.id); });   // cfg.hiddenThemes: 非表示のテーマ
  // cfg.themeDates: { テーマID: { created_on, updated_on } }(登録日・更新日。指定しないテーマは、空)
  themes.forEach(t => { t.created_on = null; t.updated_on = null; Object.assign(t, (cfg.themeDates || {})[t.id] || {}); });
  if (cfg.allFree) categories.forEach(c => { c.is_free = true; });   // cfg.allFree: すべてのカテゴリを無料にする(現在の本番と同じ状態)

  const db = {
    categories, themes, buckets, questions,
    user_answer_logs: (cfg.logs || []).map((l, i) => ({ id: i + 1, user_id: 'u1', selected_bucket_id: null, question_id: null, ...l })),
    user_bookmarks: (cfg.bookmarks || []).map(t => ({ user_id: 'u1', theme_id: t })),
    entitlements: cfg.premium ? [{ user_id: 'u1', is_premium: true }] : [],
    user_theme_notes: Object.entries(cfg.notes || {}).map(([theme_id, body]) => ({ user_id: 'u1', theme_id, body, updated_at: nextTime() })),
    theme_tips: Object.entries(cfg.tips || {}).map(([theme_id, body]) => ({ theme_id, body })),   // テーマのポイント(cfg.tips = { テーマID: 本文 })
    announcements: cfg.announcement ? [{ message: cfg.announcement, is_active: true, created_at: nextTime() }] : [],
  };
  window.__db = db;
  window.__noteWrites = [];
  window.__hideTheme = id => { const t = themes.find(x => x.id === id); if (t) t.is_hidden = true; };   // 画面を開いたあとに、運営者がテーマを隠した場合の再現
  const calls = { getUser: 0, getSession: 0, from: {} };
  window.__calls = calls;

  // ── 認証 ───────────────────────────────────────
  let user = cfg.loggedIn ? { id: 'u1', email: cfg.userEmail || 'test@example.com' } : null;
  const listeners = [];
  window.__fireAuthChange = () => listeners.forEach(cb => cb('TOKEN_REFRESHED', user ? { user } : null));   // トークンの自動確認などで、同じユーザーのまま、通知だけ再度届く場面
  const auth = {
    getUser: async () => { calls.getUser++; return { data: { user }, error: null }; },
    getSession: async () => { calls.getSession++; return { data: { session: user ? { user } : null }, error: null }; },
    onAuthStateChange(cb) {
      listeners.push(cb);
      setTimeout(() => cb('INITIAL_SESSION', user ? { user } : null), 0);
      return { data: { subscription: { unsubscribe() {} } } };
    },
    signOut: async () => { user = null; listeners.forEach(cb => cb('SIGNED_OUT', null)); return { error: null }; },
    signInWithOAuth: async (args) => { window.__oauthCalled = true; window.__oauthArgs = args; return { data: {}, error: null }; },
    signInWithPassword: async () => ({ data: {}, error: null }),
  };

  // ── テーブルの読み取り(RLSと、ビューの再現) ──────────
  const themeById = id => themes.find(t => t.id === id);
  const isPremium = () => !!user && db.entitlements.some(e => e.user_id === user.id && e.is_premium);
  const themeVisible = themeId => {
    const t = themeById(themeId); const c = t && categories.find(x => x.id === t.category_id);
    return !!c && !t.is_hidden && (c.is_free || t.is_free || isPremium());
  };
  // カードごとの進み具合(解答のあるカードだけ)。連続正解 = 「1回目の正解」が、最後の不正解のあとに、続いた数(やり直しの正解は、数えない)
  function cardProgressRows() {
    if (!user) return [];
    const visible = new Set(questions.filter(q => !q.is_hidden && themeVisible(q.theme_id)).map(q => q.id));
    const byCard = {};
    db.user_answer_logs.filter(l => l.user_id === user.id && l.question_id && visible.has(l.question_id)).forEach(l => { (byCard[l.question_id] = byCard[l.question_id] || []).push(l); });
    return Object.keys(byCard).map(qid => {
      const logs = byCard[qid].slice().sort((a, b) => a.id - b.id);
      const lastWrong = logs.filter(l => !l.is_correct).reduce((m, l) => Math.max(m, l.id), 0);
      const q = questions.find(x => x.id === qid);
      return {
        user_id: user.id, theme_id: q.theme_id, question_id: qid, answer_count: logs.length,
        correct_count: logs.filter(l => l.is_correct).length,
        streak: logs.filter(l => l.is_correct && l.is_first_try !== false && l.id > lastWrong).length,
        last_answered_at: logs[logs.length - 1].answered_at
      };
    });
  }
  function readTable(table) {
    const mine = rows => (user ? rows.filter(r => r.user_id === user.id) : []);
    switch (table) {
      case 'themes': return themes.filter(t => !t.is_hidden);   // 隠したテーマは、返さない(RLS)
      case 'buckets': return buckets.filter(b => { const t = themeById(b.theme_id); return !!t && !t.is_hidden; });
      case 'questions': return questions.filter(q => !q.is_hidden && themeVisible(q.theme_id));   // 隠したカードは、返さない(RLS)
      case 'theme_tips': return db.theme_tips.filter(t => themeVisible(t.theme_id));   // カードと同じ条件(無料、または課金済み。隠したテーマは返さない)(RLS)
      case 'theme_question_counts': {
        const m = {}; questions.filter(q => !q.is_hidden && themeVisible(q.theme_id)).forEach(q => { m[q.theme_id] = (m[q.theme_id] || 0) + 1; });
        return Object.keys(m).map(k => ({ theme_id: k, question_count: m[k] }));
      }
      case 'user_theme_accuracy': {
        const m = {};
        mine(db.user_answer_logs).filter(l => { const q = questions.find(x => x.id === l.question_id); return !q || (!q.is_hidden && themeVisible(q.theme_id)); }).forEach(l => {   // 解答ログを、カードの表と結びつけて数える(隠したカードの回答は、数えない)。question_id が空のログ(古いテスト用の入力)は、そのまま数える
          const r = m[l.theme_id] || (m[l.theme_id] = { user_id: l.user_id, theme_id: l.theme_id, total: 0, correct: 0, last_answered_at: null });
          r.total++; if (l.is_correct) r.correct++;
          if (!r.last_answered_at || l.answered_at > r.last_answered_at) r.last_answered_at = l.answered_at;
        });
        return Object.values(m);
      }
      case 'user_theme_recent_accuracy': {   // migration-recent-accuracy.sql のビューの再現: 1回目の解答だけ・見えるカードだけ・テーマごとに新しい順に20件
        const byTheme = {};
        mine(db.user_answer_logs).filter(l => l.is_first_try !== false && l.question_id && questions.some(q => q.id === l.question_id && !q.is_hidden && themeVisible(q.theme_id)))
          .forEach(l => { (byTheme[l.theme_id] = byTheme[l.theme_id] || []).push(l); });
        return Object.keys(byTheme).map(tid => {
          const last = byTheme[tid].sort((a, b) => (a.answered_at < b.answered_at ? 1 : a.answered_at > b.answered_at ? -1 : b.id - a.id)).slice(0, 20);
          return { user_id: user.id, theme_id: tid, recent_total: last.length, recent_correct: last.filter(l => l.is_correct).length };
        });
      }
      case 'user_card_progress': return cardProgressRows();   // migration-progress.sql のビューの再現(見えるカードだけ・自分の分だけ)
      case 'user_answer_logs': case 'user_bookmarks': case 'entitlements': case 'user_theme_notes': return mine(db[table]);
      default: return db[table] || [];
    }
  }

  function from(table) {
    calls.from[table] = (calls.from[table] || 0) + 1;
    const st = { op: 'select', filters: [], order: null, limit: null, mode: 'list', sel: '*' };
    const exec = async () => {
      if (st.op === 'insert') return { data: null, error: st.insertError || null };
      if (st.op === 'upsert') {
        if (window.__noteDelayMs) await new Promise(r => setTimeout(r, window.__noteDelayMs));   // 通信の遅れの再現(メモの保存に、時間がかかる場合)
        if (window.__noteFail) return { data: null, error: { message: 'save failed' } };
        window.__noteWrites.push({ op: 'upsert', theme_id: st.row.theme_id, body: st.row.body });
        const i = db[table].findIndex(r => r.user_id === st.row.user_id && r.theme_id === st.row.theme_id);
        if (i >= 0) db[table][i] = { ...db[table][i], ...st.row, updated_at: nextTime() }; else db[table].push({ ...st.row, updated_at: nextTime() });
        return { data: null, error: null };
      }
      if (st.op === 'select' && window.__queryDelayMs) await new Promise(r => setTimeout(r, window.__queryDelayMs));   // どの取得にも、通信の往復の遅れを足す(直列の往復が、増えていないかを、時間で調べる)
      if (st.op === 'select' && table === 'themes' && st.mode === 'single' && window.__loadDelayMs) await new Promise(r => setTimeout(r, window.__loadDelayMs));   // テーマの読み込みの遅れの再現
      if (st.op === 'delete' && table === 'user_theme_notes') {
        if (window.__noteFail) return { data: null, error: { message: 'delete failed' } };
        window.__noteWrites.push({ op: 'delete', theme_id: (st.filters.find(([c]) => c === 'theme_id') || [])[1] });
      }
      if (st.op === 'delete') {
        db[table] = db[table].filter(r => !(user && r.user_id === user.id && st.filters.every(([c, v]) => r[c] === v)));
        return { data: null, error: null };
      }
      if (table === 'theme_tips' && cfg.tipLoadError) return { data: null, error: { message: 'load failed' } };
      if (table === 'user_theme_notes' && cfg.noteLoadError) return { data: null, error: { message: 'load failed' } };
      let rows = readTable(table).filter(r => st.filters.every(([c, v]) => r[c] === v)).map(r => ({ ...r }));
      if (st.order) rows.sort((a, b) => (a[st.order[0]] > b[st.order[0]] ? 1 : a[st.order[0]] < b[st.order[0]] ? -1 : 0) * (st.order[1] ? 1 : -1));
      if (st.limit != null) rows = rows.slice(0, st.limit);
      if (table === 'themes' && /categories\(/.test(st.sel)) {
        rows = rows.map(t => { const c = categories.find(x => x.id === t.category_id); return { ...t, categories: { is_free: c.is_free, name: c.name } }; });
      }
      if (st.mode === 'single') return rows.length ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      if (st.mode === 'maybe') return { data: rows[0] || null, error: null };
      return { data: rows, error: null };
    };
    const q = {
      select(s) { if (st.op === 'select') st.sel = s || '*'; return q; },
      eq(c, v) { st.filters.push([c, v]); return q; },
      order(c, o) { st.order = [c, !(o && o.ascending === false)]; return q; },
      limit(n) { st.limit = n; return q; },
      single() { st.mode = 'single'; return q; },
      maybeSingle() { st.mode = 'maybe'; return q; },
      insert(row) {
        st.op = 'insert';
        // cfg.noFirstTryColumn: migration-progress.sql を流す前の、DBの再現(is_first_try の列が、まだ無い)
        if (table === 'user_answer_logs' && cfg.noFirstTryColumn && 'is_first_try' in row) { st.insertError = { message: 'Could not find the \'is_first_try\' column of \'user_answer_logs\' in the schema cache' }; window.__rejectedLogs = (window.__rejectedLogs || 0) + 1; return q; }
        const r = { id: db[table].length + 1, ...row };
        if (table === 'user_answer_logs') r.answered_at = nextTime();
        db[table].push(r);
        return q;
      },
      delete() { st.op = 'delete'; return q; },
      upsert(row) { st.op = 'upsert'; st.row = row; return q; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); },
    };
    return q;
  }

  const functions = {
    invoke: async (name, { body }) => {
      if (name === 'redeem-code' && body && body.code === 'GOOD') {
        db.entitlements = [{ user_id: user && user.id, is_premium: true }];
        return { data: { ok: true }, error: null };
      }
      // 本物は、失敗のとき、error に「返事の番号と中身」が入り、data は空になる(FunctionsHttpError)
      const httpError = (status, message) => ({ data: null, error: { context: { status, json: async () => ({ error: message }) } } });
      if (body && body.code === 'LIMIT') return httpError(429, '試行回数が多すぎます');
      if (body && body.code === 'BOOM') return httpError(500, 'サーバーでエラーが発生しました');
      if (body && body.code === 'EXPIRED') return httpError(401, 'ログインが必要です');
      return httpError(400, 'コードが正しくありません');
    },
  };

  // DBの関数 search_themes の再現(migration-search.sql と同じ決まり)。呼んだ人に見えるデータだけが、対象になる
  //   window.__searchDelayMs = [400, 0] のように入れると、1回目・2回目の応答を、その時間だけ遅らせる(古い結果の捨て方の検査用)
  const rpc = async (name, args) => {
    // 学習の記録の関数(migration-progress.sql の再現)。cfg.progressError で、関数が使えない状態(SQL未実行・通信の失敗)を再現する
    if (name === 'get_progress_summary' || name === 'get_daily_counts') {
      calls.progressRpc = (calls.progressRpc || 0) + 1;
      calls.lastProgressArgs = { name, args };
      if (!user) return { data: null, error: { message: 'permission denied' } };
      if (cfg.progressError) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
      if (name === 'get_progress_summary') {
        const prog = cardProgressRows();
        const target = Math.max((args && args.target) || 1, 1);
        const byTheme = {};
        questions.filter(q => !q.is_hidden && themeVisible(q.theme_id)).forEach(q => {
          const p = prog.find(x => x.question_id === q.id);
          const r = byTheme[q.theme_id] || (byTheme[q.theme_id] = { theme_id: q.theme_id, card_count: 0, answered_cards: 0, mastered_cards: 0, pass_counts: {} });
          r.card_count++;
          if (p) r.answered_cards++;
          if (p && p.streak >= target) r.mastered_cards++;
          const lv = String(Math.min(p ? p.correct_count : 0, 20));
          r.pass_counts[lv] = (r.pass_counts[lv] || 0) + 1;
        });
        return { data: Object.values(byTheme), error: null };
      }
      if (cfg.dailyError) return { data: null, error: { message: 'bad timezone' } };
      const m = {};
      db.user_answer_logs.filter(l => l.user_id === user.id && l.question_id && questions.some(q => q.id === l.question_id && !q.is_hidden && themeVisible(q.theme_id))).forEach(l => {
        const d = new Date(l.answered_at).toLocaleDateString('sv-SE', { timeZone: args.tz });   // 端末のタイムゾーンでの日付(YYYY-MM-DD)
        m[d] = (m[d] || 0) + 1;
      });
      return { data: Object.keys(m).sort().map(day => ({ day, cnt: m[day] })), error: null };
    }
    calls.rpc = (calls.rpc || 0) + 1;
    calls.lastRpc = { name, args };
    const delay = (window.__searchDelayMs && window.__searchDelayMs.shift()) || 0;
    if (delay) await new Promise(r => setTimeout(r, delay));
    if (name !== 'search_themes') return { data: null, error: { message: 'unknown function' } };
    if (cfg.searchError) return { data: null, error: { message: 'boom' } };
    const norm = s => String(s == null ? '' : s).normalize('NFKC').toLowerCase();
    const kws = [...new Set(((args && args.keywords) || []).slice(0, 5).map(k => norm(k.trim())).filter(k => [...k].length >= 2 && [...k].length <= 50))];
    if (!kws.length) return { data: [], error: null };
    const rows = [];
    themes.forEach(t => {
      const items = [{ kind: 'title', txt: norm(t.title) }];
      buckets.filter(b => b.theme_id === t.id).forEach(b => items.push({ kind: 'bucket', txt: norm(b.title) }));
      questions.filter(q => q.theme_id === t.id && themeVisible(t.id)).forEach(q => {
        items.push({ kind: 'card', txt: norm(q.card_text) }); items.push({ kind: 'explanation', txt: norm(q.explanation) });
      });
      // ポイント(カードと同じ条件でしか見えない。強調の記号「**」は、取り除いて探す)
      (themeVisible(t.id) ? db.theme_tips.filter(x => x.theme_id === t.id) : []).forEach(x => items.push({ kind: 'tip', txt: norm(x.body.split('**').join('')) }));
      // 自分のメモも対象(他の人のメモは、見えない。強調の記号「**」は、取り除いて探す)
      (db.user_theme_notes || []).filter(n => user && n.user_id === user.id && n.theme_id === t.id).forEach(n => items.push({ kind: 'memo', txt: norm(n.body.split('**').join('')) }));
      if (!kws.every(k => items.some(i => i.txt.includes(k)))) return;
      const cnt = kind => items.filter(i => i.kind === kind && kws.some(k => i.txt.includes(k))).length;
      rows.push({ theme_id: t.id, title_hit: cnt('title') > 0, bucket_hits: cnt('bucket'), card_hits: cnt('card'), explanation_hits: cnt('explanation'), tip_hit: cnt('tip') > 0, memo_hit: cnt('memo') > 0 });
    });
    return { data: rows, error: null };
  };

  window.supabase = { createClient: () => ({ auth, from, functions, rpc }) };
})();
