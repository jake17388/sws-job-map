import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
const backend = [
  '03-routing.js', '05-unscheduled-jobs.js', '11-squarecoil-estimates.js',
  '16-squarecoil-workbooks.js', '17-map-install-estimates.js',
].map(name => source('backend/' + name)).join('\n');
const frontend = source('frontend/app.js');
const plain = value => JSON.parse(JSON.stringify(value));
const workbook = hours => ({
  install_estimate_status: 'ready', install_estimate_source: 'workbook', estimated_install_hours: hours,
});
const cost = hours => ({
  install_estimate_status: 'ready', install_estimate_source: 'cost_to_date',
  estimated_install_hours: hours, recommended_install_days: 1,
});

function backendContext() {
  const calls = [];
  const context = vm.createContext({
    Utilities: {
      base64EncodeWebSafe: value => Buffer.from(value).toString('base64url'),
      base64DecodeWebSafe: value => Buffer.from(value, 'base64url'),
      newBlob: value => ({ getDataAsString: () => value.toString() }),
    },
    signPayload: value => createHmac('sha256', 'fixture-only').update(value).digest('base64url'),
    resolveActor_: token => token === 'viewer' ? { role: 'viewer' } : null,
    recommendedInstallDays_: hours => hours > 0 ? 1 : null,
    json: value => value,
    UNAUTHORIZED: { error: 'unauthorized' },
    getJobs: () => ({ jobs: [{ num: '260534', type: 'install' }, { num: '261347', type: 'service' }] }),
  });
  vm.runInContext(backend, context);
  context.getUnsched = () => ({ jobs: [{ job_num: 261349 }] });
  context.readSquarecoilWorkbookEstimate_ = jobNum => jobNum === '261350'
    ? { ...workbook(12), checkedAt: Date.now() } : null;
  context.squarecoilEstimateCredentials_ = () => ({ email: 'fixture@example.com', password: 'fake' });
  context.squarecoilEstimateLogin_ = () => (calls.push(['login']), 'test-session');
  context.lookupSquarecoilWorkbookEstimate_ = (job, cookie) => {
    calls.push(['workbook', job, cookie]);
    return job === '260534' ? workbook(46) : { install_estimate_status: 'review' };
  };
  context.squarecoilInstallHoursByJob_ = (jobs, force, cacheOnly, cookie) => {
    calls.push([cacheOnly ? 'cached-cost' : 'live-cost', [...jobs], cookie ?? null]);
    return new Map(jobs.flatMap(job => {
      if (job === '261347' && !cacheOnly) return [[job, 6]];
      if (job === '260534' || job === '261350') return [[job, 0]];
      return [];
    }));
  };
  return { context, calls };
}

test('a single SquareCoil session prioritizes verified workbooks and resolves live Cost to Date only for remaining jobs', () => {
  const { context, calls } = backendContext();
  const results = context.resolveMapInstallEstimates_(['260534', '261347', '261349', '261350']);
  assert.equal(results['260534'].estimated_install_hours, 46);
  assert.equal(results['260534'].recommended_install_days, null);
  assert.equal(results['261347'].estimated_install_hours, 6);
  assert.equal(results['261347'].install_estimate_source, 'cost_to_date');
  assert.equal(results['261349'].estimated_install_hours, null);
  assert.equal(results['261349'].install_estimate_status, 'unavailable');
  assert.equal(results['261350'].estimated_install_hours, 12);
  assert.deepEqual(calls, [
    ['login'],
    ['workbook', '260534', 'test-session'],
    ['workbook', '261347', 'test-session'],
    ['workbook', '261349', 'test-session'],
    ['cached-cost', ['261347', '261349'], null],
    ['live-cost', ['261347', '261349'], 'test-session'],
  ]);
});

test('a SquareCoil outage preserves cached allowances and distinguishes real Cost to Date zero from no estimate', () => {
  const { context } = backendContext();
  context.readSquarecoilWorkbookEstimate_ = jobNum => jobNum === '261350' ? workbook(12) : null;
  context.squarecoilEstimateLogin_ = () => { throw new Error('fixture outage'); };
  const result = context.resolveMapInstallEstimates_(['260534', '261349', '261350']);
  assert.equal(result['260534'].estimated_install_hours, 0);
  assert.equal(result['260534'].install_estimate_source, 'cost_to_date');
  assert.equal(result['261349'].install_estimate_status, 'unavailable');
  assert.equal(result['261350'].estimated_install_hours, 12);
});

test('a viewer can resolve scheduled and existing unscheduled map jobs only with valid, bounded map scopes', () => {
  const { context } = backendContext();
  const scheduled = context.doGet({ parameter: { action: 'getJobs', token: 'viewer' } });
  const unscheduled = context.doGet({ parameter: { action: 'getUnsched', token: 'viewer' } });
  const post = (estimate_scope, job_nums, token = 'viewer') => context.doPost({
    postData: { contents: JSON.stringify({ action: 'lookupMapInstallEstimates', estimate_scope, job_nums, token }) },
  });
  assert.deepEqual(Object.keys(post(scheduled.estimate_scope, ['260534', '261347', '261349', '260534']).estimates),
    ['260534', '261347']);
  assert.deepEqual(Object.keys(post(unscheduled.estimate_scope, ['261349', '261347']).estimates), ['261349']);
  assert.deepEqual(plain(post(scheduled.estimate_scope + 'invalid', ['260534']).estimates), {});
  assert.deepEqual(plain(post(scheduled.estimate_scope, Array(7).fill('260534')).estimates), {});
  assert.equal(post(scheduled.estimate_scope, ['260534'], 'anonymous').error, 'unauthorized');
});

function frontendContext() {
  const scheduled = ['260534', '261347', '261348'].map(num => ({
    num, event_id: 'event-' + num, install_estimate_pending: true,
  }));
  const unscheduled = [{ job_num: 261349, id: 'unscheduled', install_estimate_pending: true }];
  const calls = [];
  const popup = [];
  const context = vm.createContext({
    auth: { token: 'viewer' },
    scheduledJobs: scheduled,
    unscheduledJobs: unscheduled,
    activeTypes: new Set(['unscheduled']),
    mapEstimateScopes: { scheduled: 'scheduled-proof', unscheduled: 'unscheduled-proof' },
    mapEstimateRequest: null,
    JOBS_CACHE_KEY: 'scheduled',
    UNSCHED_CACHE_KEY: 'unscheduled',
    readCache: () => null,
    getVisibleScheduled: () => scheduled.slice(0, 2),
    openEstimateCardJob: scheduled[0],
    openJobCard(html) { popup.push(html); },
    renderList() { context.loadVisibleMapEstimates(); },
    scriptPost(request) {
      calls.push(plain(request));
      return Promise.resolve({ estimates: request.estimate_scope === 'scheduled-proof'
        ? { '260534': workbook(46), '261347': cost(6) }
        : { '261349': { install_estimate_status: 'unavailable' } } });
    },
  });
  vm.runInContext(frontend.slice(frontend.indexOf('function estimatedInstallHoursHTML('), frontend.indexOf('function unschedCardHTML('))
    + frontend.slice(frontend.indexOf('function mapEstimateJobNum('), frontend.indexOf('function removeUnsched(')), context);
  context.scheduledCardHTML = context.unschedCardHTML = context.estimatedInstallHoursHTML;
  return { context, scheduled, unscheduled, calls, popup };
}

test('visible scheduled and existing unscheduled cards resolve automatically in the background and update open cards', async () => {
  const app = frontendContext();
  const initial = app.context.loadVisibleMapEstimates();
  assert.equal(app.context.loadVisibleMapEstimates(), undefined);
  await initial;
  await app.context.mapEstimateRequest;
  assert.deepEqual(app.calls, [
    { action: 'lookupMapInstallEstimates', estimate_scope: 'scheduled-proof', job_nums: ['260534', '261347'] },
    { action: 'lookupMapInstallEstimates', estimate_scope: 'unscheduled-proof', job_nums: ['261349'] },
  ]);
  assert.equal(app.scheduled[0].install_estimate_source, 'workbook');
  assert.equal(app.scheduled[1].install_estimate_source, 'cost_to_date');
  assert.equal(app.scheduled[2].install_estimate_pending, true);
  assert.match(app.popup.at(-1), /46 estimated install hours · crew basis unverified/);
  assert.match(app.context.estimatedInstallHoursHTML(app.unscheduled[0]), /Estimate unavailable/);
});
