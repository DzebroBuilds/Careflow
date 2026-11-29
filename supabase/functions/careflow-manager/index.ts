import OpenAI from 'npm:openai@7.32.0';
import { createClient } from 'npm:@supabase/supabase-js@2.117.3';
import { runManager, validateManagerInput, checkBudget, selectRecords, selectEvidenceRecords, MUSE_BASE_URL, MUSE_MODELS, DEFAULT_DAILY_TOKEN_LIMIT, DEFAULT_MONTHLY_TOKEN_LIMIT } from './manager.mjs';
import { extractEvidenceText, mimeTypeForEvidenceName } from './evidence-text.mjs';

const allowedOrigin='https://dzebrobuilds.github.io';
const cors={'Access-Control-Allow-Origin':allowedOrigin,'Access-Control-Allow-Headers':'authorization,apikey,content-type,x-client-info','Access-Control-Allow-Methods':'POST,OPTIONS','Vary':'Origin'};
const running=new Set<string>();
const lastRun=new Map<string,number>();
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,'Content-Type':'application/json','Cache-Control':'no-store'}});

Deno.serve(async(req:Request)=>{
  if(req.headers.get('origin') && req.headers.get('origin')!==allowedOrigin)return json({error:'Origin not allowed.'},403);
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers:cors});
  if(req.method!=='POST')return json({error:'Method not allowed.'},405);
  const auth=req.headers.get('authorization');
  if(!auth?.startsWith('Bearer '))return json({error:'Sign in to CareFlow first.'},401);
  const db=createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_ANON_KEY')!,{global:{headers:{Authorization:auth}},auth:{persistSession:false,autoRefreshToken:false}});
  const {data:{user},error:authError}=await db.auth.getUser(auth.slice(7));
  if(authError||!user)return json({error:'Your session expired. Sign in again.'},401);
  const {data:assurance}=await db.auth.mfa.getAuthenticatorAssuranceLevel(auth.slice(7));
  if(assurance?.currentLevel!=='aal2')return json({error:'Complete authenticator verification first.'},403);
  // Initial live testing is restricted to the existing owner. Expand deliberately through server configuration.
  const testers=(Deno.env.get('CAREFLOW_AI_ALLOWED_USER_IDS')||'54f6a141-c041-4820-90b8-2780d3deeaea').split(',').map(x=>x.trim());
  if(!testers.includes(user.id))return json({error:'Live AI testing is not enabled for this CareFlow account yet.'},403);
  const text=await req.text();
  if(text.length>45000)return json({error:'Request is too large.'},413);
  let input;
  try{input=validateManagerInput(JSON.parse(text));}catch(e){return json({error:e instanceof Error?e.message:'Invalid request.'},400);}
  const {data:home,error:homeError}=await db.from('homes').select('id,owner_id').eq('id',input.homeId).maybeSingle();
  if(homeError||!home)return json({error:'You do not have access to this home.'},403);
  if(home.owner_id!==user.id){const {data:member}=await db.from('home_members').select('role').eq('home_id',input.homeId).eq('user_id',user.id).maybeSingle();if(member?.role!=='admin')return json({error:'Owner or administrator access is required.'},403);}
  const key=Deno.env.get('MODEL_API_KEY');
  if(!key)return json({error:'The Muse backend is deployed but its server key has not been activated yet.'},503);
  if(running.has(user.id)||Date.now()-(lastRun.get(user.id)||0)<30000)return json({error:'Please wait before starting another manager request.'},429);
  // Durable budget check (public.ai_usage). The in-memory guard above only
  // stops rapid repeat requests on one Edge isolate; this check enforces
  // the per-user daily/monthly token budget across isolates and restarts.
  // If the migration has not been applied yet, the query fails and the
  // request proceeds under the in-memory guard only — apply migration
  // 20261123120000_muse_ai_usage.sql to enable durable enforcement.
  const dailyLimit=Number.parseInt(Deno.env.get('CAREFLOW_AI_DAILY_TOKEN_LIMIT')||String(DEFAULT_DAILY_TOKEN_LIMIT),10)||DEFAULT_DAILY_TOKEN_LIMIT;
  const monthlyLimit=Number.parseInt(Deno.env.get('CAREFLOW_AI_MONTHLY_TOKEN_LIMIT')||String(DEFAULT_MONTHLY_TOKEN_LIMIT),10)||DEFAULT_MONTHLY_TOKEN_LIMIT;
  try{
    const now=new Date();
    const dayStart=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()));
    const monthStart=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1));
    const {data:usageRows,error:usageError}=await db.from('ai_usage').select('total_tokens,created_at').eq('user_id',user.id).gte('created_at',monthStart.toISOString());
    if(!usageError&&usageRows){
      const usedMonth=usageRows.reduce((sum,row)=>sum+(row.total_tokens||0),0);
      const usedToday=usageRows.filter((row)=>new Date(row.created_at)>=dayStart).reduce((sum,row)=>sum+(row.total_tokens||0),0);
      const budget=checkBudget({usedToday,usedMonth,dailyLimit,monthlyLimit});
      if(!budget.allowed)return json({error:`Muse AI budget exceeded (${budget.reason}). ${budget.remainingDaily} tokens remain today and ${budget.remainingMonthly} this month. Check your Model API billing and limits, or ask the owner to raise the budget.`},429);
    }
  }catch{/* Usage logging is best-effort; the in-memory guard still applies. */}
  running.add(user.id);lastRun.set(user.id,Date.now());
  if(lastRun.size>500)for(const [id,time] of lastRun)if(Date.now()-time>3600000)lastRun.delete(id);
  const client=new OpenAI({baseURL:MUSE_BASE_URL,apiKey:key,maxRetries:0,timeout:120000});
  const encoder=new TextEncoder();
  const response=new ReadableStream({async start(controller){
    let open=true;const emit=(value:unknown)=>{if(open)try{controller.enqueue(encoder.encode(JSON.stringify(value)+'\n'));}catch{open=false;}};
    emit({type:'status',text:'Dawit is reviewing your fictional request.'});
    try{
      // Document review (v1, read-only record metadata): load this
      // home's records with the caller's own Supabase client, so RLS
      // still applies — never a service-role bypass, never another
      // home's records. Only metadata columns are selected here;
      // evidence file contents are loaded separately below (v2),
      // for at most 3 selected records. (The records table has no
      // created_at column — updated_at is selected instead.)
      // If this query fails, the turn continues WITHOUT record context
      // rather than failing: runManager falls back to the prompt-only
      // context and the manager says so in its reply.
      let records=[];let recordsAvailable=true;
      try{
        const {data:recordRows,error:recordsError}=await db.from('records').select('id,title,category,status,assignee,due_date,evidence_name,evidence_path,notes,updated_at').eq('home_id',input.homeId).order('due_date',{ascending:true}).limit(200);
        if(recordsError)throw recordsError;
        records=Array.isArray(recordRows)?recordRows:[];
      }catch(e){console.error('careflow-manager records query failed',e instanceof Error?e.message:String(e));records=[];recordsAvailable=false;emit({type:'status',text:'Record context is unavailable for this home, so Dawit is reviewing from your prompt only.'});}
      // Evidence contents (v2, read-only, on demand): for up to 3
      // selected records with an evidence file, download the file
      // with the caller's own Supabase client, so storage RLS still
      // applies — never a service-role bypass, never another home's
      // files — and extract bounded plain text (PDF text layer / TXT;
      // images are reported unread, OCR is not in v1). A file that
      // cannot be downloaded or read is reported as unavailable and
      // the turn continues; an evidence error never fails the reply.
      // Extracted text is not stored: it lives only in this turn's
      // manager context, and only token counts are logged below.
      let evidence:unknown[]=[];
      try{
        const selection=selectRecords(records,input.message);
        for(const target of selectEvidenceRecords(selection,input.message)){
          try{
            const {data:file,error:fileError}=await db.storage.from('evidence').download(target.evidence_path);
            if(fileError||!file)throw fileError||new Error('Evidence file could not be downloaded.');
            const bytes=new Uint8Array(await file.arrayBuffer());
            const extraction=await extractEvidenceText(bytes,mimeTypeForEvidenceName(target.evidence_name)||file.type||'');
            evidence.push({recordId:target.id,title:target.title,evidence_name:target.evidence_name,...extraction});
          }catch(e){console.error('careflow-manager evidence read failed',target.evidence_name,e instanceof Error?e.message:String(e));evidence.push({recordId:target.id,title:target.title,evidence_name:target.evidence_name,status:'unavailable',pages:0,text:'',chars:0,truncated:false,reason:'Evidence file could not be downloaded.'});}
        }
        if(evidence.some((e)=> (e as {status?:string}).status!=='ok'))emit({type:'status',text:'Some evidence contents could not be read, so Dawit is reviewing those records from their titles only.'});
      }catch(e){console.error('careflow-manager evidence selection failed',e instanceof Error?e.message:String(e));evidence=[];}
      const result=await runManager(client,input,emit,req.signal,records,{recordsAvailable,evidence});
      // Log token counts only — never prompts, history, or replies.
      // Best-effort: a logging failure must not fail the reply.
      try{
        await db.from('ai_usage').insert({user_id:user.id,home_id:input.homeId,model:MUSE_MODELS.manager,input_tokens:result.usage?.input_tokens||0,output_tokens:result.usage?.output_tokens||0,total_tokens:result.usage?.total_tokens||0});
      }catch{/* Usage logging is best-effort. */}
      emit({type:'result',...result});
    }
    catch(e){const status=(e as {status?:number}).status;const quota=e instanceof Error&&/billing|quota|usage.{0,30}limit/i.test(e.message);emit({type:'error',text:quota?'Muse Model API billing or usage limits are blocking this run. Check your Model API billing and limits.':status===429?'Muse is rate-limiting requests. Wait briefly before retrying.':status===401?'The server Model API key needs attention.':e instanceof Error&&e.name==='AbortError'?'The request timed out or was cancelled. Try a smaller request.':'The manager could not complete this request. No external action was taken.'});}
    finally{running.delete(user.id);if(open)try{controller.close();}catch{/* Client disconnected. */}}
  }});
  return new Response(response,{headers:{...cors,'Content-Type':'application/x-ndjson','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
});
