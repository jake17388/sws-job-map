import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/backend/15-squarecoil-install-charges.js', import.meta.url), 'utf8');
function load(globals = {}) {
  const context = vm.createContext(globals);
  vm.runInContext(source, context);
  return context;
}

const line = (label, amountCents, extra = {}) => ({ label, amountCents, ...extra });
const approved = (lines, overrides = {}) => ({
  onOrder: true,
  proposal: { kind: 'proposal', status: 'approved', discountedSubtotalCents: lines.reduce((sum, l) => sum + l.amountCents, 0), ...overrides },
  lines,
});

test('approved installation amounts match the customer lines without separately priced prep or permits', () => {
  const { squarecoilApprovedInstallCharge_: amount } = load();
  assert.equal(amount([approved([
    line('Manufacture:', 0),
    line('Two Tenant Monument panels', 120000),
    line('Installation: Patch and Paint Wall area for sign installation - Remove Studs and tenant panels', 99500),
    line('Installation of new signage.', 40500),
  ])]), 405);
  assert.equal(amount([approved([
    line('A. Receive, Inspect & Install as per customer/permit specs. One set of letters, hook into existing power.', 125000),
    line('B. Remove existing sign and patch holes', 78500),
    line('C. Permit Procurement', 49500),
  ])]), 1250);
  assert.equal(amount([approved([
    line('Return Trip & Installation of Blade Sign Mounting Unit', 65000),
    line('Invoiced Previously 261233\nA. Receive, Inspect & Install as per customer/permit specs.', 0),
  ])]), 650);
  assert.equal(amount([approved([line('B. Removal of existing RPCs & Installation of new RPCs', 265000)])]), 2650);
});

test('ambiguous, bundled and unpriced work stays blank, while explicit customer zero and a structured split are usable', () => {
  const { squarecoilApprovedInstallCharge_: amount } = load();
  assert.equal(amount([approved([line('Fabricate and install letters', 333000), line('Sign installation', 50000)])]), null);
  assert.equal(amount([approved([line('Receive, Inspect & Install', 0), line('Sign panels', 130000)])]), null);
  assert.equal(amount([approved([line('Provide and install new letters', 333000)])]), null);
  assert.equal(amount([approved([line('One set of letters, install with tape', 333000)])]), null);
  assert.equal(amount([approved([line('Install: One (1)- Watchfire Fixed Digit Scoreboard Colors to be: Cabinet Red', 1370000)])]), null);
  assert.equal(amount([approved([line('Install: One (1) owner-supplied scoreboard', 137000)])]), 1370);
  assert.equal(amount([approved([line('Installation: Two sets of letters', 259800), line('Two sets of building letters', 625000)])]), 2598);
  assert.equal(amount([approved([line('Sign installation – no charge', 0)])]), 0);
  assert.equal(amount([approved([line('Fabricate and install', 250000, { installationCents: 35000, fabricationCents: 65000, productCents: 25000, unitPriceCents: 125000, qty: 2 })])]), 700);
  assert.equal(amount([approved([line('Install signs', 50000)], { discountAmountCents: 1000, discountedSubtotalCents: 49000 })]), null);
});

test('only on-order work and applied additive change orders contribute', () => {
  const { squarecoilApprovedInstallCharge_: amount } = load();
  const contract = approved([line('Install signs', 60000)]);
  const stale = { ...approved([line('Install signs', 90000)]), onOrder: false };
  const pending = { ...approved([line('Install signs', 10000)], { kind: 'change_order' }), onOrder: false };
  const applied = approved([line('Install additional signage', 25000)], { kind: 'change_order' });
  assert.equal(amount([contract, stale, pending, applied]), 850);
  assert.equal(amount([contract, approved([line('Install additional signage', 25000, { restatesLine: true })], { kind: 'change_order' })]), null);
  assert.equal(amount([contract, approved([line('Install signs', 90000)])]), null);
});

test('writes only the Install Cost column and paints unresolved blanks light red', () => {
  let sent;
  const context = load({ KPI_FIRST_DATA_ROW: 2, KPI_SHEET_ID: 'sheet', KPI_PRICE_CURRENCY_FORMAT: '$0.00',
    kpiSheetsApiRequest_: (_, options) => { sent = JSON.parse(options.payload).requests; } });
  assert.equal(context.writeKpiInstallCharges_({
    sheet: { getSheetId: () => 123 }, column: 11,
    jobs: ['261813', '260300', '261813', '261710'], values: [[''], [''], [''], [50]],
    colors: [['#ffffff'], ['#ffffff'], ['#f4cccc'], ['#ffffff']],
  }, new Map([['261813', 405], ['260300', null]])), 3);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].updateCells.start, { sheetId: 123, rowIndex: 1, columnIndex: 10 });
  const cells = sent[0].updateCells.rows.map(row => row.values[0]);
  assert.equal(cells[0].userEnteredValue.numberValue, 405);
  assert.equal(cells[1].userEnteredValue, undefined);
  assert.deepEqual(cells[1].userEnteredFormat.backgroundColorStyle.rgbColor, { red: 244 / 255, green: 0.8, blue: 0.8 });
  assert.equal(cells[2].userEnteredFormat.backgroundColorStyle, undefined);
});
