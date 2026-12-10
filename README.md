# Endsight Marketing Campaign ROI

A standalone marketing campaign ROI page for Endsight (formerly the Event ROI page, same URL and template), rebuilt daily from Endsight's HubSpot. The page is one HTML file with the day's data written into it, so there is no API token or separate data URL in the browser.

```
scripts/fetch-data.mjs      Endsight HubSpot  ->  data/data.json
scripts/render.mjs          template + data   ->  dist/index.html   (any web server)
                                               ->  dist/hubspot/     (HubSpot coded template plus data partials)
scripts/publish-hubspot.mjs dist/hubspot/     ->  the hosting portal's Design Manager
.github/workflows/refresh.yml  runs all three every morning at 5:47 AM Pacific, and on demand
cloudflare-worker/worker.js  Cloudflare Worker behind the page's Refresh data button
```

Node 22 or later. No npm dependencies. The data is gzipped and base64-encoded into the page, and on HubSpot it is split into partials of about 1 MB each, because HubSpot rejects coded files over 1.5 MiB. The browser unpacks it on load (any current Chrome, Edge, Safari or Firefox). Each publish uploads new partials, then the template that includes them, then deletes the previous partials, so a visitor never sees half of one run and half of another. Deals that closed before the earliest event date, and meetings created before it, are dropped because no event can credit them. The page loads Chart.js from jsDelivr and Lexend Deca from Google Fonts.

## What the page shows

Five tabs: Overview, Touchpoints, Events, Engagement trend, Attribution. All but Events read Touchpoint (the renamed Course object, 0-410) and Touchpoint Member (the renamed Service object, 0-162) records, Endsight's equivalent of Salesforce Campaigns and Campaign Members. Period and touchpoint type filters apply to all of them.

- **Overview:** engagements, contacts engaged, hot engagements and contacts, deals with a touch, attributed won MRR and open pipeline, event-credited won MRR, hot and warm engagements by month, top touchpoints
- **Attribution:** first-touch, last-touch or linear credit for deals created in the period, counting engagements before the deal was created or before it closed (today if open), grouped by touchpoint, type, subtype, funnel stage, hot vs warm, source or source detail, with a side-by-side model comparison
- **Touchpoints:** engagements by type and status, a by-source table, and every touchpoint with funnel stage, hot flag, engagements, contacts, cost per contact and the deals it touched
- **Engagement trend:** month on month broken down by source, source detail, touchpoint type or touchpoint (chart plus a month matrix), hot vs warm with contacts engaged, and new contacts per month
- **Events:** the original event ROI view, below

Hot engagement = a member on a handraiser or bottom-of-funnel touchpoint, set per touchpoint in `touchpoints/config.json` (`funnelStage`, `handraiser`); everything else is warm. Source and source detail come from the member's Engagement source and Engagement source detail. Members from `excludeEmailDomains` (revopsglobal.com, endsight.net) are left out. The pull needs `crm.objects.services.read` and `crm.objects.courses.read` on the Endsight key; without them the touchpoint tabs show a notice and the Events tab still works.

### Marketing performance page

A second page built from the same nightly data by `src/cockpit.html` (template `endsight/endsight-marketing-performance.html`). It replaces Allison's Marketing Performance Cockpit: Overview, Return on spend (the 3x goal), Channels, Pipeline & attribution, Webinars & events, 2027 plan, and Checks & data quality.

- Sales Pipeline deals only. Recurring (MRR) and project (one-time) dollars are never added together; the only combined figure is first-year value, recurring MRR x 12/24/36 + project.
- Class from Deal Record Type, with a deal-name fallback, else Unclassified. Category from Deal Source Category. Lost includes the No Show stage.
- Touches are Touchpoint Members for any contact on the deal, before the deal was created (or closed). Credit models: linear, U-shaped 40/40/20, first, last.
- Spend comes from the HubDB table `endsight_marketing_spend` in Endsight's portal, so no spend figure sits in this repo. The pull needs the `hubdb` scope on the Endsight key; without it the return figures show blank and the page says why. Edit spend in HubDB and publish the table; the next refresh picks it up.

### Events tab

For each HubSpot campaign with an **Event date**, over a 30, 60, 90 or 180-day credit window after that date:

- **Return:** won MRR and open pipeline from deals the event created, the same for deals it influenced, ROAS, and meetings held
- **Deals:** every credited deal, marked Created or Influenced, with its even share when another event also credits it
- **Meetings:** booked, held, upcoming and canceled or no-show, by contact Type and by how the meeting was booked
- **Influence:** every contact the event touched, ranked attended, engaged or targeted, by contact Type, with a breakdown of which touch put each contact there, plus HubSpot's Associated contacts by stage
- **Captures:** Blinq scans, Engagement by Blinq tags split by contact Type, and where captured contacts sit in the lifecycle
- **Email and web:** pre-event and post-event email performance, campaign pages, sessions and form submissions

Every number opens a panel listing the records behind it, and every record links to its page in HubSpot. The page carries contact names and companies, so keep it password-protected.

## Matching rules

The nightly job pulls each touch with its date; the page applies these rules for whichever window is selected.

| Question | Rule |
|---|---|
| When did the event happen? | The campaign's Event date. The window runs from it. |
| When did someone register? | HubSpot marketing event registrations on the campaign (0 for WIFS, which Endsight exhibits at). |
| Attended | Scanned into the event's Blinq campaign, dated by when the contact joined the Blinq list. |
| Engaged | Opened or clicked a campaign email, or submitted a campaign form, between the campaign start and the end of the window. Meetings are credited as outcomes only: they never raise a contact's tier or make an open deal influenced. |
| Targeted | Only on a campaign list, or counted by HubSpot through a touch the API doesn't expose (sequence, page view, ad). |
| Meeting credited | Any meeting created in the window with an influenced contact. Internal and personal meeting types are excluded. Held = start time passed and outcome not canceled or no-show. |
| Deal created | Created in the window with any influenced contact. |
| Deal influenced | Open on the Event date, with a contact who attended or engaged while the deal was open. Targeted-only contacts don't qualify. |
| Shared credit | Deals and meetings credited by more than one event are split evenly between them. Weighted credit replaces this later. |
| Customer / partner / prospect | Contact Type only. Client = Customer; Partner or Reseller = Partner; Prospect = Prospect; other values = Other; blank = Unknown. |

## What has to be true in Endsight's HubSpot

1. The campaign has the **Event date** property filled in. Campaigns without one are still listed if they started within the last 365 days (`START_DATE_LOOKBACK_DAYS`), using the start date as the Event date and marked "start date" in the picker. Event date always wins when both are set.
2. The Blinq campaign name matches the HubSpot campaign name exactly, e.g. `WIFS 2026`. Captures join on the contact's Blinq Campaigns value.
3. Promo and follow-up emails are associated with the campaign. Unassociated emails do not count.
4. Spend items are entered on the campaign. ROAS stays blank without them.
5. Deal Amount is the monthly value. The page reports it as MRR.

## Setup: hosted on our HubSpot

### 1. Private app on Endsight's portal (read data)

Settings > Integrations > Private Apps > Create. Scopes:

- `crm.objects.contacts.read`
- `crm.objects.companies.read`
- `crm.objects.deals.read`
- `crm.schemas.contacts.read`
- `crm.schemas.companies.read`
- `crm.lists.read` (list members and when they joined)
- `marketing.campaigns.read`
- `forms` (form submissions)
- `content` (marketing email stats, open and click events, page URLs; HubSpot has no read-only version)
- `hubdb` (marketing spend for the marketing performance page)

Meetings are read through the contacts association. If the first run fails with a 403 on meetings, add the meetings read scope that HubSpot names in the error. The `content` scope also covers reading page URLs.

### 2. Private app on our portal (publish)

Scope: `content` only.

### 3. Repository and secrets

Push this folder to a **private** GitHub repo. `data/` and `dist/` are git-ignored so client data never lands in the repo. Add two repository secrets:

- `ENDSIGHT_HUBSPOT_TOKEN`: token from step 1
- `REVOPS_HUBSPOT_CONTENT_TOKEN`: token from step 2

### 4. First run

Actions > Refresh Endsight Event ROI > Run workflow. This uploads `endsight/endsight-event-roi.html` into Design Manager on our portal.

### 5. Create the page, once

1. Website pages > Create, and pick the **Endsight Event ROI** template.
2. Settings: set a URL slug, turn off search indexing, and leave it out of the sitemap.
3. Audience access: **Password**. Share the password with Endsight separately from the link.
4. Publish.

From then on, every scheduled run re-uploads the template and the live page shows the new data immediately. Nothing else needs republishing. A campaign that gets an Event date appears in the picker after the next run. Refresh data on the page starts a run and reloads the page when the new data is live, usually within two minutes.

### 6. Refresh data button

The button calls a Cloudflare Worker (`cloudflare-worker/worker.js`), which holds a GitHub token and starts the workflow. The page never carries a credential. A HubSpot serverless function would avoid the extra vendor but needs Content Hub Enterprise, which Endsight's portal doesn't have.

1. GitHub: create a fine-grained personal access token. Resource owner `revops-support`, repository access limited to `endsight-event-roi`, one permission: Actions, Read and write.
2. Cloudflare (free plan): Workers & Pages > Create > Worker, name it `endsight-roi-refresh`, deploy, then Edit code, replace everything with `cloudflare-worker/worker.js`, and deploy again.
3. On the Worker, Settings > Variables and Secrets: add a Secret `GITHUB_TOKEN` with the token, and a Text variable `ALLOWED_ORIGIN` with the page's origin (for example `https://www.endsight.net`).
4. GitHub: Settings > Secrets and variables > Actions > Variables > New repository variable `REFRESH_ENDPOINT`, value the Worker's URL.
5. Run the workflow once so the page picks up the button.

The endpoint is public, so it only reports a run's id, status and timestamps, never starts a second run while one is queued or running, and never starts one within a minute of the last. Rotate the token by repeating step 1 and replacing the Worker secret.

## Moving to Endsight's server

Run the same scripts on a schedule and write the page into the web root. Skip the publish step. Leave `REFRESH_ENDPOINT` unset and the Refresh button stays hidden, unless their server gets an equivalent endpoint.

```
# crontab, 5:47 AM server time
47 5 * * *  cd /opt/endsight-event-roi && HUBSPOT_TOKEN=... OUTPUT_PATH=/var/www/event-roi/index.html npm run refresh >> /var/log/event-roi.log 2>&1
```

Put the page behind their SSO or basic auth. It carries deal names and revenue.

## Running it by hand

```
HUBSPOT_TOKEN=... npm run refresh
open dist/index.html
```

Optional variables: `INTERNAL_MEETING_TYPES` (semicolon-separated meeting types never credited; default `Administrative / Internal / Interview;Personal`), `TIME_ZONE` (default `America/Los_Angeles`, used for every date), `CURRENCY` (default `USD`), `HUBSPOT_TEMPLATE_PATH` (default `endsight/endsight-event-roi.html`), `HUBSPOT_PORTAL_ID` (used for HubSpot links if the account-info call is not allowed; Endsight's is 2823558), `REPORT_BLINQ_TAGS` and `REPORT_CONTACTS_BY_STAGE` (saved report ids the page links to; 446645630 and 446661489 in Endsight's portal), `INFLUENCED_LOOKBACK_DAYS` (default 365).

## If a run fails

The workflow log names the HubSpot call and status. A failed run publishes nothing, so the page keeps the previous day's data and its "Data as of" line shows how old it is.

Three campaign endpoints are lightly documented by HubSpot: the metrics report (sessions), the influenced-contacts report, and per-asset metrics on the assets list. If any comes back in a different shape, the script logs it and the page shows a dash or a note for that section instead of failing. Check the first run's log for lines starting `[fetch] ... unavailable`.
