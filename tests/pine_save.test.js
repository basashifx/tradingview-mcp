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
 *   | 'garbled' (a new version appears with other content)
 */
function fakePage({
  source = 'new', saved = { version: '9.0', source: 'old' }, modified = true, draft = false, hasApi = true,
  buttonMissingReads = 0, dialogOpen = false, onList = () => {}, otherScripts = [], id = ID, serverDelay = 0, onSave = 'store', listFailures = 0, platform = 'MacIntel',
} = {}) {
  const page = { source, saved: draft ? null : saved, modified, draft, dialogOpen, id, clicks: 0, keys: [], time: 0 };
  let pendingPolls = 0;

  const store = () => {
    page.modified = false;
    page.draft = false;
    if (onSave === 'lost') return;
    pendingPolls = serverDelay;
    page.next = { version: `${Number(page.saved?.version ?? 0) + 1}.0`, source: onSave === 'garbled' ? 'other' : page.source.replace(/\r?\n/g, '\r\n') };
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
    getScriptIdVersion: () => (page.draft ? null : { scriptIdPart: page.id, version: '9.0' }),
  };
  const window = { TradingViewApi: hasApi ? { pineEditorApi: () => ({ getDialogFacade: () => facade }) } : {} };

  const fetch = async (url) => {
    const path = url.split('/pine-facade/')[1];
    if (path.startsWith('list/')) {
      onList(page);
      if (page.clicks && listFailures-- > 0) return { ok: false, status: 503 };
      if (page.next && pendingPolls-- <= 0) { page.saved = page.next; page.next = null; }
      return { ok: true, json: async () => [...otherScripts, ...(page.saved ? [{ scriptIdPart: ID, scriptName: 'sandbox', version: page.saved.version }] : [])] };
    }
    assert.equal(path, `get/${ID}/${page.saved.version}`);
    return { ok: true, json: async () => ({ source: page.saved.source }) };
  };

  page.deps = {
    // Like CDP, an unawaited promise comes back as {}.
    evaluate: async (expr, { awaitPromise = false } = {}) => {
      const result = vm.runInNewContext(expr, { window, document, fetch, AbortSignal, navigator: { platform } });
      const value = awaitPromise ? await result : result;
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
    const page = fakePage({ source: 'a\nb\nc', otherScripts: [{ scriptIdPart: 'USER;other', scriptName: 'other', version: '99.0' }] });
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

  it('does not accept a new version with different content', async () => {
    await assert.rejects(() => run(fakePage({ onSave: 'garbled' })), /did not appear/);
  });

  it('waits for the save button to come back', async () => {
    assert.equal((await run(fakePage({ buttonMissingReads: 4 }))).action, 'saved');
  });

  it('throws when the save button never appears', async () => {
    const page = fakePage({ buttonMissingReads: Infinity });
    await assert.rejects(() => run(page), /save button not found/);
  });

  it('confirms the name dialog of a new script', async () => {
    const result = await run(fakePage({ draft: true, modified: false }));
    assert.equal(result.action, 'saved_new');
    assert.equal(result.version, '1.0');
    assert.equal(result.previous_version, null);
  });

  it('does not touch a name dialog that was already open', async () => {
    const page = fakePage({ dialogOpen: true });
    await assert.rejects(() => run(page), /dialog is already open/);
    assert.equal(page.clicks, 0);
  });

  it('does not click when a name dialog opens during the lookup', async () => {
    const page = fakePage({ onList: (p) => { p.dialogOpen = true; } });
    await assert.rejects(() => run(page), /dialog is already open/);
    assert.equal(page.clicks, 0);
  });

  it('leaves alone a name dialog that opens while saving an existing script', async () => {
    const page = fakePage({ serverDelay: 2, onList: (p) => { if (p.clicks && !p.opened) p.dialogOpen = p.opened = true; } });
    assert.equal((await run(page)).action, 'saved');
    assert.equal(page.dialogOpen, true);
  });

  it('does not click when another script was opened in the meantime', async () => {
    const page = fakePage({ onList: (p) => { p.id = 'USER;other'; } });
    await assert.rejects(() => run(page), /Another script was opened/);
    assert.equal(page.clicks, 0);
  });
});

describe('save() without unsaved changes', () => {
  it('returns already_saved when the server has the same content', async () => {
    const page = fakePage({ modified: false, source: 'a\r\nb\r\nc', saved: { version: '9.0', source: 'a\nb\nc' } });
    const result = await run(page);
    assert.equal(result.action, 'already_saved');
    assert.equal(result.version, '9.0');
    assert.equal(page.clicks, 0);
  });

  it('saves an edit made while the saved version was being looked up', async () => {
    const page = fakePage({ modified: false, onList: (p) => { if (!p.clicks) { p.modified = true; p.source = 'edited'; } } });
    assert.equal((await run(page)).action, 'saved');
  });

  it('compares with a version saved while the lookup was running', async () => {
    let lists = 0;
    const page = fakePage({ modified: true, onList: (p) => {
      if (++lists === 2) p.saved = { version: '10.0', source: 'new' };
    } });
    const { evaluate } = page.deps;
    page.deps.evaluate = async (expr, opts) => {
      const value = await evaluate(expr, opts);
      if (lists === 1) page.modified = false;
      return value;
    };
    const result = await run(page);
    assert.equal(result.action, 'already_saved');
    assert.equal(result.version, '10.0');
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
