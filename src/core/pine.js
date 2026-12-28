/**
 * Core Pine Script logic — shared between MCP tools and CLI.
 * All functions accept plain options objects and return plain JS objects.
 * They throw on error (callers catch and format).
 */
import { evaluate, getClient } from '../connection.js';

// Monaco's overflow-widget holder carries the same classes as the editor and can
// precede it in the DOM; only the editor itself has data-uri.
export const PINE_MONACO = '.monaco-editor.pine-editor-monaco[data-uri]';

// ── Monaco finder (injected into TV page) ──
export const FIND_MONACO = `
  (function findMonacoEditor() {
    var container = document.querySelector('${PINE_MONACO}');
    if (!container) return null;
    var el = container;
    var fiberKey;
    for (var i = 0; i < 20; i++) {
      if (!el) break;
      fiberKey = Object.keys(el).find(function(k) { return k.startsWith('__reactFiber$'); });
      if (fiberKey) break;
      el = el.parentElement;
    }
    if (!fiberKey) return null;
    var current = el[fiberKey];
    for (var d = 0; d < 15; d++) {
      if (!current) break;
      if (current.memoizedProps && current.memoizedProps.value && current.memoizedProps.value.monacoEnv) {
        var env = current.memoizedProps.value.monacoEnv;
        if (env.editor && typeof env.editor.getEditors === 'function') {
          var editors = env.editor.getEditors();
          if (editors.length > 0) return { editor: editors[0], env: env };
        }
      }
      current = current.return;
    }
    return null;
  })()
`;

// Pine Editor lives in a right-side split view or an overlay dialog. Older builds
// without pineEditorApi() have it in the bottom panel.
const REQUEST_PINE_EDITOR_OPEN = `
  (function() {
    var api = window.TradingViewApi;
    if (api && typeof api.pineEditorApi === 'function') { api.pineEditorApi().open(); return; }
    var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
    if (bwb) {
      if (typeof bwb.activateScriptEditorTab === 'function') bwb.activateScriptEditorTab();
      else if (typeof bwb.showWidget === 'function') bwb.showWidget('pine-editor');
    }
    var btn = document.querySelector('[aria-label="Pine"]')
      || document.querySelector('[data-name="pine-dialog-button"]');
    if (btn) btn.click();
  })()
`;

// The right-side editor leaves the DOM when closed or collapsed, while a minimized
// bottom panel keeps it, so only the latter needs a height check.
const IS_PINE_EDITOR_OPEN = `
  (function() {
    var monaco = document.querySelector('${PINE_MONACO}');
    if (!monaco) return false;
    var bottom = monaco.closest('[class*="layout__area--bottom"]');
    return bottom ? bottom.offsetHeight > 50 : true;
  })()
`;

// Right after opening, Monaco holds an empty in-memory model until the saved script
// replaces it; reading returns nothing and writes get overwritten until then.
const IS_PINE_EDITOR_LOADED = `
  (function() {
    var m = ${FIND_MONACO};
    if (!m) return false;
    var api = window.TradingViewApi;
    if (!api || typeof api.pineEditorApi !== 'function') return true;
    return m.editor.getModel().uri.scheme !== 'inmemory';
  })()
`;

// The unsaved-changes check and the click share one evaluation so no edit can slip
// in between. The close button is the last one in the editor's own header.
const REQUEST_PINE_EDITOR_CLOSE = `
  (function() {
    var monaco = document.querySelector('${PINE_MONACO}');
    if (!monaco) return 'requested';
    if (monaco.closest('[class*="layout__area--bottom"]')) {
      var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
      if (!bwb) return 'no_bottom_bar';
      if (typeof bwb.hideWidget === 'function') bwb.hideWidget('pine-editor');
      else if (typeof bwb.close === 'function') bwb.close();
      else if (typeof bwb.hide === 'function') bwb.hide();
      return 'requested';
    }
    var modified;
    try { modified = window.TradingViewApi.pineEditorApi().getDialogFacade().isModified(); } catch (e) {}
    if (modified === true) return 'modified';
    if (modified !== false) return 'unverifiable';
    var root = monaco.closest('[data-qa-id="chart-page-grid-area"], [data-qa-id="fixable-curtain-dialog"]');
    var groups = root ? Array.from(root.querySelectorAll('[class*="header-"] > [class*="buttons-"]'))
      .filter(function(g) { return !g.closest('[data-qa-id="pine-editor-dialog"]'); }) : [];
    var button = groups.length === 1 ? groups[0].lastElementChild : null;
    // Fullscreen and split-view carry a data-qa-id; the close button does not.
    if (!button || button.tagName !== 'BUTTON' || button.getAttribute('data-qa-id')) return 'no_button';
    button.click();
    return 'requested';
  })()
`;

const CLOSE_ERRORS = {
  modified: 'Pine Editor has unsaved changes, so it was not closed (closing would discard them). Save or revert the changes first.',
  unverifiable: 'Cannot verify whether Pine Editor has unsaved changes (isModified is unavailable), so it was not closed.',
  no_button: 'Pine Editor close button not found.',
  no_bottom_bar: 'bottomWidgetBar not available',
};

function resolveDeps(_deps) {
  return {
    evaluate: _deps?.evaluate || evaluate,
    sleep: _deps?.sleep || (ms => new Promise(r => setTimeout(r, ms))),
    now: _deps?.now || Date.now,
  };
}

// About 20 seconds: loading the script into a newly opened editor has taken up to 8.
async function waitFor(expression, { evaluate, sleep }) {
  for (let i = 0; i < 100; i++) {
    if (await evaluate(expression)) return true;
    await sleep(200);
  }
  return false;
}

/**
 * Opens the Pine Editor and waits for Monaco to become available.
 * Returns true if editor is accessible, false on timeout.
 */
export async function ensurePineEditorOpen({ _deps } = {}) {
  const deps = resolveDeps(_deps);
  if (await deps.evaluate(IS_PINE_EDITOR_LOADED)) return true;
  await deps.evaluate(REQUEST_PINE_EDITOR_OPEN);
  return waitFor(IS_PINE_EDITOR_LOADED, deps);
}

export async function setPineEditorPanel({ action, _deps }) {
  const deps = resolveDeps(_deps);
  const wasOpen = await deps.evaluate(IS_PINE_EDITOR_OPEN);
  const wantOpen = action === 'toggle' ? !wasOpen : action === 'open';
  if (wantOpen === wasOpen) {
    return { was_open: wasOpen, performed: wasOpen ? 'already_open' : 'already_closed' };
  }

  if (wantOpen) {
    await deps.evaluate(REQUEST_PINE_EDITOR_OPEN);
    const usable = `${IS_PINE_EDITOR_OPEN.trim()} && ${IS_PINE_EDITOR_LOADED.trim()}`;
    if (!await waitFor(usable, deps)) throw new Error('Pine Editor did not open.');
    return { was_open: wasOpen, performed: 'opened' };
  }

  const status = await deps.evaluate(REQUEST_PINE_EDITOR_CLOSE);
  if (status !== 'requested') throw new Error(CLOSE_ERRORS[status]);
  if (!await waitFor(`!${IS_PINE_EDITOR_OPEN.trim()}`, deps)) throw new Error('Pine Editor did not close.');
  return { was_open: wasOpen, performed: 'closed' };
}

// ── Pure / offline functions ──

export function analyze({ source }) {
  const lines = source.split('\n');
  const diagnostics = [];

  let isV6 = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//@version=6')) { isV6 = true; break; }
    if (trimmed.startsWith('//@version=')) break;
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    break;
  }

  const arrays = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fromMatch = line.match(/(\w+)\s*=\s*array\.from\(([^)]*)\)/);
    if (fromMatch) {
      const name = fromMatch[1].trim();
      const args = fromMatch[2].trim();
      const size = args === '' ? 0 : args.split(',').length;
      arrays.set(name, { name, size, line: i + 1 });
      continue;
    }
    const newMatch = line.match(/(\w+)\s*=\s*array\.new(?:<\w+>|_\w+)\((\d+)?/);
    if (newMatch) {
      const name = newMatch[1].trim();
      const size = newMatch[2] !== undefined ? parseInt(newMatch[2], 10) : null;
      arrays.set(name, { name, size, line: i + 1 });
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pattern = /array\.(get|set)\(\s*(\w+)\s*,\s*(-?\d+)/g;
    let match;
    while ((match = pattern.exec(line)) !== null) {
      const method = match[1];
      const arrName = match[2];
      const idx = parseInt(match[3], 10);
      const info = arrays.get(arrName);
      if (!info || info.size === null) continue;
      if (idx < 0 || idx >= info.size) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `array.${method}(${arrName}, ${idx}) — index ${idx} out of bounds (array size is ${info.size})`,
          severity: 'error',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const firstLastPattern = /(\w+)\.(first|last)\(\)/g;
    let match;
    while ((match = firstLastPattern.exec(line)) !== null) {
      const arrName = match[1];
      if (arrName === 'array') continue;
      const info = arrays.get(arrName);
      if (info && info.size === 0) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `${arrName}.${match[2]}() called on possibly empty array (declared with size 0)`,
          severity: 'warning',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.includes('strategy.entry') || trimmed.includes('strategy.close')) {
      let hasStrategyDecl = false;
      for (const l of lines) {
        if (l.trim().startsWith('strategy(')) { hasStrategyDecl = true; break; }
      }
      if (!hasStrategyDecl) {
        diagnostics.push({
          line: i + 1, column: 1,
          message: 'strategy.entry/close used but no strategy() declaration found — did you mean to use indicator()?',
          severity: 'error',
        });
        break;
      }
    }
  }

  if (!isV6 && source.includes('//@version=')) {
    const vMatch = source.match(/\/\/@version=(\d+)/);
    if (vMatch && parseInt(vMatch[1]) < 5) {
      diagnostics.push({
        line: 1, column: 1,
        message: `Script uses Pine v${vMatch[1]} — consider upgrading to v6 for latest features`,
        severity: 'info',
      });
    }
  }

  return {
    success: true,
    issue_count: diagnostics.length,
    diagnostics,
    note: diagnostics.length === 0 ? 'No static analysis issues found. Use pine_compile or pine_smart_compile for full server-side compilation check.' : undefined,
  };
}

export async function check({ source }) {
  const formData = new URLSearchParams();
  formData.append('source', source);

  const response = await fetch(
    'https://pine-facade.tradingview.com/pine-facade/translate_light?user_name=Guest&pine_id=00000000-0000-0000-0000-000000000000',
    {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://www.tradingview.com/',
      },
      body: formData,
    }
  );

  if (!response.ok) {
    throw new Error(`TradingView API returned ${response.status}: ${response.statusText}`);
  }

  const result = await response.json();
  const errors = [];
  const warnings = [];
  const inner = result?.result;

  if (inner) {
    if (inner.errors2 && inner.errors2.length > 0) {
      for (const e of inner.errors2) {
        errors.push({
          line: e.start?.line, column: e.start?.column,
          end_line: e.end?.line, end_column: e.end?.column,
          message: e.message,
        });
      }
    }
    if (inner.warnings2 && inner.warnings2.length > 0) {
      for (const w of inner.warnings2) {
        warnings.push({ line: w.start?.line, column: w.start?.column, message: w.message });
      }
    }
  }

  if (result.error && typeof result.error === 'string') {
    errors.push({ message: result.error });
  }

  const compiled = errors.length === 0;
  return {
    success: true,
    compiled,
    error_count: errors.length,
    warning_count: warnings.length,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    note: compiled ? 'Pine Script compiled successfully.' : undefined,
  };
}

// ── Functions requiring TradingView connection ──

export async function getSource() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor or Monaco not found in React fiber tree.');

  const source = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return null;
      return m.editor.getValue();
    })()
  `);

  if (source === null || source === undefined) {
    throw new Error('Monaco editor found but getValue() returned null.');
  }

  return { success: true, source, line_count: source.split('\n').length, char_count: source.length };
}

export async function setSource({ source }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const escaped = JSON.stringify(source);
  const set = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return false;
      m.editor.setValue(${escaped});
      return true;
    })()
  `);

  if (!set) throw new Error('Monaco found but setValue() failed.');
  return { success: true, lines_set: source.split('\n').length };
}

export async function compile() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const clicked = await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      var fallback = null;
      var saveBtn = null;
      for (var i = 0; i < btns.length; i++) {
        var text = btns[i].textContent.trim();
        if (/save and add to chart/i.test(text)) {
          btns[i].click();
          return 'Save and add to chart';
        }
        if (!fallback && /^(Add to chart|Update on chart)/i.test(text)) {
          fallback = btns[i];
        }
        if (!saveBtn && btns[i].className.indexOf('saveButton') !== -1 && btns[i].offsetParent !== null) {
          saveBtn = btns[i];
        }
      }
      if (fallback) { fallback.click(); return fallback.textContent.trim(); }
      if (saveBtn) { saveBtn.click(); return 'Pine Save'; }
      return null;
    })()
  `);

  if (!clicked) {
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2000));
  return { success: true, button_clicked: clicked || 'keyboard_shortcut', source: 'dom_fallback' };
}

export async function getErrors() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  return {
    success: true,
    has_errors: errors?.length > 0,
    error_count: errors?.length || 0,
    errors: errors || [],
  };
}

const NAME_DIALOG = '[data-name="rename-dialog"]';
const SAVE_BUTTON = '[data-qa-id="pine-script-save-button"]';
const SAVE_BUTTON_MISSING = 'Pine Editor save button not found. Nothing was saved.';
const DIALOG_OPEN = 'A script name dialog is already open in Pine Editor. Close it first. Nothing was saved.';
const SAVE_TIMEOUT_SECONDS = 30;

const READ_SAVE_STATE = `
  (function() {
    var api = window.TradingViewApi;
    if (!api || typeof api.pineEditorApi !== 'function') return { legacy: true };
    var facade = api.pineEditorApi().getDialogFacade();
    if (!facade) return { ready: false };
    var script = facade.getScriptIdVersion();
    var m = ${FIND_MONACO};
    return {
      ready: !!m && !!document.querySelector('${SAVE_BUTTON}'),
      id: script ? script.scriptIdPart : null,
      needsSave: facade.isModified() || facade.isDraft(),
      source: m ? m.editor.getValue() : null,
      dialog: !!document.querySelector('${NAME_DIALOG}'),
    };
  })()
`;

// Checking the state and clicking share one evaluation so no edit or script switch can
// slip in between.
const clickSave = (id) => `
  (function() {
    var state = ${READ_SAVE_STATE};
    state.clicked = state.ready && !state.dialog && state.needsSave && state.id === ${JSON.stringify(id)};
    if (state.clicked) document.querySelector('${SAVE_BUTTON}').click();
    return state;
  })()
`;

const CONFIRM_NAME_DIALOG = `
  (function() {
    var button = document.querySelector('${NAME_DIALOG} [data-qa-id="save-btn"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()
`;

const PINE_FACADE_FETCH = `
  function get(path) {
    return fetch('https://pine-facade.tradingview.com/pine-facade/' + path, { credentials: 'include', signal: AbortSignal.timeout(20000) })
      .then(function(r) {
        if (!r.ok) throw new Error('pine-facade returned ' + r.status);
        return r.json();
      });
  }
`;

const latestSavedVersion = (id) => `
  (function() {
    ${PINE_FACADE_FETCH}
    return get('list/?filter=saved').then(function(scripts) {
      var s = scripts.find(function(x) { return x.scriptIdPart === ${JSON.stringify(id)}; });
      return s ? { version: s.version, name: s.scriptName } : null;
    });
  })()
`;

const savedSource = (id, version) => `
  (function() {
    ${PINE_FACADE_FETCH}
    return get(${JSON.stringify(`get/${id}/${version}`)}).then(function(data) { return data.source; });
  })()
`;

// pine-facade stores sources with CRLF line endings.
const sameSource = (a, b) => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

async function sendSaveShortcut(deps) {
  const isMac = await deps.evaluate('/^Mac/.test(navigator.platform)');
  const c = await deps.getClient();
  await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: isMac ? 4 : 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 's', code: 'KeyS' });
}

/**
 * Saves the script and waits until pine-facade holds it. The editor can show "Saved"
 * when nothing reached the server, so its own state is never taken as proof.
 */
export async function save({ _deps } = {}) {
  const deps = { ...resolveDeps(_deps), getClient: _deps?.getClient || getClient };
  const evaluateAsync = (expression) => deps.evaluate(expression, { awaitPromise: true });
  if (!await ensurePineEditorOpen({ _deps: deps })) throw new Error('Could not open Pine Editor.');

  let state = await deps.evaluate(READ_SAVE_STATE);
  if (state.legacy) {
    await sendSaveShortcut(deps);
    throw new Error('Sent the save shortcut, but this TradingView build does not expose the open script, so the save could not be confirmed. Check it with pine_list_scripts.');
  }
  if (state.dialog) throw new Error(DIALOG_OPEN);
  // The button leaves the DOM while the editor is compiling, saving or switching scripts.
  if (!state.ready) {
    await waitFor(`(${READ_SAVE_STATE.trim()}).ready === true`, deps);
    state = await deps.evaluate(READ_SAVE_STATE);
    if (!state.ready) throw new Error(SAVE_BUTTON_MISSING);
  }

  const { id } = state;
  const before = id ? await evaluateAsync(latestSavedVersion(id)) : null;
  state = await deps.evaluate(clickSave(id));
  if (!state.clicked) {
    if (state.dialog) throw new Error(DIALOG_OPEN);
    if (state.id !== id) throw new Error('Another script was opened in Pine Editor while saving. Nothing was saved.');
    if (!state.ready) throw new Error(SAVE_BUTTON_MISSING);
    const latest = id ? await evaluateAsync(latestSavedVersion(id)) : null;
    if (!latest) throw new Error('The open script is not one of your saved scripts and has no edits. Nothing was saved.');
    if (!sameSource(await evaluateAsync(savedSource(id, latest.version)), state.source)) {
      throw new Error(`Pine Editor reports no unsaved changes, but its content differs from the latest saved version (${latest.version}). Nothing was saved. The editor may show an older version, or the page may be stale. Keep a copy with pine_get_source before reloading the page.`);
    }
    return { success: true, action: 'already_saved', script_id: id, name: latest.name, version: latest.version };
  }

  let named = false;
  let lastError = null;
  const deadline = deps.now() + SAVE_TIMEOUT_SECONDS * 1000;
  while (deps.now() < deadline) {
    await deps.sleep(1000);
    if (!before && !named) named = await deps.evaluate(CONFIRM_NAME_DIALOG);
    try {
      const { id: savedId } = await deps.evaluate(READ_SAVE_STATE);
      if (!savedId || (before && savedId !== id)) continue;
      const saved = await evaluateAsync(latestSavedVersion(savedId));
      lastError = null;
      if (!saved || (before && !(Number(saved.version) > Number(before.version)))) continue;
      if (!sameSource(await evaluateAsync(savedSource(savedId, saved.version)), state.source)) continue;
      return {
        success: true, action: before ? 'saved' : 'saved_new', script_id: savedId, name: saved.name,
        version: saved.version, previous_version: before?.version ?? null,
      };
    } catch (err) {
      lastError = err.message;
    }
  }
  throw new Error(`Clicked save, but the script did not appear on the TradingView server within ${SAVE_TIMEOUT_SECONDS} seconds${lastError ? ` (last error: ${lastError})` : ''}. Check it with pine_list_scripts. If it was not saved, keep a copy with pine_get_source before reloading the page.`);
}

export async function getConsole() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const entries = await evaluate(`
    (function() {
      var results = [];
      var rows = document.querySelectorAll('[class*="consoleRow"], [class*="log-"], [class*="consoleLine"]');
      if (rows.length === 0) {
        var bottomArea = document.querySelector('[class*="layout__area--bottom"]')
          || document.querySelector('[class*="bottom-widgetbar-content"]');
        if (bottomArea) {
          rows = bottomArea.querySelectorAll('[class*="message"], [class*="log"], [class*="console"]');
        }
      }
      if (rows.length === 0) {
        var pinePanel = document.querySelector('.pine-editor-container')
          || document.querySelector('[class*="pine-editor"]')
          || document.querySelector('[class*="layout__area--bottom"]');
        if (pinePanel) {
          var allSpans = pinePanel.querySelectorAll('span, div');
          for (var s = 0; s < allSpans.length; s++) {
            var txt = allSpans[s].textContent.trim();
            if (/^\\d{2}:\\d{2}:\\d{2}/.test(txt) || /error|warning|info/i.test(allSpans[s].className)) {
              rows = Array.from(rows || []);
              rows.push(allSpans[s]);
            }
          }
        }
      }
      for (var i = 0; i < rows.length; i++) {
        var text = rows[i].textContent.trim();
        if (!text) continue;
        var ts = null;
        var tsMatch = text.match(/^(\\d{4}-\\d{2}-\\d{2}\\s+)?\\d{2}:\\d{2}:\\d{2}/);
        if (tsMatch) ts = tsMatch[0];
        var type = 'info';
        var cls = rows[i].className || '';
        if (/error/i.test(cls) || /error/i.test(text.substring(0, 30))) type = 'error';
        else if (/compil/i.test(text.substring(0, 40))) type = 'compile';
        else if (/warn/i.test(cls)) type = 'warning';
        results.push({ timestamp: ts, type: type, message: text });
      }
      return results;
    })()
  `);

  return { success: true, entries: entries || [], entry_count: entries?.length || 0 };
}

export async function smartCompile() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const studiesBefore = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') return chart.getAllStudies().length;
      } catch(e) {}
      return null;
    })()
  `);

  const buttonClicked = await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      var addBtn = null;
      var updateBtn = null;
      var saveBtn = null;
      for (var i = 0; i < btns.length; i++) {
        var text = btns[i].textContent.trim();
        if (/save and add to chart/i.test(text)) {
          btns[i].click();
          return 'Save and add to chart';
        }
        if (!addBtn && /^add to chart$/i.test(text)) addBtn = btns[i];
        if (!updateBtn && /^update on chart$/i.test(text)) updateBtn = btns[i];
        if (!saveBtn && btns[i].className.indexOf('saveButton') !== -1 && btns[i].offsetParent !== null) saveBtn = btns[i];
      }
      if (addBtn) { addBtn.click(); return 'Add to chart'; }
      if (updateBtn) { updateBtn.click(); return 'Update on chart'; }
      if (saveBtn) { saveBtn.click(); return 'Pine Save'; }
      return null;
    })()
  `);

  if (!buttonClicked) {
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2500));

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  const studiesAfter = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') return chart.getAllStudies().length;
      } catch(e) {}
      return null;
    })()
  `);

  const studyAdded = (studiesBefore !== null && studiesAfter !== null) ? studiesAfter > studiesBefore : null;

  return {
    success: true,
    button_clicked: buttonClicked || 'keyboard_shortcut',
    has_errors: errors?.length > 0,
    errors: errors || [],
    study_added: studyAdded,
  };
}

const READ_OPEN_SCRIPT = `
  (function() {
    var facade = window.TradingViewApi.pineEditorApi().getDialogFacade();
    var script = facade.getScriptIdVersion();
    return { id: script ? script.scriptIdPart : null, version: script ? script.version : null, draft: facade.isDraft() };
  })()
`;

// Replacing only the editor text would leave the previous script open, and the next save
// would overwrite it. The unsaved-changes check and the switch share one evaluation so no
// edit can slip in between.
async function switchScript({ call, isOpen, deps }) {
  const status = await deps.evaluate(`
    (function() {
      var api = window.TradingViewApi;
      if (!api || typeof api.pineEditorApi !== 'function') return 'legacy';
      var facade = api.pineEditorApi().getDialogFacade();
      if (facade.isModified()) return 'modified';
      return facade.${call}.then(function() { return 'requested'; });
    })()
  `, { awaitPromise: true });
  if (status !== 'requested') throw new Error(SWITCH_ERRORS[status]);
  for (let i = 0; i < 50; i++) {
    if (isOpen(await deps.evaluate(READ_OPEN_SCRIPT)) && await deps.evaluate(IS_PINE_EDITOR_LOADED)) return;
    await deps.sleep(200);
  }
  throw new Error('Pine Editor did not switch to the requested script.');
}

const SWITCH_ERRORS = {
  legacy: 'This TradingView build does not support switching scripts from here. Use Pine Editor directly.',
  modified: 'Pine Editor has unsaved changes, so the script was not switched (switching would discard them). Save or revert the changes first.',
};

export async function newScript({ type, _deps }) {
  if (!['indicator', 'strategy', 'library'].includes(type)) throw new Error(`Unknown script type "${type}". Use indicator, strategy or library.`);
  const deps = resolveDeps(_deps);
  if (!await ensurePineEditorOpen({ _deps })) throw new Error('Could not open Pine Editor.');

  await switchScript({ call: `openNewScript(${JSON.stringify(type)})`, isOpen: s => s.draft && s.id === null, deps });
  return { success: true, type, action: 'new_script_created', template: type };
}

export async function openScript({ name, _deps }) {
  const deps = resolveDeps(_deps);
  if (!await ensurePineEditorOpen({ _deps })) throw new Error('Could not open Pine Editor.');

  const { scripts, error } = await listScripts({ _deps });
  if (error) throw new Error(error);
  const target = name.toLowerCase();
  const names = (s) => [s.name, s.title || ''].map(n => n.toLowerCase());
  const match = scripts.find(s => names(s).includes(target)) || scripts.find(s => names(s).some(n => n.includes(target)));
  if (!match) throw new Error(`Script "${name}" not found. Use pine_list_scripts to see available scripts.`);

  await switchScript({
    call: `openScript(${JSON.stringify({ scriptIdPart: match.id })})`,
    isOpen: s => s.id === match.id && s.version === match.version,
    deps,
  });
  const lines = await deps.evaluate(`${FIND_MONACO.trim()}.editor.getModel().getLineCount()`);
  return { success: true, name: match.name, script_id: match.id, lines, source: 'internal_api', opened: true };
}

export async function listScripts({ _deps } = {}) {
  const scripts = await resolveDeps(_deps).evaluate(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!Array.isArray(data)) return {scripts: [], error: 'Unexpected response from pine-facade'};
        return {
          scripts: data.map(function(s) {
            return {
              id: s.scriptIdPart || null,
              name: s.scriptName || s.scriptTitle || 'Untitled',
              title: s.scriptTitle || null,
              version: s.version || null,
              modified: s.modified || null,
            };
          })
        };
      })
      .catch(function(e) { return {scripts: [], error: e.message}; })
  `, { awaitPromise: true });

  return {
    success: true,
    scripts: scripts?.scripts || [],
    count: scripts?.scripts?.length || 0,
    source: 'internal_api',
    error: scripts?.error,
  };
}
