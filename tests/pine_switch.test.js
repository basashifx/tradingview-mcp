/**
 * Tests for newScript() and openScript() (src/core/pine.js).
 * The page-side expressions run in a vm against a fake Pine Editor and pine-facade.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { newScript, openScript } from '../src/core/pine.js';

const SCRIPTS = [
  { scriptIdPart: 'USER;1', scriptName: 'MST dev', scriptTitle: 'MST', version: '3.0' },
  { scriptIdPart: 'USER;4', scriptName: 'sandbox old', scriptTitle: null, version: '3.0' },
  { scriptIdPart: 'USER;2', scriptName: 'sandbox', scriptTitle: 'Setups', version: '300.0' },
  { scriptIdPart: 'USER;3', scriptName: 'mst', scriptTitle: 'Other', version: '1.0' },
];

/**
 * switches: false makes the facade resolve without switching, as it does on internal errors
 * switchDelay: how many sleeps pass before a switch takes effect
 * loadingReads: how many reads after a switch still see the in-memory placeholder model
 */
function fakePage({ modified = false, hasApi = true, switches = true, listStatus = 200, open = { scriptIdPart: 'USER;1', version: '3.0' }, switchDelay = 0, loadingReads = 0, onList = () => {} } = {}) {
  const page = { open, draft: false, modified, calls: [], setValues: 0, loading: 0 };
  let sleeps = 0;
  let pending = null;
  const switchTo = (next) => {
    if (!switches) return;
    pending = () => { Object.assign(page, next, { loading: loadingReads }); pending = null; };
    if (!switchDelay) pending();
  };
  const editor = {
    getModel: () => ({ uri: { scheme: page.loading-- > 0 ? 'inmemory' : 'file' }, getLineCount: () => 7 }),
    setValue: () => { page.setValues++; },
  };
  const monaco = { __reactFiber$test: { memoizedProps: { value: { monacoEnv: { editor: { getEditors: () => [editor] } } } } } };
  const facade = {
    isModified: () => page.modified,
    isDraft: () => page.draft,
    getScriptIdVersion: () => page.open,
    async openNewScript(type) {
      page.calls.push(['new', type]);
      switchTo({ open: null, draft: true });
    },
    async openScript({ scriptIdPart }) {
      page.calls.push(['open', scriptIdPart]);
      switchTo({ open: { scriptIdPart, version: SCRIPTS.find(s => s.scriptIdPart === scriptIdPart).version } });
    },
  };
  const window = { TradingViewApi: hasApi ? { pineEditorApi: () => ({ getDialogFacade: () => facade }) } : {} };
  const document = { querySelector: (s) => (s.startsWith('.monaco-editor') ? monaco : null) };
  const fetch = async () => (onList(page), { json: async () => (listStatus === 200 ? SCRIPTS : { detail: 'denied' }) });
  page.deps = {
    evaluate: async (expr, { awaitPromise = false } = {}) => {
      const result = vm.runInNewContext(expr, { window, document, fetch });
      const value = awaitPromise ? await result : result;
      return value === undefined ? value : JSON.parse(JSON.stringify(value));
    },
    sleep: async () => { if (++sleeps >= switchDelay) pending?.(); },
  };
  return page;
}

describe('newScript()', () => {
  it('opens a separate draft instead of replacing the text of the open script', async () => {
    const page = fakePage();
    assert.equal((await newScript({ type: 'strategy', _deps: page.deps })).action, 'new_script_created');
    assert.deepEqual(page.calls, [['new', 'strategy']]);
    assert.equal(page.setValues, 0);
  });

  it('rejects unknown types', async () => {
    await assert.rejects(() => newScript({ type: 'foo', _deps: fakePage().deps }), /Unknown script type/);
  });
});

describe('openScript()', () => {
  it('switches the editor to the matched script', async () => {
    const page = fakePage();
    assert.deepEqual(await openScript({ name: 'SANDBOX', _deps: page.deps }), {
      success: true, name: 'sandbox', script_id: 'USER;2', lines: 7, source: 'internal_api', opened: true,
    });
    assert.equal(page.setValues, 0);
  });

  it('prefers an exact name or title over a partial match', async () => {
    const page = fakePage();
    assert.equal((await openScript({ name: 'other', _deps: page.deps })).script_id, 'USER;3');
    assert.equal((await openScript({ name: 'sandbox o', _deps: page.deps })).script_id, 'USER;4');
  });

  it('waits for a slow switch and for the script to load', async () => {
    const page = fakePage({ switchDelay: 3, loadingReads: 3 });
    assert.equal((await openScript({ name: 'sandbox', _deps: page.deps })).script_id, 'USER;2');
    assert.ok(page.loading < 0);
  });

  for (const [what, open] of [
    ['another script with the same version', { scriptIdPart: 'USER;1', version: '300.0' }],
    ['an older version of the same script', { scriptIdPart: 'USER;2', version: '299.0' }],
  ]) {
    it(`does not take ${what} for the requested one`, async () => {
      const page = fakePage({ switches: false, open });
      await assert.rejects(() => openScript({ name: 'sandbox', _deps: page.deps }), /did not switch/);
    });
  }

  it('does not discard an edit made while the list was loading', async () => {
    const page = fakePage({ onList: (p) => { p.modified = true; } });
    await assert.rejects(() => openScript({ name: 'sandbox', _deps: page.deps }), /unsaved changes/);
    assert.deepEqual(page.calls, []);
  });

  it('throws when nothing matches or the list is unavailable', async () => {
    await assert.rejects(() => openScript({ name: 'nope', _deps: fakePage().deps }), /not found/);
    await assert.rejects(() => openScript({ name: 'sandbox', _deps: fakePage({ listStatus: 403 }).deps }), /Unexpected response/);
  });
});

for (const [name, run] of [
  ['newScript()', (deps) => newScript({ type: 'indicator', _deps: deps })],
  ['openScript()', (deps) => openScript({ name: 'sandbox', _deps: deps })],
]) {
  describe(`${name} when it cannot switch`, () => {
    it('refuses to discard unsaved changes', async () => {
      const page = fakePage({ modified: true });
      await assert.rejects(() => run(page.deps), /unsaved changes/);
      assert.deepEqual(page.calls, []);
    });

    it('throws when the editor stays on the previous script', async () => {
      await assert.rejects(() => run(fakePage({ switches: false }).deps), /did not switch/);
    });

    it('does not overwrite the open script on builds without pineEditorApi', async () => {
      const page = fakePage({ hasApi: false });
      await assert.rejects(() => run(page.deps), /does not support/);
      assert.equal(page.setValues, 0);
    });
  });
}
