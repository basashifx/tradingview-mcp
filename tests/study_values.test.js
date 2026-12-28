/**
 * Tests for getStudyValues() (src/core/data.js).
 * The page-side expression runs in a vm against fake TradingView studies.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { getStudyValues } from '../src/core/data.js';

const TIME = 1790572200;

function study({ id = 's1', name = 'Study', plots = [], titles = {}, ohlcPlots, row, visible = true, type = 2, failed = false, errorDescription, inputs = {} } = {}) {
  return {
    id: () => id,
    metaInfo: () => ({
      description: name, plots, ohlcPlots,
      styles: Object.fromEntries(Object.entries(titles).map(([k, title]) => [k, { title }])),
    }),
    properties: () => ({ visible: { value: () => visible } }),
    status: () => ({ type, errorDescription }),
    isFailed: () => failed,
    inputs: () => inputs,
    data: () => ({
      size: () => (row ? 400 : 0),
      lastIndex: () => (row ? 299 : null),
      valueAt: (i) => (i === 299 ? [TIME, ...row] : null),
    }),
  };
}

async function read(...sources) {
  const chart = { _chartWidget: { model: () => ({ model: () => ({ dataSources: () => sources }) }) } };
  const window = { TradingViewApi: { _activeChartWidgetWV: { value: () => chart } } };
  const evaluate = async (expr) => JSON.parse(JSON.stringify(vm.runInNewContext(expr, { window })));
  return getStudyValues({ _deps: { evaluate } });
}

const line = (id) => ({ id, type: 'line' });

describe('getStudyValues()', () => {
  it('returns raw numbers from the latest bar and keeps na as null', async () => {
    const result = await read(study({
      plots: [line('plot_0'), line('plot_1'), line('plot_2')],
      titles: { plot_0: 'big', plot_1: 'none', plot_2: 'nan' },
      row: [1790565300000, undefined, NaN],
    }));
    assert.equal(result.study_count, 1);
    assert.deepEqual(result.studies[0].values, { big: 1790565300000, none: null, nan: null });
    assert.equal(result.studies[0].status, 'ok');
  });

  it('keeps every plot that shares a title', async () => {
    const { studies } = await read(study({
      plots: [line('plot_4'), { id: 'plot_5', type: 'colorer', target: 'plot_4' }, line('plot_6')],
      titles: { plot_4: 'Plot', plot_6: 'Plot' },
      row: [80, 123, 50],
    }));
    assert.deepEqual(studies[0].values, { Plot: 80, 'Plot [plot_6]': 50 });
  });

  it('keeps every value even when a title looks like a generated or built-in name', async () => {
    const { studies } = await read(study({
      plots: ['plot_0', 'plot_1', 'plot_2', 'plot_3'].map(line),
      titles: { plot_0: 'A [plot_2]', plot_1: 'A', plot_2: 'A', plot_3: 'constructor' },
      row: [1, 2, 3, 4],
    }));
    assert.deepEqual(studies[0].values, { 'A [plot_2]': 1, A: 2, 'A [plot_2] [plot_2]': 3, constructor: 4 });
  });

  it('leaves out colors, untitled internal data and alert conditions', async () => {
    const { studies } = await read(study({
      plots: ['alertcondition', 'colorer', 'bg_colorer', 'data', 'shapes', 'chars', 'arrows'].map((type, i) => ({ id: `plot_${i}`, type })),
      titles: { plot_0: 'Alert', plot_4: 'shape', plot_5: 'char', plot_6: 'arrow' },
      row: [1, 2, 3, 4, 5, 6, 7],
    }));
    assert.deepEqual(studies[0].values, { shape: 5, char: 6, arrow: 7 });
  });

  it('names candle plots after their ohlc title', async () => {
    const { studies } = await read(study({
      plots: ['open', 'high', 'low', 'close'].map((k, i) => ({ id: `plot_${i}`, type: `ohlc_${k}`, target: 'plotcandle_0' })),
      ohlcPlots: { plotcandle_0: { title: 'candle' } },
      row: [1, 4, 0, 3],
    }));
    assert.deepEqual(studies[0].values, { 'candle open': 1, 'candle high': 4, 'candle low': 0, 'candle close': 3 });
  });

  it('reports failed and calculating studies instead of dropping them', async () => {
    const errorDescription = { ctx: { code: 'RE10140' } };
    const { studies } = await read(
      study({ id: 'bad', type: 3, failed: true, errorDescription, plots: [line('plot_0')] }),
      study({ id: 'busy', type: 1, plots: [line('plot_0')] }),
    );
    assert.deepEqual(studies.map(s => [s.id, s.status, s.values]), [['bad', 'error', {}], ['busy', 'calculating', {}]]);
    assert.deepEqual(studies[0].error, errorDescription);
    assert.equal('error' in studies[1], false);
  });

  it('skips hidden studies, helper studies without bars and non-study sources', async () => {
    const result = await read(study({ visible: false, type: 0 }), study({ name: 'Dividends' }), {});
    assert.deepEqual(result, { success: true, study_count: 0, studies: [] });
  });

  it('drops the encrypted source from inputs', async () => {
    const { studies } = await read(
      study({ plots: [line('plot_0')], row: [1], inputs: { text: 'x'.repeat(201), in_0: { v: 14, f: true, t: 'integer' }, in_1: { v: 'y'.repeat(501) } } }),
      study({ plots: [line('plot_0')], row: [1], inputs: { text: 'x'.repeat(201) } }),
    );
    assert.deepEqual(studies[0].inputs, { in_0: { v: 14, f: true, t: 'integer' } });
    assert.equal(studies[1].inputs, null);
  });
});
