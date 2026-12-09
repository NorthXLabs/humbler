const fields = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
const statusLabels = {
  queued: 'Queued', running: 'Running', passed: 'Passed',
  findings: 'Findings', incomplete: 'Incomplete', interrupted: 'Interrupted',
};
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const tokenKey = 'agent-assurance-local-token';
const themeKey = 'agent-assurance-theme';
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme() {
  const preference = localStorage.getItem(themeKey);
  const dark = preference === 'dark' || (preference !== 'light' && systemTheme.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  fields.theme.textContent = dark ? 'Light mode' : 'Dark mode';
}

fields.theme.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(themeKey, next);
  applyTheme();
});
systemTheme.addEventListener('change', applyTheme);
applyTheme();

let token = sessionStorage.getItem(tokenKey) || '';
let filter = 'all';
let selected = null;
let runs = [];
let currentReport = null;
let lastHistory = '';
let lastDetail = '';
let refreshSequence = 0;
let timeout;

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function badge(status) {
  const node = element('span', 'pill', statusLabels[status] ?? status);
  node.dataset.status = status;
  return node;
}

function message(node, value, error = false) {
  node.textContent = value;
  node.hidden = !value;
  node.dataset.error = String(error);
}

function formatTime(value) {
  return value ? dateFormat.format(new Date(value)) : '—';
}

function runTitle(run) {
  const title = run.session_id || `Scan ${run.run_id.slice(0, 8)}`;
  return run.scope?.mode === 'focused' ? `${title} · Focused` : title;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(5000),
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.error || 'The local API could not complete the request.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

function connection(online) {
  fields.connection.dataset.online = String(online);
  fields.connection.lastChild.textContent = online ? 'Connected locally' : 'Local API';
}

function renderHistory() {
  const key = JSON.stringify([filter, selected, runs]);
  if (key === lastHistory) return;
  lastHistory = key;
  const shown = runs.filter((run) => filter === 'all' || run.status === filter);
  fields.runs.replaceChildren(...shown.map((run) => {
    const item = element('li');
    const row = element('button', 'run-row');
    row.type = 'button';
    row.setAttribute('aria-current', String(run.run_id === selected));
    const time = element('time', '', formatTime(run.finished_at || run.queued_at));
    time.dateTime = run.finished_at || run.queued_at;
    row.append(
      element('span', 'run-title', runTitle(run)), badge(run.status),
      element('small', '', run.finding_count == null
        ? (run.status === 'interrupted' ? 'Scan interrupted' : 'Awaiting result')
        : `${run.finding_count} ${run.finding_count === 1 ? 'finding' : 'findings'}`), time,
    );
    row.addEventListener('click', () => {
      selected = run.run_id;
      renderHistory();
      const current = fields.runs.querySelector('[aria-current="true"]');
      current?.focus();
      refresh();
    });
    item.append(row);
    return item;
  }));
  fields['history-empty'].hidden = shown.length > 0;
  fields['history-empty'].textContent = runs.length ? 'No runs match this filter.' : 'Your runs will appear here.';
}

function renderMetrics(projectId) {
  const latest = runs[0];
  fields['workspace-label'].textContent = projectId;
  fields['metric-status'].textContent = latest ? (statusLabels[latest.status] ?? latest.status) : 'No runs';
  fields['metric-status'].dataset.status = latest?.status ?? '';
  fields['metric-status'].previousElementSibling.textContent =
    latest?.scope?.mode === 'focused' ? 'Latest run · Focused' : 'Latest run';
  fields['metric-findings'].textContent = latest?.finding_count ?? '—';
  fields['metric-runs'].textContent = runs.length;
}

function checkCard(check) {
  const card = element('article', 'check');
  const title = element('div', 'check-title');
  const name = element('div');
  name.append(element('strong', '', { semgrep: 'Semgrep', checkov: 'Checkov' }[check.scanner] || check.scanner));
  if (check.version) name.append(element('span', 'version', check.version));
  title.append(name, badge(check.status));
  card.append(title);
  if (check.reason) card.append(element('p', 'check-note', check.reason));
  if (check.input_paths) {
    const count = check.input_paths.length;
    card.append(element('p', 'check-note', `${count} input ${count === 1 ? 'file' : 'files'} · ${check.root}`));
  }
  if (check.findings.length) {
    const findings = element('ol', 'findings');
    for (const finding of check.findings) {
      const item = element('li', 'finding');
      const location = finding.line ? `${finding.path}:${finding.line}` : finding.path;
      item.append(element('code', '', `${location} · ${finding.rule}`), element('p', '', finding.message));
      findings.append(item);
    }
    card.append(findings);
  }
  return card;
}

function renderDetails(run) {
  const key = JSON.stringify(run);
  if (lastDetail === key) return;
  lastDetail = key;
  currentReport = run?.report ?? null;
  fields.copy.disabled = !currentReport;
  if (!run) {
    fields.details.replaceChildren(element('p', 'empty', 'Start a scan or select a result to see what was checked.'));
    return;
  }
  const title = element('div', 'detail-title');
  title.append(element('h3', '', runTitle(run)), badge(run.status));
  const meta = element('div', 'meta');
  meta.append(element('span', '', run.scope?.mode === 'focused' ? 'Focused scan' : 'Full scan'));
  meta.append(element('span', '', `Run ${run.run_id.slice(0, 8)}`),
              element('span', '', run.checkout_id));
  const snapshot = currentReport?.source?.snapshot_digest;
  if (run.scope?.include.length) {
    meta.append(element('span', '', `Requested: ${run.scope.include.join(', ')}`));
  }
  if (snapshot) {
    const fingerprint = element('span', '', `Snapshot ${snapshot.slice(0, 12)}`);
    fingerprint.title = snapshot;
    meta.append(fingerprint);
  }
  const content = [title, meta];
  const description = run.reason ?? ({
    queued: 'Waiting for the scan worker.',
    running: 'The worker is checking the saved files.',
  }[run.status]);
  if (description) content.push(element('p', 'check-note', description));
  if (currentReport) content.push(...currentReport.checks.map(checkCard));
  fields.details.replaceChildren(...content);
}

function schedule() {
  clearTimeout(timeout);
  if (token) timeout = setTimeout(refresh, 1600);
}

async function refresh() {
  if (!token) return;
  const sequence = ++refreshSequence;
  try {
    const history = await request('/runs');
    if (sequence !== refreshSequence) return;
    runs = history.runs;
    const busy = runs.some((run) => run.status === 'running' || run.status === 'queued');
    fields['scan-label'].textContent = busy ? 'Queue scan' : 'Run scan';
    fields['scan-icon'].setAttribute('d', busy ? 'M8 3.5v9M3.5 8h9' : 'M5 3.4 12 8l-7 4.6z');
    if (!runs.some((run) => run.run_id === selected)) selected = runs[0]?.run_id ?? null;
    renderHistory();
    renderMetrics(history.project_id);
    const detail = selected ? await request(`/runs/${selected}`) : null;
    if (sequence !== refreshSequence) return;
    renderDetails(detail);
    if (fields.connection.dataset.online !== 'true') message(fields.notice, '');
    connection(true);
    fields.scan.disabled = false;
  } catch (error) {
    if (sequence !== refreshSequence) return;
    if (error.status === 401) {
      disconnect('The local token changed. Enter the current token to reconnect.');
      return;
    }
    connection(false);
    fields.scan.disabled = true;
    message(fields.notice, 'The scan API is unavailable. Retrying…', true);
  } finally {
    if (sequence === refreshSequence) schedule();
  }
}

async function connect() {
  if (!token) return;
  fields['connect-submit'].disabled = true;
  try {
    await request('/runs');
    sessionStorage.setItem(tokenKey, token);
    fields.token.value = '';
    message(fields['connect-error'], '');
    fields.connect.hidden = true;
    fields.app.hidden = false;
    fields.disconnect.hidden = false;
    message(fields.notice, '');
    await refresh();
  } catch (error) {
    disconnect(error.status === 401 ? 'That token did not match the local scan API.' : 'Could not connect to the local scan API.');
  } finally {
    fields['connect-submit'].disabled = false;
  }
}

function disconnect(reason = '') {
  token = '';
  sessionStorage.removeItem(tokenKey);
  refreshSequence++;
  clearTimeout(timeout);
  connection(false);
  fields.app.hidden = true;
  fields.connect.hidden = false;
  fields.disconnect.hidden = true;
  message(fields['connect-error'], reason, Boolean(reason));
}

fields['connect-form'].addEventListener('submit', (event) => {
  event.preventDefault();
  token = fields.token.value.trim();
  connect();
});
fields.disconnect.addEventListener('click', () => {
  disconnect();
  fields.token.focus();
});
fields.scan.addEventListener('click', async () => {
  fields.scan.disabled = true;
  try {
    const run = await request('/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: '{}',
    });
    selected = run.run_id;
    filter = 'all';
    document.querySelectorAll('[data-filter]').forEach((button) =>
      button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
    message(fields.notice, '');
    await refresh();
  } catch (error) {
    message(fields.notice, error.message, true);
  } finally {
    fields.scan.disabled = fields.connection.dataset.online !== 'true';
  }
});
document.querySelectorAll('[data-filter]').forEach((button) => {
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach((other) =>
      other.setAttribute('aria-pressed', String(other === button)));
    renderHistory();
  });
});
fields.copy.addEventListener('click', async () => {
  if (!currentReport) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(currentReport, null, 2));
    message(fields.notice, 'Copied the full JSON report.');
  } catch {
    message(fields.notice, 'Could not copy the report. The full JSON is available from the run API.', true);
  }
});

if (token) connect();
