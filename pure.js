// ヨコトキ  純粋なロジック
// 画面(document)にも通信(supabase)にも触れない関数だけを置く。app.js より先に読み込む。
// tests/unit.test.js が、このファイルをそのまま読み込んで検査する。

  // Fisher-Yatesアルゴリズムで配列をシャッフルする(この配列自体を並べ替える)
  function shuffleArray(array, random = Math.random) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
  }

  // 周回数 = 回答回数 ÷ カード枚数。カード枚数が不明(0)のときは、回答回数そのものを使う
  function getRounds(t) {
    const attempts = t.attemptCount || 0;
    return t.questionCount > 0 ? attempts / t.questionCount : attempts;
  }

  // ── おすすめ(テーマ単位) ──
  // 苦手さ・間が空いた長さ・触れた回数の少なさ、の3つを0〜1の点数にして、合計(重みつき)が高いほど、おすすめ。
  // 重みや日数は、ここの数字を変えるだけで、調整できる
  const RECOMMEND_WEIGHTS = { weak: 0.5, stale: 0.3, fresh: 0.2 };   // 苦手さ 50% / 間が空いた長さ 30% / 触れた回数の少なさ 20%
  const RECOMMEND_STALE_DAYS = 21;       // 最後に解いてから、この日数で、「間が空いた長さ」は最大(頭打ち)
  const RECOMMEND_PRIOR_ANSWERS = 4;     // 回答が少ないうちは、正答率を中間(50%)に寄せる(4回答ぶんの重み)。たまたまの1回で、極端にならないように

  // 最後に回答した日から、何日たったか(日付をまたいだ数ではなく、経過した時間を24時間で割った、切り捨て)
  function daysSinceAnswered(lastAnsweredAt, now) {
    if (!lastAnsweredAt) return null;
    const ms = (now === undefined ? Date.now() : now) - new Date(lastAnsweredAt).getTime();
    return Math.max(0, Math.floor(ms / 86400000));
  }

  // おすすめが見る「正答率」と、その回答数。
  // 直近の正答率(1回目の解答だけ・新しい順に20件。user_theme_recent_accuracy)があれば、それを使う。やり直しの正解で高く見えず、苦手を克服したら、早く反映される。
  // ビューが、まだ無い・取れないとき(recentCount が未設定)は、これまで通り、累計の正答率で代用する。
  // 戻り値: { accuracy(0〜1、未挑戦はnull), count(その正答率の、もとになった回答数), recent(直近の正答率か) }
  function getRecommendAccuracy(t) {
    if (t.recentCount > 0 && t.recentAccuracy !== null && t.recentAccuracy !== undefined) {
      return { accuracy: t.recentAccuracy, count: t.recentCount, recent: true };
    }
    const attempts = t.attemptCount || 0;
    const accuracy = attempts > 0 && t.accuracy !== null && t.accuracy !== undefined ? t.accuracy : null;
    return { accuracy, count: accuracy === null ? 0 : attempts, recent: false };
  }

  // テーマ1つの、おすすめの点数。t: { accuracy(0〜1、未挑戦はnull), attemptCount, recentAccuracy, recentCount, lastAnsweredAt, questionCount }
  function getRecommendScore(t, now) {
    const { accuracy, count: attempts } = getRecommendAccuracy(t);
    // 未挑戦の苦手さは、「分からない」として、中間(0.5)に置く
    const smoothed = accuracy === null ? 0.5 : (accuracy * attempts + 0.5 * RECOMMEND_PRIOR_ANSWERS) / (attempts + RECOMMEND_PRIOR_ANSWERS);
    const weak = 1 - smoothed;
    const days = daysSinceAnswered(t.lastAnsweredAt, now);
    const stale = days === null ? 1 : Math.min(days / RECOMMEND_STALE_DAYS, 1);
    const fresh = 1 / (1 + getRounds(t));
    return RECOMMEND_WEIGHTS.weak * weak + RECOMMEND_WEIGHTS.stale * stale + RECOMMEND_WEIGHTS.fresh * fresh;
  }

  // おすすめの理由(一覧の右側・問題画面に出す短い文)
  // 一覧の右側は、スマホでは幅が足りないので、2行に分けて出す(1行目=何の正答率か、2行目=数字と、いつ解いたか)。
  // 戻り値: ['直近の正答率', '30%・6日前'] / ['未挑戦'](1行だけ)
  function getRecommendReasonParts(t, now) {
    const { accuracy, recent } = getRecommendAccuracy(t);
    if (accuracy === null) return ['未挑戦'];
    const days = daysSinceAnswered(t.lastAnsweredAt, now);
    const when = days === null ? '' : days === 0 ? '・今日' : `・${days}日前`;
    return [recent ? '直近の正答率' : '正答率', `${Math.round(accuracy * 100)}%${when}`];
  }
  function getRecommendReason(t, now) {
    return getRecommendReasonParts(t, now).join(' ');
  }

  // 開けないテーマ(未購入の、有料テーマ)か。おすすめでは、後回しにする(開けないテーマを、すすめても、意味がないため)
  function isLockedTheme(t, isPremium) {
    return !isPremium && t.isFreeTheme === false;
  }

  // 並べ替えモードごとの比較関数。一覧画面と「次へ」で同じ基準を使うため、1か所にまとめている。
  // 未挑戦のテーマは常に先頭。同順位のときは元のテーマ順を保つ(sortは安定ソート)
  // ctx: おすすめ('recommend')のときだけ使う { now(ミリ秒), isPremium }。点数が高い順。開けないテーマは、最後
  function getThemeComparator(mode, ctx = {}) {
    if (mode === 'recommend') {
      const cache = new Map();
      const scoreOf = t => { if (!cache.has(t)) cache.set(t, getRecommendScore(t, ctx.now)); return cache.get(t); };
      return (a, b) => {
        const la = isLockedTheme(a, ctx.isPremium), lb = isLockedTheme(b, ctx.isPremium);
        if (la !== lb) return la ? 1 : -1;
        return scoreOf(b) - scoreOf(a);
      };
    }
    if (mode === 'accuracy') {
      return (a, b) => {
        if (a.accuracy === null && b.accuracy === null) return 0;
        if (a.accuracy === null) return -1;
        if (b.accuracy === null) return 1;
        return a.accuracy - b.accuracy;
      };
    }
    if (mode === 'lastAnswered') {
      return (a, b) => {
        if (!a.lastAnsweredAt && !b.lastAnsweredAt) return 0;
        if (!a.lastAnsweredAt) return -1;
        if (!b.lastAnsweredAt) return 1;
        return new Date(a.lastAnsweredAt) - new Date(b.lastAnsweredAt);
      };
    }
    if (mode === 'mastery') {
      // 連続正解をめざすカードが多い順(集計が無いテーマは、最後)。同じ枚数なら、元のテーマ順
      const rem = t => { const m = getThemeMastery(t); return m ? m.remaining : -1; };
      return (a, b) => rem(b) - rem(a);
    }
    if (mode === 'round') {
      // 周回の未消化(いまの周で、まだ終えていないカード)が多い順(集計が無いテーマは、最後)。同じ枚数なら、元のテーマ順
      // ctx.roundLevel: 全体で、いま何回目を目指しているか(周回 - 1)。1周目なら0 → 「未着手」と同じ数になる
      const lv = ctx.roundLevel || 0;
      const rem = t => { const n = getThemeUnfinished(t, lv); return n === null ? -1 : n; };
      return (a, b) => rem(b) - rem(a);
    }
    return () => 0;
  }

  // ── カテゴリの絞り込み(複数選択) ──
  // カテゴリの並び順番号(sort_order)の十の位で、科目に分ける。
  //   0=憲法 / 1=行政法 / 2=民法 / 3=商法・会社法 / 4=基礎法学 / 5=基礎知識
  // 新しいカテゴリは、この決まりで番号を付ける(例: 民法を4つに分けるなら 21〜24)。
  const CATEGORY_GROUP_NAMES = { 0: '憲法', 1: '行政法', 2: '民法', 3: '商法・会社法', 4: '基礎法学', 5: '基礎知識' };

  function getCategoryGroupKey(category) {
    const n = Number(category && category.sort_order);
    return category && category.sort_order !== null && category.sort_order !== undefined && Number.isFinite(n) ? Math.floor(n / 10) : -1;
  }

  // 選択欄に出す、科目ごとのまとまり。categories: 並び順(sort_order)に並んだカテゴリ / themeCountById: { カテゴリID: テーマ数 }
  // 戻り値: [{ key, name, categories: [{ id, name, count }] }]。テーマが1つもないカテゴリは、出さない(消し忘れた空のカテゴリが、選択欄に出ないように)
  function buildCategoryGroups(categories, themeCountById) {
    const groups = [];
    (categories || []).forEach(c => {
      const count = (themeCountById && themeCountById[c.id]) || 0;
      if (count <= 0) return;
      const key = getCategoryGroupKey(c);
      let g = groups.find(x => x.key === key);
      if (!g) { g = { key, name: CATEGORY_GROUP_NAMES[key] || 'その他', categories: [] }; groups.push(g); }
      g.categories.push({ id: c.id, name: c.name, count });
    });
    return groups;
  }

  // 選んでいるカテゴリ(Set)の要約。何も選んでいないときは「すべて」。categories: 並び順のカテゴリ(名前の順番を、カテゴリ順にそろえる)
  //   全部選んでいるときも「すべて」。ほぼ全部(3つ以上選んでいて、外したのが2つまで)のときは「基礎知識を除く」のように、外したほうを出す
  function summarizeCategorySelection(selectedIds, categories) {
    const list = categories || [];
    const names = list.filter(c => selectedIds.has(c.id)).map(c => c.name);
    if (!names.length || names.length === list.length) return 'すべて';
    const excluded = list.filter(c => !selectedIds.has(c.id)).map(c => c.name);
    if (names.length >= 3 && excluded.length <= 2) return excluded.join('・') + 'を除く';
    return names.length === 1 ? names[0] : `${names[0]} ほか${names.length - 1}`;
  }

  // いま選べるカテゴリを、全部選んでいるか(全部選んでいるのは、何も選んでいないのと同じ「すべて」の扱い)
  function isAllCategoriesSelected(selectedIds, categories) {
    const list = categories || [];
    return list.length > 0 && list.every(c => selectedIds.has(c.id));
  }

  // まとまりの選択状態: 'all'(全部) / 'some'(一部) / 'none'(なし)
  function getGroupSelectionState(group, selectedIds) {
    const n = group.categories.filter(c => selectedIds.has(c.id)).length;
    return n === 0 ? 'none' : n === group.categories.length ? 'all' : 'some';
  }

  // カテゴリの絞り込みに合うか。何も選んでいないときは、すべて合う
  function matchesCategorySelection(categoryId, selectedIds) {
    return selectedIds.size === 0 || selectedIds.has(categoryId);
  }

  // 保存していた選択を、いま選べるカテゴリ(categories)だけに絞る(なくなったカテゴリが、残らないように)
  function normalizeCategorySelection(ids, categories) {
    const valid = new Set((categories || []).map(c => c.id));
    return new Set([...(ids || [])].filter(id => valid.has(id)));
  }

  // 並べ替え中の一覧を、カテゴリの見出しなしの1つの順番にするか(「次へ」などの順番と、そろえるため)。
  //   何も選んでいない(すべて)か、2つ以上選んでいるとき: する / 1つだけ選んでいるとき: しない / 並べ替えなし: しない
  function shouldMergeCategories(selectedCount, sortMode) {
    return sortMode !== 'none' && selectedCount !== 1;
  }

  // 「7/1に回答」のような、短い表示形式に整形する(未挑戦はnull)
  // テーマのポイント(文章)を、ブロックに分ける。戻り値は、次のどちらかの配列:
  //   { type: 'p', lines: [行, …] }         … 段落。改行1つ = 同じ段落の次の行(行間を詰める)/ 空行 = 段落の区切り(間をあける)
  //   { type: 'table', rows: [[セル, …], …] } … 表。rows[0]が見出し行。列の数は、いちばん多い行にそろえる(足りない分は、空のセル)
  // 表の書き方: 「|」で始まる行が連続している部分が、1つの表。「|訴え|傷の重さ|」のように、列を「|」で区切る(行末の「|」は、省略してもよい)。
  //   Markdown風の区切りの行(|---|---|)や、空のセルだけの行は、読み飛ばす。表の行が1行だけのときは、表にせず、ふつうの文字として出す。
  //   表の前後に空行がなくても、表と文章は、分けて扱う。空行で、表は終わる。
  //   { type: 'flow', nodes: [{ kind: 'q' | 'step', text, branches: [{ kind: 'exit', label, text } | { kind: 'go', label }] }] }
  //                                              … フローチャート。nodes は、上から下へ並ぶ枠(番号は、表示のときに、1から振る)
  // フローチャートの書き方: 「？」(半角の「?」でもよい)で始まる行が「質問の枠」、「■」で始まる行が「手順の枠」。
  //   枠の次の行に、答えを書く。「ラベル → 結果」は、そこで終わる枠(ラベルは、なくてもよい)/「ラベル ↓」(行末が「↓」)は、次の枠へ進む印。
  //   答えの行のない枠は、そのまま次の枠へ、矢印でつながる(一直線の手順)。枠も答えの行も、続けて書く。空行・ふつうの文・表の行で、フローは終わる。
  //   枠が1つで、答えの行もないときは、フローにせず、ふつうの文字として出す。
  //   { type: 'tree', root: { text, children: [{ text, children: […] }, …] } }
  //                                              … ツリー図(分類の木)。root が根、children が1段下の枝(さらに下の枝を、持てる)
  // ツリー図の書き方: 「◆」で始まる行が、木の根。そのあとの「-」(全角の「－」でもよい)で始まる行が、枝。「-」の数が、深さ(「-」=根の下、「--」=その下)。
  //   深さは、1段ずつしか進めない(「-」の次に「---」と書いても、「--」として扱う)。いちばん深くて6段(それより深くしても、6段)。
  //   空行・ふつうの文・表の行・フローの枠で、木は終わる。根だけで枝がないときは、木にせず、ふつうの文字として出す。
  //   { type: 'relation', layout: 'triangle' | 'chain' | 'hub', nodes: [人物の名前, …], arrows: [{ from, to, dotted, both, label }, …] }
  //                                              … 相関図。nodes の順番が、そのまま、型の上の位置になる。from・to は、nodes の番号(0から)。label は、**強調**を含む、元の文字
  // 相関図の書き方: 「◎相関図：型の名前」の行から始める(型は、「三角形」「横一列」「中心型」。半角の「:」でもよい)。
  //   そのあとに、人物の名前を、1行に1人ずつ書く。そのあとに、矢印の行を書く(人物と矢印の行は、混ぜてもよい)。
  //   矢印の行: 「人物 → 人物：ラベル」。矢印の記号は、「→」(実線・一方向)/「⇄」(実線・両方向)/「⇢」(点線・一方向)。
  //     半角の代用は、「->」「<->」「..>」(点線の両方向は「<..>」)。ラベル(「：」のあと)は、なくてもよい。ラベルの**強調**は、黄色のマーカーになる。
  //   位置: 三角形=3人(1人目が上、2人目が左下、3人目が右下)/ 横一列=2〜3人(左から右へ)/ 中心型=4〜5人(1人目が中心、残りは、左上から時計回り)。
  //   決まりを外れたら(人数・名前の長さ・矢印の数・知らない人物・同じ向きの矢印の重なりなど)、図にせず、書いたままの文字として出す(relationError に、理由を付ける)。
  //   相関図は、空行か、表の行・ツリーの根・フローの枠で終わる(人物の行は、ふつうの文と区別できないので、図のあとには、空行を入れる)。
  // 前後の空白は捨てる。文字は、そのまま(記号やHTMLらしい文字も、加工しない)
  function parseTipBlocks(text) {
    if (typeof text !== 'string') return [];
    const blocks = [];
    let lines = [];      // 作りかけの段落
    let tableLines = []; // 作りかけの表(「|」で始まる行)
    let flow = null;     // 作りかけのフロー { nodes, raw }
    let tree = null;     // 作りかけのツリー図 { root, stack, raw }
    let rel = null;      // 作りかけの相関図 { head, names, arrows, raw }
    const flushParagraph = () => { if (lines.length) { blocks.push({ type: 'p', lines }); lines = []; } };
    const flushFlow = () => {
      if (!flow) return;
      const f = flow; flow = null;
      if (f.nodes.length < 2 && !f.nodes[0].branches.length) { blocks.push({ type: 'p', lines: f.raw }); return; }   // 枠1つだけでは、フローにしない
      blocks.push({ type: 'flow', nodes: f.nodes });
    };
    const flushTree = () => {
      if (!tree) return;
      const t = tree; tree = null;
      if (!t.root.children.length) { blocks.push({ type: 'p', lines: t.raw }); return; }   // 根だけでは、木にしない
      blocks.push({ type: 'tree', root: t.root });
    };
    // ツリーの根の行(「◆」で始まり、中身がある)/ 枝の行(「-」の並びで始まり、そのあとに中身がある)
    const asTreeRoot = line => { const m = /^◆\s*(.*)$/.exec(line); return m && m[1] ? m[1] : null; };
    const asTreeNode = line => { const m = /^([-－−]+)\s*([^-－−\s].*)$/.exec(line); return m ? { depth: m[1].length, text: m[2] } : null; };
    // 枠の行(「？」「?」「■」で始まり、中身がある)
    const asNode = line => {
      const m = /^([？?■])\s*(.*)$/.exec(line);
      return m && m[2] ? { kind: m[1] === '■' ? 'step' : 'q', text: m[2], branches: [] } : null;
    };
    // 答えの行: 行末が「↓」→ 次へ進む / 「→」を含み、後ろに中身がある → そこで終わる
    const asBranch = line => {
      if (line.endsWith('↓')) return { kind: 'go', label: line.slice(0, -1).trim() };
      const m = /^(.*?)(?:→|->)\s*(.+)$/.exec(line);
      return m ? { kind: 'exit', label: m[1].trim(), text: m[2].trim() } : null;
    };
    const flushRelation = () => {
      if (!rel) return;
      const r = rel; rel = null;
      const built = buildRelationBlock(r.head, r.names, r.arrows);
      if (built.block) blocks.push(built.block);
      else blocks.push({ type: 'p', lines: r.raw, relationError: built.error });   // 決まりを外れたら、書いたままの文字
    };
    const flushTable = () => {
      if (!tableLines.length) return;
      const raw = tableLines; tableLines = [];
      const rows = [];
      raw.forEach(line => {
        let inner = line.slice(1);
        if (inner.endsWith('|')) inner = inner.slice(0, -1);
        const cells = inner.split('|').map(c => c.trim());
        if (cells.every(c => /^:?-{2,}:?$/.test(c))) return;   // 区切りの行(|---|---|)
        if (cells.every(c => c === '')) return;                  // 空のセルだけの行
        rows.push(cells);
      });
      if (rows.length < 2) { blocks.push({ type: 'p', lines: raw }); return; }   // 1行だけでは、表にしない
      const cols = Math.max(...rows.map(r => r.length));
      blocks.push({ type: 'table', rows: rows.map(r => r.concat(Array(cols - r.length).fill(''))) });
    };
    text.split(/\r\n|\r|\n/).forEach(raw => {
      const line = raw.trim();
      if (!line) { flushParagraph(); flushTable(); flushFlow(); flushTree(); flushRelation(); return; }
      if (line.startsWith('|')) { flushParagraph(); flushFlow(); flushTree(); flushRelation(); tableLines.push(line); return; }
      flushTable();
      const relHead = asRelationHead(line);
      if (relHead) {
        flushParagraph(); flushFlow(); flushTree(); flushRelation();
        rel = { head: relHead, names: [], arrows: [], raw: [line] };
        return;
      }
      if (rel) {
        // ツリーの根・フローの枠は、相関図を終わらせる。それ以外の行は、矢印の行か、人物の行
        if (!asTreeRoot(line) && !asNode(line)) {
          rel.raw.push(line);
          const arrow = asRelationArrow(line);
          if (arrow) rel.arrows.push(arrow); else rel.names.push(line);
          return;
        }
        flushRelation();
      }
      const rootText = asTreeRoot(line);
      if (rootText) {
        flushParagraph(); flushFlow(); flushTree();
        const root = { text: rootText, children: [] };
        tree = { root, stack: [{ depth: 0, node: root }], raw: [line] };
        return;
      }
      const treeNode = tree && asTreeNode(line);
      if (treeNode) {
        const top = tree.stack[tree.stack.length - 1];
        const depth = Math.min(treeNode.depth, top.depth + 1, 6);   // 1段ずつ。いちばん深くて6段
        while (tree.stack[tree.stack.length - 1].depth >= depth) tree.stack.pop();
        const child = { text: treeNode.text, children: [] };
        tree.stack[tree.stack.length - 1].node.children.push(child);
        tree.stack.push({ depth, node: child });
        return;
      }
      const node = asNode(line);
      if (node) {
        flushParagraph(); flushTree();
        if (!flow) flow = { nodes: [], raw: [] };
        flow.nodes.push(node); flow.raw.push(line);
        return;
      }
      const branch = flow && asBranch(line);
      if (branch) { flow.nodes[flow.nodes.length - 1].branches.push(branch); flow.raw.push(line); return; }
      flushFlow(); flushTree();
      lines.push(line);
    });
    flushParagraph(); flushTable(); flushFlow(); flushTree(); flushRelation();
    return blocks;
  }

  // ---- 相関図 ----
  const RELATION_LAYOUTS = { '三角形': { layout: 'triangle', min: 3, max: 3 }, '横一列': { layout: 'chain', min: 2, max: 3 }, '中心型': { layout: 'hub', min: 4, max: 5 } };
  const RELATION_MAX_ARROWS = 8;
  const RELATION_MAX_LABEL = 24;   // ラベルの長さ(強調の記号を除く)
  const asRelationHead = line => { const m = /^◎\s*相関図\s*[：:]\s*(\S+)\s*$/.exec(line); return m ? m[1] : null; };
  const RELATION_ARROW = /^(.+?)\s*(<\.\.>|<->|\.\.>|->|→|⇄|↔|⇢)\s*(.+?)\s*(?:[：:]\s*(.*))?$/;
  const RELATION_ARROW_KIND = { '→': [false, false], '->': [false, false], '⇄': [false, true], '↔': [false, true], '<->': [false, true], '⇢': [true, false], '..>': [true, false], '<..>': [true, true] };
  const asRelationArrow = line => {
    const m = RELATION_ARROW.exec(line);
    if (!m) return null;
    const [dotted, both] = RELATION_ARROW_KIND[m[2]];
    return { fromName: m[1].trim(), toName: m[3].trim(), dotted, both, label: (m[4] || '').trim() };
  };
  // 型・人物・矢印から、相関図のブロックを作る。決まりを外れたら { error: 理由 }
  function buildRelationBlock(head, names, rawArrows) {
    const spec = RELATION_LAYOUTS[head];
    if (!spec) return { error: `知らない型です(${head})。「三角形」「横一列」「中心型」のどれかにしてください` };
    if (names.length < spec.min || names.length > spec.max) return { error: `${head}は、人物が${spec.min === spec.max ? spec.min : spec.min + '〜' + spec.max}人です(いまは${names.length}人)` };
    if (new Set(names).size !== names.length) return { error: '同じ名前の人物が、2回あります' };
    const maxName = spec.layout === 'chain' && names.length === 3 ? 6 : 7;
    const longName = names.find(n => [...n].length > maxName);
    if (longName) return { error: `人物の名前が長すぎます(${longName}。${maxName}文字まで)` };
    if (!rawArrows.length) return { error: '矢印が、1本もありません' };
    if (rawArrows.length > RELATION_MAX_ARROWS) return { error: `矢印が多すぎます(${RELATION_MAX_ARROWS}本まで)` };
    const arrows = [];
    for (const a of rawArrows) {
      const from = names.indexOf(a.fromName), to = names.indexOf(a.toName);
      if (from < 0 || to < 0) return { error: `矢印の人物が、人物の一覧にありません(${from < 0 ? a.fromName : a.toName})` };
      if (from === to) return { error: `同じ人物への矢印です(${a.fromName})` };
      if ([...a.label.replace(/\*\*/g, '')].length > RELATION_MAX_LABEL) return { error: `矢印のラベルが長すぎます(${RELATION_MAX_LABEL}文字まで)` };
      arrows.push({ from, to, dotted: a.dotted, both: a.both, label: a.label });
    }
    // 同じ2人の間は、2本まで。2本のときは、逆向きの1本ずつ(両方向の矢印は、1本で足りる)
    const byPair = {};
    for (const a of arrows) { const k = Math.min(a.from, a.to) + '-' + Math.max(a.from, a.to); (byPair[k] = byPair[k] || []).push(a); }
    for (const list of Object.values(byPair)) {
      if (list.length > 2) return { error: '同じ2人の間の矢印が、3本以上あります(2本まで)' };
      if (list.length === 2 && (list[0].both || list[1].both || list[0].from === list[1].from)) return { error: '同じ2人の間に2本引くときは、向きが逆の矢印を1本ずつにしてください' };
    }
    // 中心型で、人物が4人のとき、向かい合う2人(左上と右下、右上と左下)は、中心の人物を通ってしまうので、矢印を引けない
    if (spec.layout === 'hub' && names.length === 5) {
      const opposite = a => { const d = Math.abs(a.from - a.to); return a.from > 0 && a.to > 0 && d === 2; };
      if (arrows.some(opposite)) return { error: '中心型で、向かい合う2人の間には、矢印を引けません(中心の人物を通ります)' };
    }
    return { block: { type: 'relation', layout: spec.layout, nodes: names.slice(), arrows } };
  }

  // ---- 相関図の配置(画面に描く前の、位置と大きさの計算。文字の幅は、全角を1・半角を0.58の目安で数える) ----
  const REL_W = 328, REL_NH = 34, REL_NAME_FS = 13.5, REL_LABEL_FS = 11.5, REL_LINE_H = 15, REL_ARC = 34, REL_PAIR = 12;
  const relClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const relCharW = (ch, fs) => { const c = ch.codePointAt(0); return fs * (c <= 0x7f ? 0.58 : (c >= 0xff61 && c <= 0xff9f) ? 0.5 : 1); };
  const relStrW = (str, fs) => { let w = 0; for (const ch of str) w += relCharW(ch, fs); return w; };
  const REL_NO_LINE_START = '、。，．）」』】！？!?ー,.)';
  // ラベルを、文字数で折り返す。chars: [{ ch, mark }]。最大3行(あふれる分は、最後の行を「…」で切る)
  function relWrap(chars, maxW, fs) {
    const lines = [[]]; let w = 0;
    for (const c of chars) {
      const cw = relCharW(c.ch, fs), cur = lines[lines.length - 1];
      if (cur.length && w + cw > maxW && !REL_NO_LINE_START.includes(c.ch)) { lines.push([]); w = 0; }
      lines[lines.length - 1].push(c); w += cw;
    }
    if (lines.length > 3) {
      const keep = lines.slice(0, 3), last = keep[2];
      while (last.length && relStrW(last.map(c => c.ch).join('') + '…', fs) > maxW) last.pop();
      last.push({ ch: '…', mark: false });
      return keep;
    }
    return lines;
  }
  // 人物の位置(中心)と、箱の幅。型ごとに決まった形
  function relPlaceNodes(layout, names) {
    const n = names.length, maxName = Math.max(...names.map(x => [...x].length));
    const need = relStrW('あ'.repeat(maxName), REL_NAME_FS) + 16;
    if (layout === 'triangle') { const nw = relClamp(need, 60, 92); return { nw, centers: [[164, 34], [nw / 2 + 6, 196], [REL_W - nw / 2 - 6, 196]] }; }
    if (layout === 'chain') {
      if (n === 2) { const nw = relClamp(need, 60, 100); return { nw, centers: [[nw / 2 + 12, 100], [REL_W - nw / 2 - 12, 100]] }; }
      const nw = relClamp(need, 56, 80); return { nw, centers: [[nw / 2 + 2, 100], [164, 100], [REL_W - nw / 2 - 2, 100]] };
    }
    const nw = relClamp(need, 60, 92), L = nw / 2 + 4, R = REL_W - nw / 2 - 4;   // 中心型: 1人目が中心。残りは、左上から時計回り
    const around = n === 4 ? [[L, 30], [R, 30], [164, 238]] : [[L, 30], [R, 30], [R, 234], [L, 234]];
    return { nw, centers: [[164, 132], ...around] };
  }
  // A→B の線を、法線方向に o だけずらしたとき、両端を「箱の縁の、gapA / gapB だけ外側」で止める。
  //   (中心どうしを結ぶ線の交点を、そのままずらすと、斜めの線では、箱の中や、箱から離れた所に刺さるため、ずらした線と箱の縁との交点を求める)
  function relSegment(A, B, hw, hh, o, gapA, gapB) {
    const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L;
    const exit = (cx, cy, vx, vy) => {   // 箱(中心 cx,cy)の中の点 (cx+o.x, cy+o.y) から、向き (vx,vy) へ進み、縁に出るまでの長さ
      const t = [];
      if (vx) t.push(((vx > 0 ? hw : -hw) - o[0]) / vx);
      if (vy) t.push(((vy > 0 ? hh : -hh) - o[1]) / vy);
      return Math.min(...t.filter(v => v >= 0));
    };
    const sA = exit(A[0], A[1], ux, uy) + gapA, sB = exit(B[0], B[1], -ux, -uy) + gapB;
    return [[A[0] + o[0] + ux * sA, A[1] + o[1] + uy * sA], [B[0] + o[0] - ux * sB, B[1] + o[1] - uy * sB]];
  }
  // 戻り値: { viewBox: [x, y, w, h], nodes: [{ name, cx, cy, w, h, root, fontSize }],
  //           arrows: [{ d, dotted, both }], labels: [{ cx, cy, w, h, lines: [{ text, y, marks: [{ x, w }] }] }] }
  function layoutRelation(block) {
    const names = block.nodes, { nw, centers } = relPlaceNodes(block.layout, names);
    const maxName = Math.max(...names.map(x => [...x].length));
    const fontSize = Math.min(REL_NAME_FS, (nw - 12) / maxName);
    const nodes = names.map((name, i) => ({ name, cx: centers[i][0], cy: centers[i][1], w: nw, h: REL_NH, root: i === 0, fontSize }));
    const pairKey = a => Math.min(a.from, a.to) + '-' + Math.max(a.from, a.to);
    const pairCount = {}; block.arrows.forEach(a => { pairCount[pairKey(a)] = (pairCount[pairKey(a)] || 0) + 1; });
    const arcSeen = { up: 0 };
    const skips = block.layout === 'chain' ? block.arrows.filter(a => Math.abs(a.from - a.to) === 2).length : 0;
    const arrows = [], labels = [];
    block.arrows.forEach(a => {
      const A = centers[a.from], B = centers[a.to];
      let d, mid, avail, side = [0, 0], below = false;
      if (block.layout === 'chain' && Math.abs(a.from - a.to) === 2) {   // 間の人物を飛び越える: 曲線(1本目は上、2本目は下)
        const down = arcSeen.up++ === 1, sgn = down ? 1 : -1, y0 = A[1] + sgn * (REL_NH / 2 + 3);
        // 両端が垂直に立つ曲線(3次): 矢じりが、人物の箱へ、まっすぐ向く。頂点は、y0 から REL_ARC だけ外側
        const p = [A[0], y0], q = [B[0], y0], hh = y0 + sgn * REL_ARC * 4 / 3;
        d = `M${p[0].toFixed(1)},${p[1].toFixed(1)} C${p[0].toFixed(1)},${hh.toFixed(1)} ${q[0].toFixed(1)},${hh.toFixed(1)} ${q[0].toFixed(1)},${q[1].toFixed(1)}`;
        mid = [(p[0] + q[0]) / 2, y0 + sgn * REL_ARC]; avail = 150;
      } else {
        let o = [0, 0];
        if (pairCount[pairKey(a)] === 2) {   // 同じ2人の間に、逆向きの2本: 平行にずらす。ラベルは、外側へ
          const lo = a.from < a.to ? A : B, hi = a.from < a.to ? B : A, L = Math.hypot(hi[0] - lo[0], hi[1] - lo[1]);
          const perp = [-(hi[1] - lo[1]) / L, (hi[0] - lo[0]) / L], sg = a.from < a.to ? 1 : -1;
          o = [perp[0] * REL_PAIR * sg, perp[1] * REL_PAIR * sg];
          side = [perp[0] * sg, perp[1] * sg];
        }
        const [p, q] = relSegment(A, B, nw / 2, REL_NH / 2, o, a.both ? 3 : 0, 3);
        d = `M${p[0].toFixed(1)},${p[1].toFixed(1)} L${q[0].toFixed(1)},${q[1].toFixed(1)}`;
        mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
        const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
        avail = Math.max(len - (side[0] || side[1] ? 12 : 44), 44);   // 線の上に札を置くときは、両端の矢じりが隠れないよう、線より短くする
        // 横一列で3人: 隣り合う人物の間は狭い。札は、箱の列の「下」に置く(矢印と矢じりを隠さない)。上下に曲線が2本あるときだけは、線の上に置く
        if (block.layout === 'chain' && names.length === 3 && skips < 2 && !(side[0] || side[1])) {
          below = true; avail = Math.min(Math.abs(centers[1][0] - centers[0][0]) - 16, 150);
        }
      }
      arrows.push({ d, dotted: a.dotted, both: a.both });
      if (a.label) {
        const chars = []; splitTipBold(a.label).forEach(seg => { for (const ch of seg.text) chars.push({ ch, mark: seg.bold }); });
        // 札の幅を決める。左右の端からはみ出すときは、端へ寄せると線に近づくので、札を細くして(折り返して)、収める
        let av = Math.min(avail, 150), lines, widths, w, h, rawCx, cx, cy;
        for (let tries = 0; tries < 8; tries++) {
          lines = relWrap(chars, av, REL_LABEL_FS);
          widths = lines.map(l => relStrW(l.map(c => c.ch).join(''), REL_LABEL_FS));
          w = Math.max(...widths) + 10; h = lines.length * REL_LINE_H + 6;
          // 逆向きの2本のラベルは、線の外側へ。札の角が線に触れないよう、法線方向の札の半分の広さ(+3px)だけ、中点から離す
          const off = (side[0] || side[1]) ? Math.abs(side[0]) * w / 2 + Math.abs(side[1]) * h / 2 + 3 : 0;
          rawCx = mid[0] + side[0] * off; cx = relClamp(rawCx, w / 2, REL_W - w / 2);
          cy = below ? A[1] + REL_NH / 2 + 5 + h / 2 : mid[1] + side[1] * off;
          if (Math.abs(cx - rawCx) < 0.5 || av <= 44) break;
          av = Math.max(44, av - Math.ceil(Math.abs(cx - rawCx) * 2) - 4);
        }
        labels.push({ cx, cy, w, h, lines: lines.map((l, i) => {
          const text = l.map(c => c.ch).join(''), x0 = cx - widths[i] / 2, marks = []; let x = x0, run = null;
          l.forEach(c => { const cw = relCharW(c.ch, REL_LABEL_FS); if (c.mark) { if (!run) run = { x, w: 0 }; run.w += cw; } else if (run) { marks.push(run); run = null; } x += cw; });
          if (run) marks.push(run);
          return { text, y: cy - h / 2 + 3 + REL_LINE_H * i + REL_LINE_H - 3.5, marks };
        }) });
      }
    });
    // 全体の範囲(上下は、描いたものに合わせる。左右は、いつも 0〜328)
    let top = Infinity, bottom = -Infinity;
    nodes.forEach(n => { top = Math.min(top, n.cy - n.h / 2); bottom = Math.max(bottom, n.cy + n.h / 2); });
    labels.forEach(l => { top = Math.min(top, l.cy - l.h / 2); bottom = Math.max(bottom, l.cy + l.h / 2); });
    arrows.forEach(a => { (a.d.match(/-?\d+(\.\d+)?,-?\d+(\.\d+)?/g) || []).forEach(pt => { const y = +pt.split(',')[1]; top = Math.min(top, y); bottom = Math.max(bottom, y); }); });
    top = Math.floor(top - 6); bottom = Math.ceil(bottom + 6);
    return { viewBox: [0, top, REL_W, bottom - top], nodes, arrows, labels };
  }

  // フローチャートの枠の番号: 1〜20は、丸数字(①〜⑳)。それより大きい数は、ふつうの数字
  function circledNumber(n) {
    return Number.isInteger(n) && n >= 1 && n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : String(n);
  }

  // ポイント・メモの1行を、「ふつうの文字」と「太字(強調)」に分ける: **で囲んだ部分が、太字。
  //   閉じていない**(奇数個)は、太字にせず、そのまま文字として残す。空の太字(****)は、捨てる。結果の文字を、足し合わせると、元の行から、囲みの記号(**)を除いたものになる
  function splitTipBold(line) {
    if (typeof line !== 'string' || !line) return [];
    const parts = line.split('**');
    if (parts.length % 2 === 0) {   // **が奇数個: 最後の**は、閉じていないので、文字のまま戻す
      const last = parts.pop();
      parts[parts.length - 1] += '**' + last;
    }
    const out = [];
    parts.forEach((text, i) => { if (text) out.push({ text, bold: i % 2 === 1 }); });
    return out;
  }

  // メモの「強調」ボタン: 選んだ範囲を、**で囲む。すでに囲んであれば、外す(押すたびに、入れ替わる)。
  //   戻り値: { text, start, end } = 新しい全文と、選び直す範囲。選んだ文字がない(空・空白だけ)ときは null
  //   複数行を選んだときは、行ごとに囲む(表示は、1行ずつ強調を見るため)。行頭・行末の空白は、囲みの外に出す。
  //   選んだ範囲の中に、すでに**があるときは、いったん取り除いて、囲み直す(**の数が、ずれないように)
  function toggleMemoEmphasis(text, start, end) {
    const src = String(text == null ? '' : text);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    start = Math.max(0, Math.min(start, src.length));
    end = Math.max(0, Math.min(end, src.length));
    if (start > end) { const t = start; start = end; end = t; }
    if (start === end) return null;
    const sel = src.slice(start, end);
    if (!sel.trim()) return null;
    // 囲みの中身だけを選んでいる(すぐ外側に**がある)→ 外側の**を外す
    if (start >= 2 && !sel.includes('**') && src.slice(start - 2, start) === '**' && src.slice(end, end + 2) === '**') {
      return { text: src.slice(0, start - 2) + sel + src.slice(end + 2), start: start - 2, end: end - 2 };
    }
    const lines = sel.split('\n');
    const isWrapped = l => { const t = l.trim(); return t.length > 4 && t.startsWith('**') && t.endsWith('**') && !t.slice(2, -2).includes('**'); };
    const allWrapped = lines.filter(l => l.trim()).every(isWrapped);   // 選んだ行が、すべて囲んである → 外す
    const out = lines.map(l => {
      const t = l.trim();
      if (!t) return l;
      const lead = l.slice(0, l.indexOf(t));
      const trail = l.slice(lead.length + t.length);
      if (allWrapped) return lead + t.slice(2, -2) + trail;
      const core = t.split('**').join('');
      return core ? lead + '**' + core + '**' + trail : lead + trail;
    });
    const joined = out.join('\n');
    return { text: src.slice(0, start) + joined + src.slice(end), start, end: start + joined.length };
  }

  function formatLastAnsweredAt(isoString) {
    if (!isoString) return '未挑戦';
    const d = new Date(isoString);
    const yy = String(d.getFullYear()).slice(-2);
    return `${yy}/${d.getMonth() + 1}/${d.getDate()}に回答`;
  }

  // 固定バーのボタンの列数(バケツ3つ以下はその数、6つまでは3列、7つ以上は4列)
  function getBucketBarColumns(bucketCount) {
    return bucketCount <= 3 ? bucketCount : bucketCount <= 6 ? 3 : 4;
  }

  // カードの文言の比較用(前後の空白は無視する)
  function sameCardText(a, b) {
    return a.card_text.trim() === b.card_text.trim();
  }

  // 「このカードを、このバケツに入れた」ときの正誤を判定する。
  //   questions: そのテーマの全カード / sortedIds: 仕分け済みのカードIDのSet
  // 戻り値: { question, isCorrect, incorrectMessage }。カードが見つからなければnull。
  //   question: 実際に判定の対象になったカード(下記の入れ替えがあると、選んだカードとは別のカードになる)
  //   incorrectMessage: 不正解のときに見せる文(正解のときはnull)
  function judgeAnswer(questions, sortedIds, questionId, bucketId) {
    let question = questions.find(q => q.id === questionId);
    if (!question) return null;

    // 同じ文言のカードが複数ある場合(例: 「有権者の50分の1」が議員の解職請求用と長の解職請求用で
    // 2枚ある)、画面上は見分けがつかない。選んだカード自身が不正解でも、同じ文言で
    // 「このバケツが正解」の未仕分けカードが残っていれば、そちらを使って判定する。
    // (解説・解答ログも、実際に正解扱いにしたカードのものになる)
    if (question.answer_bucket_id !== bucketId) {
      const target = question;
      const sameTextCard = questions.find(q =>
        q.id !== target.id &&
        !sortedIds.has(q.id) &&
        sameCardText(q, target) &&
        q.answer_bucket_id === bucketId
      );
      if (sameTextCard) question = sameTextCard;
    }

    if (question.answer_bucket_id === bucketId) {
      return { question, isCorrect: true, incorrectMessage: null };
    }

    // 同じ文言のカードがこのテーマに2枚以上あるときは、どのカードをタップしたかで解説が
    // 変わってしまうため、カード固有の解説ではなく、共通の文を表示する
    const sameTextCards = questions.filter(q => q.id !== question.id && sameCardText(q, question));
    // 同じ文言のカードが、すでにこのバケツに仕分け済みの場合(例: 2枚目を同じバケツに入れようとした)は、
    // 「入りません」ではなく「すでに入っています」と伝える
    const alreadyInBucket = sameTextCards.some(q => sortedIds.has(q.id) && q.answer_bucket_id === bucketId);

    let incorrectMessage = question.explanation;
    if (alreadyInBucket) {
      incorrectMessage = `「${question.card_text.trim()}」は、すでにこのバケツに入っています。このカードは、別のバケツに入ります。`;
    } else if (sameTextCards.length > 0) {
      incorrectMessage = `「${question.card_text.trim()}」は、このバケツには入りません。`;
    }
    return { question, isCorrect: false, incorrectMessage };
  }
  // 検索欄の文字を、キーワードの配列にする。半角・全角のスペースで区切り、1文字の語は捨て、重複を除く。
  // 1語あたり50文字まで、最大5語(DB側の search_themes と同じ上限)。
  function parseSearchKeywords(text) {
    const words = String(text || '').split(/[\s\u3000]+/)
      .filter(w => [...w].length >= 2 && [...w].length <= 50);
    return [...new Set(words)].slice(0, 5);
  }

  // ヒットの内訳を、一覧に出す1行の文にする(カードの答えとなるバケツ名は、出さない)
  function formatSearchHit(hit) {
    const parts = [];
    if (hit.title_hit) parts.push('テーマ名');
    if (hit.bucket_hits) parts.push(`バケツ${hit.bucket_hits}`);
    if (hit.card_hits) parts.push(`カード${hit.card_hits}`);
    if (hit.explanation_hits) parts.push(`解説${hit.explanation_hits}`);
    if (hit.tip_hit) parts.push('ポイント');
    if (hit.memo_hit) parts.push('メモ');
    return parts.length ? 'ヒット: ' + parts.join('・') : '';
  }
  // 日付(date型の 'YYYY-MM-DD')を、「2026年11月15日」の形にする。日付として正しくないもの(空・2月30日など)は、'' を返す
  function parseDateOnly(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof value === 'string' ? value : '');
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    const t = new Date(Date.UTC(y, mo - 1, d));
    if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
    return { y, mo, d, days: Math.round(t.getTime() / 86400000) };
  }
  function formatThemeDate(value) {
    const p = parseDateOnly(value);
    return p ? `${p.y}年${p.mo}月${p.d}日` : '';
  }
  // 一覧に出す印: 'new'(登録日から days 日以内) / 'updated'(更新日から days 日以内) / ''(なし)
  //   登録日が新しいテーマは、更新日があっても 'new'。未来の日付(入力ミス)や、空・不正な日付は、印を出さない。
  //   today: 'YYYY-MM-DD'(今日)
  function getThemeBadge(createdOn, updatedOn, today, days) {
    const limit = days == null ? 14 : days;
    const t = parseDateOnly(today);
    if (!t) return '';
    const within = v => { const p = parseDateOnly(v); return !!p && t.days - p.days >= 0 && t.days - p.days < limit; };
    if (within(createdOn)) return 'new';
    if (within(updatedOn)) return 'updated';
    return '';
  }
  // 「間違いの報告」のGoogleフォームを開くリンクを作る。テーマ名とテーマIDが、フォームに入力済みの状態で開く。
  //   formUrl: フォームのURL(.../viewform)。Googleフォーム以外のURLや、空のときは、'' を返す(=リンクを出さない)
  //   nameEntry / idEntry: フォームの「事前入力したURL」にある、質問ごとの番号(entry.数字)
  function buildReportUrl(formUrl, nameEntry, idEntry, themeName, themeId) {
    if (typeof formUrl !== 'string' || !/^https:\/\/docs\.google\.com\/forms\/d\/e\/[A-Za-z0-9_-]+\/viewform$/.test(formUrl)) return '';
    if (!/^entry\.\d+$/.test(nameEntry || '') || !/^entry\.\d+$/.test(idEntry || '')) return '';
    const enc = v => encodeURIComponent(String(v == null ? '' : v));
    return `${formUrl}?usp=pp_url&${nameEntry}=${enc(themeName)}&${idEntry}=${enc(themeId)}`;
  }
  // メモの文章を、「ふつうの文字」と「リンク」の並びに分ける。
  // リンクにするのは、http:// か https:// で始まるURLだけ(javascript: などは、リンクにしない)。
  // URLに使える文字は、半角の英数字と記号だけ。日本語の文章がURLのすぐ後ろに続いても、そこでURLは終わる
  // (URLに日本語を含めたいときは、ブラウザからコピーした、%で書かれた形で貼る)。
  // 文末の「.」「,」「)」などは、URLに含めない(ただし、(  )が対になっているURLは、そのまま)。
  function splitMemoLinks(text) {
    const source = String(text || '');
    const parts = [];
    const re = /https?:\/\/[A-Za-z0-9\-._~:\/?#\[\]@!$&'()*+,;=%]+/gi;
    const count = (str, ch) => str.split(ch).length - 1;
    let last = 0;
    let m;
    while ((m = re.exec(source)) !== null) {
      let url = m[0];
      for (;;) {
        const c = url[url.length - 1];
        if (/[.,;:!?'*]/.test(c)) url = url.slice(0, -1);
        else if (c === ')' && count(url, '(') < count(url, ')')) url = url.slice(0, -1);
        else if (c === ']' && count(url, '[') < count(url, ']')) url = url.slice(0, -1);
        else break;
      }
      if (url.replace(/^https?:\/\//i, '') === '') { re.lastIndex = m.index + 1; continue; } // 「https://」だけは、リンクにしない
      if (m.index > last) parts.push({ type: 'text', value: source.slice(last, m.index) });
      parts.push({ type: 'link', value: url, href: url });
      last = m.index + url.length;
      re.lastIndex = last; // 削った末尾の文字は、ふつうの文字として、続きを探す
    }
    if (last < source.length) parts.push({ type: 'text', value: source.slice(last) });
    return parts;
  }

  // ── 学習の記録(連続正解・周回・学習日数) ──
  // 何回連続で正解したカードを「連続正解のカード」とするか。画面の文言(「2連続正解」など)も、この数から作る。
  // 3回にしたいときは、この1か所を変えるだけ(DBの変更は、要らない。DBには、この数を、そのつど渡している)
  const STREAK_TARGET = 2;
  function streakLabel(target) { return `${target === undefined ? STREAK_TARGET : target}連続正解`; }

  const WEEKDAY_LABELS = ['月', '火', '水', '木', '金', '土', '日'];

  // 正解した回数ごとの枚数({"0": 3, "2": 5})を、いくつかのテーマぶん、足し合わせる。null・壊れた値は、無視する
  function mergePassCounts(list) {
    const out = {};
    (list || []).forEach(pc => {
      if (!pc || typeof pc !== 'object') return;
      Object.keys(pc).forEach(k => {
        const level = Number(k), cnt = Number(pc[k]);
        if (!Number.isInteger(level) || level < 0 || !(cnt > 0)) return;
        out[level] = (out[level] || 0) + cnt;
      });
    });
    return out;
  }

  // 周回: 全カードのうち、ROUND_COVERAGE(95%)以上のカードを n 回以上、正解したら、n周完了。いまは、(n+1)周目で、その進み具合は、「(n+1)回以上、正解したカード」の割合。
  // 「全部」ではなく「ほぼ全部」にしているのは、1つのテーマの成績のリセットや、新しいカードの追加で、周回の数字が、大きく動かないようにするため。
  // 戻り値: { round(いま何周目か), doneCards(今の周を終えたカード), totalCards, percent(0〜94。95%に届いたら、次の周に進むので、100にはならない) } / カードがなければ null
  const ROUND_COVERAGE = 0.95;
  function getRoundProgress(passCounts, coverage = ROUND_COVERAGE) {
    const levels = Object.keys(passCounts || {}).map(Number).filter(k => passCounts[k] > 0).sort((a, b) => a - b);
    if (!levels.length) return null;
    const total = levels.reduce((s, k) => s + passCounts[k], 0);
    const need = Math.min(Math.max(Math.ceil(total * coverage), 1), total);   // 周を終えたと数えるのに、必要な枚数
    const atLeast = lv => levels.reduce((s, k) => s + (k >= lv ? passCounts[k] : 0), 0);   // lv 回以上、正解したカードの枚数
    let n = 0;
    for (const lv of levels) { if (lv > n && atLeast(lv) >= need) n = lv; }   // 必要な枚数が、n 回以上は、正解している
    const done = atLeast(n + 1);
    return { round: n + 1, doneCards: done, totalCards: total, percent: Math.floor(done * 100 / total) };
  }

  // 周回の、補足の文(「1周目を、終えました」など)。rule: 周と数える決まり(記録画面に、小さく出す)
  function describeRound(progress) {
    if (!progress) return null;
    return {
      note: progress.round > 1 ? `${progress.round - 1}周目を、終えました` : '1周目の途中です',
      detail: `${progress.round}回以上解いたカード ${progress.doneCards.toLocaleString('en-US')} / ${progress.totalCards.toLocaleString('en-US')}枚`,
      rule: `周回数は目安です(全カードの${Math.round(ROUND_COVERAGE * 100)}%以上を正解すると、1周と数えます)`
    };
  }

  // テーマ1つの、連続正解の状況。t: { cardCount, answeredCards, masteredCards }(まだ集計が届いていないときは、null)
  function getThemeMastery(t) {
    if (!t || !(t.cardCount > 0)) return null;
    const mastered = Math.min(t.masteredCards || 0, t.cardCount);
    return { total: t.cardCount, mastered, remaining: t.cardCount - mastered, complete: mastered >= t.cardCount };
  }

  // 全体の内訳: 連続正解 / 学習中(解答したが、まだ) / 未着手(一度も解答していない)
  function classifyCards(themes) {
    const out = { total: 0, mastered: 0, learning: 0, untouched: 0 };
    (themes || []).forEach(t => {
      const m = getThemeMastery(t);
      if (!m) return;
      const answered = Math.min(t.answeredCards || 0, m.total);
      out.total += m.total;
      out.mastered += m.mastered;
      out.learning += Math.max(answered - m.mastered, 0);
      out.untouched += m.total - answered;
    });
    return out;
  }

  // 「連続正解をめざすカードが、いちばん多いテーマ」。開けないテーマ・いま開いているテーマ(exclude)・残りが0のテーマは、選ばない。同じ枚数なら、先に並んでいるほう
  function pickMostRemainingTheme(themes, opts = {}) {
    let best = null, bestRemaining = 0;
    (themes || []).forEach(t => {
      if (t.id === opts.exclude || isLockedTheme(t, opts.isPremium)) return;
      const m = getThemeMastery(t);
      if (m && m.remaining > bestRemaining) { best = t; bestRemaining = m.remaining; }
    });
    return best;
  }

  // 科目(憲法・行政法・民法…)ごとの周回。themes: 集計を載せたテーマ(passCounts, cardCount, category_id) / categories: カテゴリ(sort_order つき)
  // locked: 開けない(有料の)テーマが、その科目に、含まれるか。progress: 解ける範囲の周回(解けるカードが無いときは null)
  function summarizeProgressByGroup(themes, categories, isPremium) {
    const catById = {};
    (categories || []).forEach(c => { catById[c.id] = c; });
    const groups = new Map();
    (themes || []).forEach(t => {
      const c = catById[t.category_id];
      if (!c) return;
      const key = getCategoryGroupKey(c);
      let g = groups.get(key);
      if (!g) { g = { key, name: CATEGORY_GROUP_NAMES[key] || 'その他', lists: [], locked: false }; groups.set(key, g); }
      if (t.passCounts) g.lists.push(t.passCounts);
      if (isLockedTheme(t, isPremium)) g.locked = true;
    });
    return [...groups.values()].sort((a, b) => a.key - b.key)
      .map(g => ({ key: g.key, name: g.name, locked: g.locked, progress: getRoundProgress(mergePassCounts(g.lists)) }));
  }

  // 'YYYY-MM-DD' に、日数を足す(日付だけの計算。端末の時刻・夏時間の影響を受けない)
  function addDays(dateStr, days) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + days));
    const p = n => String(n).padStart(2, '0');
    return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
  }
  // 月曜日(0)〜日曜日(6)
  function weekdayIndex(dateStr) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  }

  // 日ごとの解答数(rows: [{ day: 'YYYY-MM-DD', cnt }])から、今日・昨日・今週(月曜はじまり)の学習日数を作る
  function getActivitySummary(rows, todayStr) {
    const counts = {};
    (rows || []).forEach(r => { counts[r.day] = (counts[r.day] || 0) + Number(r.cnt || 0); });
    const monday = addDays(todayStr, -weekdayIndex(todayStr));
    const week = WEEKDAY_LABELS.map((label, i) => {
      const date = addDays(monday, i);
      const count = counts[date] || 0;
      return { label, date, count, studied: count > 0 };
    });
    return {
      today: counts[todayStr] || 0,
      yesterday: counts[addDays(todayStr, -1)] || 0,
      week,
      weekStudied: week.filter(d => d.studied).length,
      studiedNames: week.filter(d => d.studied).map(d => d.label)
    };
  }

  // Xに添える文面
  function buildShareText(progress) {
    const head = progress ? `${progress.round}周目 ${progress.percent}%まで進みました。` : 'ヨコトキで、行政書士試験の勉強をしています。';
    return `${head}\n#行政書士 #行政書士試験 #ヨコトキ`;
  }

  // 連続正解のカードの、テーマ一覧の表示。集計が無い(null)ときは、出さない
  function formatMasteryPill(t) {
    const m = getThemeMastery(t);
    if (!m) return null;
    return m.complete ? { text: `✓ ${m.total}/${m.total} すべて`, complete: true } : { text: `${streakLabel()} ${m.mastered}/${m.total}`, complete: false };
  }

  // 連続正解のカードを、取りのぞく(「連続正解をめざすカードだけ解く」)。streaks: { カードID: 連続正解の数 }(解答のないカードは、無い)
  function getMasteredIds(streaks, target) {
    const need = Math.max(target === undefined ? STREAK_TARGET : target, 1);
    const out = new Set();
    Object.keys(streaks || {}).forEach(id => { if (streaks[id] >= need) out.add(id); });
    return out;
  }

  // 一度も解答していないカード(未着手)の枚数。解けるカードのうち、解答のあるカードを引いた数
  function getThemeUntouched(t) {
    if (!t || !(t.cardCount > 0)) return 0;
    return Math.max(t.cardCount - Math.min(t.answeredCards || 0, t.cardCount), 0);
  }

  // 周回の未消化: いまの周(level+1 回目)で、まだ終えていないカードの枚数 = 正解が level 回以下のカード。集計が無いテーマは null
  function getThemeUnfinished(t, level) {
    if (!t || !t.passCounts || !(t.cardCount > 0)) return null;
    const lv = Math.max(Number(level) || 0, 0);
    let n = 0;
    Object.keys(t.passCounts).forEach(k => { if (Number(k) <= lv) n += Number(t.passCounts[k]) || 0; });
    return Math.min(n, t.cardCount);
  }

  // 一覧に出す「未着手 ◯枚」。0枚のテーマ・集計のないテーマは、出さない
  function formatUntouchedPill(t) {
    const n = getThemeUntouched(t);
    return n > 0 ? { text: `未着手 ${n}枚` } : null;
  }

  // 「未着手のカードが、いちばん多いテーマ」。一部だけ解いたテーマも、残りの未着手の枚数で比べる。
  // 開けないテーマ・いま開いているテーマ(exclude)・0枚のテーマは、選ばない。同じ枚数なら、先に並んでいるほう
  function pickMostUntouchedTheme(themes, opts = {}) {
    let best = null, bestN = 0;
    (themes || []).forEach(t => {
      if (t.id === opts.exclude || isLockedTheme(t, opts.isPremium)) return;
      const n = getThemeUntouched(t);
      if (n > bestN) { best = t; bestN = n; }
    });
    return best;
  }

  // 解答のあるカード(user_card_progress に行があるカード)を除いた、未着手のカードのID
  function getUntouchedIds(questionIds, answeredIds) {
    const answered = new Set(answeredIds || []);
    return new Set((questionIds || []).filter(id => !answered.has(id)));
  }
