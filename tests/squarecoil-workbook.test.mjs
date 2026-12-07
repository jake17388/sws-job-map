import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const original = '11111111-1111-4111-8111-111111111111';
const change = '22222222-2222-4222-8222-222222222222';
const base = 'https://app.squarecoil.com';
const originalFile = '33333333-3333-4333-8333-333333333333';
const changeFile = '44444444-4444-4444-8444-444444444444';
const filePath = (project, file) => '/api/projects/' + project + '/documents/' + file;
const originalName = 'E01.260534 Example School 1GPA Building Signage 4.8.2026.xlsx';
const changeName = 'E01. 261347 Example School 1 GPA Raceway Change Order 8.17.2026.xlsx';
const estimateDocument = (id, name, typeName = 'E01') => ({
  id, name, typeName, kind: 'project_file', category: 'documents', folder: 'Estimate',
});
const project = (job, title, content, order = true) =>
  '<h1>' + job + ' ' + title + '</h1>' + (order ? '<span>Shop order</span>' : '') + content;
const crew = qty => ['CREW - X2', 'FEES', 'D37', qty];
const workbook = (...rows) => [['Product or Service', 'TAB', 'CELL', 'QTY', 'UNIT PRICE'], ...rows];
const originalRows = workbook(
  ['FABRICATION'], crew(999), ['INSTALLATION'], ['MILEAGE', 'FEES', 'D30', 150],
  ['MOBILIZATION', 'FEES', 'D31', 30], crew(24), [], ['SITE SURVEY', 'FEES', 'D39', 8],
  ['INSTALLATION'], ['EQUIPMENT RENTAL', 'FEES', 'D40', 18], crew(22), ['TOTAL'], crew(1000),
);
const changeRows = workbook(['INSTALLATION'], crew(6));

function bookBlob(rows) {
  const xml = '<worksheet><sheetData>' + rows.map((row, index) => '<row r="' + (index + 1) + '">' +
    row.map((value, col) => {
      const ref = String.fromCharCode(65 + col) + (index + 1);
      return typeof value === 'number' ? '<c r="' + ref + '"><v>' + value + '</v></c>' :
        '<c r="' + ref + '" t="inlineStr"><is><t>' + value + '</t></is></c>';
    }).join('') + '</row>').join('') + '</sheetData></worksheet>';
  return {
    getBytes: () => [80, 75, 3, 4],
    setContentType: () => [{ getName: () => 'xl/worksheets/sheet1.xml', getDataAsString: () => xml }],
  };
}

function setup({ duplicates = false, missing = false, unapproved = false, failDownload = false, childCopy = false } = {}) {
  const calls = [];
  const properties = new Map();
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties.get(key), setProperty: (key, value) => properties.set(key, value),
    }) },
    Utilities: { unzip: blob => blob },
  });
  vm.runInContext(source('backend/11-squarecoil-estimates.js') + '\n' +
    source('backend/16-squarecoil-workbooks.js'), context);
  context.squarecoilEstimateCredentials_ = () => ({ email: 'test@example.com', password: 'test' });
  context.squarecoilEstimateLogin_ = () => 'example-session';
  const responses = {
    '/api/projects?q=260534&working=1&limit=25': { projects: [{ id: original, displayId: '260534' }] },
    '/api/projects?q=261347&working=1&limit=25': { projects: [{ id: change, displayId: '261347' }] },
    ['/projects/' + original]: project('260534', 'Example School', '', !unapproved),
    ['/projects/' + change]: project('261347', 'Example School - Raceway CHANGE ORDER',
      '<p>CHANGE ORDER for Original Job #260534</p>'),
    ['/api/projects/' + original + '/documents']: { documents: missing ? [] : [
      estimateDocument(changeFile, changeName, 'Change Order'),
      estimateDocument(originalFile, originalName),
      ...(duplicates ? [estimateDocument(change, originalName.replace('4.8', '5.8'))] : []),
    ] },
    ['/api/projects/' + change + '/documents']: { documents: childCopy
      ? [estimateDocument(changeFile, changeName)] : [] },
    [filePath(original, originalFile)]: bookBlob(originalRows),
    [filePath(original, changeFile)]: bookBlob(changeRows),
    [filePath(change, changeFile)]: bookBlob(changeRows),
  };
  context.squarecoilEstimateGet_ = (path, session) => {
    assert.equal(session, 'example-session');
    calls.push(path);
    const item = responses[path];
    return {
      getResponseCode: () => !item || (failDownload && path.includes('/documents/')) ? 503 : 200,
      getContentText: () => typeof item === 'string' ? item : JSON.stringify(item),
      getBlob: () => item,
    };
  };
  context.UrlFetchApp = { fetch: (url, request) => {
    assert.ok(request.headers.Accept.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
    assert.equal(request.followRedirects, false);
    return context.squarecoilEstimateGet_(url.slice(base.length), request.headers.Cookie);
  } };
  return { context, calls, properties };
}

test('each exact Elvira scope gets its own allowance even when both workbooks are on the parent', () => {
  const { context, calls, properties } = setup();
  for (const [job, hours] of [['260534', 46], ['261347', 6]]) {
    const estimate = context.lookupSquarecoilWorkbookEstimate_(job);
    assert.equal(estimate.estimated_install_hours, hours);
    assert.equal(estimate.install_estimate_source, 'workbook');
    assert.equal(estimate.recommended_install_days, null);
    assert.equal(context.readSquarecoilWorkbookEstimate_(job).estimated_install_hours, hours);
  }
  assert.deepEqual(calls.filter(p => p.includes('/documents/')), [
    filePath(original, originalFile), filePath(original, changeFile),
  ]);
  assert.doesNotMatch([...properties.values()].join(' '), /Example School|documents|FEES|session/);
});

test('the exact change-order project attachment is used when it is present', () => {
  const { context, calls } = setup({ childCopy: true });
  assert.equal(context.lookupSquarecoilWorkbookEstimate_('261347').estimated_install_hours, 6);
  assert.deepEqual(calls.filter(p => p.includes('/documents/')), [filePath(change, changeFile)]);
  assert.ok(!calls.some(path => path.includes(original)));
});

test('missing, ambiguous, or unapproved workbooks require review without downloading a file', () => {
  for (const options of [{ missing: true }, { duplicates: true }, { unapproved: true }]) {
    const { context, calls } = setup(options);
    const result = context.lookupSquarecoilWorkbookEstimate_('260534');
    assert.equal(result.install_estimate_status, 'review');
    assert.equal(result.estimated_install_hours, null);
    assert.ok(!calls.some(path => path.includes('/documents/')));
  }
});

test('a download failure returns an unavailable status and no workbook data', () => {
  const { context } = setup({ failDownload: true });
  const result = context.lookupSquarecoilWorkbookEstimate_('260534');
  assert.equal(result.install_estimate_status, 'unavailable');
  assert.equal(result.install_estimate_detail, 'download');
  assert.equal(result.estimated_install_hours, null);
});

test('blank quantities, missing sections, and unsupported crew labels require review', () => {
  const { context } = setup();
  for (const rows of [
    workbook(['INSTALLATION'], crew(4), crew('')),
    workbook(['INSTALLATION'], crew(4), ['CREW - X3', 'FEES', 'D38', 2]),
    workbook(['FABRICATION'], crew(6)),
    [['DESCRIPTION', 'QTY'], ['INSTALLATION'], ['CREW - X2', 6]],
  ]) {
    assert.equal(context.squarecoilWorkbookHours_(bookBlob(rows)), null);
  }
});

test('an explicit zero can be extracted while a nonnumeric quantity cannot', () => {
  const { context } = setup();
  assert.equal(context.squarecoilWorkbookHours_(bookBlob(workbook(['INSTALLATION'], crew(0)))), 0);
  assert.equal(context.squarecoilWorkbookHours_(bookBlob(workbook(['INSTALLATION'], crew('6')))), null);
});

test('the server follows workbook storage redirects without forwarding SquareCoil credentials', () => {
  const { context } = setup();
  const requests = [];
  const path = filePath(original, originalFile);
  const destination = 'https://example.s3.us-west-2.amazonaws.com/workbook.xlsx?X-Amz-Signature=fixture';
  context.UrlFetchApp.fetch = (url, request) => {
    requests.push({ url, cookie: request.headers.Cookie });
    return url === base + path
      ? { getResponseCode: () => 302, getAllHeaders: () => ({ Location: destination }) }
      : { getResponseCode: () => 200, getBlob: () => bookBlob(originalRows) };
  };
  assert.equal(context.lookupSquarecoilWorkbookEstimate_('260534').estimated_install_hours, 46);
  assert.deepEqual(requests, [
    { url: base + path, cookie: 'example-session' },
    { url: destination, cookie: undefined },
  ]);
});

test('the server declines untrusted download redirects before making another request', () => {
  const { context } = setup();
  const calls = [];
  for (const location of ['//external.example/workbook.xlsx', 'https://app.squarecoil.com@external.example/file',
    'https://external.example/file', 'https://app.squarecoil.com/login?next=download']) {
    context.UrlFetchApp.fetch = url => {
      calls.push(url);
      return { getResponseCode: () => 307, getAllHeaders: () => ({ Location: location }) };
    };
    assert.equal(context.lookupSquarecoilWorkbookEstimate_('260534').install_estimate_detail, 'download_redirect');
  }
  assert.deepEqual(calls, Array(4).fill(base + filePath(original, originalFile)));
});
