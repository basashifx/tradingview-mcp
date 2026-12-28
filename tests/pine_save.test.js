/**
 * Tests for save() (src/core/pine.js).
 * The page-side expressions run in a vm against a fake Pine Editor and pine-facade.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { save } from '../src/core/pine.js';

const ID = 'USER;abc';

/**
 * serverDelay: how many list requests after the click still return the old version
 * onSave: 'store' | 'lost' (the editor claims it saved, the server has nothing)
 */
function fakePage({
  source = 'new', saved = { version: '9.0', source: 'old' }, modified = true, draft = false, hasApi = true,
  buttonMissingReads = 0, dialogOpen = false, serverDelay = 0, onSave = 'store', listFailures = 0, platform = 'MacIntel',
} = {}) {
  const page = { source, saved: draft ? null : saved, modified, draft, dialogOpen, clicks: 0, keys: [], time: 0 };
  let pendingPolls = 0;

  const store = () => {
    page.modified = false;
    page.draft = false;
    if (onSave === 'lost') return;
    pendingPolls = serverDelay;
    page.next = { version: `${Number(page.saved?.version ?? 0) + 1}.0`, source: page.source.replace(/\n/g, '\r\n') };
  };
  const saveButton = {
    click() {
      page.clicks++;
      if (page.draft) page.dialogOpen = true;
      else store();
    },
  };
  const dialogButton = { disabled: false, click() { page.dialogOpen = false; store(); } };

  const editor = { getValue: () => page.source, getModel: () => ({ uri: { scheme: 'file' } }) };
  const monaco = { __reactFiber$test: { memoizedProps: { value: { monacoEnv: { editor: { getEditors: () => [editor] } } } } } };
  const document = {
    querySelector(selector) {
      if (selector.startsWith('.monaco-editor')) return monaco;
      if (selector === '[data-qa-id="pine-script-save-button"]') return buttonMissingReads-- > 0 ? null : saveButton;
      if (selector === '[data-name="rename-dialog"]') return page.dialogOpen ? {} : null;
      if (selector === '[data-name="rename-dialog"] [data-qa-id="save-btn"]') return page.dialogOpen ? dialogButton : null;
      return null;
    },
  };
  const facade = {
    isModified: () => page.modified,
    isDraft: () => page.draft,
    getScriptIdVersion: () => (page.draft ? null : { scriptIdPart: ID, version: '9.0' }),
  };
  const window = { TradingViewApi: hasApi ? { pineEditorApi: () => ({ getDialogFacade: () => facade }) } : {} };

  const fetch = async (url) => {
    const path = url.split('/pine-facade/')[1];
    if (path.startsWith('list/')) {
      if (page.clicks && listFailures-- > 0) return { ok: false, status: 503 };
      if (page.next && pendingPolls-- <= 0) { page.saved = page.next; page.next = null; }
      return { ok: true, json: async () => (page.saved ? [{ scriptIdPart: ID, scriptName: 'sandbox', version: page.saved.version }] : []) };
    }
    assert.equal(path, `get/${ID}/${page.saved.version}`);
    return { ok: true, json: async () => ({ source: page.saved.source }) };
  };

  page.deps = {
    evaluate: async (expr) => {
      const value = await vm.runInNewContext(expr, { window, document, fetch, AbortSignal, navigator: { platform } });
      return value === undefined ? value : JSON.parse(JSON.stringify(value));
    },
    sleep: async (ms) => { page.time += ms; },
    now: () => page.time,
    getClient: async () => ({ Input: { dispatchKeyEvent: async (e) => { page.keys.push(e); } } }),
  };
  return page;
}

const run = (page) => save({ _deps: page.deps });

describe('save()', () => {
  it('clicks the save button and reports the version found on the server', async () => {
    const page = fakePage({ source: 'a\nb' });
    assert.deepEqual(await run(page), {
      success: true, action: 'saved', script_id: ID, name: 'sandbox', version: '10.0', previous_version: '9.0',
    });
    assert.equal(page.clicks, 1);
    assert.deepEqual(page.keys, []);
  });

  it('keeps polling while the server still returns the previous version', async () => {
    const page = fakePage({ serverDelay: 5 });
    assert.equal((await run(page)).version, '10.0');
    assert.ok(page.time >= 5000);
  });

  it('retries when pine-facade fails after the click', async () => {
    assert.equal((await run(fakePage({ listFailures: 2 }))).version, '10.0');
  });

  it('throws when the editor looks saved but the server did not change', async () => {
    const page = fakePage({ onSave: 'lost' });
    await assert.rejects(() => run(page), /did not appear on the TradingView server/);
    assert.equal(page.modified, false);
  });

  it('does not accept an old version that happens to have the same content', async () => {
    const page = fakePage({ source: 'same', saved: { version: '9.0', source: 'same' }, onSave: 'lost' });
    await assert.rejects(() => run(page), /did not appear/);
  });

  it('waits for the save button to come back', async () => {
    assert.equal((await run(fakePage({ buttonMissingReads: 4 }))).action, 'saved');
  });

  it('throws when the save button never appears', async () => {
    const page = fakePage({ buttonMissingReads: Infinity });
    await assert.rejects(() => run(page), /save button not found/);
  });

  it('confirms the name dialog of a new script', async () => {
    const result = await run(fakePage({ draft: true }));
    assert.equal(result.action, 'saved_new');
    assert.equal(result.version, '1.0');
    assert.equal(result.previous_version, null);
  });

  it('does not touch a name dialog that was already open', async () => {
    const page = fakePage({ dialogOpen: true });
    await assert.rejects(() => run(page), /dialog is already open/);
    assert.equal(page.clicks, 0);
  });
});

describe('save() without unsaved changes', () => {
  it('returns already_saved when the server has the same content', async () => {
    const page = fakePage({ modified: false, source: 'a\nb', saved: { version: '9.0', source: 'a\r\nb' } });
    const result = await run(page);
    assert.equal(result.action, 'already_saved');
    assert.equal(result.version, '9.0');
    assert.equal(page.clicks, 0);
  });

  it('throws when the server has different content', async () => {
    const page = fakePage({ modified: false });
    await assert.rejects(() => run(page), /differs from the latest saved version/);
  });

  it('throws for a script that is not in the saved list', async () => {
    const page = fakePage({ modified: false, saved: null });
    await assert.rejects(() => run(page), /not one of your saved scripts/);
  });
});

describe('save() on builds without pineEditorApi', () => {
  for (const [platform, modifiers] of [['MacIntel', 4], ['Win32', 2], ['Linux x86_64', 2]]) {
    it(`sends the ${platform} shortcut and reports it as unconfirmed`, async () => {
      const page = fakePage({ hasApi: false, platform });
      await assert.rejects(() => run(page), /could not be confirmed/);
      assert.equal(page.keys[0].modifiers, modifiers);
    });
  }
});
