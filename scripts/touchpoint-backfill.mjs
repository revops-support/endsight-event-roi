// One-off backfill pull for Endsight's touchpoint model.
// For every touchpoint in touchpoints/config.json, finds the contacts who viewed its page or
// submitted its form since SINCE, collapses repeats to one engagement per contact, touchpoint and
// Pacific day, and records the contact's lifecycle stage, latest source and company as they stood
// at that moment (from HubSpot property history). Writes a CSV for review; creates nothing.
//
// Env: HUBSPOT_TOKEN (Endsight portal), SINCE (default config.since), OUT_DIR (default out),
//      HUBSPOT_API_BASE (testing).
//
// Output (OUT_DIR):
//   touchpoint-backfill.csv   one row per proposed Touchpoint Member record
//   diagnostics.json          API access, matchers used, counts, page titles seen (no contact data)
//   workflows/<id>.json       each touchpoint workflow's definition, when the API allows it

import {readFile, writeFile, mkdir} from 'node:fs/promises';

const TOKEN = process.env.HUBSPOT_TOKEN;
const BASE = process.env.HUBSPOT_API_BASE || 'https://api.hubapi.com';
const OUT = process.env.OUT_DIR || 'out';
const TZ = 'America/Los_Angeles';
if (!TOKEN) { console.error('HUBSPOT_TOKEN is not set'); process.exit(1); }

const cfg = JSON.parse(await readFile('touchpoints/config.json', 'utf8'));
const SINCE = process.env.SINCE || cfg.since;
const sinceMs = Date.parse(SINCE + 'T00:00:00-08:00');
const LAG = (cfg.sourceLagMinutes || 30) * 60000;
const log = (...a) => console.log('[backfill]', ...a);
const diag = {since: SINCE, access: {}, touchpoints: {}, counts: {}, pageTitles: {}, forms: {}, formPages: {}, formList: []};

async function hs(path, {method = 'GET', body, soft = false} = {}) {
  for (let attempt = 0; attempt < 7; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: {Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1000 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} ${path.split('?')[0]} -> ${res.status}: ${text.slice(0, 600)}`);
      err.status = res.status;
      if (soft) return {error: err};
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }
  throw new Error(`${method} ${path} kept failing after retries`);
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
const normUrl = (u) => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const pacificDay = (ms) => new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(ms));
function utms(url) {
  const out = {};
  try {
    const u = new URL(url.startsWith('http') ? url : 'https://' + url);
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) out[k] = u.searchParams.get(k) || '';
  } catch { /* not a URL */ }
  return out;
}

// ---------------------------------------------------------------- 1. Workflows: read each trigger
function collect(node, acc, key = '') {
  if (Array.isArray(node)) { node.forEach((n) => collect(n, acc, key)); return; }
  if (node && typeof node === 'object') { for (const [k, v] of Object.entries(node)) collect(v, acc, k); return; }
  if (node == null) return;
  const s = String(node), k = key.toLowerCase();
  if (/formid|formguid/.test(k) && /^[0-9a-f-]{36}$/i.test(s)) acc.formIds.add(s);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) && !/formid|formguid/.test(k)) acc.guids.add(s);
  if (/pageid|contentid/.test(k) && /^\d+$/.test(s)) acc.pageIds.add(s);
  if (/endsight\.net|^https?:\/\//i.test(s)) acc.urls.add(s);
}
const flows = {};
await mkdir(`${OUT}/workflows`, {recursive: true});
for (const tp of cfg.touchpoints) {
  const r = await hs(`/automation/v4/flows/${tp.workflowId}`, {soft: true});
  if (r.error) { diag.access.workflows = `unavailable: ${r.error.message}`; break; }
  diag.access.workflows = 'ok';
  flows[tp.touchpointId] = r;
  await writeFile(`${OUT}/workflows/${tp.workflowId}.json`, JSON.stringify(r, null, 2));
}
for (const tp of cfg.touchpoints) {
  const f = flows[tp.touchpointId];
  const acc = {formIds: new Set(), guids: new Set(), pageIds: new Set(), urls: new Set()};
  // Only the enrollment trigger decides who gets a record; actions are ignored here.
  if (f) collect(f.enrollmentCriteria || f.triggers || f, acc);
  tp.derived = {formIds: [...acc.formIds], otherGuids: [...acc.guids], pageIds: [...acc.pageIds], urls: [...acc.urls]};
  diag.touchpoints[tp.touchpointId] = {name: tp.name, workflow: f ? {name: f.name, isEnabled: f.isEnabled} : null, derived: tp.derived};
}

// ---------------------------------------------------------------- 2. Page views
const pageTps = cfg.touchpoints.filter((t) => t.kind === 'page');
const byTitle = new Map(), byUrl = new Map(), byPageId = new Map();
for (const tp of pageTps) {
  for (const t of tp.match.pageTitles || []) byTitle.set(norm(t), tp);
  for (const u of [...(tp.match.urls || []), ...tp.derived.urls]) byUrl.set(normUrl(u), tp);
  for (const id of [...(tp.match.pageIds || []), ...tp.derived.pageIds]) byPageId.set(String(id), tp);
}
const engagements = [];
const props = ['hs_url', 'hs_page_title', 'hs_page_id', 'hs_referrer', 'hs_title'];
const endpoints = [
  (after) => `/events/v3/events?eventType=e_visited_page&objectType=contact&occurredAfter=${encodeURIComponent(new Date(sinceMs).toISOString())}&limit=100${props.map((p) => '&properties=' + p).join('')}${after ? '&after=' + encodeURIComponent(after) : ''}`,
  (after) => `/events/event-occurrences/2026-09?eventType=e_visited_page&objectType=contact&occurredAfter=${encodeURIComponent(new Date(sinceMs).toISOString())}&limit=100${props.map((p) => '&properties=' + p).join('')}${after ? '&after=' + encodeURIComponent(after) : ''}`
];
let pageUrlFor = null;
for (const ep of endpoints) {
  const r = await hs(ep(null).replace('limit=100', 'limit=1'), {soft: true});
  if (!r.error) { pageUrlFor = ep; diag.access.pageViews = `ok via ${ep(null).split('?')[0]}`; break; }
  diag.access.pageViews = `unavailable: ${r.error.message}`;
}
if (pageUrlFor) {
  let after = null, scanned = 0;
  do {
    const r = await hs(pageUrlFor(after));
    for (const e of r.results || []) {
      scanned++;
      const p = e.properties || {};
      const title = p.hs_page_title || p.hs_title || '';
      const t = norm(title);
      const slot = diag.pageTitles[t] || (diag.pageTitles[t] = {views: 0, urls: []});
      slot.views++;
      if (slot.urls.length < 3 && p.hs_url && !slot.urls.includes(normUrl(p.hs_url))) slot.urls.push(normUrl(p.hs_url));
      const tp = byPageId.get(String(p.hs_page_id || '')) || byUrl.get(normUrl(p.hs_url)) || byTitle.get(t);
      if (!tp) continue;
      const at = Date.parse(e.occurredAt);
      if (at < sinceMs) continue;
      const rule = byPageId.get(String(p.hs_page_id || '')) ? 'page id' : byUrl.get(normUrl(p.hs_url)) ? 'url' : 'page title';
      engagements.push({tp, contactId: String(e.objectId), at, type: 'Page view', url: p.hs_url || '', title, rule});
    }
    after = r.paging?.next?.after || null;
    if (scanned % 20000 < 100) log(`page views scanned: ${scanned}, matched so far: ${engagements.length}`);
  } while (after);
  diag.counts.pageViewsScanned = scanned;
}
// Keep only titles worth reviewing: the 400 most viewed.
diag.pageTitles = Object.fromEntries(Object.entries(diag.pageTitles).sort((a, b) => b[1].views - a[1].views).slice(0, 400));

// ---------------------------------------------------------------- 3. Form submissions
const forms = [];
for (const archived of [false, true]) {
  let after = null;
  do {
    const r = await hs(`/marketing/v3/forms?limit=100&archived=${archived}${after ? '&after=' + after : ''}`, {soft: true});
    if (r.error) { diag.access.forms = `unavailable: ${r.error.message}`; break; }
    diag.access.forms = 'ok';
    for (const f of r.results || []) forms.push({id: f.id, name: f.name, archived, createdAt: f.createdAt});
    after = r.paging?.next?.after || null;
  } while (after);
}
diag.formList = forms;
const formTps = cfg.touchpoints.filter((t) => t.kind === 'form');
for (const tp of formTps) {
  const fromFlow = tp.derived.formIds.length ? tp.derived.formIds : [];
  const explicit = tp.match.formIds || [];
  const byName = forms.filter((f) => (tp.match.formNameKeywords || []).some((k) => norm(f.name).includes(k)));
  // Workflow trigger wins; configured ids next; name keywords only as a last resort.
  const chosen = explicit.length ? explicit : fromFlow.length ? fromFlow : byName.map((f) => f.id);
  tp.formIds = [...new Set(chosen)];
  tp.formRule = explicit.length ? 'configured form id' : fromFlow.length ? 'workflow trigger' : 'form name keyword';
  diag.touchpoints[tp.touchpointId].forms = tp.formIds.map((id) => ({id, name: forms.find((f) => f.id === id)?.name || '(not in form list)'}));
  diag.touchpoints[tp.touchpointId].formRule = tp.formRule;
}
const subs = [];
for (const tp of formTps) {
  for (const formId of tp.formIds) {
    let after = null, n = 0;
    outer: do {
      const r = await hs(`/form-integrations/v1/submissions/forms/${formId}?limit=50${after ? '&after=' + after : ''}`, {soft: true});
      if (r.error) { diag.forms[formId] = `submissions unavailable: ${r.error.message}`; break; }
      for (const s of r.results || []) {
        if (s.submittedAt < sinceMs) break outer; // newest first
        const email = (s.values || []).find((v) => v.name === 'email')?.value;
        subs.push({tp, formId, at: s.submittedAt, email: email ? email.toLowerCase().trim() : null, url: s.pageUrl || ''});
        n++;
        const pages = diag.formPages[formId] || (diag.formPages[formId] = {});
        const pu = normUrl(s.pageUrl) || '(no page url)';
        pages[pu] = (pages[pu] || 0) + 1;
      }
      after = r.paging?.next?.after || null;
    } while (after);
    diag.forms[formId] = diag.forms[formId] || `${n} submission(s) since ${SINCE}`;
  }
}
// Emails to contact ids
const emails = [...new Set(subs.map((s) => s.email).filter(Boolean))];
const idByEmail = new Map();
for (let i = 0; i < emails.length; i += 100) {
  const r = await hs('/crm/v3/objects/contacts/batch/read', {method: 'POST', body: {idProperty: 'email', properties: ['email'], inputs: emails.slice(i, i + 100).map((id) => ({id}))}});
  for (const c of r.results || []) idByEmail.set(String(c.properties.email).toLowerCase(), String(c.id));
}
let noContact = 0;
for (const s of subs) {
  const cid = s.email && idByEmail.get(s.email);
  if (!cid) { noContact++; continue; }
  engagements.push({tp: s.tp, contactId: cid, at: s.at, type: 'Form submission', url: s.url, formId: s.formId, formName: forms.find((f) => f.id === s.formId)?.name || '', rule: s.tp.formRule});
}
diag.counts.formSubmissions = subs.length;
diag.counts.formSubmissionsWithoutContact = noContact;

// ---------------------------------------------------------------- 4. One per contact, touchpoint, day
const groups = new Map();
for (const e of engagements) {
  const key = `${e.contactId}|${e.tp.touchpointId}|${pacificDay(e.at)}`;
  const g = groups.get(key);
  if (!g) groups.set(key, {...e, count: 1});
  else { g.count++; if (e.at < g.at) Object.assign(g, {...e, count: g.count}); }
}
const rows = [...groups.values()].sort((a, b) => a.at - b.at);
diag.counts.engagementsRaw = engagements.length;
diag.counts.rows = rows.length;
log(`${engagements.length} raw engagement(s) -> ${rows.length} row(s) after one per contact, touchpoint and day`);

// ---------------------------------------------------------------- 5. Contact state at the time
const HIST = ['lifecyclestage', 'hs_latest_source', 'hs_latest_source_data_1', 'hs_latest_source_data_2', 'associatedcompanyid'];
const contacts = new Map();
const ids = [...new Set(rows.map((r) => r.contactId))];
for (let i = 0; i < ids.length; i += 50) {
  const r = await hs('/crm/v3/objects/contacts/batch/read', {method: 'POST', body: {
    properties: ['email', 'firstname', 'lastname', 'createdate', ...HIST], propertiesWithHistory: HIST,
    inputs: ids.slice(i, i + 50).map((id) => ({id}))
  }});
  for (const c of r.results || []) contacts.set(String(c.id), c);
  if (i % 1000 === 0) log(`contact history: ${Math.min(i + 50, ids.length)} / ${ids.length}`);
}
function valueAt(c, prop, at) {
  const hist = (c.propertiesWithHistory?.[prop] || []).slice().sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const hit = hist.find((h) => Date.parse(h.timestamp) <= at + LAG);
  return hit ? hit.value : '';
}
const stageLabels = {};
const lp = await hs('/crm/v3/properties/contacts/lifecyclestage', {soft: true});
for (const o of lp.options || []) stageLabels[o.value] = o.label;

// ---------------------------------------------------------------- 6. CSV
const cols = ['touchpoint_id', 'touchpoint_name', 'touchpoint_member_status', 'engagement_type', 'engaged_at_utc', 'engaged_date_pacific', 'engagements_that_day',
  'contact_id', 'email', 'first_name', 'last_name', 'contact_created', 'company_id', 'lifecycle_stage', 'lifecycle_stage_label',
  'engagement_source', 'engagement_source_detail', 'engagement_source_detail_2', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'page_or_form_url', 'page_title', 'form_id', 'form_name', 'matched_by', 'flags'];
const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const lines = [cols.join(',')];
let missingContact = 0;
for (const r of rows) {
  const c = contacts.get(r.contactId);
  if (!c) { missingContact++; continue; }
  const p = c.properties || {};
  const stage = valueAt(c, 'lifecyclestage', r.at);
  const flags = [];
  if (Date.parse(p.createdate) > r.at) flags.push('contact created after engagement');
  if (/@(endsight\.net|revopsglobal\.com)$/i.test(p.email || '')) flags.push('internal email');
  if (!stage) flags.push('no lifecycle stage at the time');
  const u = utms(r.url);
  const rec = {
    touchpoint_id: r.tp.touchpointId, touchpoint_name: r.tp.name.trim(), touchpoint_member_status: r.tp.memberStatus,
    engagement_type: r.type, engaged_at_utc: new Date(r.at).toISOString(), engaged_date_pacific: pacificDay(r.at), engagements_that_day: r.count,
    contact_id: r.contactId, email: p.email, first_name: p.firstname, last_name: p.lastname, contact_created: p.createdate,
    company_id: valueAt(c, 'associatedcompanyid', r.at) || p.associatedcompanyid || '',
    lifecycle_stage: stage, lifecycle_stage_label: stageLabels[stage] || '',
    engagement_source: valueAt(c, 'hs_latest_source', r.at), engagement_source_detail: valueAt(c, 'hs_latest_source_data_1', r.at),
    engagement_source_detail_2: valueAt(c, 'hs_latest_source_data_2', r.at), ...u,
    page_or_form_url: r.url, page_title: r.title || '', form_id: r.formId || '', form_name: r.formName || '', matched_by: r.rule, flags: flags.join('; ')
  };
  lines.push(cols.map((k) => esc(rec[k])).join(','));
}
diag.counts.rowsMissingContact = missingContact;
for (const tp of cfg.touchpoints) {
  const mine = rows.filter((r) => r.tp === tp);
  diag.touchpoints[tp.touchpointId].rows = mine.length;
  const urls = {};
  for (const r of mine) { const u = normUrl(r.url) || '(none)'; urls[u] = (urls[u] || 0) + 1; }
  diag.touchpoints[tp.touchpointId].urls = urls;
}
await writeFile(`${OUT}/touchpoint-backfill.csv`, lines.join('\n'));
await writeFile(`${OUT}/diagnostics.json`, JSON.stringify(diag, null, 2));
log('access:', JSON.stringify(diag.access));
log('rows per touchpoint:', cfg.touchpoints.map((t) => `${t.name.trim()}=${diag.touchpoints[t.touchpointId].rows}`).join(' | '));
log(`wrote ${OUT}/touchpoint-backfill.csv (${lines.length - 1} rows) and ${OUT}/diagnostics.json`);
