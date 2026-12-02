import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { bundleHtml } from '../src/bundle.js';

const COPY_NAME_JS = readFileSync(path.resolve('web/copy-name.js'), 'utf8');
const COPY_TRACKER_JS = readFileSync(path.resolve('web/copy-name-tracker.js'), 'utf8');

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
  id?: string;
  copyValue?: string | null;
  label?: string;
  attributes?: Record<string, string>;
  onclick?: (() => void) | null;
}

class MockEventTarget {
  private _listeners = new Map<string, (() => void)[]>();

  addEventListener(event: string, fn: () => void) {
    const list = this._listeners.get(event) ?? [];
    list.push(fn);
    this._listeners.set(event, list);
  }

  clickCount(): number {
    return (this._listeners.get('click') ?? []).length;
  }

  triggerClick() {
    for (const fn of this._listeners.get('click') ?? []) fn();
  }
}

class MockElement extends MockEventTarget {
  id: string;
  textContent: string;
  dataset: Record<string, string> = {};
  onclick: (() => void) | null;
  private _attrs: Record<string, string>;

  constructor(spec: MockButtonSpec = {}) {
    super();
    this.id = spec.id ?? '';
    this.textContent = spec.label ?? 'フォルダ名をコピー';
    this.onclick = spec.onclick ?? null;
    this._attrs = { ...(spec.attributes ?? {}) };
    if (spec.copyValue !== null) {
      this._attrs['data-copy'] = spec.copyValue === undefined ? 'project-folder' : spec.copyValue;
    }
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this._attrs, name) ? this._attrs[name] : null;
  }

  hasAttribute(name: string): boolean {
    return Object.hasOwn(this._attrs, name);
  }
}

function createHarness(options: {
  copyValue?: string | null;
  buttons?: MockButtonSpec[];
  extraElements?: MockButtonSpec[];
  useTracker?: boolean;
  pageScript?: string;
  clipboardWrite?: ((text: string) => Promise<void>) | null;
  execCommand?: ((cmd: string) => boolean) | null;
}) {
  const buttons = (options.buttons ?? [{ copyValue: options.copyValue }]).map((spec) => new MockElement(spec));
  const extras = (options.extraElements ?? []).map((spec) => new MockElement({ copyValue: null, ...spec }));
  const allElements = [...buttons, ...extras];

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
    querySelectorAll: (selector: string) => (selector === '[data-copy]' ? buttons.filter((b) => b.hasAttribute('data-copy')) : []),
    getElementById: (id: string) => allElements.find((el) => el.id === id) ?? null,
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
    EventTarget: MockEventTarget,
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
    __pageCalls: [] as string[],
  });

  if (options.useTracker) {
    vm.runInContext(COPY_TRACKER_JS, context);
  }
  if (options.pageScript) {
    vm.runInContext(options.pageScript, context);
  }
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
  return {
    button,
    buttons,
    extras,
    body,
    createdTextareas,
    timers,
    cleared,
    pageCalls: context.__pageCalls as string[],
    click,
    flushTimers,
    runScript,
    runInContext: (code: string) => vm.runInContext(code, context),
  };
}

test('bundleHtml detects data-copy across valid HTML forms (standard, spaces, uppercase) and injects tracker before page scripts', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-forms-'));
  const resolvedRoot = realpathSync(root);

  const cases = [
    ['ordinary.html', '<button data-copy="my-dir">コピー</button>', true, false],
    ['spaces.html', '<button data-copy = "my-dir">コピー</button>', true, false],
    ['uppercase.html', '<button DATA-COPY="my-dir">コピー</button>', true, false],
    ['without-copy.html', '<p>plain</p><script>console.log(1)</script>', false, false],
    ['with-script.html', '<button data-copy="my-dir">コピー</button><script>console.log(1)</script>', true, true],
  ] as const;

  for (const [name, snippet, shouldInjectCopy, shouldInjectTracker] of cases) {
    const file = path.join(root, name);
    writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"></head><body>${snippet}</body></html>`);
    const bundled = bundleHtml(file, [resolvedRoot], 1024);
    if (shouldInjectCopy) assert.match(bundled, /コピーできませんでした/, `${name} should inject copy-name.js`);
    else assert.doesNotMatch(bundled, /コピーできませんでした/, `${name} should not inject copy-name.js`);

    if (shouldInjectTracker) {
      assert.match(bundled, /EventTarget\.prototype\.addEventListener = function/, `${name} should inject copy-name-tracker.js`);
      assert.ok(
        bundled.indexOf('EventTarget.prototype.addEventListener = function') < bundled.indexOf('console.log(1)'),
        `${name} should inject tracker before the first page script`,
      );
    } else {
      assert.doesNotMatch(bundled, /EventTarget\.prototype\.addEventListener = function/, `${name} should not inject tracker`);
    }
  }
});

test('bundleHtml always injects helper for unrelated click and unmarked partial handlers so no button is left unhandled', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-edge-'));
  const resolvedRoot = realpathSync(root);

  // (a) [data-copy] を数え、別のヘルプボタンにだけ click を登録する HTML
  const unrelatedClick = path.join(root, 'unrelated-click.html');
  writeFileSync(
    unrelatedClick,
    '<!doctype html><html><body><button data-copy="dir-a">コピー</button><button id="help">ヘルプ</button><script>const n = document.querySelectorAll(\'[data-copy]\').length; document.getElementById(\'help\').addEventListener(\'click\', () => console.log(n));</script></body></html>',
  );
  const bundledUnrelated = bundleHtml(unrelatedClick, [resolvedRoot], 1024);
  assert.match(bundledUnrelated, /html-share\.copy-tracker/);
  assert.match(bundledUnrelated, /コピーできませんでした/);

  // (b) 無印の2ボタンのうち1個だけに click を登録する HTML
  const unmarkedPartial = path.join(root, 'unmarked-partial.html');
  writeFileSync(
    unmarkedPartial,
    '<!doctype html><html><body><button data-copy="dir-a">A</button><button data-copy="dir-b">B</button><script>document.querySelectorAll(\'[data-copy]\')[0].addEventListener(\'click\', () => {});</script></body></html>',
  );
  const bundledPartial = bundleHtml(unmarkedPartial, [resolvedRoot], 1024);
  assert.match(bundledPartial, /html-share\.copy-tracker/);
  assert.match(bundledPartial, /コピーできませんでした/);
});

test('runtime tracker binds copy button when page script only registers click on an unrelated button', () => {
  const harness = createHarness({
    useTracker: true,
    buttons: [{ copyValue: 'dir-a', label: 'コピー' }],
    extraElements: [{ id: 'help', label: 'ヘルプ' }],
    pageScript: `
      const count = document.querySelectorAll('[data-copy]').length;
      document.getElementById('help').addEventListener('click', () => {
        __pageCalls.push('help:' + count);
      });
    `,
    clipboardWrite: null,
    execCommand: () => true,
  });

  assert.equal(harness.buttons[0].clickCount(), 1);
  harness.extras[0].triggerClick();
  assert.deepEqual(harness.pageCalls, ['help:1']);

  harness.buttons[0].triggerClick();
  assert.equal(harness.buttons[0].textContent, 'コピーしました');
  assert.equal(harness.buttons[0].dataset.copyState, 'copied');
});

test('runtime tracker avoids double registration on unmarked button[0] while binding unhandled button[1]', () => {
  const harness = createHarness({
    useTracker: true,
    buttons: [
      { copyValue: 'dir-a', label: 'A' },
      { copyValue: 'dir-b', label: 'B' },
    ],
    pageScript: `
      const btns = document.querySelectorAll('[data-copy]');
      btns[0].addEventListener('click', () => {
        __pageCalls.push('custom-a');
        btns[0].textContent = '独自処理';
      });
    `,
    clipboardWrite: null,
    execCommand: () => true,
  });

  assert.equal(harness.buttons[0].clickCount(), 1);
  assert.equal(harness.buttons[1].clickCount(), 1);

  harness.buttons[0].triggerClick();
  assert.deepEqual(harness.pageCalls, ['custom-a']);
  assert.equal(harness.buttons[0].textContent, '独自処理');
  assert.equal(harness.buttons[0].dataset.copyState, undefined);

  harness.buttons[1].triggerClick();
  assert.equal(harness.buttons[1].textContent, 'コピーしました');
  assert.equal(harness.buttons[1].dataset.copyState, 'copied');
});

test('runtime tracker avoids double registration on fully self-handled legacy pages and deferred handlers', () => {
  const legacy = createHarness({
    useTracker: true,
    buttons: [
      { copyValue: 'dir-a', label: 'A' },
      { copyValue: 'dir-b', label: 'B' },
    ],
    pageScript: `
      document.querySelectorAll('[data-copy]').forEach((b) => {
        b.addEventListener('click', () => {
          __pageCalls.push('legacy:' + b.getAttribute('data-copy'));
        });
      });
    `,
    clipboardWrite: null,
    execCommand: () => true,
  });

  assert.equal(legacy.buttons[0].clickCount(), 1);
  assert.equal(legacy.buttons[1].clickCount(), 1);
  legacy.buttons[0].triggerClick();
  legacy.buttons[1].triggerClick();
  assert.deepEqual(legacy.pageCalls, ['legacy:dir-a', 'legacy:dir-b']);
  assert.equal(legacy.buttons[0].dataset.copyState, undefined);
  assert.equal(legacy.buttons[1].dataset.copyState, undefined);

  // DOMContentLoaded 等で copy-name.js 実行後に自前ハンドラーが追加された場合も二重実行しない
  const deferred = createHarness({
    useTracker: true,
    buttons: [{ copyValue: 'dir-late', label: 'LATE' }],
    clipboardWrite: null,
    execCommand: () => true,
  });
  deferred.runInContext(`
    document.querySelectorAll('[data-copy]')[0].addEventListener('click', () => {
      __pageCalls.push('late-custom');
    });
  `);
  deferred.buttons[0].triggerClick();
  assert.deepEqual(deferred.pageCalls, ['late-custom']);
  assert.equal(deferred.buttons[0].textContent, 'LATE');
  assert.equal(deferred.buttons[0].dataset.copyState, undefined);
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

  harness.runScript();

  assert.equal(harness.buttons[0].clickCount(), 0);
  assert.equal(harness.buttons[1].clickCount(), 0);
  assert.equal(harness.buttons[2].clickCount(), 1);

  harness.buttons[2].triggerClick();
  assert.equal(harness.buttons[2].textContent, 'コピーしました');
  assert.equal(harness.buttons[2].dataset.copyState, 'copied');
});

test('copy-name scripts contain no literal closing script or body tags', () => {
  assert.doesNotMatch(COPY_NAME_JS, /<\/(script|body)/i);
  assert.doesNotMatch(COPY_TRACKER_JS, /<\/(script|body)/i);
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
