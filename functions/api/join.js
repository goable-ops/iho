// Cloudflare Pages Function. Deploy only with IHO_INTAKE_DB and TURNSTILE_SECRET_KEY configured.
// Brevo is called only after the enquiry is durably saved.
import { syncBrevo } from "../lib/brevo-intake.mjs";
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
const clean=(x,max)=>typeof x==='string'&&x.trim().length<=max?x.trim():'';
async function readBody(request){
  const reader=request.body?.getReader();
  if(!reader)return {error:'Missing JSON',status:400};
  let total=0, payload='';
  const decoder=new TextDecoder('utf-8',{fatal:true});
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>12000){
        await reader.cancel();
        return {error:'Payload too large',status:413};
      }
      payload+=decoder.decode(value,{stream:true});
    }
    const body=JSON.parse(payload+decoder.decode());
    if(body&&typeof body==='object'&&!Array.isArray(body))return {body};
  }catch{}
  return {error:'Invalid JSON',status:400};
}
const uuid=()=>crypto.randomUUID();
export async function onRequestPost({request,env}){
  if(!env.IHO_INTAKE_DB||!env.TURNSTILE_SECRET_KEY)return json({error:'Intake unavailable'},503);
  const origin=request.headers.get('Origin');
  if(!['https://iho.co.nz','https://www.iho.co.nz'].includes(origin) || origin!==new URL(request.url).origin)return json({error:'Origin not allowed'},403);
  if((request.headers.get('content-type')||'').split(';')[0].trim()!=='application/json')return json({error:'Expected JSON'},415);
  if(Number(request.headers.get('content-length')||0)>12000)return json({error:'Payload too large'},413);
  const parsed=await readBody(request);
  if(!parsed.body)return json({error:parsed.error},parsed.status);
  const {body}=parsed;
  for(const [field,max] of Object.entries({name:120,email:254,trust:160,region:120,role:100,message:2000,turnstile_token:2048})){
    if(body[field]!=null&&(typeof body[field]!=='string'||body[field].trim().length>max))return json({error:'Invalid form fields'},400);
  }
  const name=clean(body.name,120),email=clean(body.email,254).toLowerCase(),trust=clean(body.trust,160);
  const region=clean(body.region,120),role=clean(body.role,100),message=clean(body.message,2000);
  if(!name||!trust||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:'Missing or invalid required fields'},400);
  if(typeof body.updates_opt_in!=='boolean')return json({error:'Update consent must be explicit'},400);
  const token=clean(body.turnstile_token,2048);
  if(!token)return json({error:'Verification required'},400);
  let verification;
  try{
    const response=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',signal:AbortSignal.timeout(10_000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:token,remoteip:request.headers.get('CF-Connecting-IP')||''})});
    if(!response.ok)return json({error:'Verification temporarily unavailable'},503);
    verification=await response.json();
  }catch{return json({error:'Verification temporarily unavailable'},503)}
  if(verification?.success!==true||verification.hostname!==new URL(request.url).hostname||verification.action!=='iho_join')return json({error:'Verification failed'},403);
  const id=uuid(),eventId=uuid(),optIn=body.updates_opt_in?1:0,now=new Date().toISOString();
  try{
    await env.IHO_INTAKE_DB.batch([
      env.IHO_INTAKE_DB.prepare(`INSERT INTO iho_interest_enquiries
      (id,name,email,trust_name,region,role_label,message,privacy_notice_version,updates_opt_in,updates_opt_in_at,next_followup_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now','+2 days'))`)
      .bind(id,name,email,trust,region,role,message,'iho-eoi-2026-11-15',optIn,optIn?now:null),
      env.IHO_INTAKE_DB.prepare('INSERT INTO iho_interest_events(id,enquiry_id,event_type,actor,detail) VALUES(?,?,?,?,?)')
      .bind(eventId,id,'submitted','public-form',optIn?'updates-opt-in':'enquiry-only')
    ]);
    try {
      await syncBrevo({email,name,optIn:body.updates_opt_in,reference:id},env.BREVO_API_KEY);
      await env.IHO_INTAKE_DB.batch([
        env.IHO_INTAKE_DB.prepare("UPDATE iho_interest_enquiries SET acknowledgement_status='sent' WHERE id=?").bind(id),
        env.IHO_INTAKE_DB.prepare('INSERT INTO iho_interest_events(id,enquiry_id,event_type,actor,detail) VALUES(?,?,?,?,?)').bind(uuid(),id,'brevo_synced','system','acknowledgement accepted')
      ]);
    } catch {
      // Enquiry stays saved; flag failure for internal follow-up. Do not invite a duplicate submission.
      try {
        await env.IHO_INTAKE_DB.batch([
          env.IHO_INTAKE_DB.prepare("UPDATE iho_interest_enquiries SET acknowledgement_status='failed' WHERE id=?").bind(id),
          env.IHO_INTAKE_DB.prepare('INSERT INTO iho_interest_events(id,enquiry_id,event_type,actor,detail) VALUES(?,?,?,?,?)').bind(uuid(),id,'brevo_sync_failed','system','review required')
        ]);
      } catch { console.error(JSON.stringify({message:'Iho acknowledgement status update failed',reference:id})); }
    }
    return json({ok:true,reference:id},201);
  }catch(e){
    // A unique email+trust constraint prevents duplicate registrations; do not expose DB details.
    if(/UNIQUE constraint/i.test(String(e)))return json({ok:true,already_registered:true},200);
    return json({error:'Could not save your enquiry. Please retry.'},503);
  }
}
export async function onRequestGet({request}={}){
  const headers={
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
    'Allow':'GET, HEAD, POST',
    'X-Robots-Tag':'noindex, nofollow'
  };
  const body=request?.method==='HEAD'?null:JSON.stringify({ok:true,endpoint:'Iho interest intake',method:'POST'});
  return new Response(body,{status:200,headers});
}

