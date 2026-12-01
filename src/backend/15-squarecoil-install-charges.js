const KPI_INSTALL_CHARGE_REFRESH_DATE_KEY = 'INSTALL_KPI_INSTALL_CHARGE_REFRESH_DATE_V2';
const KPI_INSTALL_CHARGE_RETRY_KEY = 'INSTALL_KPI_INSTALL_CHARGE_RETRY';
const KPI_INSTALL_CHARGE_REVIEW_COLOR = '#f4cccc';
const KPI_INSTALL_CHARGE_REVIEW_STYLE = { rgbColor: { red: 244 / 255, green: 204 / 255, blue: 204 / 255 } };

function squarecoilInstallLineAmount_(line, proposalTotal) {
  if (line.heading) return undefined;
  const amount = line.amountCents;
  const install = line.installationCents;
  const scope = [line.label, line.description].filter(Boolean).join(' ').toLowerCase()
    .replace(/\s+/g, ' ').replace(/^(?:[a-z]|\d+)\s*[.)]\s*/, '').trim();

  if (/\b(?:invoiced previously|previously invoiced)\b/.test(scope) && amount === 0) return undefined;

  if (Number.isSafeInteger(install) && install !== 0) {
    const parts = install + (line.productCents ?? 0) + (line.fabricationCents ?? 0);
    if (parts === amount) return install;
    if (parts === line.unitPriceCents && parts * line.qty === amount && Number.isSafeInteger(install * line.qty)) {
      return install * line.qty;
    }
    return null;
  }

  const work = scope.replace(/\b(?:for|before|prior to|in preparation for) (?:the )?(?:sign |signage |new sign |new signage )?install(?:ation)?\b/g, '');
  if (!/\b(?:re[- ]?)?install(?:ation|ed|ing|s)?\b/.test(work)) return undefined;
  if (/\b(?:(?:re[- ]?)?install(?:ation|ed)? (?:is )?(?:by (?:the )?(?:customer|owner|others|gc)|not included|excluded)|(?:exclude[sd]?|excluding|without|no) install(?:ation)?)\b/.test(work)) {
    return undefined;
  }
  if (/^(?:receive|receiving|installation\s*:)\s*:?(?:\s*)?(?:patch|paint|remove|removal|prep)\b/.test(work)
      && !/\binstall(?:ation|ing)?\b.*\b(?:new|customer[- ]supplied|existing)\b/.test(work.replace(/^installation\s*:\s*/, ''))) {
    return undefined;
  }

  const combinedSupply = /\b(?:manufactur(?:e|ed|ing)|fabricat(?:e|ed|ion|ing)|produc(?:e|ed|tion)|furnish(?:ed|ing)?|supply|provide|print(?:ed|ing)?)\b/;
  const includesOtherScope = /\b(?:permit procurement|permit fees|permitting|(?:pull|obtain|secure) (?:the |a )?permit|engineering|site survey|technical survey)\b/;
  if (combinedSupply.test(work) || includesOtherScope.test(work) || line.allowance) return null;
  // Some legacy proposals label a complete equipment sale “Install:” and describe only the equipment.
  const equipmentOnlyDescription = /^install(?:ation)?\s*:\s*(?:[-–—]\s*)?(?:one|two|three|\(?\d+\)?)\b/.test(work)
    || /\b(?:colors? to be|cabinet (?:color|finish)|part number|model number)\b/.test(work);
  const explicitInstallScope = /\b(?:install(?:ation)? only|receive and inspect|customer[- ]supplied|owner[- ]supplied|ship[- ]in|mount (?:to|onto)|hook (?:up|into)|anchor (?:to|into))\b/.test(work);
  if (amount > 0 && amount === proposalTotal && equipmentOnlyDescription && !explicitInstallScope) return null;
  const startsWithFieldWork = /^(?:(?:re[- ]?)?install(?:ation|ing)?\b|(?:receive|inspect|remov(?:e|al)|return trip|trip|travel|field labor)\b)/.test(work);
  const scopeWithoutNoCharge = work.replace(/\s*[-–—:()]?\s*(?:no (?:additional )?charge|complimentary)[.)]*$/, '');
  const distinctInstallCharge = /\b(?:install(?:ation)? (?:labor|only|charge|fee|of)|labor (?:for|to) install|(?:sign(?:age)?|banner|vinyl|panel|graphics|letters) installation\.?$)/.test(scopeWithoutNoCharge);
  if (!startsWithFieldWork && !distinctInstallCharge) return null;
  if (!Number.isSafeInteger(amount)) return null;
  if (amount !== 0 || proposalTotal === 0 || /\b(?:no charge|no additional charge|complimentary)\b/.test(scope)) return amount;
  return null;
}

function squarecoilApprovedInstallCharge_(details) {
  const base = details.filter(d => d.proposal.kind === 'proposal' && d.onOrder === true);
  if (base.length !== 1) return null;
  const applied = details.filter(d => d.proposal.kind !== 'proposal'
    && (d.onOrder === true || d.proposal.status === 'applied'));
  let total = 0;
  let hasAmount = false;
  for (const detail of base.concat(applied)) {
    const proposal = detail.proposal;
    if (proposal.onePrice || (proposal.discountAmountCents ?? 0) !== 0
        || !Number.isSafeInteger(proposal.discountedSubtotalCents)) return null;
    if (detail.lines.reduce((n, line) => n + (line.heading ? 0 : line.amountCents), 0) !== proposal.discountedSubtotalCents) return null;
    for (const line of detail.lines) {
      if (detail !== base[0] && (line.restatesLine || line.amendsOrderLineId || line.appliesToOrderLineId
          || (line.changeKind && line.changeKind !== 'add'))) return null;
      const amount = squarecoilInstallLineAmount_(line, proposal.discountedSubtotalCents);
      if (amount === null) return null;
      if (amount === undefined) continue;
      total += amount;
      hasAmount = true;
    }
  }
  return hasAmount && Number.isSafeInteger(total) && total >= 0 ? total / 100 : null;
}

function fetchSquarecoilInstallCharges_(jobNumbers) {
  const { email, password } = squarecoilEstimateCredentials_();
  if (!email || !password) throw new Error('Connect SquareCoil in Job Map Settings first.');
  const cookie = squarecoilEstimateLogin_(email, password);
  const fetch = paths => squarecoilEstimateGetBatch_(paths, cookie).map(squarecoilEstimateJson_);
  const charges = new Map();
  const searches = fetch(jobNumbers.map(job => `/api/projects?q=${job}&working=1&limit=25`));
  const projects = jobNumbers.flatMap((job, index) => {
    if (!Array.isArray(searches[index]?.projects)) return [];
    const projectId = squarecoilProjectIdFromSearch_(searches[index], job);
    if (!projectId) {
      charges.set(job, null);
      return [];
    }
    return [{ job, path: `/api/projects/${projectId}/proposals` }];
  });
  const lists = fetch(projects.map(project => project.path));
  const pending = [];
  projects.forEach(({ job, path }, index) => {
    if (!Array.isArray(lists[index]?.proposals)) return;
    const approved = lists[index].proposals.filter(record => ['approved', 'applied'].includes(record.status));
    if (!approved.some(record => record.kind === 'proposal')) {
      charges.set(job, null);
      return;
    }
    if (approved.some(record => !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(record.id))) return;
    pending.push({ job, paths: approved.map(record => `${path}/${record.id}`) });
  });
  const results = fetch(pending.flatMap(item => item.paths));
  let resultIndex = 0;
  pending.forEach(({ job, paths }) => {
    const details = results.slice(resultIndex, resultIndex + paths.length);
    resultIndex += paths.length;
    if (details.some(detail => !Array.isArray(detail?.lines) || kpiPriceJobNumber_(detail.context?.projectDisplayId) !== job
        || !['approved', 'applied'].includes(detail.proposal?.status))) return;
    charges.set(job, squarecoilApprovedInstallCharge_(details));
  });
  return charges;
}

function kpiInstallChargeRows_() {
  const sheet = getKpiReportSheet_();
  const columns = kpiReportColumnMap_(sheet, ['Job number', 'Install Cost']);
  const length = sheet.getLastRow() - KPI_HEADER_ROW;
  const column = columns['Install Cost'];
  if (length < 1) return { sheet, column, jobs: [], values: [], colors: [] };
  const jobs = sheet.getRange(KPI_FIRST_DATA_ROW, columns['Job number'], length, 1)
    .getValues().map(([job]) => kpiPriceJobNumber_(job));
  const range = sheet.getRange(KPI_FIRST_DATA_ROW, column, length, 1);
  return { sheet, column, jobs, values: range.getValues(), colors: range.getBackgrounds() };
}

function writeKpiInstallCharges_(snapshot, charges) {
  const { sheet, column, jobs, values, colors } = snapshot;
  const groups = [];
  jobs.forEach((job, index) => {
    if (!charges.has(job)) return;
    const charge = charges.get(job);
    const needsReview = charge === null;
    if (values[index][0] === (charge ?? '') && (colors[index][0] === KPI_INSTALL_CHARGE_REVIEW_COLOR) === needsReview) return;
    const rowIndex = KPI_FIRST_DATA_ROW - 1 + index;
    const cell = { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: KPI_PRICE_CURRENCY_FORMAT } } };
    if (needsReview) cell.userEnteredFormat.backgroundColorStyle = KPI_INSTALL_CHARGE_REVIEW_STYLE;
    else cell.userEnteredValue = { numberValue: charge };
    const row = { values: [cell] };
    const last = groups[groups.length - 1];
    if (last && last.start + last.rows.length === rowIndex) last.rows.push(row);
    else groups.push({ start: rowIndex, rows: [row] });
  });
  if (!groups.length) return 0;
  const requests = groups.map(({ start, rows }) => ({ updateCells: {
    start: { sheetId: sheet.getSheetId(), rowIndex: start, columnIndex: column - 1 },
    rows,
    fields: 'userEnteredValue,userEnteredFormat(numberFormat,backgroundColor,backgroundColorStyle)',
  } }));
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(KPI_SHEET_ID)}:batchUpdate`;
  kpiSheetsApiRequest_(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ requests }) });
  return groups.reduce((total, group) => total + group.rows.length, 0);
}

function refreshInstallKpiCharges_() {
  const [today, hour] = Utilities.formatDate(new Date(), 'America/Phoenix', 'yyyy-MM-dd HH').split(' ');
  const properties = PropertiesService.getScriptProperties();
  const cache = CacheService.getScriptCache();
  if (cache.get(KPI_INSTALL_CHARGE_RETRY_KEY)) return { skipped: true };
  return withKpiWriteLease_(() => {
    const nightlyDue = Number(hour) >= 2 && properties.getProperty(KPI_INSTALL_CHARGE_REFRESH_DATE_KEY) !== today;
    const snapshot = kpiInstallChargeRows_();
    const requested = [...new Set(snapshot.jobs.filter((job, i) => job && (nightlyDue
      || (snapshot.values[i][0] === '' && snapshot.colors[i][0] !== KPI_INSTALL_CHARGE_REVIEW_COLOR))))];
    if (!requested.length) return { skipped: true };
    const charges = fetchSquarecoilInstallCharges_(requested);
    const changedRows = writeKpiInstallCharges_(kpiInstallChargeRows_(), charges);
    const review = [...charges.values()].filter(amount => amount === null).length;
    const incomplete = requested.length - charges.size;
    if (incomplete) {
      const error = `${incomplete} job lookups failed; those cells were preserved. Retrying automatically.`;
      return { success: false, error };
    }
    if (nightlyDue) properties.setProperty(KPI_INSTALL_CHARGE_REFRESH_DATE_KEY, today);
    return { success: true, priced: charges.size - review, review, changedRows };
  });
}

function refreshInstallKpiChargesSafely_() {
  let result;
  try { result = refreshInstallKpiCharges_(); }
  catch (error) { result = { success: false, error: error.message }; }
  if (!result.skipped && !result.deferred) {
    if (!result.success) CacheService.getScriptCache().put(KPI_INSTALL_CHARGE_RETRY_KEY, '1', 900);
    recordInstallKpiStatusSafely_('SquareCoil Install Charges', result);
  }
  return result;
}
