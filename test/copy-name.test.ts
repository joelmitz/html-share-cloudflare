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

function createHarness(options: {
  copyValue?: string | null;
  clipboardWrite?: ((text: string) => Promise<void>) | null;
  execCommand?: ((cmd: string) => boolean) | null;
}) {
  const listeners = new Map<string, () => void>();
  const button = {
    textContent: 'フォルダ名をコピー',
    dataset: {} as Record<string, string>,
    getAttribute: (name: string) => (name === 'data-copy' ? (options.copyValue === undefined ? 'project-folder' : options.copyValue) : null),
    addEventListener: (event: string, fn: () => void) => {
      listeners.set(event, fn);
    },
  };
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
    querySelectorAll: (selector: string) => (selector === '[data-copy]' ? [button] : []),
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

  vm.runInContext(COPY_NAME_JS, context);
  const click = () => {
    const handler = listeners.get('click');
    assert.ok(handler, 'click handler should be registered');
    handler();
  };
  const flushTimers = () => {
    for (const [id, entry] of [...timers.entries()]) {
      timers.delete(id);
      entry.fn();
    }
  };
  return { button, body, createdTextareas, timers, cleared, click, flushTimers };
}

test('bundleHtml injects copy-name.js only when data-copy is present and not self-handled', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'html-share-copy-name-'));
  const resolvedRoot = realpathSync(root);

  const withCopy = path.join(root, 'with-copy.html');
  writeFileSync(withCopy, '<!doctype html><html><body><button data-copy="my-dir">コピー</button></body></html>');
  const bundledWithCopy = bundleHtml(withCopy, [resolvedRoot], 1024);
  assert.match(bundledWithCopy, /コピーできませんでした/);

  const withoutCopy = path.join(root, 'without-copy.html');
  writeFileSync(withoutCopy, '<!doctype html><html><body><p>plain</p></body></html>');
  const bundledWithoutCopy = bundleHtml(withoutCopy, [resolvedRoot], 1024);
  assert.doesNotMatch(bundledWithoutCopy, /コピーできませんでした/);

  const selfHandled = path.join(root, 'self-handled.html');
  writeFileSync(
    selfHandled,
    '<!doctype html><html><body><button data-copy="my-dir">コピー</button><script>document.querySelectorAll(\'[data-copy]\')</script></body></html>',
  );
  const bundledSelfHandled = bundleHtml(selfHandled, [resolvedRoot], 1024);
  assert.doesNotMatch(bundledSelfHandled, /コピーできませんでした/);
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
