import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/backend/14-squarecoil-prices.js', import.meta.url), 'utf8');

function fixture() {
  let time = '2026-12-01 01';
  const jobs = [261514, ' 261514 ', 261813, 261788, 261555, 261866];
  const prices = [2530, '', 2850, '', 180, 12];
  const install = jobs.map(() => 'keep');
  const properties = new Map();
  const cache = new Map();
  const requests = [];
  const writes = [];
  const sheet = {
    getLastRow: () => jobs.length + 1,
    getRange(row, column, count, width) {
      assert.equal(width, 1);
      if (column === 4 || column === 10) {
        return {
          getValues: () => (column === 4 ? jobs : prices).slice(row - 2, row - 2 + count).map(value => [value]),
          setValues(values) {
            assert.equal(column, 10);
            values.forEach(([price], index) => { prices[row - 2 + index] = price; });
            writes.push([row, count]);
            return this;
          },
          setNumberFormat: format => assert.equal(format, '"$"#,##0.00'),
        };
      }
      throw new Error(`Unexpected write to column ${column}`);
    },
  };
  const context = vm.createContext({
    KPI_HEADER_ROW: 1,
    KPI_FIRST_DATA_ROW: 2,
    withKpiWriteLease_: callback => callback(),
    getKpiReportSheet_: () => sheet,
    kpiReportColumnMap_: () => ({ 'Job number': 4, 'Total Job Cost': 10 }),
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => properties.get(key), setProperty: (key, value) => properties.set(key, value) }) },
    CacheService: { getScriptCache: () => ({
      get: key => cache.get(key),
      getAll: keys => Object.fromEntries(keys.map(key => [key, cache.get(key)])),
      put: (key, value) => cache.set(key, value),
      putAll: values => Object.entries(values).forEach(([key, value]) => cache.set(key, value)),
      remove: key => cache.delete(key),
    }) },
    SpreadsheetApp: { flush() {} },
    Utilities: {
      formatDate: (_, zone) => { assert.equal(zone, 'America/Phoenix'); return time; },
      parseCsv: csv => csv.split('\n').map(row => row.split(',')),
    },
  });
  vm.runInContext(source, context);
  context.fetchSquarecoilProjectPrices_ = requested => {
    requests.push([...requested]);
    const exportPrices = new Map([['261514', 2600], ['261813', 3000], ['261788', null], ['261555', 0]]);
    return new Map([...exportPrices].filter(([job]) => requested.has(job)));
  };
  return { context, jobs, prices, install, requests, writes, setTime: next => { time = next; } };
}

test('the Projects CSV joins exact numbers and distinguishes zero, blank, and ambiguous prices', () => {
  const { context } = fixture();
  const csv = '\uFEFFProject #,Price (pre-tax)\n261514,00.00\n261813,\n261788,25.00\n261788,30.00\n261555,unknown\n261518,99.00';
  const jobs = new Set(['261514', '261813', '261788', '261555']);
  assert.deepEqual(Object.fromEntries(context.squarecoilProjectPricesFromCsv_(csv, jobs)), { 261514: 0, 261813: null });
  assert.throws(() => context.squarecoilProjectPricesFromCsv_('Project #,Sale\n261514,100.00', jobs), /headers changed/);
});

test('calendar sync fills new rows and the nightly pass refreshes existing prices exactly once', () => {
  const { context, jobs, prices, install, requests, writes, setTime } = fixture();
  assert.equal(context.refreshInstallKpiPrices_().updated, 1);
  assert.deepEqual(prices, [2530, 2600, 2850, '', 180, 12]);
  assert.deepEqual(requests, [['261514', '261788']]);
  assert.equal(context.refreshInstallKpiPrices_().skipped, true);

  setTime('2026-12-01 02');
  const nightly = context.refreshInstallKpiPrices_();
  assert.equal(nightly.updated, 3);
  assert.deepEqual([...nightly.unmatched], ['261866']);
  assert.deepEqual(prices, [2600, 2600, 3000, '', 0, 12]);
  assert.equal(context.refreshInstallKpiPrices_().skipped, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(writes, [[3, 1], [2, 1], [4, 1], [6, 1]]);
  assert.deepEqual(install, jobs.map(() => 'keep'));
});

test('a failed export leaves the existing prices and nightly completion intact for retry', () => {
  const { context, prices, setTime } = fixture();
  setTime('2026-12-01 02');
  const fetch = context.fetchSquarecoilProjectPrices_;
  context.fetchSquarecoilProjectPrices_ = () => { throw new Error('export unavailable'); };
  assert.throws(() => context.refreshInstallKpiPrices_(), /export unavailable/);
  assert.deepEqual(prices, [2530, '', 2850, '', 180, 12]);
  assert.equal(context.refreshInstallKpiPrices_().skipped, true);
  context.fetchSquarecoilProjectPrices_ = fetch;
  assert.equal(context.refreshInstallKpiPrices_(true).fullRefresh, true);
  assert.deepEqual(prices, [2600, 2600, 3000, '', 0, 12]);
});
