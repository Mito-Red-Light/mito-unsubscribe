/**
 * Serverless function for the unsubscribe page.
 *
 * Deploy to: Vercel (api/unsubscribe.js) OR Cloudflare Worker (adapt handler).
 *
 * Why this exists:
 *   The unsubscribe.html page can't call Smartlead directly — the API key would
 *   be exposed in client-side JS. This function runs server-side, holds the
 *   key as a secret env var, and forwards the unsubscribe call.
 *
 * Deployment (Vercel):
 *   1. Drop this file at api/unsubscribe.js in any Vercel project tied to
 *      mitoredforbusiness.com (or a subdomain).
 *   2. Add env vars SMARTLEAD_API_KEY and HUBSPOT_SERVICE_KEY in Vercel project settings.
 *   3. Point unsubscribe.html at /api/unsubscribe (already configured).
 *
 * Deployment (Cloudflare Workers):
 *   Use the export default { fetch(req, env) } signature instead — adapt the
 *   process.env reference to env.SMARTLEAD_API_KEY.
 *
 * Fallback: if you don't want to deploy a serverless function, point the
 * unsubscribe.html fetch call at a Make.com webhook instead. Make receives
 * the POST, your scenario holds the Smartlead key in a vault ref, and it
 * performs the unsub server-side. See 07_make_scenario_reply_handler.json
 * for the pattern — add a second webhook module with the same unsub HTTP call.
 */

export default async function handler(req, res) {
  // CORS — allow the unsubscribe page to call this from the browser.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email, campaign_id } = req.body || {};

  if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email' });
  }

  const apiKey = process.env.SMARTLEAD_API_KEY;
  if (!apiKey) {
    console.error('SMARTLEAD_API_KEY not configured');
    return res.status(500).json({ error: 'Server misconfigured' });
  }

  try {
    // Global block list — blocks this email from every campaign (including future ones).
    // API docs: https://api.smartlead.ai/api-reference/utilities/domain-block-list
    // NOTE: `domain_block_list` array accepts both domains AND full emails.
    const url = `https://server.smartlead.ai/api/v1/leads/add-domain-block-list?api_key=${encodeURIComponent(apiKey)}`;
    const body = {
      domain_block_list: [email],
      client_id: null,
    };

    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!r.ok) {
      const text = await r.text();
      console.error('Smartlead unsub failed', r.status, text);
      return res.status(502).json({ error: 'Upstream failure' });
    }

    // CRM record: set do_not_contact = unsub on the HubSpot contact (portal 243515496).
    // Non-fatal: the Smartlead block above is the hard stop; a HubSpot hiccup
    // must not fail the unsubscribe for the person.
    if (process.env.HUBSPOT_SERVICE_KEY) {
      try {
        await markHubSpotUnsub(email.trim().toLowerCase(), process.env.HUBSPOT_SERVICE_KEY);
      } catch (err) {
        console.error('HubSpot sync failed (non-fatal)', err && err.message);
      }
    } else {
      console.error('HUBSPOT_SERVICE_KEY not configured; skipped CRM update');
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Unsub handler error', err);
    return res.status(500).json({ error: 'Internal error' });
  }
}

const HUBSPOT_API = 'https://api.hubapi.com';

async function markHubSpotUnsub(email, key) {
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };

  // 1. Find the contact by email.
  const searchRes = await fetch(`${HUBSPOT_API}/crm/v3/objects/contacts/search`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['email', 'do_not_contact'],
      limit: 1,
    }),
  });
  if (!searchRes.ok) {
    throw new Error(`search ${searchRes.status}`);
  }
  const searchJson = await searchRes.json();
  const contactId = searchJson?.results?.[0]?.id;
  const props = { properties: { do_not_contact: 'unsub' } };

  // 2a. Update the existing contact.
  if (contactId) {
    const upd = await fetch(`${HUBSPOT_API}/crm/v3/objects/contacts/${contactId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(props),
    });
    if (!upd.ok) throw new Error(`update ${upd.status}`);
    return;
  }

  // 2b. No contact yet: create a suppression-only record (email + do_not_contact)
  // so later Clay upserts by email inherit the opt-out instead of re-enrolling.
  const create = await fetch(`${HUBSPOT_API}/crm/v3/objects/contacts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ properties: { email, do_not_contact: 'unsub' } }),
  });
  if (!create.ok && create.status !== 409) throw new Error(`create ${create.status}`);
}
