/**
 * Tests for opening / closing the Pine Editor (src/core/pine.js, src/core/ui.js).
 * The page-side expressions run in a vm against a fake TradingView page.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readdirSync, readFileSync } from 'node:fs';
import { ensurePineEditorOpen } from '../src/core/pine.js';
import { openPanel } from '../src/core/ui.js';

const MONACO = '.monaco-editor.pine-editor-monaco[data-uri]';
// Monaco's overflow-widget holder shares the classes and can precede the editor.
const MONACO_ANY = '.monaco-editor.pine-editor-monaco';
const BOTTOM = '[class*="layout__area--bottom"]';
const RIGHT_ROOTS = '[data-qa-id="chart-page-grid-area"], [data-qa-id="fixable-curtain-dialog"]';
const HEADER_BUTTONS = '[class*="header-"] > [class*="buttons-"]';

/**
 * layout: null (closed) | 'split' | 'overlay' | 'bottom' (legacy builds)
 */
function fakePage({ layout = null, modified = false, hasApi = true, facade, openWorks = true, closeWorks = true, bottomHeight = 300, loadingReads = 0, scheme = 'file' } = {}) {
  const page = { layout, bottomHeight, clicked: [], bwbCalls: [], apiOpens: 0 };

  const button = (name, qaId = null) => ({
    tagName: 'BUTTON',
    getAttribute: (attr) => (attr === 'data-qa-id' ? qaId : null),
    click() {
      page.clicked.push(name);
      if ((name === 'close' || name === 'collapse') && closeWorks) page.layout = null;
    },
  });

  const bottomArea = { get offsetHeight() { return page.bottomHeight; } };
  const rightRoot = {
    querySelectorAll(selector) {
      if (selector !== HEADER_BUTTONS) return [];
      const buttons = [button('collapse')];
      if (page.layout === 'split') buttons.push(button('fullscreen', 'fullscreen-button'));
      buttons.push(button('close'));
      return [{ closest: () => null, lastElementChild: buttons.at(-1) }];
    },
  };
  const monaco = {
    closest(selector) {
      if (selector === BOTTOM) return page.layout === 'bottom' ? bottomArea : null;
      if (selector === RIGHT_ROOTS) return page.layout === 'bottom' ? null : rightRoot;
      return null;
    },
  };

  const document = {
    querySelector(selector) {
      if (selector === MONACO) return page.layout ? monaco : null;
      if (selector === MONACO_ANY && page.layout) return { closest: () => null, parentElement: null };
      if (selector === BOTTOM) return bottomArea;
      return null;
    },
  };

  const bwb = {
    activateScriptEditorTab() {
      page.bwbCalls.push('activateScriptEditorTab');
      if (openWorks) { page.layout = 'bottom'; page.bottomHeight = 300; }
    },
    close() {
      page.bwbCalls.push('close');
      if (closeWorks) page.bottomHeight = 30;
    },
  };

  const dialogFacade = facade !== undefined ? facade : { isModified: () => modified };
  const TradingViewApi = hasApi ? {
    pineEditorApi: () => ({
      open() {
        page.apiOpens++;
        if (openWorks) page.layout = 'split';
        return Promise.resolve();
      },
      getDialogFacade: () => (page.layout ? dialogFacade : null),
    }),
  } : {};

  const window = { TradingViewApi, TradingView: { bottomWidgetBar: bwb } };

  // Right after opening, Monaco holds an empty in-memory model until the script loads.
  page.loadingReads = loadingReads;
  const editor = {
    getModel: () => ({ uri: { scheme: page.loadingReads-- > 0 ? 'inmemory' : scheme } }),
  };
  // FIND_MONACO walks the React fiber to reach the editor instance.
  monaco.__reactFiber$test = {
    memoizedProps: { value: { monacoEnv: { editor: { getEditors: () => [editor] } } } },
  };

  page.deps = {
    evaluate: async (expr) => {
      const value = await vm.runInNewContext(expr, { window, document });
      return value === undefined ? value : JSON.parse(JSON.stringify(value));
    },
    sleep: async () => {},
  };
  return page;
}

const panel = (page, action) => openPanel({ panel: 'pine-editor', action, _deps: page.deps });

describe('ensurePineEditorOpen()', () => {
  it('opens a closed editor with pineEditorApi().open()', async () => {
    const page = fakePage();
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
    assert.equal(page.apiOpens, 1);
    assert.deepEqual(page.bwbCalls, []);
  });

  it('does nothing when the editor is already there', async () => {
    const page = fakePage({ layout: 'overlay' });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
    assert.equal(page.apiOpens, 0);
  });

  it('falls back to bottomWidgetBar on builds without pineEditorApi', async () => {
    const page = fakePage({ hasApi: false });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
    assert.deepEqual(page.bwbCalls, ['activateScriptEditorTab']);
  });

  it('waits until the script replaces the placeholder model', async () => {
    const page = fakePage({ loadingReads: 3 });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
    assert.ok(page.loadingReads < 0);
  });

  it('accepts an in-memory model on builds without pineEditorApi', async () => {
    const page = fakePage({ layout: 'bottom', hasApi: false, scheme: 'inmemory' });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
  });

  it('returns false when the editor never appears', async () => {
    const page = fakePage({ openWorks: false });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), false);
  });
});

describe('openPanel() pine-editor open', () => {
  it('opens a closed editor', async () => {
    const page = fakePage();
    assert.deepEqual(await panel(page, 'open'), {
      success: true, panel: 'pine-editor', action: 'open', was_open: false, performed: 'opened',
    });
    assert.equal(page.layout, 'split');
  });

  it('is a no-op on a right-side editor even when the bottom area is collapsed', async () => {
    const page = fakePage({ layout: 'split', bottomHeight: 38 });
    const result = await panel(page, 'open');
    assert.equal(result.was_open, true);
    assert.equal(result.performed, 'already_open');
    assert.equal(page.apiOpens, 0);
  });

  it('reports success only after the script has loaded', async () => {
    const page = fakePage({ loadingReads: 3 });
    assert.equal((await panel(page, 'open')).performed, 'opened');
    assert.ok(page.loadingReads < 0);
  });

  it('reopens a minimized legacy bottom-panel editor', async () => {
    const page = fakePage({ layout: 'bottom', hasApi: false, bottomHeight: 30 });
    const result = await panel(page, 'open');
    assert.equal(result.was_open, false);
    assert.equal(result.performed, 'opened');
    assert.deepEqual(page.bwbCalls, ['activateScriptEditorTab']);
  });

  it('throws when the editor does not open', async () => {
    const page = fakePage({ openWorks: false });
    await assert.rejects(() => panel(page, 'open'), /did not open/);
  });
});

describe('openPanel() pine-editor close', () => {
  for (const layout of ['split', 'overlay']) {
    it(`clicks the last header button in ${layout} view and never calls bwb.close()`, async () => {
      const page = fakePage({ layout });
      const result = await panel(page, 'close');
      assert.equal(result.was_open, true);
      assert.equal(result.performed, 'closed');
      assert.deepEqual(page.clicked, ['close']);
      assert.deepEqual(page.bwbCalls, []);
    });
  }

  it('is a no-op when already closed', async () => {
    const page = fakePage();
    const result = await panel(page, 'close');
    assert.equal(result.was_open, false);
    assert.equal(result.performed, 'already_closed');
    assert.deepEqual(page.bwbCalls, []);
  });

  it('refuses to close with unsaved changes', async () => {
    const page = fakePage({ layout: 'split', modified: true });
    await assert.rejects(() => panel(page, 'close'), /unsaved changes/);
    assert.deepEqual(page.clicked, []);
    assert.equal(page.layout, 'split');
  });

  for (const [name, options] of [
    ['pineEditorApi is missing', { hasApi: false }],
    ['there is no dialog facade', { facade: null }],
    ['isModified is missing', { facade: {} }],
    ['isModified throws', { facade: { isModified() { throw new Error('boom'); } } }],
  ]) {
    it(`refuses to close when ${name}`, async () => {
      const page = fakePage({ layout: 'overlay', ...options });
      await assert.rejects(() => panel(page, 'close'), /cannot verify/i);
      assert.deepEqual(page.clicked, []);
    });
  }

  it('closes a legacy bottom-panel editor with bwb', async () => {
    const page = fakePage({ layout: 'bottom', hasApi: false });
    const result = await panel(page, 'close');
    assert.equal(result.performed, 'closed');
    assert.deepEqual(page.bwbCalls, ['close']);
  });

  it('throws when the editor stays open', async () => {
    const page = fakePage({ layout: 'split', closeWorks: false });
    await assert.rejects(() => panel(page, 'close'), /did not close/);
  });
});

describe('Monaco overflow-widget holder ahead of the editor', () => {
  it('is not mistaken for the editor', async () => {
    const page = fakePage({ layout: 'overlay' });
    assert.equal(await ensurePineEditorOpen({ _deps: page.deps }), true);
    assert.equal(page.apiOpens, 0);
    assert.equal((await panel(page, 'close')).performed, 'closed');
    assert.deepEqual(page.clicked, ['close']);
  });
});

describe('Monaco selector', () => {
  it('is defined only in src/core/pine.js', () => {
    const root = new URL('../', import.meta.url);
    const users = ['src', 'scripts'].flatMap(dir => readdirSync(new URL(`${dir}/`, root), { recursive: true })
      .filter(name => name.endsWith('.js'))
      .map(name => `${dir}/${name}`))
      .filter(path => readFileSync(new URL(path, root), 'utf8').includes('pine-editor-monaco'));
    assert.deepEqual(users, ['src/core/pine.js']);
  });
});

describe('openPanel() pine-editor toggle', () => {
  it('follows the actual editor state', async () => {
    const page = fakePage();
    assert.equal((await panel(page, 'toggle')).performed, 'opened');
    assert.equal((await panel(page, 'toggle')).performed, 'closed');
    assert.equal(page.layout, null);
  });
});
