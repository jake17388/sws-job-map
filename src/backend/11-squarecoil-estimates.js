// ── Squarecoil Cost to Date ────────────────────────────────────────────────
// Credentials are stored only in Apps Script Script Properties. One login is
// reused for the whole KPI sync, and resolved job totals are cached for six
// hours so normal calendar refreshes do not repeatedly scrape Squarecoil.
const SQUARECOIL_ESTIMATE_BASE_URL = 'https://app.squarecoil.com';
const SQUARECOIL_ESTIMATE_BATCH_SIZE = 15;
const SQUARECOIL_ESTIMATE_CACHE_SECONDS = 21600;
const SQUARECOIL_ESTIMATE_STORED_PREFIX = 'SQUARECOIL_COST_TO_DATE_INSTALL_V1_';

function squarecoilEstimateCredentials_() {
  const properties = PropertiesService.getScriptProperties();
  return {
    email: properties.getProperty('SQUARECOIL_COST_TO_DATE_EMAIL') || '',
    password: properties.getProperty('SQUARECOIL_COST_TO_DATE_PASSWORD') || '',
  };
}

function isSquarecoilEstimateConfigured_() {
  const credentials = squarecoilEstimateCredentials_();
  return !!(credentials.email && credentials.password);
}

function squarecoilEstimateConnectionStatus_() {
  return { configured: isSquarecoilEstimateConfigured_() };
}

function saveSquarecoilEstimateCredentials_(emailValue, passwordValue) {
  const email = String(emailValue || '').trim();
  const password = String(passwordValue || '');
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || !password) {
    return {
      success: false,
      configured: false,
      error: 'Enter your Squarecoil sign-in email and password.',
    };
  }
  try {
    squarecoilEstimateLogin_(email, password);
  } catch (error) {
    return {
      success: false,
      configured: false,
      error: error.squarecoilMessage || 'Squarecoil sign-in could not be verified. Try again.',
    };
  }
  PropertiesService.getScriptProperties().setProperties({
    SQUARECOIL_COST_TO_DATE_EMAIL: email,
    SQUARECOIL_COST_TO_DATE_PASSWORD: password,
  }, false);
  return { success: true, configured: true };
}

function squarecoilEstimateResponseHeader_(response, name) {
  const headers = response.getAllHeaders ? response.getAllHeaders() : response.getHeaders();
  const wanted = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find(header => String(header).toLowerCase() === wanted);
  return key ? headers[key] : '';
}

function squarecoilEstimateMergeCookies_(currentCookie, response) {
  const merged = {};
  String(currentCookie || '').split(/;\s*/).forEach(pair => {
    const equals = pair.indexOf('=');
    if (equals > 0) merged[pair.slice(0, equals).trim()] = pair.slice(equals + 1).trim();
  });
  const raw = squarecoilEstimateResponseHeader_(response, 'Set-Cookie');
  const cookies = Array.isArray(raw) ? raw : String(raw || '').split(/,(?=\s*[^;,=\s]+=)/);
  cookies.forEach(cookie => {
    const match = String(cookie).match(/^\s*([^=;,\s]+)=([^;]*)/);
    if (match) merged[match[1]] = match[2];
  });
  return Object.keys(merged).map(key => `${key}=${merged[key]}`).join('; ');
}

function squarecoilEstimateGetRequest_(path, cookie) {
  return {
    url: SQUARECOIL_ESTIMATE_BASE_URL + path,
    method: 'get',
    headers: { Cookie: cookie, Accept: path.startsWith('/api/') ? 'application/json' : 'text/html' },
    followRedirects: false,
    muteHttpExceptions: true,
  };
}

function squarecoilEstimateGet_(path, cookie) {
  const request = squarecoilEstimateGetRequest_(path, cookie);
  return UrlFetchApp.fetch(request.url, request);
}

function squarecoilEstimateGetBatch_(paths, cookie) {
  const results = [];
  for (let index = 0; index < paths.length; index += SQUARECOIL_ESTIMATE_BATCH_SIZE) {
    const chunk = paths.slice(index, index + SQUARECOIL_ESTIMATE_BATCH_SIZE);
    const requests = chunk.map(path => squarecoilEstimateGetRequest_(path, cookie));
    let responses;
    try { responses = UrlFetchApp.fetchAll(requests); }
    catch (error) { responses = chunk.map(() => null); }
    responses.forEach((response, responseIndex) => {
      const status = response && response.getResponseCode();
      if (!status || status === 429 || status >= 500) {
        try { response = squarecoilEstimateGet_(chunk[responseIndex], cookie); }
        catch (error) { response = null; }
      }
      results.push(response);
    });
  }
  return results;
}

function squarecoilSignInError_(message) {
  const error = new Error(message);
  error.squarecoilMessage = message;
  return error;
}

function squarecoilEstimateLogin_(email, password) {
  const boundary = 'Squarecoil-' + Utilities.getUuid();
  const fields = Object.entries({ email, password });
  const payload = fields.map(([name, value]) => (
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  )).join('') + `--${boundary}--\r\n`;
  const login = UrlFetchApp.fetch(SQUARECOIL_ESTIMATE_BASE_URL + '/api/auth/login', {
    method: 'post',
    contentType: 'multipart/form-data; boundary=' + boundary,
    payload,
    headers: {
      Accept: 'application/json',
      Origin: SQUARECOIL_ESTIMATE_BASE_URL,
      Referer: SQUARECOIL_ESTIMATE_BASE_URL + '/login',
    },
    followRedirects: false,
    muteHttpExceptions: true,
  });
  const status = login.getResponseCode();
  if (status === 400 || status === 401) {
    throw squarecoilSignInError_('Squarecoil rejected the sign-in. Check your email and password.');
  }
  const loginCookie = squarecoilEstimateMergeCookies_('', login);
  if (status !== 200 || !loginCookie) {
    throw squarecoilSignInError_('Squarecoil did not return a member session. Try again or check your sign-in method.');
  }
  const projects = squarecoilEstimateGet_('/projects', loginCookie);
  if (projects.getResponseCode() !== 200 || !/aria-label=["']Search projects["']/i.test(projects.getContentText())) {
    throw squarecoilSignInError_('Squarecoil sign-in could not be verified on the Projects page. Check that your member account can open Projects.');
  }
  return squarecoilEstimateMergeCookies_(loginCookie, projects);
}

function squarecoilEstimateJson_(response) {
  if (!response || response.getResponseCode() !== 200) return null;
  try { return JSON.parse(response.getContentText()); }
  catch (error) { return null; }
}

function squarecoilProjectIdFromSearch_(data, jobNum) {
  if (!Array.isArray(data?.projects)) return null;
  const ids = new Set();
  data.projects.forEach(project => {
    if (String(project?.displayId).trim() === jobNum
        && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(project.id)) {
      ids.add(project.id);
    }
  });
  return ids.size === 1 ? [...ids][0] : null;
}

function squarecoilInstallHoursFromCostToDate_(data) {
  if (!Array.isArray(data?.rows)) return null;
  const hours = [];
  for (const row of data.rows) {
    const department = String(row?.department || '').trim().toLowerCase().replace(/\s*\/\s*/g, ' / ');
    if (!/^install(?:ation)?\b/.test(department) && department !== 'loading / unloading') continue;
    if (row.estimatedAbsent) continue;
    if (!Number.isFinite(row.estimatedHours) || row.estimatedHours < 0) return null;
    hours.push(row.estimatedHours);
  }
  if (!hours.length) return null;
  return Math.round(hours.reduce((sum, value) => sum + value, 0) * 100) / 100;
}

function squarecoilEstimateCache_() {
  if (typeof CacheService === 'undefined') return null;
  try { return CacheService.getScriptCache(); }
  catch (error) { return null; }
}

function squarecoilEstimateCacheKey_(jobNum) {
  return `squarecoil_cost_to_date_install_v1_${jobNum}`;
}

function squarecoilEstimateStoredKey_(jobNum) {
  return `${SQUARECOIL_ESTIMATE_STORED_PREFIX}${jobNum}`;
}

function squarecoilEstimateReadStored_(jobNum) {
  if (typeof PropertiesService === 'undefined') return null;
  try {
    const properties = PropertiesService.getScriptProperties();
    const raw = properties.getProperty(squarecoilEstimateStoredKey_(jobNum));
    if (!raw) return null;
    return squarecoilEstimateParseRecord_(raw);
  } catch (error) {
    return null;
  }
}

function squarecoilEstimateParseRecord_(raw) {
  const record = JSON.parse(raw);
  if (!record || !Number.isFinite(record.hours) || record.hours < 0) return null;
  return record;
}

function squarecoilEstimateWriteStored_(jobNum, record) {
  if (typeof PropertiesService === 'undefined') return;
  try {
    PropertiesService.getScriptProperties().setProperty(squarecoilEstimateStoredKey_(jobNum), JSON.stringify(record));
  } catch (error) {
    // CacheService still keeps the live result available when persistence fails.
  }
}

function squarecoilEstimateStoredIsFresh_(record) {
  const updatedAt = Date.parse(record && record.updatedAt || '');
  return Number.isFinite(updatedAt)
    && Date.now() - updatedAt < SQUARECOIL_ESTIMATE_CACHE_SECONDS * 1000;
}

function squarecoilEstimateResponseSummary_(responses) {
  const counts = {};
  responses.forEach(response => {
    const status = response ? String(response.getResponseCode()) : 'no response';
    counts[status] = (counts[status] || 0) + 1;
  });
  return Object.entries(counts).map(([status, count]) => `${count} × ${status}`).join(', ');
}

function squarecoilInstallHoursByJob_(jobNums, forceRefresh, cacheOnly, sessionCookie) {
  const unique = Array.from(new Set((jobNums || [])
    .map(value => String(value || '').trim())
    .filter(value => /^\d{5,6}$/.test(value))));
  const totals = new Map();
  const cache = squarecoilEstimateCache_();
  const missing = [];
  unique.forEach(jobNum => {
    if (!forceRefresh) {
      let cached = null;
      if (cache) {
        try { cached = squarecoilEstimateParseRecord_(cache.get(squarecoilEstimateCacheKey_(jobNum))); }
        catch (error) { /* fall back to the durable record */ }
      }
      const record = cached || squarecoilEstimateReadStored_(jobNum);
      if (record && (cacheOnly || squarecoilEstimateStoredIsFresh_(record))) {
        totals.set(jobNum, record.hours);
        return;
      }
    }
    if (!cacheOnly) missing.push(jobNum);
  });
  if (!missing.length) return totals;

  let cookie = sessionCookie;
  if (!cookie) {
    const credentials = squarecoilEstimateCredentials_();
    if (!credentials.email || !credentials.password) return totals;
    cookie = squarecoilEstimateLogin_(credentials.email, credentials.password);
  }
  const searches = squarecoilEstimateGetBatch_(
    missing.map(jobNum => `/api/projects?q=${jobNum}&working=1&limit=25`), cookie);
  const projects = [];
  missing.forEach((jobNum, index) => {
    const projectId = squarecoilProjectIdFromSearch_(squarecoilEstimateJson_(searches[index]), jobNum);
    if (projectId) projects.push({ jobNum, path: `/api/projects/${projectId}/cost-to-date` });
  });
  const details = squarecoilEstimateGetBatch_(projects.map(project => project.path), cookie);
  projects.forEach(({ jobNum }, index) => {
    const hours = squarecoilInstallHoursFromCostToDate_(squarecoilEstimateJson_(details[index]));
    if (hours == null) return;
    const record = { hours, updatedAt: new Date().toISOString() };
    totals.set(jobNum, record.hours);
    if (cache) {
      try { cache.put(squarecoilEstimateCacheKey_(jobNum), JSON.stringify(record), SQUARECOIL_ESTIMATE_CACHE_SECONDS); }
      catch (error) { /* the live result remains usable */ }
    }
    squarecoilEstimateWriteStored_(jobNum, record);
  });
  if (forceRefresh && !totals.size) {
    if (!projects.length) {
      throw squarecoilSignInError_(
        `Squarecoil project search found no exact matches for ${missing.length} jobs. Search responses: ${squarecoilEstimateResponseSummary_(searches)}.`
      );
    }
    throw squarecoilSignInError_(
      `Squarecoil matched ${projects.length} of ${missing.length} projects but could not read installation hours. Cost to Date responses: ${squarecoilEstimateResponseSummary_(details)}.`
    );
  }
  return totals;
}
