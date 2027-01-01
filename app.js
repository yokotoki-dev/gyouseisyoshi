  // ============================================================
  // ヨコトキ  アプリ本体
  //   1. 設定・Supabase接続
  //   2. 純粋なロジック(画面にも通信にも触れない。tests/unit.test.js で検査している)
  //   3. 状態(メモリ上に持つ値)
  //   4. ログイン
  //   5. 一覧画面
  //   6. 問題画面(読み込み / バケツ / 固定バー / カード / 吹き出し / 判定)
  //   7. 起動
  // ============================================================

  // ── 1. 設定・Supabase接続 ───────────────────────────
  // Supabaseダッシュボード > Project Settings > API から取得して置き換える
  const SUPABASE_URL = 'https://alrieisjlvvmlsocnjxw.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_YfXmxy7iZ_6B8mMRU2H39w_ky7HuS3N';
  const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  // 有料テーマのロック画面から飛ぶ、STORESの商品ページのURL(商品ページができたら、ここに入れる)。
  // 空のままなら、ロック画面の「STORES で購入する」ボタンは、出ない(リンク切れを見せないため)
  const STORES_PRODUCT_URL = 'https://yokotoki.stores.jp/items/6b3580af79261c9eff09d46b';
  // 「間違いの報告」フォーム(Googleフォーム)。URLを空にすると、報告のリンクは出ない。
  // entry.数字 は、フォームの「⋮ > 事前入力したURLを取得」で作ったURLにある、質問ごとの番号
  const REPORT_FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSe22JVe5J4cXIhJT4IPxh3skRX_vM41Zfq_5QXwUvhgLDojjA/viewform';
  const REPORT_FORM_ENTRY_THEME_NAME = 'entry.1676490368';
  const REPORT_FORM_ENTRY_THEME_ID = 'entry.369983301';
  // シャッフル設定を、ブラウザに覚えさせるときの名前
  const SHUFFLE_STORAGE_KEY = 'yokotoki_shuffle_buckets';
  // ログインで、いったんアプリを離れる間、「どのテーマを開いていたか」を覚えておくときの名前
  const RETURN_THEME_KEY = 'yokotoki_return_theme';
  // スマホのブラウザは、裏に回したページを、メモリ節約のために、破棄することがある(戻ると、読み込み直しになる)。
  // そのとき、開いていたテーマと、仕分けの途中経過を、元に戻せるよう、そのタブに覚えさせておく(古いものは、使わない)
  const RESUME_KEY = 'yokotoki_resume';
  // 一覧で選んだカテゴリ(複数選択)を、そのタブに覚えさせる名前(ブラウザを閉じるまで。読み込み直しのあとも、絞り込みの範囲が戻る)
  const CATEGORY_STORAGE_KEY = 'yokotoki_categories';
  const RESUME_MAX_AGE_MS = 6 * 60 * 60 * 1000;

  const $ = id => document.getElementById(id);

  // マウスのあるパソコンか(指で触る端末では、false)。パソコンでは、解説や仕分け済みカードの文字を、選んでコピーできるようにする
  const canSelectText = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  // el の中の文字を、選択中か(「選ぶためにドラッグした」クリックを、「タップ」と区別するため)
  function hasTextSelectionIn(el) {
    const sel = window.getSelection();
    return !!sel && !sel.isCollapsed && !!sel.anchorNode && el.contains(sel.anchorNode);
  }

  // ── 2. 純粋なロジック ───────────────────────────────
  // 画面にも通信にも触れない関数は、pure.js に置いてある(先に読み込まれる。tests/unit.test.js が単体で検査している)。
  // 関数の一覧と説明は、pure.js の中を見る。

  // ── 3. 状態(メモリ上に持つ値) ──────────────────────
  // ログイン中のユーザー。undefined = まだ確認していない / null = 未ログイン
  let currentUser = undefined;
  let lastKnownUserId = undefined; // ログイン状態の変化の検出用(undefined = まだ一度も確認していない)
  let themeLoadedForUserId;        // いま開いているテーマを、どのユーザー(未ログインは null)として読み込んだか

  // 一覧画面
  let themeSequence = [];            // 全カテゴリを横断した「カテゴリ順→テーマ順」の一覧(ブックマーク・履歴を含む)
  let categoryList = [];             // カテゴリの一覧(並び順)
  let categoryGroups = [];           // 選択欄に出す、科目ごとのまとまり(テーマが1つもないカテゴリは、含まない)
  let visibleCategories = [];        // 選択欄に出しているカテゴリ(まとまりを、平らに並べたもの)
  let selectedCategoryIds = new Set(); // 選んでいるカテゴリ。空 = すべて
  let currentListFilter = 'all';     // 'all' | 'bookmark' | 'memo' | 'free'
  let sortMode = 'none';             // 'none' | 'recommend'(おすすめ順) | 'accuracy'(正答率が低い順) | 'lastAnswered'(最終回答日が古い順) | 'mastery'(連続正解をめざすカードが多い順) | 'round'(周回の未消化が多い順)
  let listRoundLevel = 0;            // 一覧を描くときの、いまの周回(-1)。「周回の未消化が多い順」の右側の数字に使う
  let isPremiumUser = false;         // 有料テーマにロックアイコンを出すかの判定に使う
  let searchHits = null;             // 検索の結果。null = 検索していない / Map(テーマID → ヒットの内訳)
  let searchKeywords = [];           // いま表示している検索結果の、キーワード
  let searchMessage = '';            // 検索中・失敗・入力のしかたの案内(結果が出ているときは、空)
  let searchSeq = 0;                 // 検索のたびに増やす番号(遅れて届いた古い結果を、捨てるため)
  let searchTimer = null;
  let progressReady = false;         // 学習の記録の集計(DBの関数)を、取得できたか。取得できないとき(関数が未作成・通信の失敗)は、新しい表示を、出さない
  let activityRows = null;           // 日ごとの解答数(今日・昨日・今週の学習日数のもと)。null = 取得できていない

  // 問題画面
  let currentThemeId = null;
  let currentQuestions = [];         // 表示中のカード(タップのたびに再取得しないよう、メモリに保持)
  let currentBuckets = [];           // 表示中のバケツ(登録順。シャッフルし直すときに、通信せずに使う)
  let currentThemeShuffleAllowed = false; // 今のテーマが、DB側でシャッフルを許可されているか(themes.shuffle_buckets)
  let sortedIds = new Set();         // 仕分け済みのカードID
  let selectedQuestionId = null;
  let selectedCardEl = null;
  let selectedBucketId = null;
  let selectedBucketEl = null;
  let openBubbleQuestionId = null;   // 今、吹き出しを開いている、カードのquestion_id
  let bucketBarObserver = null;      // 固定バーを出すかの判定に使う、バケツ名の可視判定
  let bucketTitleVisible = {};       // バケツID → バケツ名(タイトル)が、画面内に完全に見えているか
  let allQuestions = [];             // このテーマの全カード(「めざすカードだけ」で絞る前)
  let masteredIds = new Set();       // このテーマの、連続正解のカード(テーマを開いた時点)
  let cardProgressKnown = false;     // カードごとの進み具合を、取得できたか(できないときは、スイッチを出さない)
  let focusKind = 'streak';          // 「めざすカードだけ」の中身。'streak'(連続正解をめざす) / 'untouched'(未着手だけ)
  let untouchedIds = new Set();      // このテーマの、一度も解答していないカード(テーマを開いた時点)
  let focusKindOnNextLoad = 'streak';
  let focusMode = false;             // 「連続正解をめざすカードだけ解く」が、ONか
  let shuffledBucketOrder = null;    // シャッフル中の、バケツの並び(ids)。スイッチの切り替えなどで描き直しても、並びを変えないため
  let focusOnNextLoad = false;       // 次に開くテーマを、ONで始めるか(記録画面のボタンから入るとき)
  let wrongThisSession = new Set();  // このテーマを開いてから、間違えたことのあるカードID(やり直しの正解を、1回目の正解と区別するため)

  // テーマごとのメモ
  let memoThemeId = null;            // いま、メモを表示しているテーマ(null = メモを出していない)
  let memoSaved = '';                // サーバーに保存されている(または、読み込んだ)内容
  let memoValue = '';                // いまの内容(入力中のものを含む)
  let tipOpen = false;               // テーマのポイントを開いているか(テーマを移ると、閉じる)
  let memoOpen = false;              // メモ欄を開いているか(画面を移ると、閉じる)
  let memoFocused = false;           // メモの入力欄に、カーソルがあるか
  let memoBlurTimer = null;          // カーソルが外れてから、画面下のバーを出すまでの、ごく短い待ち(下の説明を参照)
  let memoTextareaInView = false;    // メモの入力欄が、画面内に見えているか
  let memoDeleting = false;          // 「削除しますか?」の確認を出しているか
  let memoEditing = false;           // 編集中か(false = 閲覧。URLがリンクで出る)
  let memoLoggedIn = false;
  let memoQueuedValue = null;        // 保存を依頼済み(まだ完了していない場合を含む)の内容。同じ内容を、二重に保存しないため
  let memoLoadFailed = false;        // 読み込みに失敗したとき、編集させない(空のまま上書きして、元のメモを消さないため)
  let memoSaveTimer = null;
  let memoSaveChain = Promise.resolve(); // 保存を、順番に1つずつ行うための鎖

  // 問題画面での「次へ」の対象範囲(一覧画面での絞り込みを、テーマを開いたときに引き継ぐ)
  let activeThemeCategoryIds = new Set();   // 空 = すべて
  let activeThemeBookmarkOnly = false;
  let activeThemeMemoOnly = false;
  let activeThemeFreeOnly = false;
  let activeThemeSearchIds = null;   // 検索でヒットしていたテーマのID(Set)。null = 検索していない
  let activeThemeSortMode = 'none';
  let activeThemeOrder = null;       // 一覧からテーマを開いた時点の並び順(テーマIDの配列)。解いて集計が変わっても、「次のテーマへ」の順番は、動かさない

  // 閲覧モード(最初から全カード仕分け済みの状態で表示。記録は保存しない)
  let isViewMode = false;
  // バケツの位置をシャッフルするか。ユーザーが選んだ設定は、アプリ全体で共通の1つの設定として、ブラウザに覚えさせる
  let isShuffleEnabled = localStorage.getItem(SHUFFLE_STORAGE_KEY) === 'true';

  // ── 4. ログイン ─────────────────────────────────
  // ログイン中のユーザーを返す。通信のたびに確認せず、一度確認した結果を使い回す
  // (ログイン・ログアウトの変化は、下の onAuthStateChange が反映する)
  async function getCurrentUser() {
    if (currentUser === undefined) {
      const { data: { session } } = await supabaseClient.auth.getSession();
      if (currentUser === undefined) currentUser = session?.user || null;
    }
    return currentUser;
  }

  // 課金状態(entitlements)を確認して、isPremiumUserに反映する
  async function fetchPremiumStatus(user) {
    if (!user) {
      isPremiumUser = false;
      return false;
    }
    const { data } = await supabaseClient
      .from('entitlements')
      .select('is_premium')
      .eq('user_id', user.id)
      .maybeSingle();
    isPremiumUser = data?.is_premium || false;
    return isPremiumUser;
  }

  // Googleログイン(OAuth)の直後、URLの#以降に、アクセストークンなどの機密情報が、
  // そのまま残ってしまう。これを、履歴に残さない形で消す(URLのまま共有・ブックマークされる危険があるため)
  function clearAuthTokenFromUrl() {
    if (window.location.hash && window.location.hash.includes('access_token')) {
      history.replaceState(history.state, '', window.location.pathname + window.location.search);   // 履歴の印(下の「ブラウザの戻る」)は、残す
    }
  }

  // 「Googleでログイン」のボタンの中身(上部のボタンと、有料テーマのロック画面のボタンで、共通)
  const GOOGLE_LOGIN_BUTTON_HTML = `
          <svg width="16" height="16" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.9 2.4 30.4 0 24 0 14.6 0 6.5 5.4 2.5 13.2l7.8 6.1C12.2 13 17.6 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.5 3-2.2 5.4-4.7 7.1l7.4 5.7c4.3-4 6.8-9.9 6.8-17.3z"/><path fill="#FBBC05" d="M10.3 19.3A14.5 14.5 0 0 0 9.5 24c0 1.6.3 3.3.8 4.7l-7.8 6.1A24 24 0 0 1 0 24c0-3.9.9-7.6 2.5-10.8l7.8 6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.4 0-11.8-3.5-13.7-9.7l-7.8 6.1C6.5 42.6 14.6 48 24 48z"/></svg>
          Googleでログイン
        `;
  // ログインのために、いったんGoogleのページへ移る。戻ってきたとき、開いていたテーマへ戻れるよう、そのテーマのIDを覚えておく
  async function startGoogleLogin() {
    try { if (currentThemeId && !$('practice-view').hidden) sessionStorage.setItem(RETURN_THEME_KEY, currentThemeId); } catch (e) { /* 覚えられなくても、ログインはできる */ }
    // 戻り先は、いま開いているアプリのURL(/app/)。http(s)以外(ファイルを直接開いたとき)は、指定しない
    const redirectTo = /^https?:$/.test(location.protocol) ? location.origin + location.pathname.replace(/index\.html$/, '').replace(/([^/])$/, '$1/') : undefined;
    await supabaseClient.auth.signInWithOAuth(redirectTo ? { provider: 'google', options: { redirectTo } } : { provider: 'google' });
  }
  // ログインから戻ってきたとき、ログイン前に開いていたテーマ(有料のロック画面など)へ、自動で戻る
  async function resumeThemeAfterLogin() {
    let themeId = null;
    try { themeId = sessionStorage.getItem(RETURN_THEME_KEY); sessionStorage.removeItem(RETURN_THEME_KEY); } catch (e) { return false; }
    if (!themeId) return false;
    const user = await getCurrentUser();
    if (!user || !themeSequence.some(t => t.id === themeId)) return false;   // ログインしなかった(やめた)とき、テーマが無くなったときは、一覧のまま
    openTheme(themeId);
    return true;
  }

  // ── 読み込み直しからの復帰(ブラウザが、裏のページを破棄したとき) ──
  let pendingResume = null;   // 復帰する途中経過(loadTheme が、1回だけ使う)

  // 今開いているテーマ・モード・仕分けの途中経過を、このタブに覚えさせる。覚えられなくても、アプリは、そのまま動く
  function saveResumeState(user, locked) {
    try {
      if (!currentThemeId || $('practice-view').hidden) return;
      sessionStorage.setItem(RESUME_KEY, JSON.stringify({
        themeId: currentThemeId,
        uid: (user !== undefined ? user : currentUser)?.id || null,
        viewMode: isViewMode,
        order: locked ? [] : currentQuestions.map(q => q.id),   // ロック画面のときは、前のテーマのカードが残っているので、覚えない
        sorted: locked || isViewMode ? [] : [...sortedIds],
        focus: !locked && !isViewMode && focusMode,
        focusKind,
        ts: Date.now()
      }));
    } catch (e) { /* 覚えられなくても、学習は、続けられる */ }
  }
  function clearResumeState() {
    try { sessionStorage.removeItem(RESUME_KEY); } catch (e) { /* 何もしない */ }
  }
  // 覚えていた内容。古い・壊れている・形がちがうときは、使わない
  function readResumeState() {
    try {
      const r = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
      if (!r || typeof r.themeId !== 'string' || !Array.isArray(r.order) || !Array.isArray(r.sorted)) return null;
      if (!(Date.now() - r.ts >= 0 && Date.now() - r.ts <= RESUME_MAX_AGE_MS)) return null;
      return r;
    } catch (e) { return null; }
  }
  // 起動のとき、前回、テーマを開いたまま、読み込み直しになっていたなら、そのテーマを開き直す(一覧に戻って、いったん閉じたなら、何もしない)
  async function resumeAfterReload() {
    const r = readResumeState();
    if (!r) { clearResumeState(); return; }
    const user = await getCurrentUser();
    if ((user?.id || null) !== r.uid || !themeSequence.some(t => t.id === r.themeId)) { clearResumeState(); return; }   // ログイン状態が変わった・テーマが無くなったときは、一覧のまま
    isViewMode = !!r.viewMode;
    updateModeBadges();
    pendingResume = r;
    openTheme(r.themeId);
  }
  // 覚えていた並び順と、仕分け済みのカードを、いまのカード(questions)に当てはめる。増えた・減ったカードがあっても、壊れない
  function applyResume(questions, r) {
    const byId = new Map(questions.map(q => [q.id, q]));
    const ordered = r.order.map(id => byId.get(id)).filter(Boolean);
    const known = new Set(ordered.map(q => q.id));
    const added = shuffleArray(questions.filter(q => !known.has(q.id)));   // 離れている間に増えたカードは、後ろに足す
    return { questions: ordered.concat(added), sorted: new Set(r.sorted.filter(id => byId.has(id))) };
  }

  let authEmailShown = false; // ログイン中の表示で、メールアドレスを、画面に出しているか(トークンの自動確認などで描き直しても、そのまま)
  function renderAuthArea(user) {
    const el = $('auth-area');
    if (user) {
      el.innerHTML = `<p class="auth-status"><button type="button" class="auth-who" id="auth-who" aria-expanded="false">✓ ログイン中</button> <button class="auth-link-btn" id="logout-btn">ログアウト</button></p>`;
      // どのアカウントでログインしているか: マウスを乗せると表示(title)。タップ・クリックで、画面にも出せる(スマホは、マウスを乗せられないため)
      // メールアドレスは、textContentで入れる(HTMLとして解釈させない)。画面に出しっぱなしにはしない(スクリーンショットで、写り込まないように)
      const email = user.email || '';
      const who = $('auth-who');
      if (email) {
        who.title = email;
        const emailEl = document.createElement('span');
        emailEl.className = 'auth-email';
        emailEl.id = 'auth-email';
        emailEl.textContent = email;
        emailEl.hidden = !authEmailShown;
        who.setAttribute('aria-expanded', String(authEmailShown));
        $('logout-btn').parentNode.appendChild(emailEl);
        who.addEventListener('click', () => {
          authEmailShown = !authEmailShown;
          emailEl.hidden = !authEmailShown;
          who.setAttribute('aria-expanded', String(authEmailShown));
        });
      } else {
        who.disabled = true;
        who.classList.add('plain');
      }
      $('logout-btn').addEventListener('click', async () => {
        authEmailShown = false;
        await supabaseClient.auth.signOut();
      });
    } else {
      el.innerHTML = `
        <button class="google-login-btn" id="google-login-btn">${GOOGLE_LOGIN_BUTTON_HTML}</button>
      `;
      $('google-login-btn').addEventListener('click', startGoogleLogin);
    }
  }

  // ログイン・ログアウトのたびに、表示中のテーマと一覧の進捗を読み込み直す。
  // ただし、Supabaseの仕様上、タブを非アクティブ→アクティブに戻しただけでも、
  // 同じユーザーのまま、このコールバックが再度呼ばれることがある(トークンの自動確認のため)。
  // その場合まで、テーマを読み込み直すと、タブを切り替えるたびにリロードされたように見えてしまうため、
  // ユーザーIDが実際に変わったときだけ反応する。
  supabaseClient.auth.onAuthStateChange((_event, session) => {
    clearAuthTokenFromUrl();

    currentUser = session?.user || null;
    renderAuthArea(currentUser);
    updateSortButtons();   // ログイン中だけ出す表示(並べ替え・おすすめ)を、すぐ整える
    const userId = currentUser?.id || null;
    if (userId === lastKnownUserId) return; // 前回と同じユーザーのままなら、何もしない
    lastKnownUserId = userId;

    // 問題画面を開いているときだけ、テーマを読み込み直す(一覧画面では、次に開くときに読み込まれる。
    // 一覧画面で読み込むと、見えていない問題画面のバーが、一覧の上に出てしまう)
    // (起動の直後に届く、最初の通知は、すでに同じユーザーで読み込み中・読み込み済みなら、読み込み直さない。
    //  読み込み直すと、読み込み直しからの復帰で戻した、並び順と仕分け済みのカードが、消えてしまう)
    if (currentThemeId && !$('practice-view').hidden && themeLoadedForUserId !== userId) loadTheme(currentThemeId, { keepLock: true });
    loadUserProgress().then(() => {
      if (!$('record-view').hidden && !masteryFeatureOn()) showListView();   // 記録画面を開いたまま、ログアウトしたとき
      else if ($('list-view').hidden === false) applyListFilter();
    });
  });

  // onAuthStateChangeの中だけでチェックすると、イベントの発火と、URLへのハッシュの反映に、
  // タイミングのズレ(レースコンディション)があり、見逃すことが、Supabase側でも報告されている。
  // そのため、独立して、短い間隔で繰り返し確認する(Supabaseがトークンを読み取り終えるまでの猶予も、これで確保できる)
  function startAuthTokenCleanup() {
    let attempts = 0;
    const timer = setInterval(() => {
      attempts++;
      clearAuthTokenFromUrl();
      if (attempts >= 20) clearInterval(timer); // 最大10秒間(500ms×20回)だけ確認する
    }, 500);
  }

  // ── 5. 一覧画面 ──────────────────────────────────
  // お知らせ: is_active = trueの行があれば、画面上部に表示する。文言はTable Editorから編集する。
  async function loadAnnouncement() {
    const el = $('announcement');
    const { data, error } = await supabaseClient
      .from('announcements')
      .select('message')
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error('お知らせ取得エラー:', error);
      return;
    }
    if (data) {
      el.textContent = data.message;
      el.hidden = false;
    } else {
      el.hidden = true;
    }
  }

  async function buildThemeSequence() {
    // ログイン中なら、進捗(ブックマーク・正答率・課金状態など)の取得を、テーマの取得と同時に始める。
    // (順番に取ると、通信の往復が、1段ぶん増えて、一覧が出るのが遅くなる。失敗したときは、これまで通り、あとで取り直す)
    const earlyProgress = getCurrentUser()
      .then(u => {
        if (!u) return null;
        const promise = fetchProgressRows(u);
        promise.catch(() => {});   // 使われずに終わっても、「処理されないエラー」にしない(使うときは、そこで、これまで通りに失敗する)
        return { userId: u.id, promise };
      })
      .catch(() => null);
    const [
      { data: categories, error: catErr },
      { data: themes, error: themeErr },
      { data: questionCounts, error: countErr }
    ] = await Promise.all([
      supabaseClient.from('categories').select('*').order('sort_order'),
      supabaseClient.from('themes').select('*').order('sort_order'),
      supabaseClient.from('theme_question_counts').select('theme_id, question_count')
    ]);
    if (catErr) console.error('categories取得エラー:', catErr);
    if (themeErr) console.error('themes取得エラー:', themeErr);
    // カード枚数のVIEWが未作成でも、並べ替え以外は動くようにする(周回数は回答回数で代用される)
    if (countErr) console.warn('カード枚数の取得に失敗しました(回答回数で代用します):', countErr.message);
    const questionCountById = {};
    (questionCounts || []).forEach(r => { questionCountById[r.theme_id] = r.question_count; });
    categoryList = categories || [];
    themeSequence = [];
    categoryList.forEach(c => {
      (themes || [])
        .filter(t => t.category_id === c.id)
        .forEach(t => themeSequence.push({
          ...t,
          categoryName: c.name,
          isFreeTheme: !!c.is_free || !!t.is_free,   // 無料で読める(カテゴリが無料、または、このテーマだけ無料)
          isTrial: !c.is_free && !!t.is_free,        // 有料カテゴリの中の、無料のお試しテーマ
          isBookmarked: false,
          hasMemo: false,
          accuracy: null,
          attemptCount: 0,
          recentAccuracy: null,  // 直近の正答率(1回目の解答だけ・新しい順に20件。おすすめだけが使う。ビューが無いときは、未設定のまま)
          recentCount: 0,
          lastAnsweredAt: null,
          questionCount: questionCountById[t.id] || 0,
          cardCount: 0,          // 解けるカードの枚数(学習の記録の集計。DBの関数が使えないときは、0のまま)
          answeredCards: 0,      // 1回でも解答したカード
          masteredCards: 0,      // 連続正解のカード
          passCounts: null       // 正解した回数ごとのカード枚数(周回のもと)
        }));
    });
    await loadUserProgress(await earlyProgress);
  }

  // 進捗の取得(通信だけ。themeSequence には触れない)。
  // 一覧のテーマの取得と、同時に始められる(進捗の取得は、テーマの取得の結果を、必要としないため)
  function fetchProgressRows(user) {
    return Promise.all([
      supabaseClient.from('user_bookmarks').select('theme_id').eq('user_id', user.id),
      supabaseClient.from('user_theme_accuracy').select('theme_id, total, correct, last_answered_at').eq('user_id', user.id),
      // おすすめ用の直近の正答率(migration-recent-accuracy.sql)。1回目の解答だけ・新しい順に20件
      supabaseClient.from('user_theme_recent_accuracy').select('theme_id, recent_total, recent_correct').eq('user_id', user.id),
      supabaseClient.from('user_theme_notes').select('theme_id').eq('user_id', user.id),   // メモがあるテーマ(中身は、取らない)
      // 学習の記録の集計(migration-progress.sql)。「何回連続で正解したら、連続正解か」は、アプリの定数を、そのまま渡す
      supabaseClient.rpc('get_progress_summary', { target: STREAK_TARGET }),
      supabaseClient.rpc('get_daily_counts', { tz: getTimeZone(), days: 14 }),
      fetchPremiumStatus(user)
    ]);
  }

  // テーマ単位のブックマーク・正答率・課金状態を取得して themeSequence に反映する
  // prefetched: buildThemeSequence が、テーマの取得と同時に始めておいた、進捗の取得(同じユーザーのときだけ使う)
  async function loadUserProgress(prefetched) {
    const user = await getCurrentUser();
    if (!user) {
      isPremiumUser = false;
      // ログアウト時、前のユーザーの進捗情報が画面に残らないよう、明示的にリセットする
      themeSequence.forEach(t => {
        t.isBookmarked = false;
        t.hasMemo = false;
        t.accuracy = null;
        t.attemptCount = 0;
        t.recentAccuracy = null;
        t.recentCount = 0;
        t.lastAnsweredAt = null;
        t.cardCount = 0;
        t.answeredCards = 0;
        t.masteredCards = 0;
        t.passCounts = null;
      });
      progressReady = false;
      activityRows = null;
      return;
    }
    if (!themeSequence.length) return;

    const [
      { data: bookmarks, error: bookmarkErr },
      { data: accuracyRows, error: accuracyErr },
      { data: recentRows, error: recentErr },
      { data: noteRows, error: noteErr },
      { data: summaryRows, error: summaryErr },
      { data: dailyRows, error: dailyErr }
    ] = await (prefetched && prefetched.userId === user.id ? prefetched.promise : fetchProgressRows(user));
    if (bookmarkErr) console.error('ブックマーク取得エラー:', bookmarkErr);
    if (accuracyErr) console.error('正答率取得エラー:', accuracyErr);
    // 直近の正答率が取れないとき(SQLが、まだ流されていない・通信の失敗)は、おすすめが、累計の正答率で代用する
    if (recentErr) console.warn('直近の正答率を取得できませんでした(累計の正答率で代用します):', recentErr.message);
    if (noteErr) console.error('メモ一覧の取得エラー:', noteErr);
    // 集計が取れないとき(SQLが、まだ流されていない・通信の失敗)でも、一覧・出題は、これまで通り動く(学習の記録の表示だけ、出さない)
    if (summaryErr) console.warn('学習の記録の集計を取得できませんでした(表示しません):', summaryErr.message);
    if (dailyErr) console.warn('日ごとの解答数を取得できませんでした:', dailyErr.message);
    progressReady = !summaryErr && Array.isArray(summaryRows);
    activityRows = !dailyErr && Array.isArray(dailyRows) ? dailyRows : null;
    const summaryById = {};
    (progressReady ? summaryRows : []).forEach(r => { summaryById[r.theme_id] = r; });

    const bookmarkedThemeIds = new Set((bookmarks || []).map(b => b.theme_id));
    const memoThemeIds = new Set((noteRows || []).map(r => r.theme_id));
    const statsById = {};
    (accuracyRows || []).forEach(row => { statsById[row.theme_id] = row; });
    const recentById = {};
    (!recentErr && Array.isArray(recentRows) ? recentRows : []).forEach(row => { recentById[row.theme_id] = row; });

    themeSequence.forEach(t => {
      const stats = statsById[t.id];
      const total = stats?.total || 0;
      const correct = stats?.correct || 0;
      t.isBookmarked = bookmarkedThemeIds.has(t.id);
      t.hasMemo = memoThemeIds.has(t.id);
      t.attemptCount = total;
      t.accuracy = total > 0 ? correct / total : null; // 未挑戦はnull
      const recent = recentById[t.id];
      const recentTotal = recent ? Number(recent.recent_total) || 0 : 0;
      t.recentCount = recentTotal;
      t.recentAccuracy = recentTotal > 0 ? (Number(recent.recent_correct) || 0) / recentTotal : null;
      t.lastAnsweredAt = stats?.last_answered_at || null; // 未挑戦はnull
      const sum = summaryById[t.id];
      t.cardCount = sum ? Number(sum.card_count) || 0 : 0;
      t.answeredCards = sum ? Number(sum.answered_cards) || 0 : 0;
      t.masteredCards = sum ? Number(sum.mastered_cards) || 0 : 0;
      t.passCounts = sum && sum.pass_counts && typeof sum.pass_counts === 'object' ? sum.pass_counts : null;
    });
  }

  // 端末のタイムゾーン(日ごとの解答数を、端末の日付で数えるため)
  function getTimeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; }
  }

  async function ensureThemeSequence() {
    if (!themeSequence.length) await buildThemeSequence();
    return themeSequence.length > 0;
  }

  async function initListView() {
    await buildThemeSequence();
    populateFilterSelectors();
    updateFreeFilterButton();
    renderThemeList();
  }

  // 選んでいたカテゴリを、このタブから読み出す(壊れている・形がちがうときは、空)
  function loadSavedCategorySelection() {
    try {
      const v = JSON.parse(sessionStorage.getItem(CATEGORY_STORAGE_KEY) || '[]');
      return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
    } catch (e) { return []; }
  }
  function saveCategorySelection() {
    try { sessionStorage.setItem(CATEGORY_STORAGE_KEY, JSON.stringify([...selectedCategoryIds])); } catch (e) { /* 覚えられなくても、絞り込みは、使える */ }
  }

  // カテゴリの選択欄を作る(科目ごとのまとまりで並べる。テーマが1つもないカテゴリは、出さない)
  function populateFilterSelectors() {
    const counts = {};
    themeSequence.forEach(t => { counts[t.category_id] = (counts[t.category_id] || 0) + 1; });
    categoryGroups = buildCategoryGroups(categoryList, counts);
    visibleCategories = categoryGroups.flatMap(g => g.categories);
    selectedCategoryIds = normalizeCategorySelection(loadSavedCategorySelection(), visibleCategories);
    renderCategoryOptions();
    updateCategoryUi();
  }

  function renderCategoryOptions() {
    const box = $('category-options');
    box.innerHTML = '';
    categoryGroups.forEach(g => {
      const section = makeEl('div', 'category-group-box');
      const multi = g.categories.length >= 2;   // 2つ以上のカテゴリがあるまとまりだけ、「すべて選ぶ」を付ける
      if (multi) {
        const head = makeEl('label', 'category-option category-group-head');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.group = String(g.key);
        head.append(input, makeEl('span', '', `${g.name}(すべて)`));
        section.appendChild(head);
      }
      const list = makeEl('div', 'category-option-list' + (multi ? ' indented' : ''));
      g.categories.forEach(c => {
        const label = makeEl('label', 'category-option');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = c.id;
        label.append(input, makeEl('span', 'category-option-name', c.name), makeEl('span', 'category-option-count', String(c.count)));
        list.appendChild(label);
      });
      section.appendChild(list);
      box.appendChild(section);
    });
  }

  // チェックの状態・要約・「すべて解除」の有無を、いまの選択に合わせる
  function updateCategoryUi() {
    document.querySelectorAll('#category-options input[value]').forEach(i => { i.checked = selectedCategoryIds.has(i.value); });
    categoryGroups.forEach(g => {
      const input = document.querySelector(`#category-options input[data-group="${g.key}"]`);
      if (!input) return;
      const state = getGroupSelectionState(g, selectedCategoryIds);
      input.checked = state === 'all';
      input.indeterminate = state === 'some';
    });
    $('category-summary').textContent = 'カテゴリ: ' + summarizeCategorySelection(selectedCategoryIds, visibleCategories);
    $('category-toggle').classList.toggle('active', selectedCategoryIds.size > 0 && !isAllCategoriesSelected(selectedCategoryIds, visibleCategories));
    $('category-clear-btn').disabled = selectedCategoryIds.size === 0;
    $('category-all-btn').disabled = isAllCategoriesSelected(selectedCategoryIds, visibleCategories);
  }

  function onCategorySelectionChanged() {
    updateCategoryUi();
    saveCategorySelection();
    applyListFilter();
  }

  function setCategoryPanelOpen(open) {
    $('category-panel').hidden = !open;
    $('category-toggle').setAttribute('aria-expanded', String(open));
  }

  function setupCategoryFilter() {
    $('category-toggle').addEventListener('click', () => setCategoryPanelOpen($('category-panel').hidden));
    $('category-clear-btn').addEventListener('click', () => { selectedCategoryIds = new Set(); onCategorySelectionChanged(); });
    // 全部にチェックを入れる(そこから、除きたいカテゴリだけ外す使い方)
    $('category-all-btn').addEventListener('click', () => { selectedCategoryIds = new Set(visibleCategories.map(c => c.id)); onCategorySelectionChanged(); });
    $('category-options').addEventListener('change', e => {
      const input = e.target;
      if (input.dataset.group !== undefined) {
        // まとまりのチェック: 全部選んでいれば、全部外す。それ以外(なし・一部)なら、全部選ぶ
        const g = categoryGroups.find(x => String(x.key) === input.dataset.group);
        if (!g) return;
        const wasAll = getGroupSelectionState(g, selectedCategoryIds) === 'all';
        g.categories.forEach(c => { if (wasAll) selectedCategoryIds.delete(c.id); else selectedCategoryIds.add(c.id); });
      } else if (input.value) {
        if (input.checked) selectedCategoryIds.add(input.value); else selectedCategoryIds.delete(input.value);
      }
      onCategorySelectionChanged();
    });
    // Escで閉じる(開くボタンにカーソルがあるときも、一覧の中にカーソルがあるときも。閉じたあと、開くボタンへ戻る)
    document.querySelector('.category-filter').addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('category-panel').hidden) { setCategoryPanelOpen(false); $('category-toggle').focus(); }
    });
  }

  function applyListFilter() {
    updateFreeFilterButton();
    renderThemeList();
  }

  // 「無料のみ」ボタン: 未購入で、無料のテーマと有料のテーマが混ざっているときだけ出す
  // (購入済み・全部無料・全部有料のときは、絞り込む意味がないので出さない)
  function updateFreeFilterButton() {
    const mixed = themeSequence.some(t => t.isFreeTheme) && themeSequence.some(t => !t.isFreeTheme);
    const show = !isPremiumUser && mixed;
    $('filter-free-btn').hidden = !show;
    if (!show && currentListFilter === 'free') {
      currentListFilter = 'all';
      document.querySelectorAll('.list-filters .filter-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === 'all'));
    }
  }

  // 一覧に出すテーマ(カテゴリ・ブックマーク/メモあり・検索の、絞り込みを、すべて満たすもの)
  //   withSearch=false のときは、検索の絞り込みだけ、はずして数える(「検索の対象になりうるテーマ」を、知るため)
  function matchesListFilters(t, withSearch) {
    if (!matchesCategorySelection(t.category_id, selectedCategoryIds)) return false;
    if (withSearch && searchHits && !searchHits.has(t.id)) return false;
    if (currentListFilter === 'bookmark') return t.isBookmarked;
    if (currentListFilter === 'memo') return t.hasMemo;
    if (currentListFilter === 'free') return t.isFreeTheme;
    return true;
  }
  function getFilteredThemes() {
    return themeSequence.filter(t => matchesListFilters(t, true));
  }

  // 並べ替えの比較関数に渡す、いまの状態(おすすめ順だけが使う: 今の時刻と、購入済みか)
  // いま全体で目指している周回の、1つ前の回数(1周目なら0)。「周回の未消化が多い順」で使う
  function currentRoundLevel() {
    const p = getRoundProgress(mergePassCounts(themeSequence.map(t => t.passCounts)));
    return p ? p.round - 1 : 0;
  }

  function comparatorContext() {
    return { now: Date.now(), isPremium: isPremiumUser, roundLevel: sortMode === 'round' || activeThemeSortMode === 'round' ? currentRoundLevel() : 0 };
  }

  function renderThemeList() {
    const el = $('theme-list');
    el.innerHTML = '';
    listRoundLevel = sortMode === 'round' ? currentRoundLevel() : 0;
    // 学習の記録の入口と、並べ替えのボタンは、ログイン・集計の状態に合わせて、そのつど整える
    updateSortButtons();
    renderRecordEntry();
    const filtered = getFilteredThemes();
    updateSearchStatus(filtered.length);

    if (!filtered.length) {
      el.innerHTML = '<p class="list-empty">該当するテーマが見つかりません</p>';
      return;
    }

    // 並べ替え中で、「すべてのカテゴリ」または「2つ以上のカテゴリ」を選んでいるときは、カテゴリの区切りを取り払い、
    // 横断的な1つの順番で表示する(「次へ」の挙動と一致させるため)。1つだけ選んでいるときは、そのカテゴリの中で並べ替える
    const isCrossCategorySort = shouldMergeCategories(isAllCategoriesSelected(selectedCategoryIds, visibleCategories) ? 0 : selectedCategoryIds.size, sortMode);

    if (isCrossCategorySort) {
      filtered.slice().sort(getThemeComparator(sortMode, comparatorContext())).forEach(t => el.appendChild(buildThemeLink(t)));
      return;
    }

    const groups = [];
    filtered.forEach(t => {
      let group = groups.find(g => g.categoryName === t.categoryName);
      if (!group) {
        group = { categoryName: t.categoryName, themes: [] };
        groups.push(group);
      }
      group.themes.push(t);
    });

    if (sortMode !== 'none') {
      // カテゴリの区切りは保ったまま、各カテゴリの中だけ並べ替える(未挑戦は先頭)
      groups.forEach(g => g.themes.sort(getThemeComparator(sortMode, comparatorContext())));
    }

    groups.forEach(g => {
      const section = document.createElement('div');
      section.className = 'category-group';

      const heading = document.createElement('h2');
      heading.className = 'category-heading';
      heading.textContent = g.categoryName;
      section.appendChild(heading);

      g.themes.forEach(t => section.appendChild(buildThemeLink(t)));
      el.appendChild(section);
    });
  }

  // 要素を作って、クラスと文字(textContent)を入れる。名前などに記号が入っても、そのまま表示される
  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function buildThemeLink(t) {
    let rightText, rightParts = null;
    if (sortMode === 'recommend') {
      rightParts = getRecommendReasonParts(t, Date.now());   // 2行に分ける(幅が狭いスマホで、テーマ名が、1文字ずつ折り返さないように)
      rightText = rightParts.join(' ');
    } else if (sortMode === 'lastAnswered') {
      rightText = formatLastAnsweredAt(t.lastAnsweredAt);
    } else if (sortMode === 'mastery') {
      const m = getThemeMastery(t);
      rightText = !m ? '' : m.complete ? 'すべて達成' : `あと${m.remaining}枚`;
    } else if (sortMode === 'round') {
      const n = getThemeUnfinished(t, listRoundLevel);
      rightText = n === null ? '' : n > 0 ? `未消化 ${n}枚` : '消化済み';
    } else {
      rightText = t.accuracy === null ? '未挑戦' : `正答率 ${Math.round(t.accuracy * 100)}%`;
    }

    const link = makeEl('a', 'theme-link');
    link.href = '#';
    const hit = searchHits && searchHits.get(t.id);

    const main = makeEl('span', 'theme-link-main');
    const star = makeEl('span', 'theme-link-star' + (t.isBookmarked ? ' active' : ''), t.isBookmarked ? '★' : '☆');
    main.append(star, makeEl('span', '', t.title));
    if (t.hasMemo) {
      const memoIcon = makeEl('span', 'theme-link-memo', '📝');
      memoIcon.title = 'メモあり';
      memoIcon.setAttribute('aria-label', 'メモあり');
      main.appendChild(memoIcon);
    }
    // 追加・更新から14日間は、「新規」「更新」の印を付ける(日付が空のテーマには、付けない)
    const badge = getThemeBadge(t.created_on, t.updated_on, todayDateString());
    if (badge) {
      const b = makeEl('span', 'theme-link-badge ' + badge, badge === 'new' ? '新規' : '更新');
      b.title = badge === 'new' ? '最近、追加されたテーマ' : '最近、内容が更新されたテーマ(' + formatThemeDate(t.updated_on) + ')';
      main.appendChild(b);
    }
    // 有料のテーマで、まだ購入していないユーザーには、鍵アイコンを表示する
    // (無料のテーマには、鍵ではなく「無料」の印を付ける。科目ごと無料でも、有料科目の中のお試しテーマでも同じ)
    if (!t.isFreeTheme && !isPremiumUser) {
      const lock = makeEl('span', 'theme-link-lock', '🔒');
      lock.title = '有料テーマ';
      main.appendChild(lock);
    } else if (t.isFreeTheme && !isPremiumUser) {
      const tag = makeEl('span', 'theme-link-free', '無料');
      tag.title = t.isTrial ? 'お試しで、無料で使えるテーマ' : '無料で使えるテーマ';
      main.appendChild(tag);
    }

    const right = makeEl('span', 'theme-link-right');
    const accuracyEl = makeEl('span', 'theme-link-accuracy');
    if (rightParts && rightParts.length === 2) {
      accuracyEl.classList.add('two-line');
      // 2つの間に、空白を1つ入れる(文字をコピー・検索したときに、1つの文として読める。見た目は、行が分かれる)
      accuracyEl.append(makeEl('span', '', rightParts[0]), ' ', makeEl('span', '', rightParts[1]));
    } else {
      accuracyEl.textContent = rightText;
    }
    right.append(accuracyEl, makeEl('span', 'theme-link-arrow', '→'));
    link.append(main, right);
    // 連続正解のカードの数(ログイン後。集計が取れているテーマだけ)
    const pill = masteryFeatureOn() ? formatMasteryPill(t) : null;
    if (pill) {
      link.classList.add('has-sub');
      const sub = makeEl('span', 'theme-link-sub');
      sub.appendChild(makeEl('span', 'mastery-pill' + (pill.complete ? ' complete' : ''), pill.text));
      // まだ1回も解いていないカードがあるテーマには、その枚数も出す(一部だけ解いたテーマでも、探せる)
      const untouched = isLockedTheme(t, isPremiumUser) ? null : formatUntouchedPill(t);
      if (untouched) sub.appendChild(makeEl('span', 'untouched-pill', untouched.text));
      link.appendChild(sub);
    }
    if (hit) {
      link.classList.add('has-hit');
      link.appendChild(makeEl('span', 'theme-link-hit', formatSearchHit(hit)));
    }

    star.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggleThemeBookmark(t);
    });
    link.addEventListener('click', e => {
      e.preventDefault();
      openTheme(t.id);
    });
    return link;
  }

  // ── 検索 ──
  // 検索は「一覧の絞り込み」の1つ。カテゴリ・ブックマーク・並べ替えと、そのまま組み合わせられる。
  // 実際の検索は、DBの関数 search_themes(migration-search.sql)が行う(権限もそちらで効く)。
  function updateSearchStatus(visibleCount) {
    const el = $('search-status');
    let text = searchMessage;
    if (!text && searchHits) {
      text = `「${searchKeywords.join(' ')}」: ${visibleCount}件のテーマがヒット`;
      // 未購入の人には、有料のカード・解説・ポイントは、DBの権限で見えない(ヒットしないのは、そのため)。
      // 案内は、いま絞り込んでいる範囲(カテゴリ・ブックマークなど)に、鍵の付いたテーマがあるときだけ出す
      // (有料テーマが1つも無い・購入済み・「無料のみ」のときに出すと、事実と違う案内になる)
      if (!isPremiumUser && themeSequence.some(t => isLockedTheme(t, false) && matchesListFilters(t, false))) text += '\n有料テーマのカード・解説・ポイントの本文は、購入後に検索できます。';
    }
    el.textContent = text;
    el.hidden = !text;
  }

  function clearSearch() {
    searchSeq++;
    searchHits = null;
    searchKeywords = [];
    searchMessage = '';
    applyListFilter();
  }

  async function runSearch() {
    const text = $('search-input').value;
    if (!text.trim()) { clearSearch(); return; }

    const seq = ++searchSeq;
    const keywords = parseSearchKeywords(text);
    if (!keywords.length) {
      // 入力はあるが、検索できる語がない(1文字だけ、など)。一覧は、絞り込まない
      searchHits = null;
      searchMessage = '2文字以上のキーワードを入力してください';
      applyListFilter();
      return;
    }

    searchMessage = '検索中…';
    updateSearchStatus(0);
    const { data, error } = await supabaseClient.rpc('search_themes', { keywords });
    if (seq !== searchSeq) return; // もっと新しい検索が始まっているので、この結果は捨てる

    if (error) {
      console.error('検索エラー:', error);
      searchHits = null;
      searchMessage = '検索に失敗しました。時間をおいて、もう一度お試しください';
    } else {
      searchHits = new Map((data || []).map(r => [r.theme_id, r]));
      searchKeywords = keywords;
      searchMessage = '';
    }
    applyListFilter();
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 350);
  }

  function setupSearch() {
    const input = $('search-input');
    // 日本語の入力中(変換の途中)は、検索しない。確定したときに、検索する
    input.addEventListener('input', e => { if (!e.isComposing) scheduleSearch(); });
    input.addEventListener('compositionend', scheduleSearch);
    input.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(searchTimer);
        runSearch();
        input.blur(); // スマホのキーボードを閉じて、結果を見せる
      } else if (e.key === 'Escape') {
        input.value = '';
        clearTimeout(searchTimer);
        clearSearch();
      }
    });
  }

  // 画面の上に、短い案内を数秒だけ出す(操作の結果が、見た目に出ない場面で使う)
  let toastTimer = null;
  function showToast(text) {
    const el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
  }

  // ログイン済みユーザーのみブックマークをSupabaseに永続化する
  async function toggleThemeBookmark(theme) {
    const user = await getCurrentUser();
    if (!user) { showToast('ブックマークするには、ログインが必要です。'); return; }

    theme.isBookmarked = !theme.isBookmarked;
    if (theme.isBookmarked) {
      await supabaseClient.from('user_bookmarks').insert({ user_id: user.id, theme_id: theme.id });
    } else {
      await supabaseClient.from('user_bookmarks').delete().eq('user_id', user.id).eq('theme_id', theme.id);
    }
    applyListFilter();
  }

  // 問題画面上部のブックマークボタンの表示
  function updateBookmarkButton() {
    const theme = themeSequence.find(t => t.id === currentThemeId);
    const btn = $('theme-bookmark-btn');
    if (!theme) return;
    btn.textContent = theme.isBookmarked ? '★ ブックマーク済み' : '☆ このテーマをブックマーク';
    btn.classList.toggle('active', theme.isBookmarked);
  }

  async function toggleCurrentThemeBookmark() {
    const theme = themeSequence.find(t => t.id === currentThemeId);
    if (!theme) return;
    await toggleThemeBookmark(theme);
    updateBookmarkButton();
  }

  // このテーマの解答履歴(正答率のもと)を丸ごと削除する。元に戻せないため確認を挟む
  async function resetThemeProgress() {
    const user = await getCurrentUser();
    if (!user) {
      alert('ログインしていないため、リセットする記録がありません。');
      return;
    }
    if (!confirm('このテーマの正答率・解答履歴をリセットします。元に戻せませんが、よろしいですか？')) return;

    await supabaseClient
      .from('user_answer_logs')
      .delete()
      .eq('user_id', user.id)
      .eq('theme_id', currentThemeId);

    const theme = themeSequence.find(t => t.id === currentThemeId);
    if (theme) {
      theme.accuracy = null;
      theme.attemptCount = 0;
      theme.recentAccuracy = null;
      theme.recentCount = 0;
      theme.lastAnsweredAt = null;
    }

    // 今の画面上の状態(バケツに置いたカードなど)も合わせてリセットする。
    // 閲覧モードは、最初から全カードが仕分け済みの表示で、リセットする画面上の状態がないので、そのまま
    if (!isViewMode) {
      sortedIds = new Set();
      clearCardSelection();
      clearBucketSelection();
      closeExplanationBubble();
      document.querySelectorAll('.bucket-cards').forEach(el => { el.innerHTML = ''; });
      renderDeck();
      saveResumeState();
    }

    alert('リセットしました。');
  }

  // 並べ替えの選択欄(開いて、選ぶ。「テーマ順」を選ぶと、並べ替えなし)
  // needsLogin: 学習の記録(ログイン中にだけ残る、解答の記録)をもとにする並べ替え(ログイン中だけ出す)
  // needsProgress: 学習の記録の集計(DBの関数)まで使う並べ替え(ログイン中で、集計が取れているときだけ出す)
  const SORT_BUTTONS = [
    { id: 'sort-none-btn',      mode: 'none',         label: 'テーマ順' },
    { id: 'sort-recommend-btn', mode: 'recommend',    label: 'おすすめ順', needsLogin: true },
    { id: 'sort-round-btn',     mode: 'round',        label: '周回の未消化が多い順', needsProgress: true },
    { id: 'sort-mastery-btn',   mode: 'mastery',      label: `${streakLabel()}をめざすカードが多い順`, needsProgress: true },
    { id: 'sort-toggle-btn',    mode: 'accuracy',     label: '正答率が低い順', needsLogin: true },
    { id: 'sort-by-date-btn',   mode: 'lastAnswered', label: '最終回答日が古い順', needsLogin: true }
  ];

  // 学習の記録の表示を出せるか(ログイン中で、DBの集計が取れている)
  function masteryFeatureOn() {
    return !!currentUser && progressReady;
  }

  function setSortPanelOpen(open) {
    $('sort-panel').hidden = !open;
    $('sort-select').setAttribute('aria-expanded', String(open));
  }

  // その並べ替えを、いま使えるか(ログインなし: テーマ順だけ。ログイン中: 記録をもとにするもの。集計が取れているとき: 周回・連続正解も)
  function isSortUsable(mode) {
    const b = SORT_BUTTONS.find(x => x.mode === mode);
    if (!b) return true;
    if (b.needsProgress) return masteryFeatureOn();
    if (b.needsLogin) return !!currentUser;
    return true;
  }

  function updateSortButtons() {
    // 記録をもとにする並べ替えは、使えないとき、選択肢ごと隠す(選んだまま使えなくなったときは、テーマ順に戻す)。
    // ログインなしは、「テーマ順」だけになるので、「並べ替え」の欄と、「おすすめのテーマへ」のボタンも出さない
    if (!isSortUsable(sortMode)) sortMode = 'none';
    if (!isSortUsable(activeThemeSortMode)) activeThemeSortMode = 'none';
    const loggedIn = !!currentUser;
    $('sort-filter').hidden = !loggedIn;
    $('recommend-theme-btn').hidden = !loggedIn;
    if (!loggedIn) { setSortPanelOpen(false); showRecommendNote(''); }
    SORT_BUTTONS.forEach(({ id, mode, label }) => {
      const btn = $(id);
      const selected = sortMode === mode;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', String(selected));
      btn.firstElementChild.textContent = selected ? '✓' : '';
      btn.hidden = !isSortUsable(mode);
      if (selected) $('sort-summary').textContent = label;
    });
  }

  function setupListFilters() {
    document.querySelectorAll('.list-filters .filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        currentListFilter = btn.dataset.filter;
        document.querySelectorAll('.list-filters .filter-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        applyListFilter();
      });
    });

    // 連続正解の回数(2)は、pure.js の定数から。選択肢の文字に入れる
    const masteryLabel = $('sort-mastery-btn').querySelector('span:last-child');
    masteryLabel.firstChild.textContent = `${streakLabel()}をめざすカードが多い順`;
    $('sort-select').addEventListener('click', () => setSortPanelOpen($('sort-panel').hidden));
    document.querySelector('.sort-filter').addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('sort-panel').hidden) { setSortPanelOpen(false); $('sort-select').focus(); }
    });
    SORT_BUTTONS.forEach(({ id, mode }) => {
      $(id).addEventListener('click', () => {
        sortMode = mode;
        setSortPanelOpen(false);
        updateSortButtons();
        applyListFilter();
      });
    });
  }

  // 閲覧/仕分けのバッジ。一覧画面側のバッジは「次にテーマを開くときの初期モード」を表す
  function updateModeBadges() {
    ['mode-badge', 'list-mode-badge'].forEach(id => {
      const badge = $(id);
      badge.textContent = isViewMode ? '👁 閲覧中' : '✏️ 仕分け中';
      badge.classList.toggle('view', isViewMode);
    });
  }

  // シャッフルの、オン・オフに応じて、ボタンの見た目を更新する(一覧画面と問題画面の、両方)
  function updateShuffleToggleButton() {
    const label = isShuffleEnabled ? '🔀 バケツシャッフルON' : '🔀 バケツシャッフルOFF';
    ['shuffle-toggle-btn', 'list-shuffle-toggle-btn'].forEach(id => {
      const btn = $(id);
      btn.textContent = label;
      btn.classList.toggle('active', isShuffleEnabled);
    });
  }

  function toggleShuffleSetting() {
    isShuffleEnabled = !isShuffleEnabled;
    localStorage.setItem(SHUFFLE_STORAGE_KEY, String(isShuffleEnabled));
    updateShuffleToggleButton();
  }

  function openTheme(themeId) {
    $('list-view').hidden = true;
    $('record-view').hidden = true;
    $('practice-view').hidden = false;
    updateModeBadges();
    updateShuffleToggleButton();
    // 一覧画面で絞り込んでいたカテゴリ・ブックマーク・検索・並び順を、「次へ」の対象範囲として引き継ぐ
    activeThemeCategoryIds = new Set(selectedCategoryIds);
    activeThemeBookmarkOnly = currentListFilter === 'bookmark';
    activeThemeMemoOnly = currentListFilter === 'memo';
    activeThemeFreeOnly = currentListFilter === 'free';
    activeThemeSearchIds = searchHits ? new Set(searchHits.keys()) : null;
    activeThemeSortMode = sortMode;
    activeThemeOrder = null;
    activeThemeOrder = getActiveThemePool().map(t => t.id);   // この時点の並びを、覚える
    loadTheme(themeId);
  }

  // ── ブラウザの「戻る」 ──
  // 一覧が土台。テーマの画面・記録の画面は、一覧の上に、履歴を1件だけ重ねる(一覧→テーマは、1件足す。テーマ→次のテーマ、記録→テーマは、その1件を書き換える)。
  // そのため、「戻る」を1回押せば一覧に戻り、一覧で「戻る」を押すと、アプリの外へ出る。
  // history.state = { yk: 'list' | 'practice' | 'record', themeId }  (印がないときは、一覧)
  let selfBack = false;   // こちらから history.back() を呼んで、その戻りを待っているとき
  function navState() {
    const st = history.state;
    return st && typeof st.yk === 'string' ? st : { yk: 'list', themeId: null };
  }
  function markView(kind, themeId) {
    try {
      const st = { yk: kind, themeId: themeId || null };
      if (navState().yk === 'list') history.pushState(st, '');
      else history.replaceState(st, '');
    } catch (e) { /* 履歴が使えなくても、画面の切り替えは、動く */ }
  }
  // 一覧の画面にしたあと、履歴の1件を取り除く(画面は、先に切り替えてあるので、戻りを待たずに、次の操作ができる)
  function popViewMark() {
    if (navState().yk === 'list') return;
    try { selfBack = true; history.back(); } catch (e) { selfBack = false; }
  }
  // 起動したとき、読み込み直しの前の履歴の印(テーマ・記録)が残っていて、復帰もしなかったなら、その1件を取り除く
  function syncHistoryAtBoot() {
    if (!$('list-view').hidden) popViewMark();
  }
  function onPopState() {
    const st = navState();
    if (selfBack) {   // こちらで戻った。画面は、切り替え済み。ただし、戻りを待つあいだに、別の画面を開いていたら、履歴の印を、付け直す
      selfBack = false;
      if (!$('practice-view').hidden) markView('practice', currentThemeId);
      else if (!$('record-view').hidden) markView('record');
      return;
    }
    if (st.yk === 'list') { if ($('list-view').hidden) showListView(); return; }                 // ブラウザの「戻る」
    if (st.yk === 'record') { if ($('record-view').hidden) showRecordView(); return; }            // 「進む」
    if (st.yk === 'practice' && $('practice-view').hidden) {                                      // 「進む」
      if (st.themeId && themeSequence.some(t => t.id === st.themeId)) openTheme(st.themeId);
      else popViewMark();
    }
  }

  async function showListView() {
    popViewMark();
    clearResumeState();   // 自分で一覧に戻ったなら、次に読み込み直しになっても、一覧のまま
    const savingMemo = flushMemo();   // 書きかけのメモの保存が終わってから、一覧のメモのアイコンを読み直す
    hideMemo();
    hideBucketBar();
    $('practice-view').hidden = true;
    $('record-view').hidden = true;
    $('list-view').hidden = false;
    // 問題画面で解答した内容(正答率・ブックマーク・メモ)を一覧に反映し直す
    await savingMemo;
    await loadUserProgress();
    applyListFilter();
  }

  // 一覧画面での絞り込み(カテゴリ・ブックマーク/メモあり/無料のみ・検索)を、「次へ」の対象範囲に適用する
  // skipSort: 並べ替えをしない(テーマ順のまま)
  function getActiveThemePool(skipSort) {
    const pool = themeSequence.filter(t => {
      if (!matchesCategorySelection(t.category_id, activeThemeCategoryIds)) return false;
      if (activeThemeBookmarkOnly && !t.isBookmarked) return false;
      if (activeThemeMemoOnly && !t.hasMemo) return false;
      if (activeThemeFreeOnly && !isPremiumUser && !t.isFreeTheme) return false;
      if (activeThemeSearchIds && !activeThemeSearchIds.has(t.id)) return false;
      return true;
    });
    if (skipSort) return pool;
    if (activeThemeOrder) {
      // 一覧から開いた時点の並びのまま(解いた結果で、順位が入れ替わっても、「次」は、一覧で見えていた順)
      const rank = new Map(activeThemeOrder.map((id, i) => [id, i]));
      const rankOf = t => (rank.has(t.id) ? rank.get(t.id) : Infinity);
      pool.sort((a, b) => (rankOf(a) === rankOf(b) ? 0 : rankOf(a) < rankOf(b) ? -1 : 1));
    } else if (activeThemeSortMode !== 'none') {
      pool.sort(getThemeComparator(activeThemeSortMode, comparatorContext()));   // 一覧と同じ基準で並べ替える
    }
    return pool;
  }

  // 「次のテーマへ」進む(一覧画面での絞り込みを引き継いだ範囲内だけを回る)
  async function goToNextTheme() {
    if (!await ensureThemeSequence()) return;
    const pool = getActiveThemePool();
    if (!pool.length) return;
    const currentIndex = pool.findIndex(t => t.id === currentThemeId);
    focusOnNextLoad = focusMode; focusKindOnNextLoad = focusKind;   // 「めざすカードだけ」のON/OFFと中身は、次のテーマにも引き継ぐ
    loadTheme(pool[(currentIndex + 1) % pool.length].id);
  }

  // 「おすすめのテーマへ」: 一覧での絞り込みの範囲内で、開けるテーマのうち、おすすめの点数が一番高いものを開く
  // (いま開いているテーマは、除く。直前に解いたテーマの正答率などを、一覧に反映してから、選ぶ)
  async function goToRecommendedTheme() {
    if (!currentUser) return;   // おすすめは、学習の記録をもとにする(ログインなしでは、ボタンも出さない)
    if (!await ensureThemeSequence()) return;
    await loadUserProgress();
    const pool = getActiveThemePool(true).filter(t => t.id !== currentThemeId && !isLockedTheme(t, isPremiumUser));
    if (!pool.length) {
      showRecommendNote('おすすめできるテーマがありません(絞り込みの範囲に、ほかに開けるテーマがありません)');
      return;
    }
    const best = pool.slice().sort(getThemeComparator('recommend', { now: Date.now(), isPremium: isPremiumUser }))[0];
    focusOnNextLoad = focusMode; focusKindOnNextLoad = focusKind;
    loadTheme(best.id);
  }
  function showRecommendNote(text) {
    $('recommend-reason').textContent = text;
    $('recommend-reason').hidden = !text;
  }

  // ── 5b. 学習の記録 ──────────────────────────────
  // 集計は、DBの関数(migration-progress.sql)が行い、loadUserProgress が themeSequence に載せている。ここは、その表示。
  // 数字は、ログインしている本人のものだけ(RLSで、他人の分は、そもそも返らない)。解ける範囲(無料の人は、無料の範囲)で数える。
  function getOverallProgress() {
    return masteryFeatureOn() ? getRoundProgress(mergePassCounts(themeSequence.map(t => t.passCounts))) : null;
  }
  function getTotalAnswers() {
    return themeSequence.reduce((sum, t) => sum + (t.attemptCount || 0), 0);
  }
  const fmt = n => Number(n).toLocaleString('en-US');

  // ホームの入口(一覧の上の、小さなカード)。ログイン中で、集計が取れているときだけ出す
  function renderRecordEntry() {
    const btn = $('record-entry');
    const progress = getOverallProgress();
    btn.hidden = !progress;
    if (!progress) return;
    const act = activityRows ? getActivitySummary(activityRows, todayDateString()) : null;
    const sub = [`解答 延べ${fmt(getTotalAnswers())}枚`];
    if (act) sub.push(`今日 ${fmt(act.today)}枚`, `今週 ${act.weekStudied}日`);
    btn.replaceChildren(
      makeEl('span', 'record-entry-label', '学習の記録'),
      makeEl('span', 'record-entry-main', `${progress.round}周目 ・ ${progress.percent}%`),
      makeEl('span', 'record-entry-sub', sub.join(' ・ ')),
      makeEl('span', 'record-entry-arrow', '›')
    );
    btn.querySelector('.record-entry-arrow').setAttribute('aria-hidden', 'true');
  }

  function recordBar(percent, extraClass) {
    const bar = makeEl('div', 'record-bar' + (extraClass ? ' ' + extraClass : ''));
    const fill = document.createElement('i');
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    bar.appendChild(fill);
    return bar;
  }
  // 数字の後ろに、小さい単位を付ける(例: 1,980 + 枚)
  function bigNumber(className, number, unit) {
    const el = makeEl('span', className, number);
    if (unit) el.appendChild(makeEl('small', '', unit));
    return el;
  }

  function renderRecordView() {
    const body = $('record-body');
    body.replaceChildren();
    const progress = getOverallProgress();
    if (!progress) {
      body.appendChild(makeEl('p', 'record-empty', '表示できる記録が、まだありません。'));
      return;
    }
    const act = activityRows ? getActivitySummary(activityRows, todayDateString()) : null;
    const desc = describeRound(progress);

    // 周回
    const round = makeEl('section', 'record-card');
    const head = makeEl('div', 'record-card-head');
    head.append(makeEl('b', '', '周回'), makeEl('span', 'record-card-note', desc.note));
    const main = makeEl('div', 'record-round');
    const roundNo = makeEl('span', 'record-round-no', String(progress.round));
    roundNo.appendChild(makeEl('small', '', '周目'));
    roundNo.id = 'record-round';
    const pct = makeEl('span', 'record-pct', String(progress.percent));
    pct.appendChild(makeEl('small', '', '%'));
    pct.id = 'record-pct';
    main.append(roundNo, pct);
    round.append(head, main, recordBar(progress.percent), makeEl('p', 'record-detail', desc.detail), makeEl('p', 'record-detail record-rule', desc.rule));
    body.appendChild(round);

    // 延べ枚数・今週の学習日数
    const tiles = makeEl('div', 'record-tiles');
    const t1 = makeEl('div', 'record-tile');
    t1.append(makeEl('div', 'record-tile-k', '解答したカード(延べ)'), bigNumber('record-tile-v', fmt(getTotalAnswers()), '枚'),
      makeEl('div', 'record-tile-n', act ? `今日 ${fmt(act.today)}枚 ・ 昨日 ${fmt(act.yesterday)}枚` : ''));
    const t2 = makeEl('div', 'record-tile');
    t2.append(makeEl('div', 'record-tile-k', '今週の学習日数'), bigNumber('record-tile-v', act ? String(act.weekStudied) : '―', '日 / 7日'),
      makeEl('div', 'record-tile-n', act ? (act.weekStudied ? act.studiedNames.join('・') : 'まだ、ありません') : '取得できませんでした'));
    t1.id = 'record-total'; t2.id = 'record-week';
    tiles.append(t1, t2);
    body.appendChild(tiles);

    // 連続正解のカード
    const mastery = makeEl('section', 'record-card record-mastery');
    mastery.id = 'record-mastery';
    const cls = classifyCards(themeSequence);
    const mHead = makeEl('div', 'record-card-head');
    mHead.append(makeEl('b', '', `${streakLabel()}のカード`), makeEl('span', 'record-card-note', `間違えずに、${STREAK_TARGET}回続けて正解`));
    mastery.appendChild(mHead);
    mastery.appendChild(bigNumber('record-count', fmt(cls.mastered), ` 枚 / ${fmt(cls.total)}枚`));
    const stack = makeEl('div', 'record-stack');
    [['m', cls.mastered], ['l', cls.learning]].forEach(([k, n]) => {
      const seg = document.createElement('i');
      seg.className = 'seg-' + k;
      seg.style.width = `${cls.total ? n * 100 / cls.total : 0}%`;
      stack.appendChild(seg);
    });
    mastery.appendChild(stack);
    const legend = makeEl('div', 'record-legend');
    [['m', `${streakLabel()} ${fmt(cls.mastered)}`], ['l', `学習中 ${fmt(cls.learning)}`], ['u', `未着手 ${fmt(cls.untouched)}`]].forEach(([k, text]) => {
      const item = makeEl('span', '');
      item.append(makeEl('b', 'seg-' + k), document.createTextNode(text));
      legend.appendChild(item);
    });
    mastery.appendChild(legend);
    const remaining = cls.total - cls.mastered;
    const target = pickMostRemainingTheme(themeSequence, { isPremium: isPremiumUser });
    if (remaining > 0) {
      const line = makeEl('p', 'record-remaining');
      line.append(makeEl('b', '', `${streakLabel()}をめざすカード ${fmt(remaining)}枚`), document.createTextNode(' が、残っています'));
      mastery.appendChild(line);
      if (target) {
        const cta = makeEl('button', 'record-cta');
        cta.type = 'button';
        cta.id = 'record-cta';
        const m = getThemeMastery(target);
        cta.append(document.createTextNode(`${streakLabel()}をめざすカードが、いちばん多いテーマを解く`),
          makeEl('small', '', `${target.title}(${target.categoryName}) ・ ${fmt(m.remaining)}枚が残り`));
        cta.addEventListener('click', () => { focusOnNextLoad = true; openTheme(target.id); });
        mastery.appendChild(cta);
      }
    } else {
      mastery.appendChild(makeEl('p', 'record-remaining', `すべてのカードが、${streakLabel()}です`));
    }
    // 一部だけ解いたテーマに残っている分も含めて、まだ1回も解いていないカードが、いちばん多いテーマ
    const untouchedTarget = pickMostUntouchedTheme(themeSequence, { isPremium: isPremiumUser });
    if (untouchedTarget) {
      const cta2 = makeEl('button', 'record-cta record-cta-sub');
      cta2.type = 'button';
      cta2.id = 'record-cta-untouched';
      cta2.append(document.createTextNode('まだ解いていないカードが、いちばん多いテーマを解く'),
        makeEl('small', '', `${untouchedTarget.title}(${untouchedTarget.categoryName}) ・ 未着手 ${fmt(getThemeUntouched(untouchedTarget))}枚`));
      cta2.addEventListener('click', () => { focusOnNextLoad = true; focusKindOnNextLoad = 'untouched'; openTheme(untouchedTarget.id); });
      mastery.appendChild(cta2);
    }
    body.appendChild(mastery);

    // 科目ごとの周回
    const groups = summarizeProgressByGroup(themeSequence, categoryList, isPremiumUser).filter(g => g.progress || g.locked);
    if (groups.length) {
      body.appendChild(makeEl('h3', 'record-heading', '分野ごとの周回'));
      const box = makeEl('section', 'record-card');
      box.id = 'record-groups';
      groups.forEach(g => {
        const row = makeEl('div', 'record-group-row');
        const name = makeEl('span', 'record-group-name', g.name);
        if (g.locked) name.appendChild(makeEl('span', 'record-lock', '有料'));
        const pr = g.progress || { round: 1, percent: 0 };
        row.append(name, recordBar(pr.percent), makeEl('span', 'record-group-round', `${pr.round}周目`), makeEl('span', 'record-group-pct', `${pr.percent}%`));
        box.appendChild(row);
      });
      body.appendChild(box);
      if (!isPremiumUser && groups.some(g => g.locked)) body.appendChild(makeEl('p', 'record-note', '「有料」の分野は、購入すると、同じ場所に進捗状況が出ます。全体の周回は、いま解ける範囲で数えています。'));
    }

    // シェア
    const share = makeEl('div', 'record-share');
    const btn = makeEl('button', 'record-share-btn', '画像をシェアする');
    btn.type = 'button';
    btn.id = 'record-share-btn';
    btn.addEventListener('click', onShareClick);
    const status = makeEl('p', 'record-share-status');
    status.id = 'record-share-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    const canvas = document.createElement('canvas');
    canvas.id = 'share-canvas';
    canvas.className = 'share-canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'シェアする画像のプレビュー');
    share.append(btn, status, canvas);
    body.appendChild(share);
    prepareShareImage(progress, cls, act);
  }

  async function showRecordView() {
    if (!masteryFeatureOn()) return;
    markView('record');
    $('list-view').hidden = true;
    $('practice-view').hidden = true;
    $('record-view').hidden = false;
    window.scrollTo(0, 0);
    renderRecordView();                      // いま持っている数字で、すぐ表示する
    await loadUserProgress();                // 直前の解答を、反映し直す
    if (!$('record-view').hidden) {
      if (!masteryFeatureOn()) { showListView(); return; }
      renderRecordView();
    }
  }

  // ── シェア用の画像(端末の中で、canvasに描く。サーバーには、何も送らない) ──
  const SHARE_W = 1200, SHARE_H = 675;
  const SHARE_SERIF = '"Hiragino Mincho ProN", "Noto Serif CJK JP", "Yu Mincho", serif';
  const SHARE_SANS = '"Hiragino Sans", "Noto Sans CJK JP", "Yu Gothic", sans-serif';
  let shareBlob = null;       // 描いた画像(PNG)。ボタンを押した、その場で渡せるよう、先に作っておく
  let shareProgress = null;   // 画像のもとになった周回(文面に使う)

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawShareImage(canvas, data) {
    canvas.width = SHARE_W;
    canvas.height = SHARE_H;
    const ctx = canvas.getContext('2d');
    const text = (str, x, y, font, color, align, alpha) => {
      ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align || 'left'; ctx.textBaseline = 'alphabetic';
      ctx.globalAlpha = alpha === undefined ? 1 : alpha;
      ctx.fillText(str, x, y);
      ctx.globalAlpha = 1;
      return ctx.measureText(str).width;
    };
    // 背景と、かざりの円
    ctx.fillStyle = '#1c2e4a';
    ctx.fillRect(0, 0, SHARE_W, SHARE_H);
    ctx.globalAlpha = 0.55; ctx.fillStyle = '#2f4870';
    ctx.beginPath(); ctx.arc(1110, 90, 230, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    // ロゴ
    const logoW = text('ヨコトキ', 72, 96, `600 44px ${SHARE_SERIF}`, '#ffffff');
    text('行政書士試験 仕分け学習', 72 + logoW + 18, 96, `500 20px ${SHARE_SANS}`, '#ffffff', 'left', 0.75);
    // 周目と進み具合
    const roundW = text(String(data.progress.round), 72, 305, `700 150px ${SHARE_SERIF}`, '#ffffff');
    const unitW = text('周目', 72 + roundW + 6, 305, `700 60px ${SHARE_SERIF}`, '#ffffff');
    const pctX = 72 + roundW + 6 + unitW + 30;
    const pctW = text(String(data.progress.percent), pctX, 305, `700 84px ${SHARE_SANS}`, '#ffffff');
    text('%', pctX + pctW + 2, 305, `500 40px ${SHARE_SANS}`, '#ffffff', 'left', 0.8);
    // バー
    ctx.fillStyle = '#3a5078'; roundRect(ctx, 72, 350, 1056, 22, 11); ctx.fill();
    if (data.progress.percent > 0) { ctx.fillStyle = '#f4efe3'; roundRect(ctx, 72, 350, Math.max(22, 1056 * data.progress.percent / 100), 22, 11); ctx.fill(); }
    text(data.note, 72, 408, `500 22px ${SHARE_SANS}`, '#ffffff', 'left', 0.8);
    // 3つの数字
    const k1 = '解答したカード(延べ)', k2 = `${streakLabel()}のカード`, k3 = '今週の学習日数';
    ctx.font = `500 22px ${SHARE_SANS}`;
    const col2 = 72 + Math.max(ctx.measureText(k1).width, 200) + 48;
    const col3 = col2 + Math.max(ctx.measureText(k2).width, 200) + 48;
    text(k1, 72, 478, `500 22px ${SHARE_SANS}`, '#ffffff', 'left', 0.78);
    text(k2, col2, 478, `500 22px ${SHARE_SANS}`, '#ffffff', 'left', 0.78);
    text(k3, col3, 478, `500 22px ${SHARE_SANS}`, '#ffffff', 'left', 0.78);
    const v1 = text(fmt(data.totalAnswers), 72, 548, `700 56px ${SHARE_SANS}`, '#ffffff');
    text('枚', 72 + v1 + 4, 548, `500 26px ${SHARE_SANS}`, '#ffffff', 'left', 0.85);
    const v2 = text(fmt(data.mastered), col2, 548, `700 56px ${SHARE_SANS}`, '#ffffff');
    text('枚', col2 + v2 + 4, 548, `500 26px ${SHARE_SANS}`, '#ffffff', 'left', 0.85);
    // 今週の7日(解答した日は、塗る)
    (data.week || WEEKDAY_LABELS.map(label => ({ label, studied: false }))).forEach((d, i) => {
      const x = col3 + i * 54, y = 500;
      if (d.studied) { ctx.fillStyle = '#f4efe3'; roundRect(ctx, x, y, 44, 44, 10); ctx.fill(); }
      else { ctx.strokeStyle = '#4b6491'; ctx.lineWidth = 2; roundRect(ctx, x + 1, y + 1, 42, 42, 9); ctx.stroke(); }
      text(d.label, x + 22, y + 31, `${d.studied ? 700 : 500} 24px ${SHARE_SANS}`, d.studied ? '#1c2e4a' : '#ffffff', 'center');
    });
    // 下の行
    text('混同しやすい論点を、横に並べて整理する', 72, 636, `500 22px ${SHARE_SANS}`, '#ffffff', 'left', 0.85);
    text(data.host, 1128, 636, `500 22px ${SHARE_SANS}`, '#ffffff', 'right', 0.85);
  }

  function prepareShareImage(progress, cls, act) {
    shareBlob = null;
    shareProgress = progress;
    const canvas = $('share-canvas');
    if (!canvas || !canvas.getContext) return;
    const desc = describeRound(progress);
    try {
      drawShareImage(canvas, {
        progress,
        note: desc.note,
        totalAnswers: getTotalAnswers(),
        mastered: cls.mastered,
        week: act ? act.week : null,
        host: location.host || 'yokotoki'
      });
      canvas.toBlob(b => { shareBlob = b; }, 'image/png');
    } catch (e) {
      console.warn('シェア画像を描けませんでした:', e);
    }
  }

  function setShareStatus(text) {
    const el = $('record-share-status');
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
  }

  // 「画像をシェアする」。スマホ(画像つきの共有に対応している端末)では、共有メニューを開く。
  // それ以外(主にパソコン)では、画像を保存して、Xの投稿画面を開く(Xの仕組み上、投稿画面に、画像を直接つけられないため)
  function onShareClick() {
    const pageUrl = location.origin && location.origin !== 'null' ? location.origin + '/' : '';
    const text = buildShareText(shareProgress);
    const file = shareBlob ? new File([shareBlob], 'yokotoki-record.png', { type: 'image/png' }) : null;
    // 押した、その場で呼ぶ(あとから呼ぶと、ブラウザに、共有を断られることがある)
    if (file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      setShareStatus('');
      navigator.share({ files: [file], text: pageUrl ? `${text}\n${pageUrl}` : text }).catch(e => {
        if (e && e.name === 'AbortError') return;   // 自分で、閉じたとき
        saveImageAndOpenX(file, text, pageUrl);
      });
      return;
    }
    saveImageAndOpenX(file, text, pageUrl);
  }

  function saveImageAndOpenX(file, text, pageUrl) {
    if (file) {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    const intent = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(text) + (pageUrl ? '&url=' + encodeURIComponent(pageUrl) : '');
    window.open(intent, '_blank', 'noopener');
    setShareStatus(file ? '画像を保存しました。Xの投稿画面で、保存した画像を添付してください。' : 'Xの投稿画面を開きました(画像は、作れませんでした)。');
  }

  // ── 6. 問題画面 ──────────────────────────────────
  // ── 6-1. テーマ(設問)の読み込み ──
  // 今日の日付(端末の時刻)。'YYYY-MM-DD'
  function todayDateString() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // テーマ画面の更新日: 更新日があれば「更新日」、なければ「登録日」を出す。どちらも無ければ出さない
  function updateThemeDate(theme) {
    const updated = formatThemeDate(theme.updated_on);
    const created = formatThemeDate(theme.created_on);
    const text = updated ? `更新日: ${updated}` : created ? `登録日: ${created}` : '';
    $('theme-date').textContent = text;
    $('theme-date').hidden = !text;
  }

  // 間違いの報告のリンク: 内容が見えているテーマ(ロック中ではない)にだけ出す。設定が空・不正なときは出さない
  function updateReportLink(themeName, themeId) {
    const href = buildReportUrl(REPORT_FORM_URL, REPORT_FORM_ENTRY_THEME_NAME, REPORT_FORM_ENTRY_THEME_ID, themeName, themeId);
    $('report-row').hidden = !href;
    if (href) $('report-link').href = href;
  }

  // opts.keepLock: 同じテーマを読み込み直すとき(解除コード・ログイン状態の変化・モード切替)は、ロック画面を消さずに残す
  async function loadTheme(themeId, opts = {}) {
    currentThemeId = themeId;
    markView('practice', themeId);
    shuffledBucketOrder = null;
    // 読み込み直しからの復帰なら、その途中経過を、ここで1回だけ受け取る(別のテーマを開いたなら、使わない)
    const resume = pendingResume && pendingResume.themeId === themeId ? pendingResume : null;
    pendingResume = null;
    // 「連続正解をめざすカードだけ解く」で始めるか(記録画面のボタン・解き終わりの案内から来たとき・読み込み直しの前にONだったとき)
    const wantFocus = !!opts.focus || focusOnNextLoad || !!(resume && resume.focus);
    const wantKind = opts.focusKind || (focusOnNextLoad ? focusKindOnNextLoad : null) || (resume && resume.focusKind) || 'streak';
    focusOnNextLoad = false;
    focusKindOnNextLoad = 'streak';
    focusMode = false;
    focusKind = 'streak';
    untouchedIds = new Set();
    cardProgressKnown = false;
    masteredIds = new Set();
    allQuestions = [];
    wrongThisSession = new Set();
    $('focus-row').hidden = true;
    $('focus-done').hidden = true;
    // 前のテーマのメモは、保存してから切り替える(通信を待つ間に、前回の表示が一瞬残らないよう、真っ先にリセットする)
    flushMemo();
    hideMemo();
    hideTip();
    hideBucketBar();
    currentBuckets = [];
    $('buckets').innerHTML = '';
    $('deck').innerHTML = '';
    $('theme-instruction').textContent = '読み込み中...';
    $('theme-breadcrumb').textContent = '';
    $('theme-bookmark-btn').textContent = '☆ このテーマをブックマーク';
    $('theme-bookmark-btn').classList.remove('active');
    $('report-row').hidden = true;
    $('theme-date').hidden = true;
    if (!opts.keepLock) showRecommendNote('');   // 前の「おすすめできるテーマがありません」の案内は、消す
    // 前のテーマのロック画面も、真っ先に消す(消さないと、無料テーマを開いたとき、読み込みが終わるまで、ロック画面が一瞬残る)
    if (!opts.keepLock) {
      $('lock-screen').hidden = true;
      $('redeem-message').hidden = true;
      $('redeem-message').textContent = '';
    }

    const user = await getCurrentUser(); // 一度確認していれば、すぐ返る
    themeLoadedForUserId = user?.id || null;

    // 必要な取得をできるだけまとめて並列で走らせる
    // 課金状態(entitlements)も、ここで、同時に取る(解除コードを入れた直後にも呼ばれるので、毎回、取り直す)。
    // 取得のあとに続けて取ると、通信の往復が、もう1回、直列に増えて、テーマを開くのが、その分、遅くなる。
    const [
      { data: theme, error: themeErr },
      { data: buckets },
      { data: questions },
      memoResult,
      tipResult,
      cardProgressResult,
      isPremium
    ] = await Promise.all([
      supabaseClient.from('themes').select('*, categories(is_free, name)').eq('id', themeId).single(),
      supabaseClient.from('buckets').select('*').eq('theme_id', themeId).order('sort_order'),
      supabaseClient.from('questions').select('*').eq('theme_id', themeId),
      user
        ? supabaseClient.from('user_theme_notes').select('body').eq('user_id', user.id).eq('theme_id', themeId).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      // テーマのポイント(ないテーマは、行がない)。有料のテーマの分は、読める人にだけ返る(DB側のRLS)
      supabaseClient.from('theme_tips').select('body').eq('theme_id', themeId).maybeSingle(),
      // カードごとの連続正解の数(このテーマの分だけ。解答のないカードは、行がない)。取れなくても、出題は、これまで通り動く
      user
        ? supabaseClient.from('user_card_progress').select('question_id, streak').eq('theme_id', themeId)
        : Promise.resolve({ data: null, error: null }),
      fetchPremiumStatus(user)
    ]);
    // 待っている間に別のテーマへ切り替わっていたら、この結果は使わずに中断する
    if (themeId !== currentThemeId) return;
    if (themeErr || !theme) {
      // 開こうとした間に、テーマが非表示になった(または、削除された)・通信できなかった場合。「読み込み中...」のまま止まらないようにする
      console.error(themeErr);
      // 「そのテーマが無い(隠された・削除された)」と分かるときは、一覧からも外す(通信の失敗のときは、外さない)
      if (!themeErr || themeErr.code === 'PGRST116') themeSequence = themeSequence.filter(t => t.id !== themeId);
      clearResumeState();
      $('theme-instruction').textContent = 'このテーマを読み込めませんでした(非表示になった、または、通信できなかった可能性があります)。一覧に戻って、選び直してください。';
      $('theme-breadcrumb').textContent = '';
      return;
    }

    const isFreeTheme = !!theme.categories?.is_free || !!theme.is_free;   // カテゴリが無料、または、このテーマだけ無料
    const locked = !isFreeTheme && !isPremium;

    // ここまでで必要なデータが全部揃ったので、まとめて画面を更新する
    $('theme-instruction').textContent = theme.instruction;
    $('theme-breadcrumb').textContent = `${theme.categories?.name || ''} › ${theme.title}`;
    updateBookmarkButton();
    updateShuffleToggleButton();

    if (locked) {
      showLockScreen(user);
      saveResumeState(user, true);   // ロック画面のまま、読み込み直しになっても、同じテーマへ戻れるように
      return;
    }
    hideLockScreen();
    updateThemeDate(theme);
    showMemo(themeId, user, memoResult);
    showTip(tipResult);
    updateReportLink(`${theme.categories?.name || ''} › ${theme.title}`, themeId);

    if (isViewMode) {
      // 閲覧モード: シャッフルせず登録順で、最初から全問を仕分け済みとして表示する
      currentQuestions = (questions || []).slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
      sortedIds = new Set(currentQuestions.map(q => q.id));
    } else if (resume && !resume.viewMode) {
      const applied = applyResume(questions || [], resume);   // 読み込み直しの前の、並び順と仕分け済みのカードを、元に戻す
      currentQuestions = applied.questions;
      sortedIds = applied.sorted;
    } else {
      currentQuestions = shuffleArray(questions || []);
      sortedIds = new Set();
    }
    // 連続正解のカード(読み込んだ時点)。「めざすカードだけ」がONなら、それ以外のカードだけを出す
    allQuestions = currentQuestions;
    const progressRows = cardProgressResult && !cardProgressResult.error && Array.isArray(cardProgressResult.data) ? cardProgressResult.data : null;
    cardProgressKnown = !!user && !isViewMode && progressRows !== null;
    if (cardProgressKnown) {
      const streaks = {};
      progressRows.forEach(r => { streaks[r.question_id] = Number(r.streak) || 0; });
      masteredIds = getMasteredIds(streaks);
      untouchedIds = getUntouchedIds(allQuestions.map(q => q.id), progressRows.map(r => r.question_id));
    }
    focusKind = wantKind === 'untouched' ? 'untouched' : 'streak';
    focusMode = cardProgressKnown && wantFocus;
    if (focusMode) currentQuestions = focusFiltered();
    selectedQuestionId = null;
    selectedCardEl = null;
    selectedBucketId = null;
    selectedBucketEl = null;
    closeExplanationBubble();
    // 実際にシャッフルするかは、「ユーザーが、シャッフルを選んでいるか」と、
    // 「そのテーマ自体が、シャッフルに対応しているか(theme.shuffle_buckets)」の、
    // 両方が、trueのときだけ。これにより、条文並べ替えのようなテーマでは、
    // ユーザーが、どう選んでも、位置が固定されたまま、安全に保たれる。
    currentThemeShuffleAllowed = !!theme.shuffle_buckets;
    currentBuckets = buckets || [];
    renderPractice();
    updateFocusUi();
    maybeShowFocusDone();
    saveResumeState(user);
  }

  // ── 6-1b. 連続正解をめざすカードだけ解く ──
  // 練習画面を描く。「めざすカードだけ」で、出すカードが1枚もないときは、バケツも出さない(解き終わりの案内を出す)
  function renderPractice() {
    if (focusMode && !currentQuestions.length) {
      $('buckets').replaceChildren();
      $('deck').replaceChildren();
      hideBucketBar();
      return;
    }
    renderBuckets();
    renderDeck();
  }

  // スイッチの表示と、残りの枚数。カードを仕分けるたびに、呼ぶ
  function updateFocusUi() {
    const deckCount = currentQuestions.filter(q => !sortedIds.has(q.id)).length;
    const row = $('focus-row');
    row.hidden = !(cardProgressKnown && !isViewMode && allQuestions.length > 0);
    $('focus-title').textContent = focusKind === 'untouched' ? '未着手のカードだけ解く' : `${streakLabel()}をめざすカードだけ解く`;
    $('focus-sub').textContent = focusMode
      ? `残り ${deckCount}枚 / ${allQuestions.length}枚`
      : (focusKind === 'untouched'
        ? `未着手のカード ${untouchedIds.size}/${allQuestions.length}枚`
        : `${streakLabel()}のカード ${masteredIds.size}/${allQuestions.length}枚`);
    $('focus-switch').setAttribute('aria-checked', String(focusMode));
    $('focus-switch').classList.toggle('on', focusMode);
    if (!(focusMode && deckCount === 0)) $('focus-done').hidden = true;   // まだカードが残っているあいだは、解き終わりの案内を、出さない
  }

  // 「めざすカードだけ」がONのときに出すカード
  function focusFiltered() {
    return focusKind === 'untouched'
      ? allQuestions.filter(q => untouchedIds.has(q.id))
      : allQuestions.filter(q => !masteredIds.has(q.id));
  }

  function toggleFocus() {
    if (!cardProgressKnown) return;
    focusMode = !focusMode;
    currentQuestions = focusMode ? focusFiltered() : allQuestions;
    clearCardSelection();
    clearBucketSelection();
    closeExplanationBubble();
    $('focus-done').hidden = true;
    renderPractice();
    updateFocusUi();
    maybeShowFocusDone();
    saveResumeState();
  }

  // 出すカードを仕分け終えたときの案内(まだ出ていなければ、出す)。解答の記録の保存が終わってから、呼ぶ
  function maybeShowFocusDone() {
    if (!focusMode || currentQuestions.some(q => !sortedIds.has(q.id)) || !$('focus-done').hidden) return;
    showFocusDone();
  }

  async function showFocusDone() {
    const box = $('focus-done');
    const themeId = currentThemeId;
    box.hidden = false;
    box.replaceChildren(makeEl('p', 'focus-done-title', '集計しています…'));
    // 最後に解答したぶんまで反映した、連続正解の数と、ほかのテーマの残り枚数を、取り直す
    const [{ data, error }] = await Promise.all([
      supabaseClient.from('user_card_progress').select('question_id, streak').eq('theme_id', themeId),
      loadUserProgress()
    ]);
    if (themeId !== currentThemeId || !focusMode || box.hidden) return;   // 待つあいだに、別のテーマへ移った・スイッチを切った
    const rows = !error && Array.isArray(data) ? data : [];
    const total = allQuestions.length;
    const kind = focusKind;
    let remaining, title, sub, againLabel, next, nextLabel, nextCount;
    if (kind === 'untouched') {
      remaining = allQuestions.filter(q => !rows.some(r => r.question_id === q.id)).length;   // まだ、解答のないカード(保存できなかったとき)
      title = makeEl('p', 'focus-done-title', remaining === 0 ? '未着手のカードは、すべて解きました' : 'ひととおり、解き終えました');
      sub = makeEl('p', 'focus-done-sub', remaining === 0 ? 'このテーマに、一度も解いていないカードは、ありません' : `まだ解いていないカードが、あと${remaining}枚あります`);
      againLabel = '未着手のカードだけ、もう一度解く';
      next = pickMostUntouchedTheme(themeSequence, { exclude: themeId, isPremium: isPremiumUser });
      nextLabel = '次の、未着手のカードが多いテーマへ';
      nextCount = next ? `未着手 ${getThemeUntouched(next)}枚` : '';
    } else {
      const streaks = {};
      rows.forEach(r => { streaks[r.question_id] = Number(r.streak) || 0; });
      const nowMastered = getMasteredIds(streaks);
      remaining = allQuestions.filter(q => !nowMastered.has(q.id)).length;
      title = makeEl('p', 'focus-done-title', remaining === 0 ? `すべて${streakLabel()}しました` : 'ひととおり、解き終えました');
      sub = makeEl('p', 'focus-done-sub', remaining === 0
        ? `${total}枚すべてが、間違えずに、${STREAK_TARGET}回続けて正解です`
        : `${streakLabel()}がまだのカードが、あと${remaining}枚あります`);
      againLabel = `もう一度、${streakLabel()}をめざすカードだけ解く`;
      next = pickMostRemainingTheme(themeSequence, { exclude: themeId, isPremium: isPremiumUser });
      nextLabel = `次の、${streakLabel()}をめざすカードが多いテーマへ`;
      nextCount = next ? `${getThemeMastery(next).remaining}枚が残り` : '';
    }
    box.replaceChildren(title, sub);
    if (remaining > 0) {
      const again = makeEl('button', 'focus-done-btn', againLabel);
      again.type = 'button'; again.id = 'focus-again';
      again.addEventListener('click', () => loadTheme(themeId, { focus: true, focusKind: kind }));
      box.appendChild(again);
    }
    if (kind === 'untouched') {
      // 未着手をひととおり解いたら、そのまま、連続正解をめざす流れに進める
      const toStreak = makeEl('button', 'focus-done-btn', `続けて、${streakLabel()}をめざすカードだけ解く`);
      toStreak.type = 'button'; toStreak.id = 'focus-to-streak';
      toStreak.addEventListener('click', () => loadTheme(themeId, { focus: true, focusKind: 'streak' }));
      box.appendChild(toStreak);
    }
    if (next) {
      const btn = makeEl('button', 'record-cta', nextLabel);
      btn.type = 'button'; btn.id = 'focus-next';
      btn.appendChild(makeEl('small', '', `${next.title}(${next.categoryName}) ・ ${nextCount}`));
      btn.addEventListener('click', () => { focusOnNextLoad = true; focusKindOnNextLoad = kind; window.scrollTo(0, 0); loadTheme(next.id); });
      box.appendChild(btn);
    } else {
      box.appendChild(makeEl('p', 'focus-done-sub', kind === 'untouched' ? 'ほかに、未着手のカードの残っているテーマは、ありません' : `ほかに、${streakLabel()}をめざすカードの残っているテーマは、ありません`));
    }
    const all = makeEl('button', 'focus-done-btn', 'すべてのカードで、解き直す');
    all.type = 'button'; all.id = 'focus-all';
    all.addEventListener('click', () => loadTheme(themeId));
    box.appendChild(all);
  }

  // ロック画面と学習画面の出し分け
  function showLockScreen(user) {
    hideBucketBar();
    $('buckets').hidden = true;
    $('deck').hidden = true;
    // ログイン前は、「Googleでログイン」を出す。ログイン済みなら、その案内に替える
    $('lock-login').hidden = !!user;
    $('lock-login-done').hidden = !user;
    $('lock-screen').hidden = false;
  }
  function hideLockScreen() {
    $('buckets').hidden = false;
    $('deck').hidden = false;
    $('lock-screen').hidden = true;
  }

  // 解除コードの確認
  // 何が起きたかが、そのつど、画面に出るようにする(同じ失敗が続いても、変化が見えるように、回数と動きを付ける)
  let redeemFailCount = 0;
  function setRedeemMessage(kind, text) {
    const msgEl = $('redeem-message');
    msgEl.hidden = false;
    msgEl.className = 'redeem-message ' + kind;
    msgEl.textContent = text;
    if (kind === 'error') {
      void msgEl.offsetWidth;            // 続けて同じ失敗をしても、動きが、もう一度、最初から始まるように
      msgEl.classList.add('flash');
    }
    $('redeem-code-input').classList.toggle('error', kind === 'error');
  }

  async function redeemCode() {
    const input = $('redeem-code-input');
    const btn = $('redeem-code-btn');
    const code = input.value.trim();
    if (!code) { setRedeemMessage('error', 'コードを入力してください。'); input.focus(); return; }

    const user = await getCurrentUser();
    if (!user) { setRedeemMessage('error', '先にログインしてください。'); return; }

    btn.disabled = true;
    setRedeemMessage('pending', '確認しています…');
    let data = null, error = null;
    try {
      ({ data, error } = await supabaseClient.functions.invoke('redeem-code', { body: { code } }));
    } catch (e) {
      error = e;
    } finally {
      btn.disabled = false;
    }

    if (!error && !(data && data.error)) {
      redeemFailCount = 0;
      setRedeemMessage('success', '解除しました。反映しています…');
      if (currentThemeId) loadTheme(currentThemeId, { keepLock: true });
      return;
    }

    // 失敗の種類を見分ける(サーバーの返事の番号: 400=コードが違う、429=試行が多すぎる、401=ログインが切れた、それ以外=不具合・通信)
    const status = error && error.context && error.context.status;
    if (status === 429) {
      setRedeemMessage('error', '試行回数が多すぎます。15分ほど待ってから、もう一度お試しください。');
    } else if (status === 401) {
      setRedeemMessage('error', 'ログインが切れています。もう一度ログインしてください。');
    } else if (!error || status === 400) {
      redeemFailCount += 1;
      let text = 'コードが正しくありません(' + redeemFailCount + '回目)。';
      if (redeemFailCount >= 2) text += '購入後にお渡しした文字列を、そのまま貼り付けてください。大文字・小文字や、全角・半角も確認してください。';
      if (redeemFailCount >= 3) text += '続けて間違えると、15分ほど、試せなくなります。';
      setRedeemMessage('error', text);
      input.focus();
      input.select();
    } else {
      setRedeemMessage('error', 'エラーが発生しました。コードの間違いではない可能性があります。しばらくしてから、もう一度お試しください。');
    }
  }

  // ── 6-1b. テーマごとのメモ ──
  // 閲覧では、URLがリンクになって出る。「編集」で、テキスト欄に切り替わり、入力すると、自動で保存される。
  // ログインしている人だけが、書ける(メモは、本人にだけ見える)。テーマを移る・一覧に戻る・画面を離れるときも、保存する。
  function setMemoStatus(text, isError) {
    $('memo-status').textContent = text;
    $('memo-status').parentElement.classList.toggle('error', !!isError);
    $('memo-retry-btn').hidden = !isError || memoLoadFailed;
  }

  // 一覧の「メモあり」のアイコンを、いまの状態に合わせる(一覧に戻ったときに、取りこぼさないため)
  function setThemeHasMemo(themeId, has) {
    const t = themeSequence.find(x => x.id === themeId);
    if (t) t.hasMemo = has;
  }

  // 入力中は画面下の固定バーを隠す(スマホのキーボードと重ならないように)。
  // ただし、入力欄が画面の外へスクロールされたら、バーを出す(カーソルが残っていても、下のバケツを使えるように)
  function updateMemoEditingClass() {
    document.body.classList.toggle('memo-editing', memoFocused && memoTextareaInView);
  }

  function hideMemo() {
    clearTimeout(memoSaveTimer);
    memoThemeId = null;
    memoEditing = false;
    memoDeleting = false;
    memoOpen = false;                // 画面を移るたびに、メモは閉じた状態から始める
    clearTimeout(memoBlurTimer);
    memoFocused = false;
    updateMemoEditingClass();
    $('memo').hidden = true;
  }

  function showMemo(themeId, user, result) {
    memoThemeId = themeId;
    memoLoggedIn = !!user;
    memoLoadFailed = !!(result && result.error);
    memoSaved = (result && result.data && result.data.body) || '';
    if (!memoLoadFailed) setThemeHasMemo(themeId, !!memoSaved);
    memoValue = memoSaved;
    memoQueuedValue = null;
    memoEditing = false;
    memoDeleting = false;
    setMemoStatus('');
    if (memoLoadFailed) console.error('メモ取得エラー:', result.error);
    $('memo').hidden = false;
    renderMemo();
  }

  // ── テーマのポイント ──
  function hideTip() {
    tipOpen = false;
    $('tip').hidden = true;
    $('tip-toggle').setAttribute('aria-expanded', 'false');
    $('tip-body').hidden = true;
    $('tip-body').innerHTML = '';
  }
  // 相関図(SVG)。位置や大きさの計算は、pure.js の layoutRelation。ここでは、その結果を、SVGの要素にするだけ。
  // 文字は、すべて textContent で入れる(HTMLとして解釈させない)。色や線は、CSSのクラスで付ける(style属性は使わない)
  let relationSeq = 0;
  function buildRelationSvg(block) {
    const NS = 'http://www.w3.org/2000/svg';
    const L = layoutRelation(block);
    const el = (parent, name, attrs, text) => {
      const e = document.createElementNS(NS, name);
      Object.keys(attrs || {}).forEach(k => e.setAttribute(k, attrs[k]));
      if (text !== undefined) e.textContent = text;
      if (parent) parent.appendChild(e);
      return e;
    };
    const n1 = v => Math.round(v * 10) / 10;
    const svg = el(null, 'svg', { viewBox: L.viewBox.join(' '), class: 'rel-svg', role: 'img', 'aria-label': describeRelation(block) });
    const markerId = 'rel-ah-' + (++relationSeq);
    const marker = el(el(svg, 'defs'), 'marker', { id: markerId, viewBox: '0 0 10 10', refX: '8.5', refY: '5', markerWidth: '6.5', markerHeight: '6.5', orient: 'auto-start-reverse' });
    el(marker, 'path', { d: 'M0,0 L10,5 L0,10 z', class: 'rel-ah' });
    L.nodes.forEach(n => {
      const g = el(svg, 'g', { class: 'rel-node' + (n.root ? ' root' : '') });
      el(g, 'rect', { x: n1(n.cx - n.w / 2), y: n1(n.cy - n.h / 2), width: n1(n.w), height: n.h, rx: 7 });
      el(g, 'text', { x: n1(n.cx), y: n1(n.cy + n.fontSize * 0.37), 'font-size': n1(n.fontSize) }, n.name);
    });
    L.arrows.forEach(a => {
      const attrs = { d: a.d, class: 'rel-arrow' + (a.dotted ? ' dotted' : ''), 'marker-end': 'url(#' + markerId + ')' };
      if (a.both) attrs['marker-start'] = 'url(#' + markerId + ')';
      el(svg, 'path', attrs);
    });
    L.labels.forEach(lb => {
      const g = el(svg, 'g', { class: 'rel-label' });
      el(g, 'rect', { class: 'rel-pill', x: n1(lb.cx - lb.w / 2), y: n1(lb.cy - lb.h / 2), width: n1(lb.w), height: n1(lb.h), rx: Math.min(lb.h / 2, 11) });
      lb.lines.forEach(line => line.marks.forEach(m => el(g, 'rect', { class: 'rel-mark', x: n1(m.x), y: n1(line.y - 4), width: n1(m.w), height: 6 })));
      lb.lines.forEach(line => el(g, 'text', { x: n1(lb.cx), y: n1(line.y), 'font-size': 11.5 }, line.text));
    });
    return svg;
  }
  // 画面を読み上げる人のための、図の説明(「本人から代理人へ。代理権を授与」のような文)
  function describeRelation(block) {
    const arrows = block.arrows.map(a => {
      const from = block.nodes[a.from], to = block.nodes[a.to], label = a.label.replace(/\*\*/g, '');
      return (a.both ? `${from}と${to}` : `${from}から${to}へ`) + (label ? `。${label}` : '');
    });
    return '相関図。' + arrows.join('。') + '。';
  }
  // ポイントがあるテーマだけ、ボタンを出す。取得に失敗したとき(通信エラー・まだ表がない)も、ボタンは出さない(学習の邪魔をしない)
  function showTip(result) {
    hideTip();
    if (result && result.error) { console.warn('ポイントの取得に失敗:', result.error); return; }
    const blocks = parseTipBlocks(result && result.data ? result.data.body : '');
    if (!blocks.length) return;
    // 文字は、textContentで入れる(HTMLとして解釈させない)
    // **で囲んだ部分は、太字(<strong>)。どちらも、文字としてだけ入れる
    const appendBold = (host, line) => {
      splitTipBold(line).forEach(seg => {
        if (seg.bold) host.appendChild(makeEl('strong', '', seg.text)); else host.appendChild(document.createTextNode(seg.text));
      });
    };
    blocks.forEach(block => {
      if (block.type === 'table') {
        // 表: 1行目が見出し。幅が足りない表(4列以上)は、表だけ横にスクロールする
        const wrap = makeEl('div', 'tip-table-wrap', '');
        const table = makeEl('table', 'tip-table', '');
        const cols = block.rows[0].length;
        if (cols >= 4) { table.classList.add('tip-table-wide'); table.style.minWidth = (cols * 7) + 'em'; }   // 1列目を固定し、列の幅に下限・上限を付ける(CSS)
        const thead = document.createElement('thead');
        const tbody = document.createElement('tbody');
        block.rows.forEach((cells, r) => {
          const tr = document.createElement('tr');
          cells.forEach(cell => {
            const td = document.createElement(r === 0 ? 'th' : 'td');
            appendBold(td, cell);
            tr.appendChild(td);
          });
          (r === 0 ? thead : tbody).appendChild(tr);
        });
        table.appendChild(thead); table.appendChild(tbody);
        wrap.appendChild(table);
        $('tip-body').appendChild(wrap);
        return;
      }
      if (block.type === 'tree') {
        // ツリー図: 入れ子の一覧(ul > li)。線や色は、すべてCSSのクラスで付ける(位置のstyle属性は使わない)。
        // 根は d0、その下の枝は d1、それより下は、印なし
        const buildList = (children, depth) => {
          const ul = document.createElement('ul');
          children.forEach(child => {
            const li = document.createElement('li');
            const label = makeEl('span', 'tree-node' + (depth <= 1 ? ' d' + depth : ''), '');
            appendBold(label, child.text);
            li.appendChild(label);
            if (child.children.length) li.appendChild(buildList(child.children, depth + 1));
            ul.appendChild(li);
          });
          return ul;
        };
        const wrap = makeEl('div', 'tip-tree', '');
        wrap.appendChild(buildList([block.root], 0));
        $('tip-body').appendChild(wrap);
        return;
      }
      if (block.type === 'relation') {
        const wrap = makeEl('div', 'tip-relation', '');
        wrap.appendChild(buildRelationSvg(block));
        $('tip-body').appendChild(wrap);
        return;
      }
      if (block.type === 'flow') {
        // フローチャート: 枠(質問・手順)を上から下へ並べ、答えの行(ラベル → 結果 / ラベル ↓)を、枠の下に付ける。
        // 位置の指定(style属性)は使わず、見た目は、すべてCSSのクラスで決める(スマホの幅では、枝を横に並べず、縦に積む)
        const flow = makeEl('div', 'tip-flow', '');
        const arrow = (cls, mark) => { const a = makeEl('span', cls, mark); a.setAttribute('aria-hidden', 'true'); return a; };
        block.nodes.forEach((node, i) => {
          const box = makeEl('div', 'flow-node ' + (node.kind === 'step' ? 'flow-step' : 'flow-q'), '');
          box.appendChild(makeEl('span', 'flow-no', circledNumber(i + 1)));
          const label = makeEl('span', 'flow-text', '');
          appendBold(label, node.text);
          box.appendChild(label);
          flow.appendChild(box);
          if (node.branches.length) {
            const list = makeEl('ul', 'flow-br', '');
            node.branches.forEach(b => {
              const li = makeEl('li', b.kind === 'go' ? 'go' : 'exit', '');
              if (b.label) { const chip = makeEl('span', 'flow-chip', ''); appendBold(chip, b.label); li.appendChild(chip); }
              li.appendChild(arrow('flow-arrow', b.kind === 'go' ? '↓' : '→'));
              if (b.kind === 'exit') { const res = makeEl('span', 'flow-res', ''); appendBold(res, b.text); li.appendChild(res); }
              list.appendChild(li);
            });
            flow.appendChild(list);
          }
          // 「↓」の答えがなければ、そのまま次の枠へ、矢印でつなぐ(一直線の手順)
          if (i < block.nodes.length - 1 && !node.branches.some(b => b.kind === 'go')) flow.appendChild(arrow('flow-link', '↓'));
        });
        $('tip-body').appendChild(flow);
        return;
      }
      // 段落: 改行1つ = 同じ段落の中の改行(<br>)/ 空行 = 次の段落(<p>)。段落の間だけ、間をあける
      if (block.relationError) console.warn('相関図を図にできませんでした(文字のまま出します):', block.relationError);
      const p = makeEl('p', '', '');
      block.lines.forEach((line, i) => {
        if (i > 0) p.appendChild(document.createElement('br'));
        appendBold(p, line);
      });
      $('tip-body').appendChild(p);
    });
    $('tip').hidden = false;
  }
  function setupTip() {
    $('tip-toggle').addEventListener('click', () => {
      tipOpen = !tipOpen;
      $('tip-toggle').setAttribute('aria-expanded', String(tipOpen));
      $('tip-body').hidden = !tipOpen;
    });
  }

  // 閲覧の表示を、作り直す(URLを、リンクにする。文字は、textContentで入れるので、記号が入っても安全)
  function renderMemoView() {
    const view = $('memo-view');
    view.innerHTML = '';
    view.classList.toggle('empty', !memoValue);
    if (!memoLoggedIn) {
      view.textContent = 'ログインすると自分専用の学習用のメモを残すことができます';
      view.classList.add('empty');
      return;
    }
    if (!memoValue) {
      view.textContent = memoLoadFailed ? '' : 'まだメモはありません。';
      return;
    }
    // 1行ずつ、**で囲んだ部分を強調(<strong>)にする。URLは、強調の中でも、外でも、リンクになる
    const appendParts = (host, text) => {
      splitMemoLinks(text).forEach(part => {
        if (part.type === 'text') {
          host.appendChild(document.createTextNode(part.value));
        } else {
          const a = makeEl('a', '', part.value);
          a.href = part.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          host.appendChild(a);
        }
      });
    };
    const lines = memoValue.split('\n');
    lines.forEach((line, i) => {
      splitTipBold(line).forEach(seg => {
        if (seg.bold) {
          const strong = makeEl('strong');
          appendParts(strong, seg.text);
          view.appendChild(strong);
        } else {
          appendParts(view, seg.text);
        }
      });
      if (i < lines.length - 1) view.appendChild(document.createTextNode('\n'));
    });
  }

  function renderMemo() {
    $('memo-toggle').setAttribute('aria-expanded', String(memoOpen));
    $('memo-body').hidden = !memoOpen;
    $('memo-badge').hidden = !memoValue.trim();
    if (!memoOpen) return;

    const canEdit = memoLoggedIn && !memoLoadFailed;
    $('memo-view').hidden = memoEditing;
    $('memo-view-actions').hidden = memoEditing || memoDeleting || !canEdit;
    $('memo-delete-btn').hidden = !memoSaved;   // 削除できるのは、保存済みのメモがあるときだけ
    $('memo-delete-confirm').hidden = !(memoDeleting && canEdit && !memoEditing);
    $('memo-editor').hidden = !memoEditing;
    $('memo-edit-btn').textContent = memoValue ? '✏️ 編集' : '✏️ メモを書く';
    if (memoEditing) {
      updateMemoCount();
    } else {
      renderMemoView();
    }
    if (memoLoadFailed) setMemoStatus('メモを読み込めませんでした。時間をおいて、このテーマを開き直してください。', true);
  }

  function updateMemoCount() {
    $('memo-count').textContent = `${[...$('memo-textarea').value].length} / 5000`;
  }

  // 「強調」ボタン: 入力欄で選んだ文字を、**で囲む(すでに囲んであれば、外す)
  const MEMO_MAX_CHARS = 5000;
  function emphasizeMemoSelection() {
    const ta = $('memo-textarea');
    const result = toggleMemoEmphasis(ta.value, ta.selectionStart, ta.selectionEnd);
    if (!result) { setMemoStatus('強調したい文字を、先に選んでください'); ta.focus(); return; }
    if ([...result.text].length > MEMO_MAX_CHARS) { setMemoStatus('文字数の上限(' + MEMO_MAX_CHARS + '文字)を超えるため、強調できません', true); ta.focus(); return; }
    ta.value = result.text;
    ta.focus();
    ta.setSelectionRange(result.start, result.end);
    ta.dispatchEvent(new Event('input'));   // 文字数・保存の予約は、入力したときと同じ処理に任せる
  }

  function startMemoEdit() {
    if (!memoLoggedIn || memoLoadFailed) return;
    memoEditing = true;
    memoDeleting = false;
    $('memo-textarea').value = memoValue;
    renderMemo();
    $('memo-textarea').focus();
  }

  function finishMemoEdit() {
    memoValue = $('memo-textarea').value;
    // 空のまま「完了」しても、保存済みの内容は消さない(消すときは、「削除」から)
    if (!memoValue.trim()) memoValue = memoSaved;
    memoEditing = false;
    clearTimeout(memoBlurTimer);
    memoFocused = false;
    updateMemoEditingClass();
    saveMemoNow();
    renderMemo();
  }

  // 保存する(入力が止まって少し待ってから)
  function scheduleMemoSave() {
    clearTimeout(memoSaveTimer);
    memoSaveTimer = setTimeout(saveMemoNow, 800);
  }

  // すぐに保存する。保存は、鎖でつないで、順番に1つずつ行う(古い内容が、新しい内容を、上書きしないため)
  // 入力が空(空白・改行だけを含む)のときは、自動では保存も削除もしない。削除は、deleteMemo() だけが行う
  function saveMemoNow(allowDelete) {
    clearTimeout(memoSaveTimer);
    const themeId = memoThemeId;
    const value = memoValue.trim() ? memoValue : '';
    if (!value && allowDelete !== true) {
      if (themeId && memoSaved && memoLoggedIn && !memoLoadFailed) setMemoStatus('空のままでは保存されません。保存済みの内容は残っています(消すときは「削除」)');
      return memoSaveChain;
    }
    if (!themeId || !memoLoggedIn || memoLoadFailed || value === memoSaved || value === memoQueuedValue) return memoSaveChain;
    memoQueuedValue = value;
    memoSaveChain = memoSaveChain.then(() => persistMemo(themeId, value));
    return memoSaveChain;
  }

  // 画面を離れる前などに呼ぶ。編集中の内容を、メモの変数に取り込んでから、保存する
  function flushMemo() {
    if (memoThemeId && memoEditing) memoValue = $('memo-textarea').value;
    return saveMemoNow();
  }

  // 「削除する」を押したときだけ、保存済みのメモを消す
  function deleteMemo() {
    if (!memoThemeId || !memoLoggedIn || memoLoadFailed) return;
    memoDeleting = false;
    memoValue = '';
    memoEditing = false;
    renderMemo();
    return saveMemoNow(true);
  }

  async function persistMemo(themeId, value) {
    const user = await getCurrentUser();
    if (!user) return;
    const stillShown = () => themeId === memoThemeId;
    if (stillShown()) setMemoStatus('保存中…');

    let error;
    if (!value.trim()) {
      // 「削除する」を押したときだけ、行ごと消す(表に、空のメモを残さない)
      ({ error } = await supabaseClient.from('user_theme_notes').delete().eq('user_id', user.id).eq('theme_id', themeId));
    } else {
      ({ error } = await supabaseClient.from('user_theme_notes').upsert(
        { user_id: user.id, theme_id: themeId, body: value },
        { onConflict: 'user_id,theme_id' }
      ));
    }
    if (error) {
      console.error('メモ保存エラー:', error);
      if (memoQueuedValue === value) memoQueuedValue = null; // 失敗したので、もう一度、保存を依頼できるようにする
      if (!value && stillShown()) {              // 削除に失敗したときは、メモは残っている。表示を元に戻す
        memoValue = memoSaved;
        renderMemo();
        setMemoStatus('削除できませんでした。時間をおいて、もう一度お試しください', true);
        $('memo-retry-btn').hidden = true;
        return;
      }
      if (stillShown()) setMemoStatus('保存できませんでした(入力は、この画面に残っています)', true);
      return;
    }
    setThemeHasMemo(themeId, !!value.trim());
    if (stillShown()) {
      memoSaved = value;
      $('memo-badge').hidden = !value.trim();
      setMemoStatus(value ? '保存しました' : '削除しました');
      renderMemo();
    }
  }

  function setupMemo() {
    $('memo-toggle').addEventListener('click', () => {
      memoOpen = !memoOpen;
      renderMemo();
      // 書いたことがないメモは、開いたら、そのまま書き始められるようにする
      if (memoOpen && memoLoggedIn && !memoLoadFailed && !memoValue) startMemoEdit();
      if (!memoOpen) flushMemo();
    });
    $('memo-edit-btn').addEventListener('click', startMemoEdit);
    $('memo-delete-btn').addEventListener('click', () => { memoDeleting = true; renderMemo(); });
    $('memo-delete-cancel').addEventListener('click', () => { memoDeleting = false; renderMemo(); });
    $('memo-delete-yes').addEventListener('click', deleteMemo);
    $('memo-view').addEventListener('click', e => {
      if (!memoValue && !e.target.closest('a')) startMemoEdit(); // 空のメモは、欄そのものを押しても、書き始められる
    });
    $('memo-done-btn').addEventListener('click', finishMemoEdit);
    // ボタンを押しても、入力欄のカーソル(選んだ範囲)が外れないようにする(スマホで、キーボードが閉じるのも防ぐ)
    $('memo-emphasis-btn').addEventListener('mousedown', e => e.preventDefault());
    $('memo-emphasis-btn').addEventListener('click', emphasizeMemoSelection);
    $('memo-retry-btn').addEventListener('click', () => { if (!memoLoadFailed) flushMemo(); });
    const ta = $('memo-textarea');
    ta.addEventListener('input', () => {
      memoValue = ta.value;
      updateMemoCount();
      setMemoStatus('');
      scheduleMemoSave();
    });
    ta.addEventListener('focus', () => { clearTimeout(memoBlurTimer); memoFocused = true; updateMemoEditingClass(); });
    // 「完了」などのボタンを押した瞬間にも、入力欄のカーソルは外れる。すぐに画面下のバーを出すと、バーが、押しているボタンに重なり、
    // ボタンを押したことにならない(指やマウスを離した場所が、ボタンではなくバーになる)。そのため、バーを出すのを、少しだけ遅らせる。
    ta.addEventListener('blur', () => {
      clearTimeout(memoBlurTimer);
      memoBlurTimer = setTimeout(() => { memoFocused = false; updateMemoEditingClass(); }, 400);
      flushMemo();
    });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(entries => {
        memoTextareaInView = entries[entries.length - 1].isIntersecting;
        updateMemoEditingClass();
      }).observe(ta);
    } else {
      memoTextareaInView = true;
    }
    // 画面を閉じる・アプリを切り替えるときに、まだ保存していない内容を、保存する(できる範囲で)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushMemo(); });
    window.addEventListener('pagehide', flushMemo);
  }

  // ── 6-2. 画面下の固定バー ──
  // カードが多く、下までスクロールすると、バケツの名前が画面から外れる。
  // 「バケツ名が、1つでも、画面内に完全に見えていない」間だけ、バケツ名のボタンを並べたバーを出す。
  // バーのボタンは、バケツ本体を押したときと、まったく同じ動き(activateBucket)になる。
  function bucketElById(bucketId) {
    return document.querySelector(`.bucket[data-bucket-id="${bucketId}"]`);
  }
  function getBucketBarChip(bucketId) {
    return document.querySelector(`#bucket-bar .bucket-bar-chip[data-bucket-id="${bucketId}"]`);
  }
  // 今、バーが画面に出ているなら、その高さ。出ていなければ0
  function bucketBarVisibleHeight() {
    const bar = $('bucket-bar');
    return (!bar.hidden && bar.classList.contains('show')) ? bar.offsetHeight : 0;
  }
  // 要素が、画面の中(バーに隠れない範囲)に、収まって見えているか
  function isVisibleAboveBar(el) {
    const margin = 8;
    const r = el.getBoundingClientRect();
    return r.top >= margin && r.bottom <= window.innerHeight - bucketBarVisibleHeight() - margin;
  }

  function hideBucketBar() {
    if (bucketBarObserver) { bucketBarObserver.disconnect(); bucketBarObserver = null; }
    bucketTitleVisible = {};
    const bar = $('bucket-bar');
    bar.classList.remove('show');
    bar.querySelectorAll('.explanation-bubble-wrap').forEach(el => el.remove());
    bar.hidden = true;
    document.body.classList.remove('has-bucket-bar');
  }

  function renderBucketBar(orderedBuckets) {
    // 閲覧モードでは、仕分けをしないので、バーは出さない。問題画面を閉じている間(読み込み中に一覧へ戻った場合など)も出さない
    if (isViewMode || !orderedBuckets.length || $('practice-view').hidden) { hideBucketBar(); return; }
    const inner = $('bucket-bar-inner');
    inner.innerHTML = '';
    inner.style.gridTemplateColumns = `repeat(${getBucketBarColumns(orderedBuckets.length)}, 1fr)`;
    orderedBuckets.forEach(bucket => {
      const btn = makeEl('button', 'bucket-bar-chip');
      btn.type = 'button';
      btn.dataset.bucketId = bucket.id;
      btn.dataset.title = bucket.title;
      btn.appendChild(makeEl('span', 'bucket-bar-chip-title', bucket.title));
      inner.appendChild(btn);
    });
    $('bucket-bar').hidden = false;
    document.body.classList.add('has-bucket-bar');
    syncBucketBarSelection();
    setupBucketBarObserver();
  }

  // 各バケツの名前(見出し)が、画面内に完全に見えているかを監視する。
  // バーが覆う、画面下の部分は、「画面の外」として数える(バーを出した結果、名前がバーの下に隠れても、
  // バーが消えて、またちらつく、ということが起きないようにするため)
  function setupBucketBarObserver() {
    if (bucketBarObserver) bucketBarObserver.disconnect();
    const bar = $('bucket-bar');
    if (bar.hidden) return;
    const barHeight = bar.offsetHeight;
    document.documentElement.style.setProperty('--bucket-bar-h', barHeight + 'px');
    bucketTitleVisible = {};
    document.querySelectorAll('#buckets .bucket').forEach(b => { bucketTitleVisible[b.dataset.bucketId] = false; });
    bucketBarObserver = new IntersectionObserver(entries => {
      entries.forEach(e => {
        const id = e.target.closest('.bucket').dataset.bucketId;
        bucketTitleVisible[id] = e.intersectionRatio >= 0.95;
      });
      updateBucketBar();
    }, { rootMargin: `0px 0px -${barHeight}px 0px`, threshold: [0, 0.95, 1] });
    document.querySelectorAll('#buckets .bucket .bucket-title').forEach(t => bucketBarObserver.observe(t));
  }

  function updateBucketBar() {
    const bar = $('bucket-bar');
    if (bar.hidden) return;
    const ids = Object.keys(bucketTitleVisible);
    const show = ids.length > 0 && ids.some(id => !bucketTitleVisible[id]);
    bar.classList.toggle('show', show);
    // バーが引っ込んだら、バーから出していた解説の吹き出しも、一緒に閉じる(出し元がなくなるため)
    if (!show && bar.querySelector('.explanation-bubble-wrap')) closeExplanationBubble();
  }

  function syncBucketBarSelection() {
    document.querySelectorAll('#bucket-bar .bucket-bar-chip').forEach(btn => {
      btn.classList.toggle('selected', btn.dataset.bucketId === selectedBucketId);
    });
  }

  // ── 6-3. バケツ ──
  // バケツを押したときの共通の動き(バケツ本体・バーのボタンの、どちらから押しても同じ)
  function activateBucket(bucketId) {
    // すでにカードを選択中なら、バケツを選んだ瞬間に判定する(カード→バケツの順)
    if (selectedQuestionId) {
      const questionId = selectedQuestionId;
      clearCardSelection();
      closeExplanationBubble();
      handleAnswer(questionId, bucketId);
      return;
    }

    // 同じバケツをもう一度タップしたら、選択をキャンセルする
    if (selectedBucketId === bucketId) {
      clearBucketSelection();
      closeIncorrectBubble();
      return;
    }

    // バケツを先に選ぶ(バケツ→カードの順)
    closeExplanationBubble();
    if (selectedBucketEl) selectedBucketEl.classList.remove('selected');
    selectedBucketId = bucketId;
    selectedBucketEl = bucketElById(bucketId);
    if (selectedBucketEl) selectedBucketEl.classList.add('selected');
    syncBucketBarSelection();
  }

  function clearCardSelection() {
    if (selectedCardEl) selectedCardEl.classList.remove('selected');
    selectedQuestionId = null;
    selectedCardEl = null;
  }

  function clearBucketSelection() {
    if (selectedBucketEl) selectedBucketEl.classList.remove('selected');
    selectedBucketId = null;
    selectedBucketEl = null;
    syncBucketBarSelection();
  }

  // 仕分け済みのカード(バケツの中に並ぶカード)を作る。タップすれば、いつでも解説を見返せる
  function createSortedCard(question) {
    const chip = makeEl('div', 'card sorted', question.card_text);
    let downX = 0, downY = 0;
    chip.addEventListener('mousedown', e => { downX = e.clientX; downY = e.clientY; });
    chip.addEventListener('click', e => {
      e.stopPropagation();
      // パソコンでは、解説の中をクリックしても閉じない。文字を選ぶためのドラッグの後も、閉じない(選んだ文字が消えるため)。
      // ドラッグしていない普通のクリックは、選択が残っていても、今までどおり開閉する
      const dragged = Math.hypot(e.clientX - downX, e.clientY - downY) > 4;
      if (canSelectText() && (e.target.closest('.explanation-bubble-wrap') || (dragged && hasTextSelectionIn(chip)))) return;
      showCardExplanation(chip, question.id, question.explanation);
    });
    return chip;
  }

  // currentBuckets を、今の設定(シャッフルの有無・閲覧モード)で描画する
  function renderBuckets() {
    const shuffle = isShuffleEnabled && currentThemeShuffleAllowed;
    let orderedBuckets = currentBuckets;
    if (shuffle) {
      const ids = currentBuckets.map(b => b.id);
      const cached = shuffledBucketOrder;
      if (!cached || cached.length !== ids.length || !cached.every(id => ids.includes(id))) {
        shuffledBucketOrder = shuffleArray(currentBuckets.slice()).map(b => b.id);
      }
      orderedBuckets = shuffledBucketOrder.map(id => currentBuckets.find(b => b.id === id));
    }
    const el = $('buckets');
    el.innerHTML = '';

    orderedBuckets.forEach(bucket => {
      const div = makeEl('div', 'bucket');
      div.dataset.bucketId = bucket.id;

      // 閲覧モード: バケツの見出し(分類名)を隠し、タップで表示させる
      const title = makeEl('h3', 'bucket-title' + (isViewMode ? ' masked' : ''), isViewMode ? 'タップで表示' : bucket.title);
      if (isViewMode) title.dataset.title = bucket.title;
      div.append(title, makeEl('div', 'bucket-cards'));

      // タップで仕分け(カード選択済みの場合)、バケツを先に選ぶ操作、または閲覧モードでの見出し表示切り替え
      div.addEventListener('click', e => {
        if (isViewMode) {
          if (title.classList.contains('masked') && e.target === title) {
            title.classList.remove('masked');
            title.textContent = title.dataset.title;
          }
          return;
        }
        activateBucket(bucket.id);
      });

      // ドラッグ&ドロップで仕分け(PC向け)
      div.addEventListener('dragover', e => { e.preventDefault(); div.classList.add('drag-over'); });
      div.addEventListener('dragleave', () => div.classList.remove('drag-over'));
      div.addEventListener('drop', e => {
        e.preventDefault();
        div.classList.remove('drag-over');
        handleAnswer(e.dataTransfer.getData('text/plain'), bucket.id);
      });

      el.appendChild(div);
    });

    // 仕分け済みのカードを差し込む。閲覧モードでは全カード、仕分けモードでは、
    // バケツの位置をシャッフルし直した際などに、すでに正解済みのカードが消えないよう、あらためて差し込み直す
    currentQuestions.filter(q => sortedIds.has(q.id)).forEach(q => {
      const bucketCardsEl = bucketCardsElById(q.answer_bucket_id);
      if (bucketCardsEl) bucketCardsEl.appendChild(createSortedCard(q));
    });

    // 画面下の固定バーも、同じ並びで作り直す(シャッフル後の並びも反映される)
    renderBucketBar(orderedBuckets);
  }

  function bucketCardsElById(bucketId) {
    return document.querySelector(`.bucket[data-bucket-id="${bucketId}"] .bucket-cards`);
  }

  // ── 6-4. カード ──
  function renderDeck() {
    const el = $('deck');
    el.innerHTML = '';
    currentQuestions
      .filter(q => !sortedIds.has(q.id))
      .forEach(q => {
        const card = makeEl('div', 'card', q.card_text);
        card.draggable = true;
        card.dataset.questionId = q.id;

        card.addEventListener('click', e => {
          // パソコンでは、カードの中に出た解説の文字を選ぶ操作(クリック)を、カードの選択として扱わない
          if (canSelectText() && e.target.closest('.explanation-bubble-wrap')) return;
          selectCard(q.id, card);
        });
        card.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', q.id));

        el.appendChild(card);
      });
  }

  function selectCard(questionId, cardEl) {
    if (cardEl.classList.contains('sorted')) return;

    // すでにバケツを選択中なら、カードを選んだ瞬間に判定する(バケツ→カードの順)
    // バケツの選択は解除せず、続けて他のカードもそのバケツに入れられるようにする
    if (selectedBucketId) {
      closeExplanationBubble();
      handleAnswer(questionId, selectedBucketId);
      return;
    }

    // 同じカードをもう一度タップしたら、選択をキャンセルする
    if (selectedQuestionId === questionId) {
      clearCardSelection();
      closeIncorrectBubble();
      return;
    }

    closeExplanationBubble();
    if (selectedCardEl) selectedCardEl.classList.remove('selected');
    selectedQuestionId = questionId;
    selectedCardEl = cardEl;
    cardEl.classList.add('selected');
  }

  // ── 6-5. 解説の吹き出し ──
  function buildBubble(text, isIncorrect) {
    const wrap = makeEl('div', 'explanation-bubble-wrap' + (isIncorrect ? ' incorrect' : ''));
    const bubble = makeEl('div', 'explanation-bubble' + (isIncorrect ? ' incorrect' : ''), text);
    wrap.appendChild(bubble);
    // 未仕分けのカードの中に出る解説は、カードがドラッグできるため、そのままでは文字を選べない(ドラッグが始まってしまう)。
    // 解説の上でマウスを押している間だけ、カードのドラッグを止める
    if (canSelectText()) {
      wrap.addEventListener('mousedown', () => {
        const host = wrap.closest('.card');
        if (!host || !host.draggable) return;
        host.draggable = false;
        document.addEventListener('mouseup', () => { host.draggable = true; }, { once: true, capture: true });
      });
    }
    return { wrap, bubble };
  }

  // 仕分け済みチップをタップしたときの共通処理。
  // 「今、どのquestion_idの吹き出しが開いているか」は、openBubbleQuestionIdという、
  // 1つの変数だけで一元管理する。
  // keepBucketSelected: trueの場合、バケツの選択(連続投入のための状態)は解除しない。
  // 「②バケツ→カード」の流れで、正解した、まさにその瞬間に使う。
  // barAnchorEl: 指定すると、吹き出しを、そのバーのボタンから上向きに出す
  // (入ったカードが、画面の外にあって、そのカードからの吹き出しが見えないとき用)
  function showCardExplanation(chipEl, questionId, explanation, keepBucketSelected, barAnchorEl) {
    clearCardSelection();
    if (!keepBucketSelected) clearBucketSelection();

    const wasOpen = openBubbleQuestionId === questionId;

    // 既存の吹き出し・強調表示は、いったんすべて消す
    document.querySelectorAll('.explanation-bubble-wrap').forEach(el => el.remove());
    document.querySelectorAll('.card.sorted.highlighted').forEach(el => el.classList.remove('highlighted'));

    openBubbleQuestionId = wasOpen ? null : questionId;

    // 直前まで、このカード自身が開いていた場合は、そのまま閉じて終わる(トグル)
    if (wasOpen) return;

    chipEl.classList.add('highlighted');

    const { wrap, bubble } = buildBubble(explanation, false);
    if (barAnchorEl) {
      // バーの中に置く。横位置は、そのボタンの真上、縦位置は「バー全体の上端」に合わせる。
      // (下の段のボタンの真上に置くと、上の段のボタンを覆って押せなくなるため)
      const bar = $('bucket-bar');
      const barRect = bar.getBoundingClientRect();
      const btnRect = barAnchorEl.getBoundingClientRect();
      wrap.style.left = (btnRect.left + btnRect.width / 2 - barRect.left) + 'px';
      wrap.style.bottom = (barRect.height + 12) + 'px';
      bar.appendChild(wrap);
    } else {
      chipEl.appendChild(wrap);
    }

    requestAnimationFrame(() => {
      wrap.classList.add('show');
      adjustBubblePosition(wrap, bubble, !!barAnchorEl);
    });
  }

  // 不正解のとき、選んだ、そのカード自身の近くに、吹き出しで解説を表示する(赤系の配色)
  function showIncorrectExplanation(targetEl, explanation) {
    closeExplanationBubble();
    const { wrap, bubble } = buildBubble(explanation, true);
    targetEl.appendChild(wrap);

    requestAnimationFrame(() => {
      wrap.classList.add('show');
      adjustBubblePosition(wrap, bubble);
    });
  }

  // 吹き出し・強調表示を、DOM要素ごと、確実に消す
  // 選択を外したときは、「違います」の解説だけ閉じる(今の選択で間違えた、という一時的な知らせのため)。
  // 正解の解説は、仕分け済みのカードに付いた学習内容なので、残す
  function closeIncorrectBubble() {
    document.querySelectorAll('.explanation-bubble-wrap.incorrect').forEach(el => el.remove());
  }

  function closeExplanationBubble() {
    document.querySelectorAll('.explanation-bubble-wrap').forEach(el => el.remove());
    document.querySelectorAll('.card.sorted.highlighted').forEach(el => el.classList.remove('highlighted'));
    openBubbleQuestionId = null;
  }

  // 吹き出しが、画面の左右・上端からはみ出さないよう、表示後に位置・高さを調整する
  // 画面の下端は、バーが出ているときは、バーの上端とする。fromBar: バーのボタンから出す吹き出し(下向きには切り替えない)
  function adjustBubblePosition(wrap, bubble, fromBar) {
    const margin = 8;
    const bottomLimit = window.innerHeight - bucketBarVisibleHeight();
    const minHeightNeeded = 80; // 最低限、これだけの高さが確保できないなら、下向きに切り替える

    // 上に表示した場合の、実際に確保できる高さを、先に見積もる
    const rectAbove = wrap.getBoundingClientRect();
    const availableAbove = rectAbove.bottom - margin;

    if (!fromBar && rectAbove.top < margin && availableAbove < minHeightNeeded) {
      // 上のスペースが、足りないので、下向きに切り替える
      wrap.classList.add('below');
    }

    const rect = wrap.getBoundingClientRect();
    let shift = 0;
    if (rect.left < margin) {
      shift = margin - rect.left;
    } else if (rect.right > window.innerWidth - margin) {
      shift = (window.innerWidth - margin) - rect.right;
    }
    if (shift !== 0) {
      wrap.style.setProperty('--shift', shift + 'px');
      wrap.style.setProperty('--arrow-offset', (-shift) + 'px');
    }

    const updatedRect = wrap.getBoundingClientRect();
    if (wrap.classList.contains('below')) {
      // 下向きのときは、画面の下端から、はみ出していないかを確認する
      if (updatedRect.bottom > bottomLimit - margin) {
        const available = (bottomLimit - margin) - updatedRect.top;
        bubble.style.maxHeight = Math.max(60, available) + 'px';
      }
    } else if (updatedRect.top < margin) {
      // 上向きのままの場合、それでも上端からはみ出すなら、高さを縮める
      const available = updatedRect.bottom - margin;
      bubble.style.maxHeight = available + 'px';
    }
  }

  // ── 6-6. 正誤判定・フィードバック・ログ保存 ──
  // 不正解のとき、選んだバケツを赤く光らせて揺らし、「✕ 違います」を短く表示する。
  // カードが画面の下にあって、バケツ側からは何も見えない場合でも、間違えたことに気づけるようにするため
  function flashWrongBucket(bucketId) {
    // 固定バーが出ているときは、バーのボタンも、同じように揺らす(こちらは、必ず画面内にある)
    const barBtn = getBucketBarChip(bucketId);
    if (barBtn) {
      const titleEl = barBtn.querySelector('.bucket-bar-chip-title');
      clearTimeout(barBtn._wrongTimer);
      barBtn.classList.remove('wrong-flash');
      void barBtn.offsetWidth;
      barBtn.classList.add('wrong-flash');
      titleEl.textContent = '✕ 違います';
      barBtn._wrongTimer = setTimeout(() => {
        barBtn.classList.remove('wrong-flash');
        titleEl.textContent = barBtn.dataset.title;
      }, 1200);
    }

    const bucketEl = bucketElById(bucketId);
    if (!bucketEl) return;
    clearTimeout(bucketEl._wrongTimer);
    bucketEl.classList.remove('wrong-flash');
    bucketEl.querySelectorAll('.bucket-wrong-label').forEach(el => el.remove());
    void bucketEl.offsetWidth; // 連続で間違えたときも、アニメーションを最初から再生するため
    bucketEl.classList.add('wrong-flash');
    const label = makeEl('div', 'bucket-wrong-label', '✕ 違います');
    bucketEl.appendChild(label);
    bucketEl._wrongTimer = setTimeout(() => {
      bucketEl.classList.remove('wrong-flash');
      label.remove();
    }, 1200);
  }

  async function handleAnswer(selectedId, bucketId) {
    const result = judgeAnswer(currentQuestions, sortedIds, selectedId, bucketId);
    if (!result) return;
    // バケツを先に選んでいた(バケツ→カード)か。カードを先に選んでいた(カード→バケツ)ときは、バケツは選択されていない
    const bucketFirst = !!selectedBucketId;
    const { question, isCorrect, incorrectMessage } = result;
    const questionId = question.id; // 同じ文言のカードの入れ替えがあると、選んだカードとは別のID
    const themeId = currentThemeId; // ログ保存を待つ間に、別のテーマへ移っても、解答したテーマで記録する
    // 1回目の解答か(このテーマを開いてから、このカードを、まだ間違えていない)。間違えたあとの「やり直し」の正解は、連続正解に数えない
    const isFirstTry = !wrongThisSession.has(questionId);
    const wasMastered = masteredIds.has(questionId);
    if (!isCorrect) wrongThisSession.add(questionId);

    if (isCorrect) {
      sortedIds.add(questionId);
      saveResumeState();   // 仕分けの途中経過を、覚えておく
      const bucketCardsEl = bucketCardsElById(bucketId);
      if (bucketCardsEl) {
        const chip = createSortedCard(question);
        bucketCardsEl.appendChild(chip);
        // 正解した、まさにその瞬間も、吹き出しで解説を表示する。
        // 「②バケツ→カード」で、連続してカードを入れている最中は、バケツの選択を維持したままにする。
        // ただし、入ったカードが画面の外にあり、固定バーが出ているときは、バーのそのバケツのボタンから出す
        // (そうしないと、解説が、画面の外に出て、読めない)
        const barBtn = getBucketBarChip(bucketId);
        const useBar = !!barBtn && bucketBarVisibleHeight() > 0 && !isVisibleAboveBar(chip);
        showCardExplanation(chip, questionId, question.explanation, selectedBucketId === bucketId, useBar ? barBtn : null);
      }
      // (バケツの選択は解除しない。続けて同じバケツに他のカードを入れられるようにするため)
      clearCardSelection();
    }

    // 通信を待たず、画面の更新はここで即座に行う
    renderDeck();

    if (!isCorrect) {
      flashWrongBucket(bucketId);
      // 不正解の場合、カードはデッキに残るが、renderDeck()で作り直されるため、
      // 吹き出しの表示は、renderDeck()の後に、あらためて行う
      const cardEl = document.querySelector(`.card[data-question-id="${questionId}"]`);
      if (cardEl) {
        // 選択は、カードかバケツの「どちらか1つだけ」にする。どちらも選択中だと、次にどこを押しても判定になってしまい、
        // 選択を外す操作ができなくなる(特に、画面に余白のないスマホで)。
        //   カード→バケツ: まだ正しい判断ができていないため、カードの選択(青い枠)を、そのまま維持する(別のバケツを押せば、判定)
        //   バケツ→カード: バケツの選択だけを残す(続けて他のカードを、そのバケツに入れられる)。カードは、選択しない
        if (!bucketFirst) {
          selectedQuestionId = questionId;
          selectedCardEl = cardEl;
          cardEl.classList.add('selected');
        }
        // 連続正解だったカードを間違えたときは、記録が戻ることを、短く伝える(1回目の間違いのときだけ)
        const hint = wasMastered && isFirstTry ? `\n※ ${streakLabel()}の記録が、0に戻りました。もう一度、確かめよう。` : '';
        showIncorrectExplanation(cardEl, incorrectMessage + hint);
      }
    }
    updateFocusUi();

    // ログイン済みユーザーのみ解答ログを保存(画面表示とは切り離し、裏側で行う)
    const user = await getCurrentUser();
    if (user) {
      const row = {
        user_id: user.id,
        theme_id: themeId,
        question_id: questionId,
        selected_bucket_id: bucketId,
        is_correct: isCorrect,
        is_first_try: isFirstTry
      };
      let { error: logError } = await supabaseClient.from('user_answer_logs').insert(row);
      // migration-progress.sql を流す前に、アプリを上げてしまった場合でも、解答の記録は、残す(1回目の印だけ、付かない)
      if (logError && /is_first_try/.test(logError.message || '')) {
        delete row.is_first_try;
        ({ error: logError } = await supabaseClient.from('user_answer_logs').insert(row));
      }
      if (logError) console.error('解答ログの保存に失敗しました:', logError);
      else if (themeId === currentThemeId) maybeShowFocusDone();   // 保存が終わってから、連続正解の数を取り直して、解き終わりの案内を出す
    } else {
      console.warn('未ログインのため、解答ログは保存されません。');
    }
  }

  // ── 7. 起動 ─────────────────────────────────────
  function setupEventListeners() {
    $('back-to-list-btn').addEventListener('click', showListView);
    window.addEventListener('popstate', onPopState);
    $('theme-bookmark-btn').addEventListener('click', toggleCurrentThemeBookmark);
    $('reset-progress-btn').addEventListener('click', resetThemeProgress);
    $('next-theme-btn').addEventListener('click', goToNextTheme);
    $('recommend-theme-btn').addEventListener('click', goToRecommendedTheme);
    $('redeem-code-btn').addEventListener('click', redeemCode);
    $('record-entry').addEventListener('click', showRecordView);
    $('record-back-btn').addEventListener('click', showListView);
    $('focus-switch').addEventListener('click', toggleFocus);

    // モード切替(問題画面では、そのテーマを読み込み直す。一覧画面では、次に開くときの初期モードを切り替えるだけ)
    $('mode-toggle-btn').addEventListener('click', () => {
      isViewMode = !isViewMode;
      updateModeBadges();
      if (currentThemeId) loadTheme(currentThemeId, { keepLock: true });
    });
    $('list-mode-toggle-btn').addEventListener('click', () => {
      isViewMode = !isViewMode;
      updateModeBadges();
    });

    // シャッフル(問題画面では、通信せずに、メモリ上のバケツを並べ直す)
    $('shuffle-toggle-btn').addEventListener('click', () => {
      toggleShuffleSetting();
      clearBucketSelection(); // バケツを作り直すため、古い選択状態(DOM参照)は、念のためクリアする
      closeExplanationBubble(); // バケツの位置が変わるため、吹き出しも一緒に閉じる
      shuffledBucketOrder = null;   // シャッフルのボタンは、並べ直す
      if (currentBuckets.length) renderBuckets();
    });
    $('list-shuffle-toggle-btn').addEventListener('click', toggleShuffleSetting);

    // 固定バーのボタンを押したときは、バケツ本体を押したときと同じ動きにする
    $('bucket-bar').addEventListener('click', e => {
      const btn = e.target.closest('.bucket-bar-chip');
      if (btn && !isViewMode) activateBucket(btn.dataset.bucketId);
    });
    // 固定バーのボタンにも、ドラッグ&ドロップで仕分けできるようにする(PC向け。バケツ本体と同じ動き)
    const bar = $('bucket-bar');
    const clearBarDragOver = () => bar.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
    bar.addEventListener('dragover', e => {
      const btn = e.target.closest('.bucket-bar-chip');
      if (!btn) return;
      e.preventDefault();
      clearBarDragOver();
      btn.classList.add('drag-over');
    });
    bar.addEventListener('dragleave', e => {
      const btn = e.target.closest('.bucket-bar-chip');
      if (btn && !btn.contains(e.relatedTarget)) btn.classList.remove('drag-over');
    });
    bar.addEventListener('drop', e => {
      const btn = e.target.closest('.bucket-bar-chip');
      if (!btn) return;
      e.preventDefault();
      clearBarDragOver();
      handleAnswer(e.dataTransfer.getData('text/plain'), btn.dataset.bucketId);
    });

    // 画面の向きや幅が変わると、バーの高さも変わるので、判定の基準を取り直す
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!$('bucket-bar').hidden) setupBucketBarObserver();
      }, 150);
    });

    // カード・バケツ以外の何もない場所をタップしたら、選択中の状態をまとめて解除する
    // 文字を選ぶためにドラッグして、吹き出しの外でマウスを離したときも、ここへ「何もない場所のクリック」として届く。
    // マウスを動かしながら押した(ドラッグした)ときは、何もしない(解説が閉じて、選んだ文字が消えるのを防ぐ)
    let downX = 0, downY = 0;
    document.addEventListener('mousedown', e => { downX = e.clientX; downY = e.clientY; }, true);
    document.addEventListener('click', e => {
      if (canSelectText() && Math.hypot(e.clientX - downX, e.clientY - downY) > 4) return;
      if (e.target.closest('.card') || e.target.closest('.bucket')) return;
      // 固定バー(ボタンと、そこから出た吹き出し)は、バケツと同じ扱い。ここで選択を解除してはいけない
      if (e.target.closest('.bucket-bar') || e.target.closest('.explanation-bubble-wrap')) return;
      clearCardSelection();
      clearBucketSelection();
      closeExplanationBubble();
    });
  }

  if (STORES_PRODUCT_URL) $('lock-store-link').href = STORES_PRODUCT_URL;
  else $('lock-store-link').hidden = true;
  $('lock-login-btn').innerHTML = GOOGLE_LOGIN_BUTTON_HTML;
  $('lock-login-btn').addEventListener('click', startGoogleLogin);
  setupEventListeners();
  setupListFilters();
  setupCategoryFilter();
  setupSearch();
  setupMemo();
  setupTip();
  updateSortButtons();
  updateModeBadges();
  updateShuffleToggleButton();
  loadAnnouncement();
  startAuthTokenCleanup();
  initListView().then(resumeThemeAfterLogin).then(opened => { if (!opened) return resumeAfterReload(); }).then(syncHistoryAtBoot);
