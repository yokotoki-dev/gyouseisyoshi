// LP(/)の、入口の振り分け。<head> で読み込み、画面が出る前に動かす(LPが一瞬見えるのを防ぐ)。
//  1. ログインの戻り(?code= / #access_token= など)が、/ に戻ってきたら、そのまま /app/ へ渡す
//     (SupabaseのSite URLが、まだ / のままでも、ログインが途切れないための保険)
//  2. すでにログイン済みの人は、LPを見ずに /app/ へ移す。ただし、サイトの中(アプリの下のリンク、使い方の「トップ」など)から来たときは、LPを見せる。
//     (?lp=1 を付けても、LPを見られる)
(function () {
  try {
    var q = location.search, h = location.hash;
    if (/[?&](code|error_description)=/.test(q) || /(access_token|refresh_token|error_description)=/.test(h)) {
      location.replace('app/' + q + h);
      return;
    }
    if (/[?&]lp=1(&|$)/.test(q)) return;
    // サイトの中から来た(前のページが、同じサイト)なら、見たくて来たので、移さない。外から来た(ブックマーク、Xのリンクなど)ときだけ、移す
    if (document.referrer && new URL(document.referrer).origin === location.origin) return;
    // Supabase が、ログイン状態を保存する場所(sb-〈プロジェクト識別子〉-auth-token)
    var raw = localStorage.getItem('sb-alrieisjlvvmlsocnjxw-auth-token');
    if (!raw) return;
    var s = JSON.parse(raw);
    if (s && (s.refresh_token || s.access_token)) location.replace('app/');
  } catch (e) { /* 保存領域が使えない・壊れているときは、LPをそのまま表示する */ }
})();
