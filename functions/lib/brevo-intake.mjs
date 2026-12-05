// Server-side only. No credentials or contact data are logged.
export async function syncBrevo({ email, name, optIn, reference }, apiKey, request = fetch) {
  if (!apiKey) throw new Error('brevo-not-configured');
  const base = 'https://api.brevo.com/v3';
  async function call(path, method, body) {
    const response = await request(base + path, {
      method, headers: { 'api-key': apiKey, accept: 'application/json', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(8000)
    });
    return response;
  }
  const endpoint = '/contacts/' + encodeURIComponent(email);
  const lookup = await call(endpoint, 'GET');
  let contact = null;
  if (lookup.ok) contact = await lookup.json();
  else if (lookup.status !== 404) throw new Error('contact-lookup-failed');
  // An enquiry is not permission to change an existing subscriber's consent.
  // Never clear a Brevo blocklist or silently resubscribe a suppressed contact.
  const eligible = optIn === true && contact?.emailBlacklisted !== true;
  const attributes = { FIRSTNAME: name, ...(eligible ? { OPT_IN: true } : contact ? {} : { OPT_IN: false }) };
  const result = await call('/contacts', 'POST', { email, attributes, listIds: [3], updateEnabled: true });
  if (!result.ok) throw new Error('contact-sync-failed');
  if (eligible && !contact?.listIds?.includes(4)) {
    const list = await call('/contacts/lists/4/contacts/add', 'POST', { emails: [email] });
    if (!list.ok) throw new Error('subscriber-list-failed');
    const membership = await list.json();
    if (membership.contacts?.failure?.length || membership.failure?.length) throw new Error('subscriber-list-failed');
  }
  const ack = await call('/smtp/email', 'POST', {
    templateId: 5, to: [{ email, name }], headers: { IdempotencyKey: reference }, tags: ['iho-enquiry']
  });
  if (!ack.ok) throw new Error('acknowledgement-failed');
  return { acknowledged: true, subscribed: eligible };
}
