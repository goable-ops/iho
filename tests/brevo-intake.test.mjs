import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBrevo } from '../functions/lib/brevo-intake.mjs';

const enquiry = { email:'test@example.invalid', name:'Test', reference:'11111111-1111-4111-8111-111111111111' };
function mock(contact, failPath) {
  const calls = [];
  const request = async (url, options) => {
    const path = new URL(url).pathname;
    const data = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method: options.method, data });
    if (path === failPath) return new Response(null, {status:503});
    if (options.method === 'GET') return contact ? Response.json(contact) : new Response(null,{status:404});
    return Response.json(path.includes('/lists/') ? {contacts:{success:[enquiry.email]}} : {}, {status:201});
  };
  return { calls, request };
}
test('enquiry only creates contact without subscribing, then acknowledges', async () => {
  const m = mock(null); await syncBrevo({...enquiry,optIn:false},'test-key',m.request);
  assert.deepEqual(m.calls[1].data.listIds,[3]); assert.equal(m.calls[1].data.attributes.OPT_IN,false);
  assert.equal(m.calls.some(c=>c.path.includes('/lists/4/')),false); assert.equal(m.calls.at(-1).data.templateId,5);
});
test('affirmative opt-in is set before list entry', async () => {
  const m=mock(null); await syncBrevo({...enquiry,optIn:true},'test-key',m.request);
  assert.equal(m.calls[1].data.attributes.OPT_IN,true); assert.equal(m.calls[2].path,'/v3/contacts/lists/4/contacts/add');
  assert.equal(m.calls[3].data.headers.IdempotencyKey,enquiry.reference);
});
test('existing subscriber consent is not overwritten by enquiry-only request', async () => {
  const m=mock({listIds:[4],attributes:{OPT_IN:true}}); await syncBrevo({...enquiry,optIn:false},'test-key',m.request);
  assert.equal('OPT_IN' in m.calls[1].data.attributes,false); assert.equal(m.calls.some(c=>c.path.includes('/lists/4/')),false);
});
test('blocked contact is never resubscribed', async () => {
  const m=mock({emailBlacklisted:true,listIds:[3]}); await syncBrevo({...enquiry,optIn:true},'test-key',m.request);
  assert.equal('OPT_IN' in m.calls[1].data.attributes,false); assert.equal(m.calls.some(c=>c.path.includes('/lists/4/')),false);
  assert.equal('emailBlacklisted' in m.calls[1].data,false);
});
test('existing list entry is not repeated', async () => {
  const m=mock({listIds:[3,4]}); await syncBrevo({...enquiry,optIn:true},'test-key',m.request);
  assert.equal(m.calls.some(c=>c.path.includes('/lists/4/')),false);
});
test('failure aborts instead of claiming success', async () => {
  const m=mock(null,'/v3/contacts'); await assert.rejects(syncBrevo({...enquiry,optIn:true},'test-key',m.request),/contact-sync-failed/);
  assert.equal(m.calls.some(c=>c.path==='/v3/smtp/email'),false);
});
