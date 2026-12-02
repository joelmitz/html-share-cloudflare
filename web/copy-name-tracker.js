// ── [data-copy] 要素への自前 click リスナー登録を観測する ──────────────────
// ページ独自の <script> が一部の [data-copy] ボタンだけに addEventListener('click', ...) を
// 登録している場合でも、未処理ボタンを残さず、かつ処理済みボタンへの二重登録を防ぐため、
// 最初の <script> より前で click 登録済みの [data-copy] 要素を WeakSet に記録する。
//
// ⚠️ このファイルは src/bundle.ts がインライン埋め込みする。
//    ここに body・script の閉じタグを文字どおり書かないこと。
(() => {
  const key = Symbol.for('html-share.copy-tracker');
  if (globalThis[key]) return;
  if (
    typeof EventTarget !== 'function'
    || !EventTarget.prototype
    || typeof EventTarget.prototype.addEventListener !== 'function'
  ) {
    return;
  }
  const orig = EventTarget.prototype.addEventListener;
  const bound = new WeakSet();
  globalThis[key] = { orig, bound };
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === 'click' && this && typeof this.hasAttribute === 'function' && this.hasAttribute('data-copy')) {
      bound.add(this);
    }
    return orig.call(this, type, listener, options);
  };
})();
