const KPI_PRICE_REFRESH_DATE_KEY = 'INSTALL_KPI_PRICE_REFRESH_DATE';
const KPI_PRICE_CACHE_PREFIX = 'INSTALL_KPI_PRICE_UNAVAILABLE_';
const KPI_PRICE_RETRY_SECONDS = 900;
const KPI_PRICE_RETRY_KEY = 'INSTALL_KPI_PRICE_EXPORT_RETRY';
const KPI_PRICE_CURRENCY_FORMAT = '"$"#,##0.00';

function kpiPriceJobNumber_(value) {
  const number = String(value == null ? '' : value).trim();
  return /^\d{5,6}$/.test(number) ? number : '';
}

function squarecoilProjectPricesFromCsv_(csv, requestedJobs) {
  const [headers = [], ...rows] = Utilities.parseCsv(csv.replace(/^\uFEFF/, ''));
  const jobColumn = headers.indexOf('Project #');
  const priceColumn = headers.indexOf('Price (pre-tax)');
  if (jobColumn < 0 || priceColumn < 0 || rows.length === 0) {
    throw new Error('SquareCoil Projects CSV is empty or its pricing headers changed.');
  }
  const prices = new Map();
  const seen = new Set();
  rows.forEach(row => {
    const job = kpiPriceJobNumber_(row[jobColumn]);
    if (!requestedJobs.has(job)) return;
    if (seen.has(job)) {
      prices.delete(job);
      return;
    }
    seen.add(job);
    if (typeof row[priceColumn] !== 'string') return;
    const rawPrice = row[priceColumn].trim();
    if (rawPrice === '') prices.set(job, null);
    else if (/^\d+(\.\d{1,2})?$/.test(rawPrice) && Number.isFinite(Number(rawPrice))) {
      prices.set(job, Number(rawPrice));
    }
  });
  return prices;
}

function fetchSquarecoilProjectPrices_(requestedJobs) {
  const { email, password } = squarecoilEstimateCredentials_();
  if (!email || !password) throw new Error('Connect SquareCoil in Job Map Settings first.');
  const cookie = squarecoilEstimateLogin_(email, password);
  const request = squarecoilEstimateGetRequest_('/api/projects/export?working=1', cookie);
  request.headers.Accept = 'text/csv';
  const response = UrlFetchApp.fetch(request.url, request);
  const status = response.getResponseCode();
  if (status !== 200) throw new Error(`SquareCoil Projects CSV could not be retrieved (HTTP ${status}).`);
  return squarecoilProjectPricesFromCsv_(response.getContentText(), requestedJobs);
}

function writeKpiProjectPrices_(sheet, jobNumbers, currentPrices, priceColumn, prices, fullRefresh) {
  const changes = [];
  jobNumbers.forEach((job, index) => {
    const current = currentPrices[index];
    if (!prices.has(job) || (!fullRefresh && current !== '')) return;
    const value = prices.get(job) ?? '';
    if (value === current) return;
    const rowNumber = KPI_FIRST_DATA_ROW + index;
    const last = changes[changes.length - 1];
    if (last && last.startRow + last.values.length === rowNumber) last.values.push([value]);
    else changes.push({ startRow: rowNumber, values: [[value]] });
  });
  changes.forEach(({ startRow, values }) => {
    sheet.getRange(startRow, priceColumn, values.length, 1).setValues(values).setNumberFormat(KPI_PRICE_CURRENCY_FORMAT);
  });
  return changes.reduce((count, group) => count + group.values.length, 0);
}

function refreshInstallKpiPrices_(force = false) {
  return withKpiWriteLease_(() => {
    const properties = PropertiesService.getScriptProperties();
    const cache = CacheService.getScriptCache();
    const [today, hour] = Utilities.formatDate(new Date(), 'America/Phoenix', 'yyyy-MM-dd HH').split(' ');
    const nightlyDue = Number(hour) >= 2 && properties.getProperty(KPI_PRICE_REFRESH_DATE_KEY) !== today;
    const fullRefresh = force || nightlyDue;
    if (!force && cache.get(KPI_PRICE_RETRY_KEY)) return { skipped: true };

    const sheet = getKpiReportSheet_();
    const columns = kpiReportColumnMap_(sheet, ['Job number', 'Total Job Cost']);
    const rowCount = sheet.getLastRow() - KPI_HEADER_ROW;
    if (rowCount < 1) return { skipped: true };
    const priceColumn = columns['Total Job Cost'];
    const jobNumbers = sheet.getRange(KPI_FIRST_DATA_ROW, columns['Job number'], rowCount, 1)
      .getValues().map(([value]) => kpiPriceJobNumber_(value));
    const currentPrices = sheet.getRange(KPI_FIRST_DATA_ROW, priceColumn, rowCount, 1)
      .getValues().map(([value]) => value);
    const requested = new Set(jobNumbers.filter((job, index) => job && (fullRefresh || currentPrices[index] === '')));
    if (!fullRefresh && requested.size) {
      const recent = cache.getAll([...requested].map(job => KPI_PRICE_CACHE_PREFIX + job));
      requested.forEach(job => { if (recent[KPI_PRICE_CACHE_PREFIX + job]) requested.delete(job); });
    }
    if (!requested.size) return { skipped: true };

    let prices;
    try {
      prices = fetchSquarecoilProjectPrices_(requested);
    } catch (error) {
      cache.put(KPI_PRICE_RETRY_KEY, '1', KPI_PRICE_RETRY_SECONDS);
      throw error;
    }
    cache.remove(KPI_PRICE_RETRY_KEY);
    const updated = writeKpiProjectPrices_(sheet, jobNumbers, currentPrices, priceColumn, prices, fullRefresh);
    const unpriced = [...requested].filter(job => prices.get(job) === null);
    const unmatched = [...requested].filter(job => !prices.has(job));
    const unavailable = Object.fromEntries(unpriced.concat(unmatched).map(job => [KPI_PRICE_CACHE_PREFIX + job, '1']));
    if (Object.keys(unavailable).length) cache.putAll(unavailable, KPI_PRICE_RETRY_SECONDS * 4);
    if (nightlyDue) {
      SpreadsheetApp.flush();
      properties.setProperty(KPI_PRICE_REFRESH_DATE_KEY, today);
    }
    return { success: true, updated, unpriced, unmatched, fullRefresh };
  });
}

function refreshInstallKpiPricesSafely_(force = false) {
  try {
    const result = refreshInstallKpiPrices_(force);
    if (!result.skipped && !result.deferred) recordInstallKpiStatusSafely_('SquareCoil Prices', result);
    return result;
  } catch (error) {
    const result = { success: false, error: error.message };
    recordInstallKpiStatusSafely_('SquareCoil Prices', result);
    Logger.log(`Install KPI price refresh failed: ${error.message}`);
    return result;
  }
}

// Editor entry point for verifying the live connection or refreshing prices on demand.
function refreshInstallKpiPrices() {
  const result = refreshInstallKpiPricesSafely_(true);
  if (!result.success) throw new Error(result.error);
  Logger.log(`Refreshed SquareCoil prices on ${result.updated} Install Log rows.`);
  return result;
}
