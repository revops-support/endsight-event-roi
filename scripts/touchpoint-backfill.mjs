// One-off 2026 backfill of Endsight's Touchpoint Member records (the renamed Service object, 0-162).
//
// Sources, per touchpoint in touchpoints/config.json:
//   form touchpoints  every submission of the touchpoint's forms since SINCE (Forms API), with the
//                     page filters the live flows apply; one engagement per contact, touchpoint, Pacific day
//   page touchpoints  the temporary "TMP TP Backfill |" contact segments (one per page per month).
//                     Endsight is on Professional, so dated page views are not available through the API;
//                     these give one engagement per contact, page and month, dated to the 1st
//                     (or the contact's create date, if later) and marked approximate.
//
// For each engagement the contact's lifecycle stage, latest source and company are taken as they stood
// at that moment from property history, the same values the live flows copy. Engagements that already
// have a Touchpoint Member (same contact, touchpoint and day) are skipped, so a rerun creates nothing twice.
//
// Env: HUBSPOT_TOKEN, SINCE (default config.since), OUT_DIR (default out),
//      CREATE ("true" to create records), CLEANUP ("true" to delete the TMP segments and folder),
//      HUBSPOT_API_BASE (testing).
// Output: OUT_DIR/touchpoint-backfill.csv (every engagement, with the record id created or why skipped),
//         OUT_DIR/diagnostics.json (no contact data).

import {readFile, writeFile, mkdir} from 'node:fs/promises';

const TOKEN = process.env.HUBSPOT_TOKEN;
const BASE = process.env.HUBSPOT_API_BASE || 'https://api.hubapi.com';
const OUT = process.env.OUT_DIR || 'out';
const CREATE = process.env.CREATE === 'true';
const CLEANUP = process.env.CLEANUP === 'true';
const TZ = 'America/Los_Angeles';
const MEMBER = '0-162';
const TOUCHPOINT = '0-410';
if (!TOKEN) { console.error('HUBSPOT_TOKEN is not set'); process.exit(1); }

const cfg = JSON.parse(await readFile('touchpoints/config.json', 'utf8'));
const SINCE = process.env.SINCE || cfg.since;
const sinceMs = Date.parse(SINCE + 'T00:00:00-08:00');
const LAG = (cfg.sourceLagMinutes || 30) * 60000;
const log = (...a) => console.log('[backfill]', ...a);
const diag = {since: SINCE, create: CREATE, cleanup: CLEANUP, access: {}, touchpoints: {}, counts: {}, forms: {}, formPages: {}, segments: {}, errors: []};
await mkdir(OUT, {recursive: true});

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

const normUrl = (u) => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const dayFmt = new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'});
const pacificDay = (ms) => dayFmt.format(new Date(ms));
// Midnight Pacific on a YYYY-MM-DD date (PST or PDT), as epoch ms.
function pacificMidnight(day) {
  for (const off of ['-08:00', '-07:00']) {
    const ms = Date.parse(`${day}T00:00:00${off}`);
    if (pacificDay(ms) === day && pacificDay(ms - 3600000) !== day) return ms;
  }
  return Date.parse(`${day}T00:00:00-08:00`);
}
function utms(url) {
  const out = {utm_source: '', utm_medium: '', utm_campaign: '', utm_content: '', utm_term: ''};
  try {
    const u = new URL(String(url).startsWith('http') ? url : 'https://' + url);
    for (const k of Object.keys(out)) out[k] = u.searchParams.get(k) || '';
  } catch { /* not a URL */ }
  return out;
}
const byId = new Map(cfg.touchpoints.map((t) => [t.touchpointId, t]));
const engagements = [];

// ---------------------------------------------------------------- 1. Form submissions
const forms = [];
for (const archived of [false, true]) {
  let after = null;
  do {
    const r = await hs(`/marketing/v3/forms?limit=100&archived=${archived}${after ? '&after=' + after : ''}`, {soft: true});
    if (r.error) { diag.access.forms = `unavailable: ${r.error.message}`; break; }
    diag.access.forms = 'ok';
    for (const f of r.results || []) forms.push({id: f.id, name: f.name});
    after = r.paging?.next?.after || null;
  } while (after);
}
const subs = [];
for (const tp of cfg.touchpoints.filter((t) => t.kind === 'form')) {
  const keep = (tp.match.pageUrlContains || []).map((s) => s.toLowerCase());
  const drop = (tp.match.pageUrlExcludes || []).map((s) => s.toLowerCase());
  diag.touchpoints[tp.touchpointId] = {name: tp.name.trim(), forms: tp.match.formIds.map((id) => forms.find((f) => f.id === id)?.name || id), keptPages: keep, droppedPages: drop, filteredOut: 0};
  for (const formId of tp.match.formIds) {
    let after = null, n = 0;
    outer: do {
      const r = await hs(`/form-integrations/v1/submissions/forms/${formId}?limit=50${after ? '&after=' + after : ''}`, {soft: true});
      if (r.error) { diag.forms[formId] = `submissions unavailable: ${r.error.message}`; break; }
      for (const s of r.results || []) {
        if (s.submittedAt < sinceMs) break outer; // newest first
        const page = normUrl(s.pageUrl);
        const pages = diag.formPages[formId] || (diag.formPages[formId] = {});
        pages[page || '(no page url)'] = (pages[page || '(no page url)'] || 0) + 1;
        if ((keep.length && !keep.some((k) => page.includes(k))) || drop.some((d) => page.includes(d))) { diag.touchpoints[tp.touchpointId].filteredOut++; continue; }
        const email = (s.values || []).find((v) => v.name === 'email')?.value;
        subs.push({tp, formId, at: s.submittedAt, email: email ? email.toLowerCase().trim() : null, url: s.pageUrl || ''});
        n++;
      }
      after = r.paging?.next?.after || null;
    } while (after);
    diag.forms[formId] = diag.forms[formId] || `${n} submission(s) kept since ${SINCE}`;
  }
}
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
  engagements.push({tp: s.tp, contactId: cid, at: s.at, kind: 'Form submission', url: s.url, formName: forms.find((f) => f.id === s.formId)?.name || s.formId, approx: false});
}
diag.counts.formSubmissionsKept = subs.length;
diag.counts.formSubmissionsWithoutContact = noContact;

// ---------------------------------------------------------------- 2. Page views from the monthly segments
const seg = cfg.pageSegments;
const segIds = [];
for (let id = seg.listIdFrom; id <= seg.listIdTo; id++) segIds.push(id);
const pageMonths = [];
for (const id of segIds) {
  const r = await hs(`/crm/v3/lists/${id}`, {soft: true});
  if (r.error) { diag.segments[id] = `unreadable: ${r.error.message.slice(0, 200)}`; continue; }
  const list = r.list || r;
  const m = String(list.name || '').match(/^TMP TP Backfill \| (\d+) \| .* \| (\d{4}-\d{2})$/);
  if (!m || !byId.has(m[1])) { diag.segments[id] = `skipped, name not recognised: ${list.name}`; continue; }
  const members = [];
  let after = null;
  do {
    const mr = await hs(`/crm/v3/lists/${id}/memberships?limit=250${after ? '&after=' + after : ''}`);
    for (const x of mr.results || []) members.push(String(x.recordId ?? x));
    after = mr.paging?.next?.after || null;
  } while (after);
  diag.segments[id] = {name: list.name, members: members.length, processing: list.processingStatus};
  pageMonths.push({id, tp: byId.get(m[1]), month: m[2], members});
}
diag.counts.segmentsRead = pageMonths.length;
diag.counts.pageMonthMembers = pageMonths.reduce((a, p) => a + p.members.length, 0);
diag.access.segments = pageMonths.length === segIds.length ? 'ok' : `${pageMonths.length} of ${segIds.length} read`;

// ---------------------------------------------------------------- 3. Contacts and their history
const HIST = ['lifecyclestage', 'hs_latest_source', 'hs_latest_source_data_1', 'hs_latest_source_data_2', 'associatedcompanyid'];
const contacts = new Map();
const ids = [...new Set([...engagements.map((e) => e.contactId), ...pageMonths.flatMap((p) => p.members)])];
for (let i = 0; i < ids.length; i += 50) {
  const r = await hs('/crm/v3/objects/contacts/batch/read', {method: 'POST', body: {
    properties: ['email', 'firstname', 'lastname', 'createdate', ...HIST], propertiesWithHistory: HIST,
    inputs: ids.slice(i, i + 50).map((id) => ({id}))
  }});
  for (const c of r.results || []) contacts.set(String(c.id), c);
}
function valueAt(c, prop, at) {
  const hist = (c.propertiesWithHistory?.[prop] || []).slice().sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const hit = hist.find((h) => Date.parse(h.timestamp) <= at + LAG);
  return hit ? hit.value : '';
}
// Page months become engagements dated to the 1st, or the contact's create date if later.
for (const p of pageMonths) {
  const monthStart = pacificMidnight(`${p.month}-01`);
  for (const cid of p.members) {
    const c = contacts.get(cid);
    const created = c ? Date.parse(c.properties.createdate) : 0;
    const at = Math.max(monthStart, created || 0);
    engagements.push({tp: p.tp, contactId: cid, at, kind: 'Page view (month)', url: p.tp.match.urls[0], formName: '', approx: true, month: p.month});
  }
}

// ---------------------------------------------------------------- 4. One per contact, touchpoint, day
const groups = new Map();
for (const e of engagements) {
  const key = `${e.contactId}|${e.tp.touchpointId}|${pacificDay(e.at)}`;
  const g = groups.get(key);
  if (!g) groups.set(key, {...e, count: 1});
  else { g.count++; if (e.at < g.at) Object.assign(g, {...e, count: g.count}); }
}
const rows = [...groups.values()].sort((a, b) => a.at - b.at);
diag.counts.engagements = engagements.length;
diag.counts.rows = rows.length;

// ---------------------------------------------------------------- 5. Existing Touchpoint Members
const existing = new Set();
{
  let after = null, n = 0;
  do {
    const r = await hs(`/crm/v3/objects/${MEMBER}/search`, {method: 'POST', soft: true, body: {
      filterGroups: [{filters: [{propertyName: 'touchpoint_id', operator: 'HAS_PROPERTY'}]}],
      properties: ['hs_name', 'touchpoint_id', 'touchpoint_engaged_date', 'hs_createdate'], limit: 200, after: after || undefined
    }});
    if (r.error) { diag.access.existingMembers = `unavailable: ${r.error.message}`; break; }
    diag.access.existingMembers = 'ok';
    for (const m of r.results || []) {
      const p = m.properties;
      const day = p.touchpoint_engaged_date ? String(p.touchpoint_engaged_date).slice(0, 10) : pacificDay(Date.parse(p.hs_createdate));
      existing.add(`${String(p.hs_name || '').toLowerCase()}|${p.touchpoint_id}|${day}`);
      n++;
    }
    after = r.paging?.next?.after || null;
  } while (after);
  diag.counts.existingMembers = n;
}
if (CREATE && !String(diag.access.existingMembers).startsWith('ok')) {
  console.error('[backfill] cannot read existing Touchpoint Members, so cannot avoid duplicates; nothing will be created');
}

// ---------------------------------------------------------------- 6. Build records
const excluded = (cfg.excludeEmailDomains || []).map((d) => '@' + d.toLowerCase());
const out = [];
for (const r of rows) {
  const c = contacts.get(r.contactId);
  if (!c) { out.push({r, skip: 'contact not found'}); continue; }
  const p = c.properties || {};
  const email = String(p.email || '').toLowerCase();
  const day = pacificDay(r.at);
  const asOf = r.approx ? r.at : r.at;
  const company = valueAt(c, 'associatedcompanyid', asOf) || '';
  const props = {
    hs_name: p.email || '',
    touchpoint_id: r.tp.touchpointId,
    touchpoint_name: r.tp.name,
    touchpoint_member_status: r.tp.memberStatus,
    touchpoint_engaged_date: day,
    lifecycle_stage: valueAt(c, 'lifecyclestage', asOf),
    company_id: company,
    engagement_source: valueAt(c, 'hs_latest_source', asOf),
    engagement_source_detail: valueAt(c, 'hs_latest_source_data_1', asOf),
    engagement_source_detail_2: valueAt(c, 'hs_latest_source_data_2', asOf),
    ...(r.approx ? {} : utms(r.url)),
    touchpoint_notes: r.approx
      ? `2026 backfill (approximate date): viewed ${r.url} during ${r.month}. Dated to the start of the month.`
      : `2026 backfill: ${r.formName} submitted on ${r.url || 'unknown page'} at ${new Date(r.at).toISOString()}.`,
    hs_pipeline: cfg.memberPipeline,
    hs_pipeline_stage: cfg.memberStage
  };
  for (const k of Object.keys(props)) if (props[k] === '' || props[k] == null) delete props[k];
  const flags = [];
  if (Date.parse(p.createdate) > r.at) flags.push('contact created after engagement');
  if (/@endsight\.net$/.test(email)) flags.push('internal email');
  if (!props.lifecycle_stage) flags.push('no lifecycle stage at the time');
  if (r.approx) flags.push('approximate: month');
  let skip = null;
  if (excluded.some((d) => email.endsWith(d))) skip = 'test contact (excluded domain)';
  else if (existing.has(`${email}|${r.tp.touchpointId}|${day}`)) skip = 'already has a Touchpoint Member';
  else if (r.at >= pacificMidnight(cfg.liveSince) && !r.approx) skip = 'after go-live, left to the live flows';
  out.push({r, c, props, flags, skip, company});
}

// ---------------------------------------------------------------- 7. Create
const toCreate = out.filter((o) => !o.skip);
diag.counts.toCreate = toCreate.length;
diag.counts.skipped = out.filter((o) => o.skip).reduce((a, o) => ({...a, [o.skip]: (a[o.skip] || 0) + 1}), {});
let created = 0;
if (CREATE && String(diag.access.existingMembers).startsWith('ok')) {
  for (let i = 0; i < toCreate.length; i += 100) {
    const batch = toCreate.slice(i, i + 100);
    const r = await hs(`/crm/v3/objects/${MEMBER}/batch/create`, {method: 'POST', soft: true, body: {inputs: batch.map((o) => ({properties: o.props}))}});
    if (r.error) { diag.errors.push(`create batch ${i / 100 + 1}: ${r.error.message}`); console.error(r.error.message); break; }
    // Results come back in input order for batch create.
    (r.results || []).forEach((res, j) => { batch[j].memberId = String(res.id); });
    created += (r.results || []).length;
    // Associations, as the live flows make them: contact, touchpoint, company.
    for (const [toType, pick] of [['0-1', (o) => o.r.contactId], [TOUCHPOINT, (o) => o.r.tp.touchpointId], ['0-2', (o) => o.company]]) {
      const inputs = batch.filter((o) => o.memberId && pick(o)).map((o) => ({from: {id: o.memberId}, to: {id: String(pick(o))}}));
      if (!inputs.length) continue;
      const a = await hs(`/crm/v4/associations/${MEMBER}/${toType}/batch/associate/default`, {method: 'POST', soft: true, body: {inputs}});
      if (a.error) diag.errors.push(`associate ${toType} batch ${i / 100 + 1}: ${a.error.message}`);
    }
    // Check the first record against what was sent before going further.
    if (i === 0 && batch[0].memberId) {
      const back = await hs(`/crm/v3/objects/${MEMBER}/${batch[0].memberId}?properties=${Object.keys(batch[0].props).join(',')}`);
      const bad = Object.entries(batch[0].props).filter(([k, v]) => String(back.properties?.[k] ?? '') !== String(v));
      if (bad.length) { diag.errors.push(`first record mismatch, stopped: ${JSON.stringify(bad)}`); console.error('first record mismatch', bad); break; }
    }
    log(`created ${created} of ${toCreate.length}`);
  }
}
diag.counts.created = created;

// ---------------------------------------------------------------- 8. Cleanup
// Only clean up once every record is in, so a failed run can be rerun against the same segments.
const createdAll = !CREATE || (diag.errors.length === 0 && created === toCreate.length);
if (CLEANUP && pageMonths.length && !createdAll) log('cleanup skipped: not every record was created, so the segments are kept for a rerun');
if (CLEANUP && pageMonths.length && createdAll) {
  let deleted = 0;
  for (const p of pageMonths) {
    const d = await hs(`/crm/v3/lists/${p.id}`, {method: 'DELETE', soft: true});
    if (d.error) diag.errors.push(`delete list ${p.id}: ${d.error.message.slice(0, 200)}`); else deleted++;
  }
  const f = await hs(`/crm/v3/lists/folders/${seg.folderId}`, {method: 'DELETE', soft: true});
  if (f.error) diag.errors.push(`delete folder: ${f.error.message.slice(0, 200)}`);
  diag.counts.segmentsDeleted = deleted;
}

// ---------------------------------------------------------------- 9. Report
const cols = ['result', 'touchpoint_member_id', 'touchpoint_id', 'touchpoint_name', 'touchpoint_member_status', 'engagement_type', 'touchpoint_engaged_date', 'engaged_at_utc', 'engagements_that_day',
  'contact_id', 'email', 'first_name', 'last_name', 'contact_created', 'company_id', 'lifecycle_stage', 'engagement_source', 'engagement_source_detail', 'engagement_source_detail_2',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'page_or_form_url', 'form_name', 'flags', 'touchpoint_notes'];
const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const lines = [cols.join(',')];
for (const o of out) {
  const p = o.c?.properties || {};
  const pr = o.props || {};
  const rec = {
    result: o.skip ? `skipped: ${o.skip}` : o.memberId ? 'created' : CREATE ? 'not created (see errors)' : 'to create',
    touchpoint_member_id: o.memberId || '', touchpoint_id: o.r.tp.touchpointId, touchpoint_name: o.r.tp.name.trim(), touchpoint_member_status: o.r.tp.memberStatus,
    engagement_type: o.r.kind, touchpoint_engaged_date: pacificDay(o.r.at), engaged_at_utc: new Date(o.r.at).toISOString(), engagements_that_day: o.r.count,
    contact_id: o.r.contactId, email: p.email, first_name: p.firstname, last_name: p.lastname, contact_created: p.createdate,
    company_id: pr.company_id, lifecycle_stage: pr.lifecycle_stage, engagement_source: pr.engagement_source, engagement_source_detail: pr.engagement_source_detail,
    engagement_source_detail_2: pr.engagement_source_detail_2, utm_source: pr.utm_source, utm_medium: pr.utm_medium, utm_campaign: pr.utm_campaign,
    utm_content: pr.utm_content, utm_term: pr.utm_term, page_or_form_url: o.r.url, form_name: o.r.formName, flags: (o.flags || []).join('; '), touchpoint_notes: pr.touchpoint_notes
  };
  lines.push(cols.map((k) => esc(rec[k])).join(','));
}
for (const tp of cfg.touchpoints) {
  const mine = out.filter((o) => o.r.tp === tp);
  const d = diag.touchpoints[tp.touchpointId] || (diag.touchpoints[tp.touchpointId] = {name: tp.name.trim()});
  Object.assign(d, {rows: mine.length, toCreate: mine.filter((o) => !o.skip).length, created: mine.filter((o) => o.memberId).length});
}
await writeFile(`${OUT}/touchpoint-backfill.csv`, lines.join('\n'));
await writeFile(`${OUT}/diagnostics.json`, JSON.stringify(diag, null, 2));
log('access:', JSON.stringify(diag.access));
log('counts:', JSON.stringify(diag.counts));
if (diag.errors.length) { log('errors:'); diag.errors.forEach((e) => log('  ' + e)); }
log(`wrote ${OUT}/touchpoint-backfill.csv (${lines.length - 1} rows)`);
if (CREATE && diag.errors.length) process.exitCode = 1;
