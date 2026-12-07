// Approved workbook allowances are separate from Cost to Date and KPI totals.
const SQUARECOIL_WORKBOOK_PREFIX = 'SQUARECOIL_WORKBOOK_INSTALL_V1_';
const SQUARECOIL_WORKBOOK_MAX_BYTES = 5 * 1024 * 1024;
const SQUARECOIL_DOCUMENT_ID = '[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}';

function squarecoilWorkbookResult_(status, hours = null, detail = null) {
  return {
    install_estimate_status: status,
    install_estimate_detail: detail,
    install_estimate_source: status === 'ready' ? 'workbook' : null,
    estimated_install_hours: hours,
    recommended_install_days: null,
  };
}

function readSquarecoilWorkbookEstimate_(jobNum) {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(SQUARECOIL_WORKBOOK_PREFIX + jobNum);
    const record = JSON.parse(raw || 'null');
    if (record?.install_estimate_status === 'ready' &&
        Number.isFinite(record.estimated_install_hours) && record.estimated_install_hours >= 0) {
      return { ...squarecoilWorkbookResult_('ready', record.estimated_install_hours), checkedAt: record.checkedAt };
    }
    if (['review', 'unavailable'].includes(record?.install_estimate_status)) {
      return { ...squarecoilWorkbookResult_(record.install_estimate_status), checkedAt: record.checkedAt };
    }
  } catch (error) { /* a missing or unreadable record leaves the existing estimate available */ }
  return null;
}

function lookupSquarecoilWorkbookEstimate_(jobNum, sessionCookie) {
  if (!/^\d{5,6}$/.test(jobNum)) return squarecoilWorkbookResult_('review');
  let result;
  let detail = 'connection';
  try {
    let cookie = sessionCookie;
    if (!cookie) {
      const credentials = squarecoilEstimateCredentials_();
      if (!credentials.email || !credentials.password) return squarecoilWorkbookResult_('unavailable', null, detail);
      cookie = squarecoilEstimateLogin_(credentials.email, credentials.password);
    }
    detail = 'project';
    const projectId = squarecoilWorkbookProjectId_(jobNum, cookie);
    detail = 'attachments';
    const path = projectId && squarecoilWorkbookDocument_(projectId, jobNum, cookie);
    if (path) {
      detail = 'download';
      const file = squarecoilWorkbookDownload_(path, cookie);
      if (!file) {
        detail = 'download_redirect';
        throw new Error('Workbook download redirect unavailable');
      }
      if (file.getResponseCode() !== 200) throw new Error('Workbook download failed');
      const hours = squarecoilWorkbookHours_(file.getBlob());
      result = hours === null ? squarecoilWorkbookResult_('review') : squarecoilWorkbookResult_('ready', hours);
    } else {
      result = squarecoilWorkbookResult_('review');
    }
  } catch (error) {
    result = squarecoilWorkbookResult_('unavailable', null, detail);
  }
  try {
    // Preserve a known workbook result in storage through a transient upstream failure.
    if (result.install_estimate_status !== 'unavailable' ||
        readSquarecoilWorkbookEstimate_(jobNum)?.install_estimate_status !== 'ready') {
      PropertiesService.getScriptProperties().setProperty(SQUARECOIL_WORKBOOK_PREFIX + jobNum, JSON.stringify({ ...result, checkedAt: Date.now() }));
    }
  } catch (error) { /* a cache write failure does not discard the response */ }
  return result;
}

function squarecoilWorkbookDownload_(path, cookie) {
  const accept = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/octet-stream';
  let url = SQUARECOIL_ESTIMATE_BASE_URL + path;
  for (let redirects = 0; redirects <= 2; redirects++) {
    const headers = { Accept: accept };
    if (url.startsWith(SQUARECOIL_ESTIMATE_BASE_URL + '/')) headers.Cookie = cookie;
    const response = UrlFetchApp.fetch(url, {
      method: 'get', headers, followRedirects: false, muteHttpExceptions: true,
    });
    if (![301, 302, 303, 307, 308].includes(response.getResponseCode())) return response;
    url = squarecoilWorkbookRedirectUrl_(squarecoilEstimateResponseHeader_(response, 'Location'));
    if (!url) return null;
  }
  return null;
}

function squarecoilWorkbookRedirectUrl_(location) {
  // Normalize a first-party relative URL without admitting protocol-relative or credential-bearing URLs.
  if (typeof location !== 'string' || /[\s\\]/.test(location)) return null;
  const url = /^\/(?!\/)/.test(location) ? SQUARECOIL_ESTIMATE_BASE_URL + location : location;
  const match = url.match(/^https:\/\/([a-z0-9.-]+)(\/[^#]+)$/i);
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (host === 'app.squarecoil.com') return /^\/(?:login|api\/auth)(?:[/?]|$)/i.test(match[2]) ? null : url;

  // A SquareCoil project-file endpoint can hand back a signed object storage URL.
  // Never forward the SquareCoil member session to these storage origins.
  const storageHost = /(?:^|\.)(?:squarecoil\.com|squarecoil\.net|blob\.vercel-storage\.com|blob\.core\.windows\.net|r2\.cloudflarestorage\.com|r2\.dev|storage\.googleapis\.com|supabase\.co|supabase\.in)$/;
  const s3Host = /(?:^|\.)s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/;
  return storageHost.test(host) || s3Host.test(host) ? url : null;
}

function squarecoilWorkbookProjectId_(jobNum, cookie) {
  const response = squarecoilEstimateGet_('/api/projects?q=' + jobNum + '&working=1&limit=25', cookie);
  const data = squarecoilEstimateJson_(response);
  if (!Array.isArray(data?.projects)) throw new Error('Project search unavailable');
  return squarecoilProjectIdFromSearch_(data, jobNum);
}

function squarecoilWorkbookProjectPage_(projectId, jobNum, cookie) {
  const response = squarecoilEstimateGet_('/projects/' + projectId, cookie);
  if (response.getResponseCode() !== 200) throw new Error('Project page unavailable');
  const html = response.getContentText().replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const title = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) || [])
    .map(squarecoilWorkbookHtmlText_)
    .find(heading => heading.startsWith(jobNum + ' '));
  if (!title) throw new Error('Project identity unavailable');
  return { html, title, order: />\s*Shop order\s*</i.test(html) };
}

function squarecoilWorkbookDocument_(projectId, jobNum, cookie) {
  const page = squarecoilWorkbookProjectPage_(projectId, jobNum, cookie);
  const changeOrder = /\bchange[\s-]+order\b/i.test(page.title);
  if (!page.order) return null;
  let matches = squarecoilWorkbookCandidates_(projectId, jobNum, changeOrder, cookie);
  if (!matches.length && changeOrder) {
    const parentNumbers = [...new Set([...squarecoilWorkbookHtmlText_(page.html)
      .matchAll(/\boriginal\s+job\s*#\s*(\d{5,6})(?!\d)/gi)].map(match => match[1]))];
    if (parentNumbers.length !== 1 || parentNumbers[0] === jobNum) return null;
    const parentId = squarecoilWorkbookProjectId_(parentNumbers[0], cookie);
    if (!parentId || !squarecoilWorkbookProjectPage_(parentId, parentNumbers[0], cookie).order) return null;
    matches = squarecoilWorkbookCandidates_(parentId, jobNum, true, cookie);
  }
  return matches.length === 1 && /\.xlsx$/i.test(matches[0].name) ? matches[0].path : null;
}

function squarecoilWorkbookCandidates_(projectId, jobNum, changeOrder, cookie) {
  const root = '/api/projects/' + projectId + '/documents';
  const data = squarecoilEstimateJson_(squarecoilEstimateGet_(root, cookie));
  if (!Array.isArray(data?.documents)) throw new Error('Files and Photos unavailable');

  const documentId = new RegExp('^' + SQUARECOIL_DOCUMENT_ID + '$', 'i');
  const exactNumber = new RegExp('^E\\d+[.\\s_-]+' + jobNum + '(?![\\d-])(?:\\s|_)', 'i');
  const matches = new Map();
  for (const file of data.documents) {
    const name = String(file?.name || '').trim();
    const folder = String(file?.folder || '').trim();
    const type = String(file?.typeName || '').trim();
    if (file?.kind !== 'project_file' || file.category !== 'documents' ||
        !/^(?:approved\s+)?estimates?$/i.test(folder) || !documentId.test(file.id)) continue;
    if (!exactNumber.test(name) || !/\b1\s*GPA\b/i.test(name) ||
        !/\.(?:xlsx|xlsm|xls|xlsb)$/i.test(name) || /\b(?:draft|superseded|void|rejected|unapproved)\b/i.test(name)) continue;
    if (/\bchange[\s-]+order\b/i.test(name) !== changeOrder) continue;
    if (!changeOrder && /\bchange[\s-]+order\b/i.test(type)) continue;
    matches.set(file.id, { path: root + '/' + file.id, name });
  }
  return [...matches.values()];
}

function squarecoilWorkbookAttribute_(attributes, name) {
  const match = attributes.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\\x27([^\\x27]*)\\x27)', 'i'));
  return match ? match[1] ?? match[2] : '';
}

function squarecoilWorkbookHtmlText_(html) {
  return squarecoilWorkbookDecode_(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function squarecoilWorkbookDecode_(text) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(text || '').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()] || entity;
    const code = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function squarecoilWorkbookHours_(blob) {
  try {
    const bytes = blob.getBytes();
    if (bytes.length > SQUARECOIL_WORKBOOK_MAX_BYTES || bytes[0] !== 80 || bytes[1] !== 75) return null;
    const files = Utilities.unzip(blob.setContentType('application/zip'));
    const shared = files.find(file => file.getName() === 'xl/sharedStrings.xml');
    const strings = shared ? Array.from(shared.getDataAsString().matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g),
      match => squarecoilWorkbookCellText_(match[1])) : [];
    const results = files.filter(file => /^xl\/worksheets\/sheet\d+\.xml$/.test(file.getName()))
      .map(file => squarecoilWorkbookSheetAllowance_(squarecoilWorkbookRows_(file.getDataAsString(), strings)))
      .filter(result => result !== undefined);
    return results.length === 1 ? results[0] : null;
  } catch (error) {
    return null;
  }
}

function squarecoilWorkbookCellText_(xml) {
  return Array.from(xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g),
    match => squarecoilWorkbookDecode_(match[1])).join('');
}

function squarecoilWorkbookRows_(xml, strings) {
  return Array.from(xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g), ([, body]) => {
    const cells = {};
    for (const [, attributes, cell] of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const col = squarecoilWorkbookAttribute_(attributes, 'r').match(/^[A-Z]+/)?.[0];
      if (!col || !cell) continue;
      const type = squarecoilWorkbookAttribute_(attributes, 't');
      const value = cell.match(/<v>([\s\S]*?)<\/v>/)?.[1]?.trim();
      if (type === 'inlineStr') cells[col] = squarecoilWorkbookCellText_(cell);
      else if (type === 's' && /^\d+$/.test(value)) cells[col] = strings[Number(value)];
      else if ((!type || type === 'n') && value && !/<f\b/.test(cell)) cells[col] = Number(value);
    }
    return cells;
  });
}

// Undefined means an unrelated sheet. Null means a recognized table cannot be interpreted safely.
function squarecoilWorkbookSheetAllowance_(rows) {
  const label = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toUpperCase() : '';
  const headers = { 'PRODUCT OR SERVICE': 'description', TAB: 'tab', CELL: 'reference', QTY: 'qty' };
  let columns = null;
  let inInstallation = false;
  let crewFound = false;
  let total = 0;
  let sectionStart = false;
  for (const row of rows) {
    const rowHeaders = Object.entries(row).filter(([, value]) => Object.hasOwn(headers, label(value)));
    if (rowHeaders.some(([, value]) => label(value) === 'PRODUCT OR SERVICE')) {
      if (inInstallation && !sectionStart) return null;
      const mapped = Object.fromEntries(rowHeaders.map(([col, value]) => [headers[label(value)], col]));
      if (rowHeaders.length !== 4 || Object.keys(mapped).length !== 4) return null;
      columns = mapped;
      inInstallation = false;
      continue;
    }
    if (!columns) continue;
    const description = label(row[columns.description]).replace(/[‐‑–—]/g, '-');
    const qty = row[columns.qty];
    const tab = label(row[columns.tab]);
    const reference = label(row[columns.reference]);
    if (description === 'INSTALLATION' && qty == null && !tab && !reference) {
      if (inInstallation && !sectionStart) return null;
      inInstallation = true;
      sectionStart = false;
      continue;
    }
    if (!inInstallation) continue;
    if (/^CREW\b/.test(description)) {
      if (!/^CREW\s*-\s*X\s*2$/.test(description) || tab !== 'FEES' || reference !== 'D37' ||
          !Number.isFinite(qty) || qty < 0) return null;
      total += qty;
      crewFound = true;
      sectionStart = true;
    } else if ((!tab && !reference && qty == null) ||
        /^(?:site\s+survey|fabrication|manufacturing|subtotal|total)\b/i.test(description)) {
      if (!sectionStart) return null;
      inInstallation = false;
    }
  }
  if (!columns) return undefined;
  return crewFound && (!inInstallation || sectionStart) && Number.isFinite(total) ? total : null;
}
