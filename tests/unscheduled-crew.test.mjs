import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const frontendHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const frontendTemplate = readFileSync(new URL('../src/frontend/index.html', import.meta.url), 'utf8');
const frontendSource = readFileSync(new URL('../src/frontend/app.js', import.meta.url), 'utf8');
const frontendStyles = readFileSync(new URL('../src/frontend/style.css', import.meta.url), 'utf8');
const backendSource = readFileSync(new URL('../src/backend/05-unscheduled-jobs.js', import.meta.url), 'utf8');

test('the unscheduled form offers optional crew buttons in a compact dropdown', () => {
  assert.match(frontendHtml, /Crew \(optional\)/);
  assert.match(frontendTemplate, /<details[^>]*class="[^"]*unscheduled-crew-dropdown[^"]*"/);
  assert.match(frontendTemplate, /<summary[^>]*id="unscheduled-crew-summary"[^>]*>Select crew members<\/summary>/);
  assert.match(frontendTemplate, /id="unscheduled-crew-summary"[\s\S]*id="unscheduled-crew-btns"[\s\S]*<\/details>/);
  assert.match(frontendSource, /function toggleUnscheduledCrew\(name\)/);
  assert.match(frontendSource, /unscheduled-crew-summary/);
  assert.match(frontendStyles, /\.unscheduled-crew-dropdown\s*>\s*summary/);
});

test('the unscheduled form is collapsed behind a calendar toggle and keeps all controls together', () => {
  assert.match(frontendTemplate, /id="unsched-toggle"[^>]*onclick="toggleUnschedPanel\(\)"/);
  assert.match(frontendTemplate, /class="[^"]*calendar-icon[^"]*"/);
  assert.match(frontendTemplate, /id="unsched-collapsible"[\s\S]*id="u-num"[\s\S]*id="u-title"[\s\S]*id="u-addr"[\s\S]*Crew \(optional\)[\s\S]*id="unscheduled-crew-btns"[\s\S]*id="add-btn"/);
  assert.match(frontendSource, /function toggleUnschedPanel\(\)[\s\S]*unsched-collapsible[\s\S]*unsched-toggle/);
  assert.match(frontendStyles, /#unsched-collapsible\s*\{[^}]*display:\s*none/);
  assert.match(frontendStyles, /#unsched-collapsible\.open\s*\{[^}]*display:\s*block/);
});

test('new and edited unscheduled jobs send optional crew assignments', () => {
  assert.match(frontendSource, /const crew = getSelectedUnscheduledCrew\(\)/);
  assert.match(frontendSource, /address: addr, crew/);
  assert.match(frontendSource, /setUnscheduledCrew\(job\.crew\s*\|\|\s*\[\]\)/);
  assert.match(frontendSource, /setUnscheduledCrew\(\[\]\)/);
});

test('clicking an unscheduled job focuses its map pin while the pencil opens editing', () => {
  assert.match(
    frontendSource,
    /id="item-unsched-\$\{i\}" onclick="focusUnsched\('\$\{escapeHtml\(job\.id\)\}'\)"/,
  );
  assert.match(
    frontendSource,
    /class="btn-edit" onclick="event\.stopPropagation\(\);editUnsched\('\$\{escapeHtml\(job\.id\)\}'\)"/,
  );
  assert.doesNotMatch(
    frontendSource,
    /id="item-unsched-\$\{i\}" onclick="\$\{isAdmin\(\) \? `openUnscheduledScheduler/,
  );
});

test('editing an unscheduled job reveals the editor before focusing its fields', () => {
  assert.match(
    frontendSource,
    /function editUnsched\(id\)[\s\S]*unsched-collapsible'\)\.classList\.add\('open'\)[\s\S]*unsched-toggle'\)\.classList\.add\('open'\)/,
  );
});

test('saving an unscheduled edit re-enables Add to Map', async () => {
  const button = { disabled: false, textContent: 'Save Changes' };
  const elements = {
    'add-btn': button,
    'u-num': { value: '123456' },
    'u-title': { value: 'Updated job' },
    'u-addr': { value: '100 Main St' },
    'cancel-edit-btn': { style: {} },
  };
  const save = Promise.withResolvers();
  const context = vm.createContext({
    editingId: 'job-1',
    document: {
      getElementById: id => elements[id],
      querySelector: () => ({ textContent: '' }),
    },
    getSelectedUnscheduledCrew: () => [],
    getUnscheduledTruckAssignments: () => ({}),
    setUnscheduledCrew() {},
    setUnscheduledTruckAssignments() {},
    scriptPost: () => save.promise,
    closeAddModal() {},
    loadUnscheduled() {},
  });
  const editFunctions = frontendSource.slice(
    frontendSource.indexOf('function submitUnschedForm()'),
    frontendSource.indexOf('// ── Pull-to-refresh'),
  );
  vm.runInContext(`${editFunctions}\nsubmitUnschedForm();`, context);
  assert.equal(button.disabled, true);

  save.resolve({ success: true });
  await save.promise;

  assert.equal(context.editingId, null);
  assert.equal(button.textContent, '+ Add to map');
  assert.equal(button.disabled, false);
});

test('the backend reads and stores crew in the seventh sheet column', () => {
  assert.match(backendSource, /crew:\s*normalizeUnscheduledCrew_\(row\[6\]\)/);
  assert.match(backendSource, /setValue\('Crew'\)/);
  assert.match(backendSource, /crewResult\.crew\.join\('\/'\)/);
  assert.match(backendSource, /getRange\(i \+ 1, 7\)\.setValue/);
});

test('crew normalization accepts an empty assignment and filters unknown names', () => {
  assert.match(backendSource, /function normalizeUnscheduledCrew_\(value\)/);
  assert.match(backendSource, /if \(!value\) return \[\];/);
  assert.match(backendSource, /CREW_NAMES\.filter\(name => normalized\.includes\(name\)\)/);
});
