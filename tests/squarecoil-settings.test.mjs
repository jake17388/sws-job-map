import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const squarecoilSource = readFileSync(new URL('../src/backend/11-squarecoil-estimates.js', import.meta.url), 'utf8');
const routingSource = readFileSync(new URL('../src/backend/03-routing.js', import.meta.url), 'utf8');
const htmlSource = readFileSync(new URL('../src/frontend/index.html', import.meta.url), 'utf8');
const frontendSource = readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');

function squarecoilContext(initial = {}) {
  const values = { ...initial };
  const writes = [];
  const context = vm.createContext({
    Map,
    Set,
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty: key => values[key] || '',
          setProperty(key, value) { values[key] = value; },
          setProperties(next) {
            writes.push({ ...next });
            Object.assign(values, next);
          },
        };
      },
    },
  });
  vm.runInContext(squarecoilSource, context);
  return { context, values, writes };
}

test('valid Squarecoil credentials are verified before being stored', () => {
  const backend = squarecoilContext();
  const attempts = [];
  backend.context.squarecoilEstimateLogin_ = (email, password) => {
    attempts.push([email, password]);
    return 'authenticated-cookie';
  };

  const result = backend.context.saveSquarecoilEstimateCredentials_(' install.admin@example.com ', 'secret-value');

  assert.deepEqual(attempts, [['install.admin@example.com', 'secret-value']]);
  assert.deepEqual(backend.writes, [{
    SQUARECOIL_COST_TO_DATE_EMAIL: 'install.admin@example.com',
    SQUARECOIL_COST_TO_DATE_PASSWORD: 'secret-value',
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { success: true, configured: true });
  assert.equal(JSON.stringify(result).includes('secret-value'), false);
});

test('rejected Squarecoil credentials are not stored or echoed', () => {
  const backend = squarecoilContext();
  backend.context.squarecoilEstimateLogin_ = () => {
    throw new Error('remote failure containing secret-value');
  };

  const result = backend.context.saveSquarecoilEstimateCredentials_('install.admin@example.com', 'secret-value');

  assert.deepEqual(backend.writes, []);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    success: false,
    configured: false,
    error: 'Squarecoil sign-in could not be verified. Try again.',
  });
  assert.equal(JSON.stringify(result).includes('secret-value'), false);
});

test('a member login stores the project total and returns the installation subtotal for the KPI', () => {
  const backend = squarecoilContext({
    SQUARECOIL_COST_TO_DATE_EMAIL: 'member@example.com',
    SQUARECOIL_COST_TO_DATE_PASSWORD: 'example-password',
  });
  const project = '/projects/11111111-1111-4111-8111-111111111111';
  const response = (html, headers = {}) => ({
    getContentText: () => html,
    getResponseCode: () => 200,
    getAllHeaders: () => headers,
  });
  const requests = [];
  backend.context.Utilities = { getUuid: () => 'test-boundary' };
  backend.context.UrlFetchApp = {
    fetch(url, options) {
      requests.push(url);
      if (url.endsWith('/api/auth/login')) {
        assert.equal(options.method, 'post');
        assert.equal(options.followRedirects, false);
        assert.match(options.contentType, /^multipart\/form-data/);
        assert.ok(options.payload.includes('name="email"\r\n\r\nmember@example.com'));
        return response('{}', { 'Set-Cookie': ['session.0=a; Path=/', 'session.1=b; Path=/'] });
      }
      assert.equal(options.headers.Cookie, 'session.0=a; session.1=b');
      return response('<input aria-label="Search projects">');
    },
    fetchAll(items) {
      return items.map(({ url, headers }) => {
        requests.push(url);
        assert.equal(headers.Cookie, 'session.0=a; session.1=b');
        if (url.endsWith('/projects?q=261514')) {
          return response(`<a href="${project}?from=q%3D261514">261514</a>`);
        }
        if (url.endsWith('/projects?q=261515')) return response('<p>No projects match.</p>');
        return response(`<table>
          <thead><tr><th>Department</th><th>Estimate notes</th><th>Estimated</th><th>Actual</th></tr></thead>
          <tbody>
            <tr><td>Permitting</td><td></td><td>4.00</td><td>0.00</td></tr>
            <tr><td>Project management</td><td></td><td>2.00</td><td>0.00</td></tr>
            <tr><td>File Prep</td><td></td><td>2.00</td><td>0.00</td></tr>
            <tr><td>Installation</td><td></td><td>6.00</td><td>0.00</td></tr>
            <tr><td>Installation Bucket truck</td><td></td><td>6.00</td><td>0.00</td></tr>
          </tbody>
          <tfoot><tr><td>Total</td><td></td><td>20.00</td><td>0.00</td></tr></tfoot>
        </table>`);
      });
    },
  };

  const totals = backend.context.squarecoilInstallHoursByJob_(['261514', '261515', '261514'], true);

  assert.deepEqual([...totals], [['261514', 12]]);
  assert.deepEqual(requests, [
    '/api/auth/login', '/projects', '/projects?q=261514', '/projects?q=261515', project + '?tab=cost-to-date',
  ].map(path => 'https://app.squarecoil.com' + path));
  const record = JSON.parse(backend.values.SQUARECOIL_COST_TO_DATE_V1_261514);
  assert.equal(record.hours, 20);
  assert.equal(record.installHours, 12);
  assert.equal(backend.values.SQUARECOIL_COST_TO_DATE_V1_261515, undefined);
});

test('Squarecoil status and credential updates are admin-only routes', () => {
  const calls = [];
  let refreshCalls = 0;
  const context = vm.createContext({
    JSON,
    UNAUTHORIZED: { error: 'unauthorized' },
    json: value => value,
    resolveActor_: token => token === 'admin-token'
      ? { name: 'Jake Banks', role: 'admin' }
      : token === 'viewer-token' ? { name: 'Viewer', role: 'viewer' } : null,
    isAdmin_: actor => !!actor && actor.role === 'admin',
    squarecoilEstimateConnectionStatus_: () => ({ configured: true }),
    saveSquarecoilEstimateCredentials_: (email, password) => {
      calls.push([email, password]);
      return { success: true, configured: true };
    },
    refreshJobMapEstimatedHours_: () => {
      refreshCalls += 1;
      return { success: true, jobs_requested: 2, jobs_resolved: 2 };
    },
  });
  vm.runInContext(routingSource, context);

  assert.deepEqual(
    context.doGet({ parameter: { action: 'getSquarecoilEstimateStatus', token: 'admin-token' } }),
    { configured: true },
  );
  assert.deepEqual(
    context.doGet({ parameter: { action: 'getSquarecoilEstimateStatus', token: 'viewer-token' } }),
    { error: 'unauthorized' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.doPost({ postData: { contents: JSON.stringify({
      action: 'saveSquarecoilEstimateCredentials',
      token: 'viewer-token',
      email: 'viewer@example.com',
      password: 'secret-value',
    }) } }))),
    { error: 'forbidden' },
  );
  assert.deepEqual(
    context.doPost({ postData: { contents: JSON.stringify({
      action: 'saveSquarecoilEstimateCredentials',
      token: 'admin-token',
      email: 'install.admin@example.com',
      password: 'secret-value',
    }) } }),
    { success: true, configured: true },
  );
  assert.deepEqual(calls, [['install.admin@example.com', 'secret-value']]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.doPost({ postData: { contents: JSON.stringify({
      action: 'refreshJobMapEstimatedHours',
      token: 'viewer-token',
    }) } }))),
    { error: 'forbidden' },
  );
  assert.deepEqual(
    context.doPost({ postData: { contents: JSON.stringify({
      action: 'refreshJobMapEstimatedHours',
      token: 'admin-token',
    }) } }),
    { success: true, jobs_requested: 2, jobs_resolved: 2 },
  );
  assert.equal(refreshCalls, 1);
});

test('settings provide an admin-only password form without prefilled secrets', () => {
  assert.match(htmlSource, /id="squarecoil-settings-card"[^>]+hidden/);
  assert.match(htmlSource, /id="squarecoil-email"[^>]+autocomplete="username"/);
  assert.match(htmlSource, /id="squarecoil-password"[^>]+type="password"[^>]+autocomplete="current-password"/);
  assert.match(htmlSource, /onclick="saveSquarecoilSettings\(\)"/);
  assert.match(htmlSource, /id="squarecoil-refresh-button"[^>]+onclick="refreshSquarecoilEstimatedHours\(\)"/);
  assert.match(frontendSource, /squarecoil-settings-card[\s\S]{0,300}isAdmin\(\)/);
  assert.match(frontendSource, /action:\s*'saveSquarecoilEstimateCredentials'/);
  assert.match(frontendSource, /function refreshSquarecoilEstimatedHours\(\)/);
  assert.match(frontendSource, /action:\s*'refreshJobMapEstimatedHours'/);
  assert.match(frontendSource, /Promise\.all\(\[loadJobs\(\), loadUnscheduled\(\)\]\)/);
  assert.match(frontendSource, /squarecoil-password'\)\.value\s*=\s*''/);
  assert.doesNotMatch(frontendSource, /localStorage[^\n]+squarecoil/i);
});
