// Te Kete Whenua: Stripe Payment Link + verified webhook, private R2 order ledger,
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
function siteFor(env){
  if(mode(env)===true)return SITE;
  if(mode(env)!==false)return null;
  try{const u=new URL(env.IHO_RAUEMI_TEST_ORIGIN);return u.protocol==='https:'&&u.origin!==SITE&&u.origin!=='https://www.iho.co.nz'&&u.href===u.origin+'/'?u.origin:null;}catch{return null;}
}
const configured=env=>Boolean(env.IHO_RAUEMI_FILES&&env.IHO_RAUEMI_WEBHOOK_SECRET&&env.IHO_RAUEMI_TOKEN_SECRET&&env.BREVO_API_KEY&&env.IHO_RAUEMI_SENDER&&env.IHO_RAUEMI_PAYMENT_LINK_ID&&mode(env)!==null&&siteFor(env));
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
async function status(env,request){
  if(env.IHO_RAUEMI_ENABLED!=='true'||!configured(env)||new URL(request.url).origin!==siteFor(env))return json({available:false});
  try{
    const u=new URL(env.IHO_RAUEMI_CHECKOUT_URL);
    if(u.protocol!=='https:'||u.hostname!=='buy.stripe.com'||u.username||u.password)return json({available:false});
    if(!await env.IHO_RAUEMI_FILES.head(PRODUCT_KEY))return json({available:false});
    return json({available:true,checkoutUrl:u.href});
  }catch{return json({available:false});}
}
async function emailOrder(env,session,token,deliveryId){
  const address=session.customer_details?.email||session.customer_email;
  if(typeof address!=='string'||address.length>254||!address.includes('@'))return false;
  // Only the purchaser receives a transactional delivery email. Never add to marketing lists.
  const link=siteFor(env)+'/rauemi-download.html#token='+token;
  const res=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':env.BREVO_API_KEY,'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({sender:{name:'Iho',email:env.IHO_RAUEMI_SENDER},to:[{email:address}],subject:'Your Te Kete Whenua workbook',textContent:'Kia ora,\n\nThank you for supporting Iho. Your Te Kete Whenua workbook is ready. Open your private download link:\n'+link+'\n\nSave the HTML file and open it in your browser. Save your answers separately; they are not sent to Iho. Keep your files secure.\n\nFor download help contact donna@iho.co.nz with your purchase reference. Please do not send sensitive whānau records.\n\nNgā mihi,\nIho',headers:{idempotencyKey:deliveryId}})});
  if(res.ok)return true;
  // Brevo rejects duplicate idempotency keys after handling the original request.
  if(res.status===400){try{return (await res.json()).code==='duplicate_parameter';}catch{}}
  return false;
}
// Order IDs and payment identifiers are hashed. No customer email or whakapapa
// in the private ledger. R2 conditional PUT serializes delivery lease updates.
const ledgerKey=(kind,digest)=>'ledger/v1/'+kind+'/'+digest+'.json';
async function readRecord(bucket,k){const obj=await bucket.get(k);return obj?{data:await obj.json(),etag:obj.httpEtag}:null;}
async function createRecord(bucket,k,data){
  return bucket.put(k,JSON.stringify(data),{onlyIf:new Headers({'If-None-Match':'*'}),httpMetadata:{contentType:'application/json'}});
}
async function replaceRecord(bucket,k,data,etag){
  return bucket.put(k,JSON.stringify(data),{onlyIf:new Headers({'If-Match':etag}),httpMetadata:{contentType:'application/json'}});
}
async function webhook(request,env){
  if(!configured(env))return json({error:'Unavailable'},503);
  let raw,event;try{raw=await readBody(request,262144);if(!await validSignature(raw,request.headers.get('Stripe-Signature'),env.IHO_RAUEMI_WEBHOOK_SECRET))return json({error:'Invalid signature'},400);event=JSON.parse(raw);}catch{return json({error:'Invalid event'},400);}
  if(event.livemode!==mode(env))return json({received:true});
  const s=event.data?.object,bucket=env.IHO_RAUEMI_FILES;
  if(event.type==='charge.refunded'||event.type==='charge.dispute.created'){
    const pi=s?.payment_intent;
    if(typeof pi==='string'&&/^pi_[A-Za-z0-9]+$/.test(pi)&&(event.type==='charge.dispute.created'||s.refunded===true)){
      const digest=await hash(pi);
      if(await bucket.head(ledgerKey('payments',digest))||s.metadata?.iho_resource==='te_kete_whenua_v1')
        await createRecord(bucket,ledgerKey('revocations',digest),{revoked:true,at:Date.now()});
    }
    return json({received:true});
  }
  if(!['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type)||!matchesPurchase(s,env))return json({received:true});
  if(!await bucket.head(PRODUCT_KEY))return json({error:'File unavailable'},503);
  const token=await getToken(env,s.id), tokenHash=await hash(token), digest=await hash(s.id), piHash=await hash(s.payment_intent);
  const orderKey=ledgerKey('orders',digest);
  await createRecord(bucket,orderKey,{paymentHash:piHash,deliveryId:crypto.randomUUID(),createdAt:Date.now(),sentAt:null,leaseUntil:null});
  // Opaque token index and payment index are created before email delivery. Repeat
  // events recreate any missing indexes after interrupted processing.
  await createRecord(bucket,ledgerKey('tokens',tokenHash),{order:digest});
  await createRecord(bucket,ledgerKey('payments',piHash),{order:digest});
  if(await bucket.head(ledgerKey('revocations',piHash)))return json({received:true});
  const order=await readRecord(bucket,orderKey);
  if(!order)return json({error:'Retry delivery'},503);
  if(order.data.sentAt)return json({received:true});
  const now=Date.now();
  if(order.data.leaseUntil&&order.data.leaseUntil>now)return json({error:'Retry delivery'},503);
  const leased={...order.data,leaseUntil:now+120000};
  const claim=await replaceRecord(bucket,orderKey,leased,order.etag);
  if(!claim)return json({error:'Retry delivery'},503);
  try{
    if(!await emailOrder(env,s,token,order.data.deliveryId))throw Error('mail');
    if(!await replaceRecord(bucket,orderKey,{...leased,sentAt:Date.now(),leaseUntil:null},claim.httpEtag))throw Error('lease');
    return json({received:true});
  }catch{
    // A conditional release cannot overwrite another concurrent lease.
    await replaceRecord(bucket,orderKey,{...leased,leaseUntil:null},claim.httpEtag);
    return json({error:'Retry delivery'},503);
  }
}
async function findOrder(request,env){
  const origin=request.headers.get('Origin');
  if(origin!==new URL(request.url).origin||origin!==siteFor(env))return [null,403];
  if(!configured(env))return [null,503];
  if(request.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json')return [null,415];
  let data;try{data=JSON.parse(await readBody(request,2048));}catch{return [null,400];}
  const bucket=env.IHO_RAUEMI_FILES;let digest;
  if(isToken(data?.token)){digest=(await readRecord(bucket,ledgerKey('tokens',await hash(data.token))))?.data?.order;}else if(isSession(data?.session)){digest=await hash(data.session);}else return [null,400];
  if(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))return [null,404];
  const order=await readRecord(bucket,ledgerKey('orders',digest));
  if(!order||await bucket.head(ledgerKey('revocations',order.data.paymentHash)))return [null,404];
  return [order,200];
}
export async function handleRauemi(request,env){
  const path=new URL(request.url).pathname.replace(/\/$/,'');
  try{
    if(path==='/api/rauemi/status'&&request.method==='GET')return status(env,request);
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
