// ── ローカルの置き場の「フォルダ名をコピー」ボタン ───────────────────────────
// ページに <button data-copy="フォルダ名">コピー</button> のような要素があるとき、
// クリックで値をクリップボードへコピーし、成功時のみラベルを「コピーしました」へ変える。
// 閲覧面は CSP の sandbox allow-scripts（opaque origin）で動作するため、
// navigator.clipboard.writeText が拒否された場合は document.execCommand('copy') へフォールバックし、
// その戻り値が true のときだけ成功表示にする（false・例外時は「コピーできませんでした」を表示する）。
//
// ⚠️ このファイルは src/bundle.ts が body 閉じタグの直前へインライン埋め込みする。
//    ここに body・script の閉じタグを文字どおり書かないこと。
(() => {
  const tracker = globalThis[Symbol.for('html-share.copy-tracker')];
  const bound = tracker && tracker.bound;
  const addClickListener = (el, fn) => {
    if (tracker && typeof tracker.orig === 'function') {
      tracker.orig.call(el, 'click', fn);
    } else {
      el.addEventListener('click', fn);
    }
  };
  document.querySelectorAll('[data-copy]').forEach((b) => {
    if (
      b.dataset.mbCopyBound === '1'
      || (bound && bound.has(b))
      || b.hasAttribute('data-copy-handled')
      || b.hasAttribute('onclick')
      || typeof b.onclick === 'function'
    ) {
      return;
    }
    b.dataset.mbCopyBound = '1';
    const orig = b.textContent;
    let timer = null;
    const flash = (label, state) => {
      if (timer !== null) clearTimeout(timer);
      b.dataset.copyState = state;
      b.textContent = label;
      timer = setTimeout(() => {
        b.textContent = orig;
        delete b.dataset.copyState;
        timer = null;
      }, 1600);
    };
    const done = () => flash('コピーしました', 'copied');
    const fail = () => flash('コピーできませんでした', 'failed');
    const fallback = (p) => {
      const ta = document.createElement('textarea');
      ta.value = p;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
      } catch {
        ok = false;
      } finally {
        if (ta.parentNode) ta.parentNode.removeChild(ta);
      }
      if (ok) done();
      else fail();
    };
    addClickListener(b, () => {
      if (bound && bound.has(b)) return;
      const p = b.getAttribute('data-copy');
      if (p === null) {
        fail();
        return;
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(p).then(done, () => fallback(p));
      } else {
        fallback(p);
      }
    });
  });
})();
