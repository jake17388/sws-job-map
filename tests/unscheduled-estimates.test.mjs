import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const backendSource = readFileSync(new URL('../src/backend/05-unscheduled-jobs.js', import.meta.url), 'utf8');
const squarecoilSource = readFileSync(new URL('../src/backend/11-squarecoil-estimates.js', import.meta.url), 'utf8');
const workbookSource = readFileSync(new URL('../src/backend/16-squarecoil-workbooks.js', import.meta.url), 'utf8');
const estimateSource = readFileSync(new URL('../src/backend/17-map-install-estimates.js', import.meta.url), 'utf8');
const frontendSource = readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');

function backendContext({ rows, estimateTotals, estimateError, workbooks = new Map() } = {}) {
  const calls = [];
  const context = vm.createContext({
    console,
    SQUARECOIL_ESTIMATE_CACHE_SECONDS: 21600,
    CREW_NAMES: [],
    SHEET_ID: 'jobs-sheet',
    UNSCHEDULED_SHEET_GID: 0,
    normalizeCrew: values => values,
    normalizeStoredTruckAssignments_: () => ({}),
    recommendedInstallDays_: hours => hours > 10 ? 2 : hours > 0 ? 1 : null,
    squarecoilInstallHoursByJob_: (jobNums, forceRefresh, cacheOnly) => {
      calls.push({ jobNums: [...jobNums], forceRefresh, cacheOnly });
      if (estimateError) throw estimateError;
      return estimateTotals || new Map();
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheets: () => [{
          getSheetId: () => 0,
          getDataRange: () => ({ getValues: () => rows || [['Job #']] }),
        }],
      }),
    },
  });
  vm.runInContext([backendSource, workbookSource, estimateSource].join('\n'), context);
  context.readSquarecoilWorkbookEstimate_ = jobNum => workbooks.get(jobNum);
  return { context, calls };
}

test('unscheduled jobs receive cached SquareCoil install totals in one batch', () => {
  const rows = [
    ['Job #', 'Job Name', 'Address', 'Added', 'ID', 'Added By', 'Crew', 'Truck Assignments'],
    ['260242', 'Seton Gym', '1150 N Dobson Rd', '', 'one', 'Jake', '', ''],
    ['261170', 'J Jill', '1660 S Val Vista Dr', '', 'two', 'Jake', '', ''],
  ];
  const backend = backendContext({
    rows,
    estimateTotals: new Map([['260242', 10], ['261170', 0]]),
  });

  const result = backend.context.getUnsched();

  assert.deepEqual(backend.calls, [{
    jobNums: ['260242', '261170'],
    forceRefresh: false,
    cacheOnly: true,
  }]);
  assert.equal(result.jobs[0].estimated_install_hours, 10);
  assert.equal('estimated_drive_hours' in result.jobs[0], false);
  assert.equal(result.jobs[0].recommended_install_days, 1);
  assert.equal(result.jobs[1].estimated_install_hours, 0);
  assert.equal('estimated_drive_hours' in result.jobs[1], false);
  assert.equal(result.jobs[1].recommended_install_days, null);
});

test('a cached workbook allowance takes priority over a zero in Cost to Date', () => {
  const workbook = {
    install_estimate_status: 'ready',
    install_estimate_source: 'workbook',
    estimated_install_hours: 46,
    recommended_install_days: null,
  };
  const { context } = backendContext({
    rows: [['Job #'], [260534, 'Example School']],
    estimateTotals: new Map([['260534', 0]]),
    workbooks: new Map([['260534', workbook]]),
  });
  const [job] = context.getUnsched().jobs;
  for (const [key, value] of Object.entries(workbook)) assert.equal(job[key], value);
});

test('SquareCoil failures leave unscheduled jobs available with an unknown estimate', () => {
  const rows = [
    ['Job #', 'Job Name', 'Address', 'Added', 'ID', 'Added By', 'Crew', 'Truck Assignments'],
    ['260242', 'Seton Gym', '1150 N Dobson Rd', '', 'one', 'Jake', '', ''],
  ];
  const backend = backendContext({ rows, estimateError: new Error('SquareCoil unavailable') });

  const result = backend.context.getUnsched();

  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].estimated_install_hours, null);
});

test('unscheduled list rows and map cards display estimated install hours', () => {
  assert.match(frontendSource, /function estimatedInstallHoursHTML\(job/);
  assert.match(frontendSource, /function unschedCardHTML\(job\)[\s\S]*estimatedInstallHoursHTML\(job/);
  assert.match(frontendSource, /id="item-unsched-\$\{i\}"[\s\S]*estimatedInstallHoursHTML\(job/);
  assert.match(frontendSource, /Est\. install hrs:/);
  assert.doesNotMatch(frontendSource, /Drive round trip:/);
  assert.doesNotMatch(frontendSource, /estimated_drive_hours/);
  assert.match(frontendSource, /Recommended:/);
  assert.doesNotMatch(frontendSource, /Recommended \(1 installer\):/);
  assert.match(frontendSource, /estimated_install_hours/);
});

test('SquareCoil batch requests retry sequentially after a transient server error', () => {
  const batchResponse = {
    getResponseCode: () => 503,
    getContentText: () => 'Service unavailable',
  };
  const authenticatedResponse = {
    getResponseCode: () => 200,
    getContentText: () => '<a href="/projects/11111111-1111-4111-8111-111111111111">261170</a>',
  };
  const sequentialRequests = [];
  const context = vm.createContext({
    console,
    Map,
    Set,
    UrlFetchApp: {
      fetchAll: () => [batchResponse],
      fetch: (url, options) => {
        sequentialRequests.push({ url, options });
        return authenticatedResponse;
      },
    },
  });
  vm.runInContext(squarecoilSource, context);

  const responses = context.squarecoilEstimateGetBatch_(['/projects?q=261170'], 'session=abc');

  assert.match(responses[0].getContentText(), />261170</);
  assert.equal(sequentialRequests.length, 1);
  assert.match(sequentialRequests[0].url, /\/projects\?q=261170$/);
  assert.equal(sequentialRequests[0].options.headers.Cookie, 'session=abc');
});

test('cache-only SquareCoil reads use the durable last-known estimate without network access', () => {
  const fetches = [];
  const stored = JSON.stringify({ hours: 102, updatedAt: '2026-11-03T12:00:00.000Z' });
  const context = vm.createContext({
    console,
    Map,
    Set,
    CacheService: { getScriptCache: () => ({ get: () => null, put: () => {} }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => key === 'SQUARECOIL_COST_TO_DATE_INSTALL_V1_260242' ? stored : '',
      }),
    },
    UrlFetchApp: { fetch: (...args) => fetches.push(args) },
  });
  vm.runInContext(squarecoilSource, context);

  const totals = context.squarecoilInstallHoursByJob_(['260242'], false, true);

  assert.equal(totals.get('260242'), 102);
  assert.equal(fetches.length, 0);
});

test('resolved SquareCoil estimates are written to the durable last-known store', () => {
  const stored = new Map();
  const context = vm.createContext({
    console,
    Map,
    Set,
    PropertiesService: {
      getScriptProperties: () => ({
        setProperty: (key, value) => stored.set(key, value),
      }),
    },
  });
  vm.runInContext(squarecoilSource, context);

  context.squarecoilEstimateWriteStored_('260242', { hours: 37.5, updatedAt: new Date().toISOString() });

  const record = JSON.parse(stored.get('SQUARECOIL_COST_TO_DATE_INSTALL_V1_260242'));
  assert.equal(record.hours, 37.5);
  assert.match(record.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
});

function frontendContext() {
  const fields = {
    'u-num': { value: '260534', focus() {} },
    'u-title': { value: 'Example School' },
    'u-addr': { value: 'Example address' },
  };
  const calls = [];
  const alerts = [];
  const popupDisplays = [];
  const mobileDisplays = [];
  const cacheWrites = [];
  let confirmSave;
  let finishLookup;
  let rejectLookup;
  const saveReply = new Promise(resolve => { confirmSave = resolve; });
  const lookupReply = new Promise((resolve, reject) => { finishLookup = resolve; rejectLookup = reject; });
  const context = vm.createContext({
    document: { getElementById: id => fields[id] },
    currentUser: 'Test admin',
    JOBS_CACHE_KEY: 'scheduled-cache',
    scheduledJobs: [],
    UNSCHED_CACHE_KEY: 'cache',
    unscheduledJobs: [{ id: 'existing', job_num: '261347' }],
    isAdmin: () => true,
    getSelectedUnscheduledCrew: () => [],
    getUnscheduledTruckAssignments: () => ({}),
    setUnscheduledCrew() {},
    setUnscheduledTruckAssignments() {},
    closeAddModal() {},
    renderList() {},
    geoCacheGet: () => ({ lat: 1, lng: 2 }),
    buildUnschedMarker(job) {
      job._iw = { setContent: html => popupDisplays.push(html) };
      context.openEstimateCardJob = job;
    },
    openJobCard: html => mobileDisplays.push(html),
    openEstimateCardJob: null,
    unschedCardHTML: job => context.estimatedInstallHoursHTML(job),
    readCache: key => key === 'cache' ? cacheWrites.at(-1) : null,
    writeCache: (_key, data) => cacheWrites.push(JSON.parse(JSON.stringify(data))),
    alert: message => alerts.push(message),
    scriptPost(data) {
      calls.push(JSON.parse(JSON.stringify(data)));
      return data.action === 'addUnsched' ? saveReply : lookupReply;
    },
  });
  vm.runInContext(frontendSource.slice(
    frontendSource.indexOf('function estimatedInstallHoursHTML('),
    frontendSource.indexOf('function unschedCardHTML('),
  ) + frontendSource.slice(
    frontendSource.indexOf('function addUnscheduled('),
    frontendSource.indexOf('function removeUnsched('),
  ), context);
  return { context, calls, alerts, popupDisplays, mobileDisplays, cacheWrites, confirmSave, finishLookup, rejectLookup };
}

test('saving a job automatically queries only that job and updates the open card and cache', async () => {
  const app = frontendContext();
  const completed = app.context.addUnscheduled();
  assert.deepEqual(app.calls.map(call => call.action), ['addUnsched']);
  app.confirmSave({ success: true, id: 123 });
  await new Promise(setImmediate);
  assert.deepEqual(app.calls[1], { action: 'lookupUnscheduledInstallEstimate', job_num: '260534' });
  assert.match(app.popupDisplays.at(-1), /Checking SquareCoil/);
  app.finishLookup({
    estimated_install_hours: 46, install_estimate_source: 'workbook', install_estimate_status: 'ready',
  });
  await completed;
  assert.match(app.popupDisplays.at(-1), /46 estimated install hours · crew basis unverified/);
  assert.match(app.mobileDisplays.at(-1), /SquareCoil estimating workbook/);
  assert.doesNotMatch(app.popupDisplays.at(-1), /Recommended/);
  assert.equal(app.cacheWrites.at(-1).jobs[1].estimated_install_hours, 46);
  assert.equal(app.context.unscheduledJobs[0].estimated_install_hours, undefined);
});

test('a failed estimate lookup leaves the saved job and shows an unavailable status', async () => {
  const app = frontendContext();
  const completed = app.context.addUnscheduled();
  app.confirmSave({ success: true, id: 123 });
  app.rejectLookup(new Error('Network unavailable'));
  await completed;
  assert.equal(app.context.unscheduledJobs[1].id, '123');
  assert.match(app.popupDisplays.at(-1), /Estimate unavailable/);
  assert.deepEqual(app.alerts, []);
});

test('an unsuccessful save never starts the workbook lookup', async () => {
  const app = frontendContext();
  const completed = app.context.addUnscheduled();
  app.confirmSave({ success: false, error: 'Sheet write unavailable' });
  await completed;
  assert.equal(app.calls.length, 1);
  assert.equal(app.context.unscheduledJobs.length, 1);
  assert.match(app.alerts[0], /Failed to save/);
});

test('the workbook route accepts exactly one normalized job number and requires an admin', () => {
  const calls = [];
  const routingContext = vm.createContext({
    resolveActor_: token => token,
    isAdmin_: actor => actor === 'admin',
    json: value => value,
    UNAUTHORIZED: { error: 'unauthorized' },
    resolveMapInstallEstimates_: jobs => calls.push(...jobs),
    mapInstallEstimateResult_: () => ({ install_estimate_status: 'unavailable' }),
  });
  vm.runInContext(backendSource + readFileSync(new URL('../src/backend/03-routing.js', import.meta.url), 'utf8'), routingContext);
  const post = (token, job_num) => routingContext.doPost({
    postData: { contents: JSON.stringify({ action: 'lookupUnscheduledInstallEstimate', token, job_num }) },
  });
  assert.equal(post('viewer', '260534').error, 'forbidden');
  assert.equal(post('admin', '260534 261347').install_estimate_status, 'unavailable');
  post('admin', ' 261347 ');
  assert.deepEqual(calls, ['261347']);
});
