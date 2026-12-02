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
}

function createButton(spec: MockButtonSpec = {}) {
  const listeners: (() => void)[] = [];
  const attrs: Record<string, string> = { ...(spec.attributes ?? {}) };
  if (spec.copyValue !== null) {
    attrs['data-copy'] = spec.copyValue === undefined ? 'project-folder' : spec.copyValue;
  }
  return {
    textContent: spec.label ?? 'フォルダ名をコピー',
    dataset: {} as Record<string, string>,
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
    querySelectorAll: (selector: string) => (selector === '[data-copy]' ? buttons.filter((b) => b.hasAttribute('data-copy')) : []),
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

test('bundleHtml embeds copy-name.js once for all valid data-copy forms (standard, spaces, uppercase) and skips pages without it', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-forms-'));
  const resolvedRoot = realpathSync(root);

  const cases = [
    ['ordinary.html', '<button data-copy="my-dir">コピー</button>', true],
    ['spaces.html', '<button data-copy = "my-dir">コピー</button>', true],
    ['uppercase.html', '<button DATA-COPY="my-dir">コピー</button>', true],
    ['with-unrelated-script.html', '<button data-copy="my-dir">コピー</button><script>document.querySelectorAll(\'[data-copy]\').length;</script>', true],
    ['without-copy.html', '<p>plain</p>', false],
  ] as const;

  const expectedBlock = `<script>${COPY_NAME_JS.trim()}</script>`;
  for (const [name, snippet, shouldInject] of cases) {
    const file = path.join(root, name);
    writeFileSync(file, `<!doctype html><html><body>${snippet}</body></html>`);
    const bundled = bundleHtml(file, [resolvedRoot], 1024);
    const occurrences = bundled.split(expectedBlock).length - 1;
    assert.equal(occurrences, shouldInject ? 1 : 0, `${name} expected ${shouldInject ? 1 : 0} copy-name.js embed(s)`);
  }
});

test('copy-name.js binds all unmarked buttons, skips data-copy-handled buttons, and handles mixed pages without double registration', () => {
  // 印なし全件に付く
  const unmarked = createHarness({
    buttons: [
      { copyValue: 'dir-a', label: 'A' },
      { copyValue: 'dir-b', label: 'B' },
    ],
    clipboardWrite: null,
    execCommand: () => true,
  });
  assert.equal(unmarked.buttons[0].clickCount(), 1);
  assert.equal(unmarked.buttons[1].clickCount(), 1);

  // 印付きは除外
  const allHandled = createHarness({
    buttons: [{ copyValue: 'dir-a', label: 'A', attributes: { 'data-copy-handled': '' } }],
    clipboardWrite: null,
    execCommand: () => true,
  });
  assert.equal(allHandled.buttons[0].clickCount(), 0);

  // 一部だけ印付き（混在）＋再実行時の二重登録防止
  const mixed = createHarness({
    buttons: [
      { copyValue: 'handled-dir', label: 'A', attributes: { 'data-copy-handled': '' } },
      { copyValue: 'unhandled-dir', label: 'B' },
    ],
    clipboardWrite: null,
    execCommand: () => true,
  });
  mixed.runScript();

  assert.equal(mixed.buttons[0].clickCount(), 0);
  assert.equal(mixed.buttons[1].clickCount(), 1);
  mixed.buttons[1].triggerClick();
  assert.equal(mixed.buttons[1].textContent, 'コピーしました');
  assert.equal(mixed.buttons[1].dataset.copyState, 'copied');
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
