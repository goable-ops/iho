// Te Kete Whenua: Stripe Payment Link + verified webhook, private R2, D1,
// transactional delivery. No purchases or delivery from unverified redirects.
const PRODUCT_KEY='te-kete-whenua-v1.html', PRICE=2900, SITE='https://iho.co.nz';
const headers={'Cache-Control':'no-store, private','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{...headers,'Content-Type':'application/json; charset=utf-8'}});
const bytes=s=>new TextEncoder().encode(s);
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
const hash=async s=>hex(await crypto.subtle.digest('SHA-256',bytes(s)));
const key=secret=>crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
const hmac=async(secret,text)=>hex(await crypto.subtle.sign('HMAC',await key(secret),bytes(text)));
const mode=env=>env.IHO_RAUEMI_MODE==='live'?true:env.IHO_RAUEMI_MODE==='test'?false:null;
const configured=env=>Boolean(env.IHO_RAUEMI_DB&&env.IHO_RAUEMI_FILES&&env.IHO_RAUEMI_WEBHOOK_SECRET&&env.IHO_RAUEMI_TOKEN_SECRET&&env.BREVO_API_KEY&&env.IHO_RAUEMI_SENDER&&env.IHO_RAUEMI_PAYMENT_LINK_ID&&mode(env)!==null);
const isSession=x=>typeof x==='string'&&/^cs_(test|live)_[A-Za-z0-9]{10,250}$/.test(x);
const isToken=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const getToken=(env,session)=>hmac(env.IHO_RAUEMI_TOKEN_SECRET,'iho-rauemi-v1:'+session);
export async function validSignature(body,signature,secret,now=Date.now()){
  if(!signature||!secret)return false;
  const values=signature.split(',').map(s=>s.trim().split('='));
  const timestamp=values.find(v=>v[0]==='t')?.[1];
  if(!timestamp||!/^\d+$/.test(timestamp)||Math.abs(now/1000-Number(timestamp))>300)return false;
  const k=await key(secret);
  for(const [name,value] of values){
    if(name!=='v1'||!/^[a-fA-F0-9]{64}$/.test(value))continue;
    const sig=Uint8Array.from(value.match(/../g),x=>parseInt(x,16));
    if(await crypto.subtle.verify('HMAC',k,sig,bytes(timestamp+'.'+body)))return true;
  }
  return false;
}
export function matchesPurchase(session,env){
  return Boolean(session&&isSession(session.id)&&session.payment_link===env.IHO_RAUEMI_PAYMENT_LINK_ID&&session.mode==='payment'&&session.payment_status==='paid'&&session.amount_total===PRICE&&session.currency==='nzd'&&session.livemode===mode(env)&&typeof session.payment_intent==='string'&&/^pi_[A-Za-z0-9]+$/.test(session.payment_intent));
}
async function readBody(req,limit){
  if(Number(req.headers.get('Content-Length')||0)>limit)throw Error('large');
  const reader=req.body?.getReader();if(!reader)throw Error('missing');
  let chunks=[],size=0;
  for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();throw Error('large');}chunks.push(value);}
  const out=new Uint8Array(size);let offset=0;for(const c of chunks){out.set(c,offset);offset+=c.byteLength;}
  return new TextDecoder('utf-8',{fatal:true}).decode(out);
}
async function status(env){
  if(env.IHO_RAUEMI_ENABLED!=='true'||!configured(env)||mode(env)!==true)return json({available:false});
  try{
    const u=new URL(env.IHO_RAUEMI_CHECKOUT_URL);
    if(u.protocol!=='https:'||u.hostname!=='buy.stripe.com'||u.username||u.password)return json({available:false});
    if(!await env.IHO_RAUEMI_FILES.head(PRODUCT_KEY))return json({available:false});
    await env.IHO_RAUEMI_DB.prepare('SELECT session_id FROM rauemi_orders LIMIT 1').first();
    return json({available:true,checkoutUrl:u.href});
  }catch{return json({available:false});}
}
async function emailOrder(env,session,token,deliveryId){
  const address=session.customer_details?.email||session.customer_email;
  if(typeof address!=='string'||address.length>254||!address.includes('@'))return false;
  // Only the purchaser receives a transactional delivery email. Never add to marketing lists.
  const link=SITE+'/rauemi-download.html#token='+token;
  const res=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':env.BREVO_API_KEY,'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({sender:{name:'Iho',email:env.IHO_RAUEMI_SENDER},to:[{email:address}],subject:'Your Te Kete Whenua workbook',textContent:'Kia ora,\n\nThank you for supporting Iho. Your Te Kete Whenua workbook is ready. Open your private download link:\n'+link+'\n\nSave the HTML file and open it in your browser. Save your answers separately; they are not sent to Iho. Keep your files secure.\n\nFor download help contact donna@iho.co.nz with your purchase reference. Please do not send sensitive whānau records.\n\nNgā mihi,\nIho',headers:{idempotencyKey:deliveryId}})});
  if(res.ok)return true;
  // Brevo rejects duplicate idempotency keys after handling the original request.
  if(res.status===400){try{return (await res.json()).code==='duplicate_parameter';}catch{}}
  return false;
}
async function webhook(request,env){
  if(!configured(env))return json({error:'Unavailable'},503);
  let raw,event;try{raw=await readBody(request,262144);if(!await validSignature(raw,request.headers.get('Stripe-Signature'),env.IHO_RAUEMI_WEBHOOK_SECRET))return json({error:'Invalid signature'},400);event=JSON.parse(raw);}catch{return json({error:'Invalid event'},400);}
  if(event.livemode!==mode(env))return json({received:true});
  const s=event.data?.object;
  if(event.type==='charge.refunded'||event.type==='charge.dispute.created'){
    const pi=s?.payment_intent;
    if(typeof pi==='string'&&/^pi_[A-Za-z0-9]+$/.test(pi)&&(event.type==='charge.dispute.created'||s.refunded===true)){
      // Ignore unrelated Iho payments. Tagged charge metadata also handles early refunds.
      const known=await env.IHO_RAUEMI_DB.prepare('SELECT payment_intent FROM rauemi_orders WHERE payment_intent=?').bind(pi).first();
      if(known||s.metadata?.iho_resource==='te_kete_whenua_v1')await env.IHO_RAUEMI_DB.prepare('INSERT OR IGNORE INTO rauemi_revocations(payment_intent) VALUES(?)').bind(pi).run();
    }
    return json({received:true});
  }
  if(!['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type)||!matchesPurchase(s,env))return json({received:true});
  if(!await env.IHO_RAUEMI_FILES.head(PRODUCT_KEY))return json({error:'File unavailable'},503);
  const token=await getToken(env,s.id), tokenHash=await hash(token), db=env.IHO_RAUEMI_DB;
  await db.prepare('INSERT OR IGNORE INTO rauemi_orders(session_id,payment_intent,token_hash,delivery_id,created_at) VALUES(?,?,?,?,?)').bind(s.id,s.payment_intent,tokenHash,crypto.randomUUID(),Date.now()).run();
  if(await db.prepare('SELECT payment_intent FROM rauemi_revocations WHERE payment_intent=?').bind(s.payment_intent).first())return json({received:true});
  let order=await db.prepare('SELECT delivery_id,sent_at FROM rauemi_orders WHERE session_id=?').bind(s.id).first();
  if(order?.sent_at)return json({received:true});
  const now=Date.now();
  const claim=await db.prepare('UPDATE rauemi_orders SET lease_until=? WHERE session_id=? AND sent_at IS NULL AND (lease_until IS NULL OR lease_until<?)').bind(now+120000,s.id,now).run();
  if(claim.meta.changes!==1)return json({error:'Retry delivery'},503);
  try{
    if(!await emailOrder(env,s,token,order.delivery_id))throw Error('mail');
    await db.prepare('UPDATE rauemi_orders SET sent_at=?,lease_until=NULL WHERE session_id=?').bind(Date.now(),s.id).run();
    return json({received:true});
  }catch{
    await db.prepare('UPDATE rauemi_orders SET lease_until=NULL WHERE session_id=? AND sent_at IS NULL').bind(s.id).run();
    return json({error:'Retry delivery'},503);
  }
}
async function findOrder(request,env){
  const origin=request.headers.get('Origin');
  if(origin!==new URL(request.url).origin||!['https://iho.co.nz','https://www.iho.co.nz'].includes(origin))return [null,403];
  if(!configured(env))return [null,503];
  if(request.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json')return [null,415];
  let data;try{data=JSON.parse(await readBody(request,2048));}catch{return [null,400];}
  let field,value;if(isToken(data?.token)){field='token_hash';value=await hash(data.token);}else if(isSession(data?.session)){field='session_id';value=data.session;}else return [null,400];
  const row=await env.IHO_RAUEMI_DB.prepare('SELECT o.session_id FROM rauemi_orders o LEFT JOIN rauemi_revocations r ON o.payment_intent=r.payment_intent WHERE o.'+field+'=? AND r.payment_intent IS NULL').bind(value).first();
  return row?[row,200]:[null,404];
}
export async function handleRauemi(request,env){
  const path=new URL(request.url).pathname.replace(/\/$/,'');
  try{
    if(path==='/api/rauemi/status'&&request.method==='GET')return status(env);
    if(path==='/api/rauemi/webhook'&&request.method==='POST')return await webhook(request,env);
    if(['/api/rauemi/ready','/api/rauemi/download'].includes(path)&&request.method==='POST'){
      const [order,code]=await findOrder(request,env);if(!order)return json({error:'Purchase unavailable'},code);
      if(path.endsWith('/ready')){const available=Boolean(await env.IHO_RAUEMI_FILES.head(PRODUCT_KEY));return json({ready:available},available?200:503);}
      const obj=await env.IHO_RAUEMI_FILES.get(PRODUCT_KEY);
      if(!obj)return json({error:'File unavailable'},503);
      return new Response(obj.body,{headers:{...headers,'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="Iho_Te_Kete_Whenua.html"'}});
    }
    return json({error:'Not found'},404);
  }catch{return json({error:'Temporarily unavailable'},503);}
}
