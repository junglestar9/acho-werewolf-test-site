import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
const sha=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(i)^b.charCodeAt(i)),0)===0;
const rand=(n=24)=>[...crypto.getRandomValues(new Uint8Array(n))].map(x=>x.toString(16).padStart(2,"0")).join("");
async function passHash(password:string,salt:string,iterations=310000){const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveBits"]);const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt:new TextEncoder().encode(salt),iterations,hash:"SHA-256"},key,256);return [...new Uint8Array(bits)].map(x=>x.toString(16).padStart(2,"0")).join("")}
async function admin(token:string){if(!token)return false;const h=await sha(token);const {data,error}=await db.from("acho_admin_sessions").select("expires_at").eq("token_hash",h).maybeSingle();return !error&&!!data&&new Date(data.expires_at).getTime()>Date.now()}
Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return out({error:"method_not_allowed"},405);
 try{
  const b=await req.json(),action=String(b.action||"");
  const {data:cfg,error:ce}=await db.from("acho_admin_config").select("*").eq("id",true).single();if(ce)throw ce;
  if(action==="status")return out({initialized:!!cfg.initialized_at});
  if(action==="setup"){
   if(cfg.initialized_at)return out({error:"already_initialized"},409);
   const key=String(b.setupKey||""),password=String(b.password||"");
   if(!key||!eq(await sha(key),String(cfg.bootstrap_hash||"")))return out({error:"invalid_setup_key"},403);
   if(password.length<10||password.length>128)return out({error:"password_length"},400);
   const salt=rand(16),ph=await passHash(password,salt);
   const {data:updated,error}=await db.from("acho_admin_config").update({password_salt:salt,password_hash:ph,initialized_at:new Date().toISOString(),bootstrap_hash:null}).eq("id",true).is("initialized_at",null).select("id").maybeSingle();
   if(error)throw error;if(!updated)return out({error:"already_initialized"},409);
   const session=rand(32);await db.from("acho_admin_sessions").insert({token_hash:await sha(session),expires_at:new Date(Date.now()+12*60*60*1000).toISOString()});
   return out({ok:true,session,expiresIn:43200});
  }
  if(action==="login"){
   const password=String(b.password||"");if(!cfg.initialized_at)return out({error:"not_initialized"},409);
   const salt=String(cfg.password_salt||""),stored=String(cfg.password_hash||"");let matchedIterations=0;
   for(const iterations of [100000,120000,150000,200000,210000,310000]){const got=await passHash(password,salt,iterations);if(eq(got,stored)){matchedIterations=iterations;break;}}
   if(!matchedIterations)return out({error:"invalid_password"},403);
   if(matchedIterations!==310000){const upgraded=await db.from("acho_admin_config").update({password_hash:await passHash(password,salt,310000)}).eq("id",true);if(upgraded.error)throw upgraded.error;}
   const session=rand(32);const {error}=await db.from("acho_admin_sessions").insert({token_hash:await sha(session),expires_at:new Date(Date.now()+12*60*60*1000).toISOString()});if(error)throw error;
   return out({ok:true,session,expiresIn:43200});
  }
  if(!await admin(String(b.session||"")))return out({error:"admin_auth_required"},401);
  if(action==="list"){
   const {data,error}=await db.from("acho_room_creation_codes").select("id,name,status,special_cards_enabled,created_at,use_count,last_used_at").order("created_at",{ascending:false});if(error)throw error;return out({ok:true,codes:data||[]});
  }
  if(action==="create"){
   const name=String(b.name||"").trim().slice(0,60);if(!name)return out({error:"name_required"},400);
   const code=rand(8).toUpperCase();
   const {data,error}=await db.from("acho_room_creation_codes").insert({name,code_hash:await sha(code),special_cards_enabled:b.specialCardsEnabled===true}).select("id,name,status,special_cards_enabled,created_at,use_count,last_used_at").single();if(error)throw error;
   return out({ok:true,code,record:data},201);
  }
  if(action==="configure"){
   const id=String(b.id||"");if(!id)return out({error:"credential_id_required"},400);
   const {data,error}=await db.from("acho_room_creation_codes").update({special_cards_enabled:b.specialCardsEnabled===true}).eq("id",id).select("id,name,status,special_cards_enabled,created_at,use_count,last_used_at").maybeSingle();if(error)throw error;if(!data)return out({error:"credential_not_found"},404);return out({ok:true,record:data});
  }
  if(action==="toggle"){
   const id=String(b.id||""),status=b.status==="disabled"?"disabled":"active";
   const {data,error}=await db.from("acho_room_creation_codes").update({status}).eq("id",id).select("id,name,status,special_cards_enabled,created_at,use_count,last_used_at").single();if(error)throw error;return out({ok:true,record:data});
  }
  if(action==="delete"){
   const id=String(b.id||"");if(!id)return out({error:"credential_id_required"},400);
   const {data,error}=await db.from("acho_room_creation_codes").delete().eq("id",id).select("id").maybeSingle();if(error)throw error;if(!data)return out({error:"credential_not_found"},404);return out({ok:true,deleted:true});
  }
  return out({error:"unsupported_action"},400);
 }catch(e){console.error("acho-credential-manager",e);return out({error:"internal_error"},500)}
});