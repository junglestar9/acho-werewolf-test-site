import { createClient } from "npm:@supabase/supabase-js@2";
const cors = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {auth:{persistSession:false,autoRefreshToken:false}});
const out=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
const token=(n=32)=>{const a=crypto.getRandomValues(new Uint8Array(n));return [...a].map(x=>x.toString(16).padStart(2,"0")).join("")};
const hash=async(s:string)=>{const a=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(a)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((v,c,i)=>v|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
async function load(code:string){
 const {data:r,error}=await db.from("ww_rooms").select("*").eq("room_code",code).is("deleted_at",null).maybeSingle();if(error)throw error;
 if(!r)return null;
 if(r.status!=="in_game"&&new Date(r.expires_at).getTime()<=Date.now())return null;
 if(r.status==="waiting"){
  const {error:touchError}=await db.from("ww_rooms").update({expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",r.id);
  if(touchError)throw touchError;
 }
 const {data:players,error:pe}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,role,private_state,token_hash").eq("room_id",r.id).order("seat");
 if(pe)throw pe;return {room:r,players:players||[]};
}
async function authenticateHost(roomId:string,credential:string,legacyHash:string){
 const supplied=await hash(credential);
 const {data:session,error}=await db.from("ww_host_sessions").select("id,slot,last_seen_at").eq("room_id",roomId).eq("session_token_hash",supplied).is("released_at",null).maybeSingle();
 if(error)throw error;
 if(session&&new Date(session.last_seen_at).getTime()>Date.now()-5*60*1000)return {sessionId:session.id,slot:Number(session.slot),legacy:false};
 const {count,error:countError}=await db.from("ww_host_sessions").select("id",{count:"exact",head:true}).eq("room_id",roomId);
 if(countError)throw countError;
 if((count||0)>0)return null;
 if(eq(supplied,legacyHash))return {sessionId:null,slot:1,legacy:true};
 return null;
}
function publicState(r:any,ps:any[]){
 return {id:r.id,roomCode:r.room_code,status:r.status,phase:r.phase,maxPlayers:r.max_players,specialCardsEnabled:!!r.special_cards_enabled,version:r.version,
 players:ps.map(p=>({id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive,online:p.is_online})),
 state:r.public_state||{}};
}
Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return out({error:"method_not_allowed"},405);
 try{
  const b=await req.json(),action=String(b.action||"");
  if(action==="create_room"){
   const requestedCode=String(b.roomCode||"").trim().toUpperCase();
   if(!/^[A-Z0-9]{4,12}$/.test(requestedCode))return out({error:"invalid_room_code"},400);
   const {data:existingRoom,error:existingRoomError}=await db.from("ww_rooms").select("id").eq("room_code",requestedCode).maybeSingle();
   if(existingRoomError)throw existingRoomError;
   if(existingRoom)return out({error:"room_code_taken"},409);
   const creationCode=String(b.creationCode||"").trim().toUpperCase();
   if(!/^[A-F0-9]{16}$/.test(creationCode))return out({error:"creation_credential_required"},403);
   const creationHash=await hash(creationCode);
   const {data:creation,error:creationError}=await db.from("acho_room_creation_codes").select("id,status,special_cards_enabled").eq("code_hash",creationHash).maybeSingle();
   if(creationError)throw creationError;
   if(!creation||creation.status!=="active")return out({error:"invalid_or_disabled_creation_credential"},403);
   const specialCardsEnabled=creation.special_cards_enabled===true;
   const {data:usedCode,error:useError}=await db.from("acho_room_creation_codes").update({use_count:(Number((await db.from("acho_room_creation_codes").select("use_count").eq("id",creation.id).single()).data?.use_count)||0)+1,last_used_at:new Date().toISOString()}).eq("id",creation.id).eq("status","active").select("id").maybeSingle();
   if(useError)throw useError;if(!usedCode)return out({error:"creation_credential_disabled"},403);
   const max=Math.max(4,Math.min(20,Number(b.maxPlayers)||12)),hostToken=token(),hostSessionToken=token(),deviceId=token(16);
   const hostTopic="wwh_"+token(18),screenTopic="wws_"+token(18);
   const state={roomCode:requestedCode,status:"waiting",phase:"waiting",round:0,maxPlayers:max,players:[],events:[],winner:null};
   const {data,error}=await db.from("ww_rooms").insert({room_code:requestedCode,status:"waiting",phase:"waiting",host_token_hash:await hash(hostToken),host_topic:hostTopic,screen_topic:screenTopic,max_players:max,special_cards_enabled:specialCardsEnabled,expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),engine_state:{version:1,players:[],actions:[],rules:{},roleConfig:{}},public_state:state,host_state:{room:state,screenScene:"lobby",players:[],actions:[],specialCardsEnabled}}).select("id,room_code,status,phase,max_players,expires_at,host_topic,screen_topic,special_cards_enabled").single();
   if(error){if(error.code==="23505")return out({error:"room_code_taken"},409);throw error;}
   const {data:claimed,error:claimError}=await db.rpc("ww_claim_host_session",{p_room_id:data.id,p_device_id:deviceId,p_session_token_hash:await hash(hostSessionToken)});
   if(claimError){await db.from("ww_rooms").delete().eq("id",data.id);throw claimError;}
   const room={id:data.id,roomCode:data.room_code,status:data.status,phase:data.phase,maxPlayers:data.max_players,expiresAt:data.expires_at,specialCardsEnabled:data.special_cards_enabled};
   return out({ok:true,roomCode:data.room_code,room,hostToken,hostSessionToken,deviceId,hostSlot:Number(claimed.slot),activeHostCount:Number(claimed.activeCount||1),hostTopic:data.host_topic,screenTopic:data.screen_topic,specialCardsEnabled:data.special_cards_enabled,credentials:{hostToken,hostSessionToken,hostTopic:data.host_topic,screenTopic:data.screen_topic}},201);
  }
  if(action==="delete_room"){
   const code=String(b.roomCode||"").trim().toUpperCase(),sessionToken=String(b.hostSessionToken||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!sessionToken)return out({error:"missing_host_session"},400);
   const {data:r,error:re}=await db.from("ww_rooms").select("id,room_code,host_token_hash,status").eq("room_code",code).is("deleted_at",null).maybeSingle();
   if(re)throw re;if(!r)return out({error:"room_not_found_or_deleted"},404);
   const hostAuth=await authenticateHost(r.id,sessionToken,String(r.host_token_hash||""));if(!hostAuth)return out({error:"invalid_host_token"},403);
   if(b.confirmDelete!==true)return out({error:"room_delete_confirmation_required"},400);
   const deletedAt=new Date().toISOString();
   const {error:deleteError}=await db.from("ww_rooms").update({deleted_at:deletedAt,deleted_by:"host_slot_"+hostAuth.slot,updated_at:deletedAt}).eq("id",r.id).is("deleted_at",null);
   if(deleteError)throw deleteError;
   const {error:releaseError}=await db.from("ww_host_sessions").update({released_at:deletedAt}).eq("room_id",r.id).is("released_at",null);
   if(releaseError)throw releaseError;
   const {error:logError}=await db.from("ww_host_action_logs").insert({room_id:r.id,host_session_id:hostAuth.sessionId,actor_slot:hostAuth.slot,actor_label:"主持端 "+hostAuth.slot,action:"room_deleted",result:"success",details:{deletedAt,recoveryDays:30}});
   if(logError)throw logError;
   return out({ok:true,roomCode:code,deletedAt,recoveryUntil:new Date(Date.now()+30*24*60*60*1000).toISOString()});
  }
  if(action==="restore_room"){
   const code=String(b.roomCode||"").trim().toUpperCase(),recoveryToken=String(b.recoveryToken||""),deviceId=String(b.deviceId||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!recoveryToken||!/^[a-f0-9]{32,64}$/i.test(deviceId))return out({error:"invalid_room_restore_input"},400);
   const {data:r,error:re}=await db.from("ww_rooms").select("id,room_code,host_token_hash,status,deleted_at,screen_topic").eq("room_code",code).maybeSingle();
   if(re)throw re;if(!r)return out({error:"room_not_found"},404);
   if(!r.deleted_at)return out({error:"room_not_deleted"},409);
   const deletedAt=new Date(r.deleted_at).getTime();
   if(!Number.isFinite(deletedAt)||Date.now()-deletedAt>30*24*60*60*1000)return out({error:"room_recovery_expired"},410);
   if(!eq(await hash(recoveryToken),String(r.host_token_hash||"")))return out({error:"invalid_host_recovery_credential"},403);
   const {error:restoreError}=await db.from("ww_rooms").update({deleted_at:null,deleted_by:null,expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",r.id).not("deleted_at","is",null);
   if(restoreError)throw restoreError;
   const hostSessionToken=token();
   const {data:claimed,error:claimError}=await db.rpc("ww_claim_host_session",{p_room_id:r.id,p_device_id:deviceId,p_session_token_hash:await hash(hostSessionToken)});
   if(claimError)throw claimError;
   const {error:logError}=await db.from("ww_host_action_logs").insert({room_id:r.id,host_session_id:claimed.sessionId,actor_slot:claimed.slot,actor_label:"主持端 "+claimed.slot,action:"room_restored",result:"success",details:{restoredAt:new Date().toISOString()}});
   if(logError)throw logError;
   return out({ok:true,roomCode:code,hostSessionToken,deviceId,hostSlot:Number(claimed.slot),activeHostCount:Number(claimed.activeCount||1),screenTopic:r.screen_topic});
  }
  if(action==="claim_host"){
   const code=String(b.roomCode||"").trim().toUpperCase(),recoveryToken=String(b.recoveryToken||""),deviceId=String(b.deviceId||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!recoveryToken||!/^[a-f0-9]{32,64}$/i.test(deviceId))return out({error:"invalid_host_claim_input"},400);
   const x=await load(code);if(!x)return out({error:"room_not_found_or_expired"},404);
   if(!eq(await hash(recoveryToken),String(x.room.host_token_hash||"")))return out({error:"invalid_host_recovery_credential"},403);
   const hostSessionToken=token();
   const {data:claimed,error:claimError}=await db.rpc("ww_claim_host_session",{p_room_id:x.room.id,p_device_id:deviceId,p_session_token_hash:await hash(hostSessionToken)});
   if(claimError){if(String(claimError.message||"").includes("host_slots_full"))return out({error:"host_slots_full"},409);throw claimError;}
   return out({ok:true,roomCode:code,hostSessionToken,deviceId,hostSlot:Number(claimed.slot),activeHostCount:Number(claimed.activeCount||1),screenTopic:x.room.screen_topic});
  }
  if(action==="heartbeat_host"){
   const code=String(b.roomCode||"").trim().toUpperCase(),sessionToken=String(b.hostSessionToken||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!sessionToken)return out({error:"missing_host_session"},400);
   const x=await load(code);if(!x)return out({error:"room_not_found_or_expired"},404);
   const sessionHash=await hash(sessionToken);
   const {data:updated,error:updateError}=await db.from("ww_host_sessions").update({last_seen_at:new Date().toISOString()}).eq("room_id",x.room.id).eq("session_token_hash",sessionHash).is("released_at",null).gt("last_seen_at",new Date(Date.now()-5*60*1000).toISOString()).select("id,slot").maybeSingle();
   if(updateError)throw updateError;if(!updated)return out({error:"invalid_host_session"},403);
   const {data:sessions,error:sessionsError}=await db.from("ww_host_sessions").select("slot,last_seen_at").eq("room_id",x.room.id).is("released_at",null).gt("last_seen_at",new Date(Date.now()-5*60*1000).toISOString()).order("slot");
   if(sessionsError)throw sessionsError;
   return out({ok:true,hostSlot:Number(updated.slot),activeHostCount:(sessions||[]).length,sessions:(sessions||[]).map(v=>({slot:Number(v.slot),lastSeenAt:v.last_seen_at}))});
  }
  if(action==="release_host"){
   const code=String(b.roomCode||"").trim().toUpperCase(),sessionToken=String(b.hostSessionToken||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!sessionToken)return out({error:"missing_host_session"},400);
   const x=await load(code);if(!x)return out({error:"room_not_found_or_expired"},404);
   const {data:released,error:releaseError}=await db.rpc("ww_release_host_session",{p_room_id:x.room.id,p_session_token_hash:await hash(sessionToken)});
   if(releaseError)throw releaseError;
   return out({ok:true,released:!!released});
  }
  if(action==="join_room"){
   const code=String(b.roomCode||"").trim().toUpperCase(),name=String(b.name||"").trim(),resume=String(b.resumeToken||""),requestId=String(b.joinRequestId||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||(!resume&&(!name||[...name].length>16)))return out({error:"invalid_input"},400);
   if(requestId&&!/^[a-f0-9]{32}$/.test(requestId))return out({error:"invalid_input"},400);
   const x=await load(code);if(!x)return out({error:"room_not_found_or_expired"},404);
   const recoveryCode=String(b.recoveryCode||"").trim().toLowerCase();
   if(recoveryCode){
    if(!name||[...name].length>16||!/^[a-f0-9]{16}$/.test(recoveryCode))return out({error:"invalid_recovery_input"},400);
    const recoveryHash=await hash(recoveryCode);
    const p=x.players.find((v:any)=>v.display_name===name&&v.private_state?.recoveryHash===recoveryHash);
    if(!p)return out({error:"recovery_code_invalid"},403);
    const expiry=new Date(p.private_state?.recoveryExpiresAt||0).getTime();
    if(!Number.isFinite(expiry)||expiry<=Date.now())return out({error:"recovery_code_expired"},403);
    const playerToken=token(),privateState={...(p.private_state||{}),recoveryHash:null,recoveryExpiresAt:null};
    const {data:updated,error:updateError}=await db.from("ww_players").update({token_hash:await hash(playerToken),private_state:privateState,is_online:true,updated_at:new Date().toISOString()}).eq("id",p.id).eq("room_id",x.room.id).eq("token_hash",p.token_hash).eq("private_state->>recoveryHash",recoveryHash).select("id").maybeSingle();
    if(updateError)throw updateError;
    if(!updated)return out({error:"recovery_code_already_used"},409);
    const me={id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive};
    const refreshed=await load(code);
    return out({ok:true,resumed:true,recovered:true,playerToken,player:me,me,roomCode:code,room:publicState(refreshed!.room,refreshed!.players)});
   }
   if(resume){
    const h=await hash(resume),p=x.players.find((v:any)=>eq(v.token_hash,h));
    if(!p)return out({error:"invalid_player_token"},403);
    const {error}=await db.from("ww_players").update({is_online:true,updated_at:new Date().toISOString()}).eq("id",p.id);
    if(error)throw error;
    const me={id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive};return out({ok:true,resumed:true,playerToken:resume,player:me,me,roomCode:code,room:publicState(x.room,x.players)});
   }
   const serviceSecret=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
   const stableToken=async()=>{const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(serviceSecret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode("acho-join:"+x.room.id+":"+requestId));return [...new Uint8Array(sig)].map(v=>v.toString(16).padStart(2,"0")).join("");};
   const findByRequest=async()=>{if(!requestId)return null;const {data,error}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,token_hash").eq("room_id",x.room.id).eq("private_state->>joinRequestId",requestId).maybeSingle();if(error)throw error;return data;};
   if(requestId){
    const existing=await findByRequest();
    if(existing){const playerToken=await stableToken();if(!eq(existing.token_hash,await hash(playerToken)))return out({error:"join_request_conflict"},409);const {error}=await db.from("ww_players").update({is_online:true,updated_at:new Date().toISOString()}).eq("id",existing.id);if(error)throw error;const me={id:existing.id,seat:existing.seat,name:existing.display_name,alive:existing.is_alive};return out({ok:true,resumed:true,playerToken,player:me,me,roomCode:code,room:publicState(x.room,x.players)});}
   }
   if(x.room.status!=="waiting")return out({error:"room_not_accepting_players"},409);
   if(x.players.length>=x.room.max_players)return out({error:"room_full"},409);
   const used=new Set(x.players.map((p:any)=>Number(p.seat))),locked=new Set(Array.isArray(x.room.engine_state?.lockedSeats)?x.room.engine_state.lockedSeats:[]),seat=Math.max(0,...used)+1; if(seat>x.room.max_players||locked.has(seat))return out({error:"room_full"},409);
   if(!seat)return out({error:"room_full"},409);
   const playerToken=requestId?await stableToken():token();
   const {data:p,error}=await db.from("ww_players").insert({room_id:x.room.id,seat,display_name:name,token_hash:await hash(playerToken),is_alive:true,is_online:true,private_state:requestId?{joinRequestId:requestId}:{}}).select("id,seat,display_name,is_alive").single();
   if(error){
    if(error.code==="23505"&&requestId){const existing=await findByRequest();if(existing&&eq(existing.token_hash,await hash(playerToken))){const me={id:existing.id,seat:existing.seat,name:existing.display_name,alive:existing.is_alive};const refreshed=await load(code);return out({ok:true,resumed:true,playerToken,player:me,me,roomCode:code,room:publicState(refreshed!.room,refreshed!.players)});}}
    return out({error:error.code==="23505"?"seat_race_retry_join":"join_failed"},error.code==="23505"?409:500);
   }
   const refreshed=await load(code);
   const me={id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive};return out({ok:true,resumed:false,playerToken,player:me,me,roomCode:code,room:publicState(refreshed!.room,refreshed!.players)},201);
  }
  if(action==="get_state"){
   const code=String(b.roomCode||"").trim().toUpperCase(),role=String(b.role||(b.hostToken?"host":"player")),credential=String(b.token||b.hostToken||b.playerToken||"");
   if(!/^[A-Z0-9]{4,12}$/.test(code)||!credential)return out({error:"missing_credentials"},400);
   const x=await load(code);if(!x)return out({error:"room_not_found_or_expired"},404);
   if(role==="host"){
    const hostAuth=await authenticateHost(x.room.id,credential,x.room.host_token_hash);if(!hostAuth)return out({error:"invalid_host_token"},403);
    return out({ok:true,role:"host",hostSlot:hostAuth.slot,room:publicState(x.room,x.players),hostState:x.room.host_state,engineState:x.room.engine_state,hostTopic:x.room.host_topic,screenTopic:x.room.screen_topic,version:x.room.version});
   }
   if(role!=="player")return out({error:"invalid_role"},400);
   const credentialHash=await hash(credential);
   const p=x.players.find((v:any)=>eq(v.token_hash,credentialHash));
   if(!p)return out({error:"invalid_player_token"},403);
   return out({ok:true,role:"player",room:publicState(x.room,x.players),me:{id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive},privateState:p.private_state,roleAssigned:p.role!==null,role:p.role,version:x.room.version});
  }
  return out({error:"unsupported_action"},400);
 }catch(e){console.error("acho-werewolf-room error",e);return out({error:"internal_error"},500)}
});