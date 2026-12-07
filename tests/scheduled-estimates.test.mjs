import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const calendarSource = readFileSync(new URL('../src/backend/04-calendar-jobs.js', import.meta.url), 'utf8');
const unscheduledSource = readFileSync(new URL('../src/backend/05-unscheduled-jobs.js', import.meta.url), 'utf8');
const workbookSource = readFileSync(new URL('../src/backend/16-squarecoil-workbooks.js', import.meta.url), 'utf8');
const estimateSource = readFileSync(new URL('../src/backend/17-map-install-estimates.js', import.meta.url), 'utf8');
const frontendSource = readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');

function scheduledContext({ estimateTotals, estimateError, includeNonInstall = false, workbooks = new Map() } = {}) {
  const calls = [];
  const event = {
    getTitle: () => '(Johnny) 260242 Seton Catholic Gym',
    getLocation: () => '1150 N Dobson Rd',
    getStartTime: () => new Date(2026, 10, 3),
    getEndTime: () => new Date(2026, 10, 4),
    getId: () => 'event-1',
    getTag: () => null,
  };
  const calendars = new Map([
    ['install-calendar', { getEvents: () => [event] }],
    ['service-calendar', { getEvents: () => includeNonInstall ? [{
      ...event,
      getTitle: () => '261999 Service Call',
      getId: () => 'event-2',
    }] : [] }],
    ['excavation-calendar', { getEvents: () => includeNonInstall ? [{
      ...event, getTitle: () => 'Excavation without job number', getId: () => 'event-3',
    }] : [] }],
  ]);
  const context = vm.createContext({
    console,
    SQUARECOIL_ESTIMATE_CACHE_SECONDS: 21600,
    INSTALL_CAL_ID: 'install-calendar',
    SERVICE_CAL_ID: 'service-calendar',
    EXCAV_CAL_ID: 'excavation-calendar',
    TRUCK_ASSIGNMENTS_TAG: 'sws_truck_assignments_v1',
    SKIP_KEYWORDS: [],
    CREW_NAMES: ['Johnny'],
    CalendarApp: { getCalendarById: id => calendars.get(id) || null },
    formatDate: date => [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'),
    ].join('-'),
    normalizeCrew: values => values,
    normalizeStoredTruckAssignments_: () => ({}),
    recommendedInstallDays_: hours => hours > 10 ? 2 : hours > 0 ? 1 : null,
    squarecoilInstallHoursByJob_: (jobNums, forceRefresh, cacheOnly) => {
      calls.push({ jobNums: [...jobNums], forceRefresh, cacheOnly });
      if (estimateError) throw estimateError;
      return estimateTotals || new Map();
    },
  });
  vm.runInContext([calendarSource, unscheduledSource, workbookSource, estimateSource].join('\n'), context);
  context.readSquarecoilWorkbookEstimate_ = jobNum => workbooks.get(jobNum);

  return { context, calls };
}

test('scheduled jobs use workbook first, cached Cost to Date second, and queue numbers that need verification', () => {
  const backend = scheduledContext({
    estimateTotals: new Map([['260242', 0], ['261999', 10]]),
    workbooks: new Map([['260242', {
      install_estimate_source: 'workbook', estimated_install_hours: 46, checkedAt: Date.now(),
    }]]),
    includeNonInstall: true,
  });

  const result = backend.context.getJobs({ parameter: { from: '2026-11-03', to: '2026-11-03' } });

  assert.deepEqual(backend.calls, [{ jobNums: ['261999'], forceRefresh: false, cacheOnly: true }]);
  assert.equal(result.jobs[0].estimated_install_hours, 46);
  assert.equal('estimated_drive_hours' in result.jobs[0], false);
  assert.equal(result.jobs[0].recommended_install_days, null);
  assert.equal(result.jobs[0].install_estimate_pending, false);
  assert.equal(result.jobs[1].estimated_install_hours, 10);
  assert.equal(result.jobs[1].install_estimate_source, 'cost_to_date');
  assert.equal(result.jobs[1].install_estimate_pending, true);
  assert.equal(result.jobs[2].install_estimate_status, 'unavailable');
  assert.equal(result.jobs[2].install_estimate_pending, false);
});

test('SquareCoil failures leave scheduled jobs available with an unknown estimate', () => {
  const backend = scheduledContext({ estimateError: new Error('SquareCoil unavailable') });

  const result = backend.context.getJobs({ parameter: { from: '2026-11-03', to: '2026-11-03' } });

  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].estimated_install_hours, null);
});

test('scheduled list rows and map cards display estimated install hours', () => {
  assert.match(frontendSource, /function scheduledCardHTML\(job\)[\s\S]*estimatedInstallHoursHTML\(job\)[\s\S]*function estimatedInstallHoursHTML/);
  assert.match(frontendSource, /id="item-sched-\$\{idx\}"[\s\S]*estimatedInstallHoursHTML\(job\)[\s\S]*list\.innerHTML/);
  assert.doesNotMatch(frontendSource, /Drive round trip:/);
  assert.doesNotMatch(frontendSource, /estimated_drive_hours/);
  assert.match(frontendSource, /Recommended:/);
  assert.doesNotMatch(frontendSource, /Recommended \(1 installer\):/);
});
