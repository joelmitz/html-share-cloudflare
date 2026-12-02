import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { bundleHtml } from '../src/bundle.js';

const COPY_NAME_JS = readFileSync(path.resolve('web/copy-name.js'), 'utf8');

interface MockTextarea {
  value: string;
  attributes: Record<string, string>;
  style: { cssText: string };
  parentNode: MockBody | null;
  selected: boolean;
  setAttribute: (name: string, value: string) => void;
  select: () => void;
}

interface MockBody {
  children: MockTextarea[];
  appendChild: (el: MockTextarea) => MockTextarea;
  removeChild: (el: MockTextarea) => MockTextarea;
}

interface MockButtonSpec {
  copyValue?: string | null;
  label?: string;
  attributes?: Record<string, string>;
  onclick?: (() => void) | null;
}

function createButton(spec: MockButtonSpec = {}) {
  const listeners: (() => void)[] = [];
  const attrs: Record<string, string> = { ...(spec.attributes ?? {}) };
  if (spec.copyValue !== null) {
    attrs['data-copy'] = spec.copyValue === undefined ? 'project-folder' : spec.copyValue;
  }
  const button = {
    textContent: spec.label ?? 'フォルダ名をコピー',
    dataset: {} as Record<string, string>,
    onclick: spec.onclick ?? null,
    getAttribute: (name: string) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
    hasAttribute: (name: string) => Object.hasOwn(attrs, name),
    addEventListener: (event: string, fn: () => void) => {
      if (event === 'click') listeners.push(fn);
    },
    clickCount: () => listeners.length,
    triggerClick: () => {
      for (const fn of listeners) fn();
    },
  };
  return button;
}

function createHarness(options: {
  copyValue?: string | null;
  buttons?: MockButtonSpec[];
  clipboardWrite?: ((text: string) => Promise<void>) | null;
  execCommand?: ((cmd: string) => boolean) | null;
}) {
  const buttons = (options.buttons ?? [{ copyValue: options.copyValue }]).map((spec) => createButton(spec));
  const body: MockBody = {
    children: [],
    appendChild(el) {
      el.parentNode = body;
      body.children.push(el);
      return el;
    },
    removeChild(el) {
      const index = body.children.indexOf(el);
      if (index >= 0) body.children.splice(index, 1);
      el.parentNode = null;
      return el;
    },
  };
  const createdTextareas: MockTextarea[] = [];
  const document = {
    body,
    querySelectorAll: (selector: string) => (selector === '[data-copy]' ? buttons : []),
    createElement: (tag: string) => {
      assert.equal(tag, 'textarea');
      const ta: MockTextarea = {
        value: '',
        attributes: {},
        style: { cssText: '' },
        parentNode: null,
        selected: false,
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        select() {
          this.selected = true;
        },
      };
      createdTextareas.push(ta);
      return ta;
    },
    ...(options.execCommand === null
      ? {}
      : {
          execCommand: options.execCommand ?? (() => false),
        }),
  };

  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delay: number }>();
  const cleared: number[] = [];

  const context = vm.createContext({
    document,
    navigator: options.clipboardWrite === null
      ? {}
      : {
          clipboard: {
            writeText: options.clipboardWrite,
          },
        },
    setTimeout: (fn: () => void, delay: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id: number) => {
      cleared.push(id);
      timers.delete(id);
    },
  });

  const runScript = () => vm.runInContext(COPY_NAME_JS, context);
  runScript();

  const button = buttons[0];
  const click = () => {
    assert.ok(button.clickCount() > 0, 'click handler should be registered');
    button.triggerClick();
  };
  const flushTimers = () => {
    for (const [id, entry] of [...timers.entries()]) {
      timers.delete(id);
      entry.fn();
    }
  };
  return { button, buttons, body, createdTextareas, timers, cleared, click, flushTimers, runScript };
}

test('bundleHtml detects data-copy across valid HTML forms (standard, spaces, uppercase)', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-forms-'));
  const resolvedRoot = realpathSync(root);

  const cases = [
    ['ordinary.html', '<button data-copy="my-dir">コピー</button>', true],
    ['spaces.html', '<button data-copy = "my-dir">コピー</button>', true],
    ['uppercase.html', '<button DATA-COPY="my-dir">コピー</button>', true],
    ['without-copy.html', '<p>plain</p>', false],
  ] as const;

  for (const [name, snippet, shouldInject] of cases) {
    const file = path.join(root, name);
    writeFileSync(file, `<!doctype html><html><body>${snippet}</body></html>`);
    const bundled = bundleHtml(file, [resolvedRoot], 1024);
    if (shouldInject) assert.match(bundled, /コピーできませんでした/, `${name} should inject copy-name.js`);
    else assert.doesNotMatch(bundled, /コピーできませんでした/, `${name} should not inject copy-name.js`);
  }
});

test('bundleHtml distinguishes query-only, partially handled, and fully self-handled pages', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-handlers-'));
  const resolvedRoot = realpathSync(root);

  // 列挙のみ（click ハンドラー登録なし）→ 注入する
  const queryOnly = path.join(root, 'query-only.html');
  writeFileSync(
    queryOnly,
    '<!doctype html><html><body><button data-copy="dir-a">コピー</button><script>const n = document.querySelectorAll(\'[data-copy]\').length; console.log(n);</script></body></html>',
  );
  assert.match(bundleHtml(queryOnly, [resolvedRoot], 1024), /コピーできませんでした/);

  // 一部処理済み（data-copy-handled で明示されたボタンと未処理ボタンが混在）→ 注入し、未処理ボタンを残さない
  const mixed = path.join(root, 'mixed.html');
  writeFileSync(
    mixed,
    '<!doctype html><html><body><button data-copy="dir-a" data-copy-handled>A</button><button data-copy="dir-b">B</button><script>document.querySelectorAll(\'[data-copy]\')[0].addEventListener(\'click\', () => {});</script></body></html>',
  );
  assert.match(bundleHtml(mixed, [resolvedRoot], 1024), /コピーできませんでした/);

  // 実際に全ボタンへ click ハンドラーを登録する既存ページ → 二重登録を避けて注入しない
  const selfHandled = path.join(root, 'self-handled.html');
  writeFileSync(
    selfHandled,
    '<!doctype html><html><body><button data-copy="dir-a">コピー</button><script>document.querySelectorAll(\'[data-copy]\').forEach((b) => b.addEventListener(\'click\', () => {}));</script></body></html>',
  );
  assert.doesNotMatch(bundleHtml(selfHandled, [resolvedRoot], 1024), /コピーできませんでした/);
});

test('copy-name.js skips buttons marked with data-copy-handled or onclick and binds remaining buttons once', () => {
  const harness = createHarness({
    buttons: [
      { copyValue: 'handled-dir', label: 'A', attributes: { 'data-copy-handled': '' } },
      { copyValue: 'onclick-dir', label: 'B', attributes: { onclick: 'customCopy()' } },
      { copyValue: 'unhandled-dir', label: 'C' },
    ],
    clipboardWrite: null,
    execCommand: () => true,
  });

  // 再実行しても二重登録されない
  harness.runScript();

  assert.equal(harness.buttons[0].clickCount(), 0);
  assert.equal(harness.buttons[1].clickCount(), 0);
  assert.equal(harness.buttons[2].clickCount(), 1);

  harness.buttons[2].triggerClick();
  assert.equal(harness.buttons[2].textContent, 'コピーしました');
  assert.equal(harness.buttons[2].dataset.copyState, 'copied');
});

test('copy-name.js contains no literal closing script or body tags', () => {
  assert.doesNotMatch(COPY_NAME_JS, /<\/(script|body)/i);
});

test('copy-name.js shows success when navigator.clipboard.writeText resolves and restores label after 1600ms', async () => {
  const copied: string[] = [];
  const harness = createHarness({
    copyValue: 'docs/report',
    clipboardWrite: async (text) => {
      copied.push(text);
    },
  });
  harness.click();
  await Promise.resolve();
  assert.deepEqual(copied, ['docs/report']);
  assert.equal(harness.button.textContent, 'コピーしました');
  assert.equal(harness.button.dataset.copyState, 'copied');
  assert.equal(harness.timers.size, 1);
  harness.flushTimers();
  assert.equal(harness.button.textContent, 'フォルダ名をコピー');
  assert.equal(harness.button.dataset.copyState, undefined);
});

test('copy-name.js falls back to execCommand and shows success only when execCommand returns true', async () => {
  const harness = createHarness({
    copyValue: 'sandbox-folder',
    clipboardWrite: async () => {
      throw new Error('NotAllowedError');
    },
    execCommand: (cmd) => cmd === 'copy',
  });
  harness.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(harness.createdTextareas.length, 1);
  assert.equal(harness.createdTextareas[0].value, 'sandbox-folder');
  assert.equal(harness.createdTextareas[0].selected, true);
  assert.equal(harness.body.children.length, 0);
  assert.equal(harness.button.textContent, 'コピーしました');
  assert.equal(harness.button.dataset.copyState, 'copied');
});

test('copy-name.js shows failure when clipboard rejects and execCommand returns false', async () => {
  const harness = createHarness({
    copyValue: 'sandbox-folder',
    clipboardWrite: async () => {
      throw new Error('NotAllowedError');
    },
    execCommand: () => false,
  });
  harness.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(harness.body.children.length, 0);
  assert.equal(harness.button.textContent, 'コピーできませんでした');
  assert.equal(harness.button.dataset.copyState, 'failed');
  harness.flushTimers();
  assert.equal(harness.button.textContent, 'フォルダ名をコピー');
  assert.equal(harness.button.dataset.copyState, undefined);
});

test('copy-name.js shows failure when clipboard rejects and execCommand throws', async () => {
  const harness = createHarness({
    copyValue: 'sandbox-folder',
    clipboardWrite: async () => {
      throw new Error('SecurityError');
    },
    execCommand: () => {
      throw new Error('execCommand blocked');
    },
  });
  harness.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(harness.body.children.length, 0);
  assert.equal(harness.button.textContent, 'コピーできませんでした');
  assert.equal(harness.button.dataset.copyState, 'failed');
});

test('copy-name.js handles missing navigator.clipboard for both execCommand success and failure', () => {
  const okHarness = createHarness({
    copyValue: 'no-clipboard-ok',
    clipboardWrite: null,
    execCommand: (cmd) => cmd === 'copy',
  });
  okHarness.click();
  assert.equal(okHarness.button.textContent, 'コピーしました');
  assert.equal(okHarness.button.dataset.copyState, 'copied');

  const failHarness = createHarness({
    copyValue: 'no-clipboard-fail',
    clipboardWrite: null,
    execCommand: () => false,
  });
  failHarness.click();
  assert.equal(failHarness.button.textContent, 'コピーできませんでした');
  assert.equal(failHarness.button.dataset.copyState, 'failed');
});

test('copy-name.js resets previous timer on rapid clicks', () => {
  const harness = createHarness({
    copyValue: 'rapid-folder',
    clipboardWrite: null,
    execCommand: () => true,
  });
  harness.click();
  harness.click();
  assert.deepEqual(harness.cleared, [1]);
  assert.equal(harness.button.textContent, 'コピーしました');
  harness.flushTimers();
  assert.equal(harness.button.textContent, 'フォルダ名をコピー');
});
