// The map reads cached results with the job lists and resolves older or missing estimates in the background.
const MAP_INSTALL_ESTIMATE_BATCH = 6;
const MAP_INSTALL_ESTIMATE_SCOPE_MS = 24 * 60 * 60 * 1000;

function mapInstallEstimateJobNums_(values) {
  return [...new Set(values.map(normalizeJobNumber_).filter(Boolean))];
}

function mapInstallEstimateScope_(jobNums) {
  const payload = Utilities.base64EncodeWebSafe(JSON.stringify({
    jobs: mapInstallEstimateJobNums_(jobNums), expires: Date.now() + MAP_INSTALL_ESTIMATE_SCOPE_MS,
  }));
  return payload + '.' + signPayload('map-install-estimates:' + payload);
}

function mapInstallEstimateScopedJobs_(scope, jobNums) {
  if (!Array.isArray(jobNums) || jobNums.length > MAP_INSTALL_ESTIMATE_BATCH || typeof scope !== 'string' ||
      scope.length > 64000) return [];
  const [payload, signature, extra] = scope.split('.');
  if (!payload || !signature || extra !== undefined || signPayload('map-install-estimates:' + payload) !== signature) return [];
  try {
    const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(payload)).getDataAsString());
    if (!Number.isFinite(claims.expires) || claims.expires <= Date.now() || !Array.isArray(claims.jobs)) return [];
    const allowed = new Set(claims.jobs);
    return mapInstallEstimateJobNums_(jobNums).filter(jobNum => allowed.has(jobNum));
  } catch (error) {
    return [];
  }
}

function mapInstallWorkbookFresh_(record) {
  const ttl = record?.install_estimate_status === 'unavailable' ? 5 * 60 : SQUARECOIL_ESTIMATE_CACHE_SECONDS;
  return Number.isFinite(record?.checkedAt) && Date.now() - record.checkedAt < ttl * 1000;
}

function mapInstallEstimateResult_(workbook, costHours, pending = false) {
  if (workbook?.install_estimate_source === 'workbook') {
    return { ...squarecoilWorkbookResult_('ready', workbook.estimated_install_hours), install_estimate_pending: pending };
  }
  if (Number.isFinite(costHours) && costHours >= 0) {
    return {
      ...squarecoilWorkbookResult_('ready', costHours),
      install_estimate_source: 'cost_to_date',
      recommended_install_days: recommendedInstallDays_(costHours),
      install_estimate_pending: pending,
    };
  }
  return { ...squarecoilWorkbookResult_('unavailable'), install_estimate_pending: pending };
}

function mapInstallCostHours_(jobNums, cacheOnly, cookie) {
  if (!jobNums.length) return new Map();
  try { return squarecoilInstallHoursByJob_(jobNums, false, cacheOnly, cookie); }
  catch (error) { return new Map(); }
}

function attachMapInstallEstimates_(jobs, numberField) {
  const jobNums = mapInstallEstimateJobNums_(jobs.map(job => job[numberField]));
  const workbooks = new Map(jobNums.map(jobNum => [jobNum, readSquarecoilWorkbookEstimate_(jobNum)]));
  const cost = mapInstallCostHours_(jobNums.filter(jobNum => workbooks.get(jobNum)?.install_estimate_source !== 'workbook'), true);
  return jobs.map(job => {
    const jobNum = normalizeJobNumber_(job[numberField]);
    const workbook = workbooks.get(jobNum);
    return { ...job, ...mapInstallEstimateResult_(workbook, cost.get(jobNum), !!jobNum && !mapInstallWorkbookFresh_(workbook)) };
  });
}

function resolveMapInstallEstimates_(jobNums) {
  const workbooks = new Map(jobNums.map(jobNum => [jobNum, readSquarecoilWorkbookEstimate_(jobNum)]));
  const needsWorkbook = jobNums.filter(jobNum => !mapInstallWorkbookFresh_(workbooks.get(jobNum)));
  let cookie;
  if (needsWorkbook.length) {
    try {
      const credentials = squarecoilEstimateCredentials_();
      if (credentials.email && credentials.password) cookie = squarecoilEstimateLogin_(credentials.email, credentials.password);
    } catch (error) { /* cached estimates remain available during connection failures */ }
    if (cookie) {
      needsWorkbook.forEach(jobNum => {
        const result = lookupSquarecoilWorkbookEstimate_(jobNum, cookie);
        if (result.install_estimate_status !== 'unavailable' || workbooks.get(jobNum)?.install_estimate_source !== 'workbook') {
          workbooks.set(jobNum, result);
        }
      });
    }
  }

  const fallbackJobs = jobNums.filter(jobNum => workbooks.get(jobNum)?.install_estimate_source !== 'workbook');
  const cachedCost = mapInstallCostHours_(fallbackJobs, true);
  const liveCost = cookie ? mapInstallCostHours_(fallbackJobs, false, cookie) : new Map();
  return Object.fromEntries(jobNums.map(jobNum => [
    jobNum,
    mapInstallEstimateResult_(workbooks.get(jobNum), liveCost.get(jobNum) ?? cachedCost.get(jobNum)),
  ]));
}
