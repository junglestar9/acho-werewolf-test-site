import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
const hash=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
const alive=(p:any)=>p?.alive!==false;
const NAMES:Record<string,string>={villager:"平民",wolf:"噬夜者",witch:"秘药师",hunter:"夜行者",seer:"言灵师"};
Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return out({error:"method_not_allowed"},405);
 try{
  const b=await req.json(),code=String(b.roomCode||"").trim(),token=String(b.playerToken||"");
  if(!/^[A-Z0-9]{4,12}$/.test(code)||!token)return out({error:"invalid_input"},400);
  const {data:r,error:re}=await db.from("ww_rooms").select("*").eq("room_code",code.toUpperCase()).is("deleted_at",null).maybeSingle();
  if(re)throw re;if(!r||(r.status!=="in_game"&&new Date(r.expires_at).getTime()<=Date.now()))return out({error:"room_not_found_or_expired"},404);
  if(r.status==="waiting"){
   const {error:touchError}=await db.from("ww_rooms").update({expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",r.id);
   if(touchError)throw touchError;
  }
  const {data:dbps,error:pe}=await db.from("ww_players").select("id,seat,display_name,role,is_alive,is_online,private_state,token_hash").eq("room_id",r.id);
  if(pe)throw pe;
  const th=await hash(token),actorRow=(dbps||[]).find((p:any)=>eq(p.token_hash,th));
  if(!actorRow)return out({error:"invalid_player_token"},403);
  const action=String(b.action||"");
  // Avatar is a profile setting, not a game action: allow it while paused or after elimination.
  if(action==="update_avatar"){
   const avatar=String(b.avatar||"");
   if(avatar && (!/^data:image\/(jpeg|png|webp);base64,/.test(avatar)||avatar.length>140000))return out({error:"invalid_avatar"},400);
   if(avatar.length>140000)return out({error:"invalid_avatar"},400);
   const nextPrivate={...(actorRow.private_state||{}),avatar:avatar||null};
   const {error:ue}=await db.from("ww_players").update({private_state:nextPrivate,updated_at:new Date().toISOString()}).eq("id",actorRow.id);
   if(ue)throw ue;
   return out({ok:true,avatarUpdated:true});
  }
  const e=structuredClone(r.engine_state||{}),players=Array.isArray(e.players)?e.players:[],actor=players.find((p:any)=>p.id===actorRow.id);
  if(!actor)return out({error:"player_state_missing"},409);
  if(!alive(actor))return out({error:"player_eliminated"},403);
  if(e.paused)return out({error:"game_paused"},409);
  if(action==="role_intro_timeout"){
   if(r.status!=="in_game"||r.phase!=="night"||!e.pendingRole||!e.roleIntroDeadline)return out({error:"role_intro_not_active"},409);
   if(Date.now()<Number(e.roleIntroDeadline))return out({error:"role_intro_not_expired"},409);
   const role=e.pendingRole;e.activeRole=role;e.pendingRole=null;e.roleIntroDeadline=null;
   e.wolfTurnDeadline=role==="wolf"?Date.now()+20000:null;
   e.roleTurnDeadline=(role==="seer"||role==="witch")?Date.now()+10000:null;
   const hs=structuredClone(r.host_state||{}),hostPlayers=(e.players||[]).map((p:any)=>({...p,roleName:NAMES[p.role]}));hs.players=hostPlayers;hs.activeRole=role;hs.nightStep=e.nightStep;hs.nightComplete=false;
   const events=[{audience:"host",event_type:"night_role_activated",payload:{role,roleName:NAMES[role],step:e.nightStep,automatic:true}}];
   const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:r.public_state||{},p_host_state:hs,p_status:r.status,p_phase:r.phase,p_player_updates:[],p_events:events});
   if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
   return out({ok:true,activated:true,activeRole:role,version:v});
  }
  if(action==="wolf_turn_timeout"||action==="role_turn_timeout"){
   const expectedRole=action==="wolf_turn_timeout"?"wolf":actor.role;
   const deadline=action==="wolf_turn_timeout"?e.wolfTurnDeadline:e.roleTurnDeadline;
   if(r.status!=="in_game"||r.phase!=="night"||!["wolf","seer","witch"].includes(actor.role)||actor.role!==actorRow.role)return out({error:"not_allowed"},403);
   if(e.activeRole!==expectedRole||!deadline)return out({error:"role_turn_not_active"},409);
   if(e.nightMode==="manual")return out({error:"manual_night_mode"},409);
   if(Date.now()<Number(deadline))return out({error:"role_turn_not_expired"},409);
   if(action==="wolf_turn_timeout"&&!e.wolfRunoff){
    const wolves=players.filter((p:any)=>alive(p)&&p.role==="wolf");
    const votes=(e.actions||[]).filter((a:any)=>a.type==="wolf_vote"&&wolves.some((p:any)=>p.id===a.playerId)&&players.some((p:any)=>p.id===a.targetPlayerId&&alive(p)));
    const counts:Record<string,number>={};for(const v of votes)counts[v.targetPlayerId]=(counts[v.targetPlayerId]||0)+1;
    const values=Object.values(counts),max=values.length?Math.max(...values):0,leaders=Object.keys(counts).filter(k=>counts[k]===max);
    if(max>0&&leaders.length>1){
     e.wolfRunoff=true;e.wolfRunoffCandidates=leaders;e.wolfRunoffDeadline=Date.now()+10000;e.wolfTurnDeadline=e.wolfRunoffDeadline;
     const summary={candidates:leaders.map(id=>{const p=players.find((x:any)=>x.id===id);return p?{seat:p.seat,name:p.name}:null}).filter(Boolean),seconds:10};
     const events=[...wolves.map((p:any)=>({audience:"player_private",recipient_player_id:p.id,event_type:"wolf_runoff_started",payload:summary})),{audience:"host",event_type:"wolf_runoff_started",payload:summary}];
     const hs=structuredClone(r.host_state||{}),hostPlayers=(e.players||[]).map((p:any)=>({...p,roleName:NAMES[p.role]}));hs.players=hostPlayers;hs.activeRole="wolf";hs.nightStep=e.nightStep;hs.nightComplete=false;
     const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:r.public_state||{},p_host_state:hs,p_status:r.status,p_phase:r.phase,p_player_updates:[],p_events:events});
     if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
     return out({ok:true,runoff:true,activeRole:"wolf",wolfRunoffDeadline:e.wolfRunoffDeadline,version:v});
    }
   }
   if(action==="wolf_turn_timeout"&&e.wolfRunoff)e.wolfVoteFinalType="wolf_runoff_vote";
   e.nightStep=Number(e.nightStep??-1)+1;
   if(e.nightStep>=e.nightQueue.length){e.activeRole=null;e.nightComplete=true;}else{e.activeRole=e.nightQueue[e.nightStep];}
   e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;
   e.wolfTurnDeadline=e.activeRole==="wolf"?Date.now()+20000:null;e.roleTurnDeadline=(e.activeRole==="seer"||e.activeRole==="witch")?Date.now()+10000:null;
   const hs=structuredClone(r.host_state||{}),hostPlayers=(e.players||[]).map((p:any)=>({...p,roleName:NAMES[p.role]}));
   hs.players=hostPlayers;hs.activeRole=e.activeRole;hs.nightStep=e.nightStep;hs.nightComplete=e.nightComplete;
   const events=[{audience:"host",event_type:e.nightComplete?"night_roles_complete":"night_role_activated",payload:{role:e.activeRole,roleName:NAMES[e.activeRole]||null,step:e.nightStep,automatic:true}}];
   const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:r.public_state||{},p_host_state:hs,p_status:r.status,p_phase:r.phase,p_player_updates:[],p_events:events});
   if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
   return out({ok:true,automatic:true,activeRole:e.activeRole,nightComplete:e.nightComplete,version:v});
  }
  if(action==="wolf_chat_send"){
   if(r.status!=="in_game")return out({error:"wolf_chat_closed"},409);
   if(actor.role!=="wolf"||actorRow.role!=="wolf")return out({error:"role_not_allowed"},403);
   const message=String(b.message||"").trim();if(!message||[...message].length>300)return out({error:"invalid_message"},400);
   const {data:inserted,error:insertError}=await db.from("ww_wolf_chat").insert({room_id:r.id,player_id:actor.id,seat:actor.seat,sender_name:actorRow.display_name,sender_type:"wolf",message}).select("id,seat,sender_name,sender_type,message,created_at").single();
   if(insertError)throw insertError;return out({ok:true,message:inserted});
  }
  if(r.status!=="in_game"||r.phase!=="night")return out({error:"not_night_phase"},409);
  const targetSeat=Number(b.targetSeat),target=players.find((p:any)=>alive(p)&&p.seat===targetSeat);
  const actions=Array.isArray(e.actions)?e.actions:[];
  const privateState=structuredClone(actorRow.private_state||{}),used={save:!!privateState.used?.save,poison:!!privateState.used?.poison};
  const events:any[]=[];
  const addPrivate=(type:string,payload:any)=>events.push({audience:"player_private",recipient_player_id:actor.id,event_type:type,payload});
  if(actor.role!==actionRole(action))return out({error:"role_not_allowed"},403);
  if(e.activeRole!==actor.role)return out({error:"not_your_action_turn"},409);
  if(actor.role==="seer"||actor.role==="witch"){if(!e.roleTurnDeadline||Date.now()>Number(e.roleTurnDeadline))return out({error:"role_turn_expired"},409);}
  const effectiveAction=action==="wolf_vote"&&e.wolfRunoff?"wolf_runoff_vote":action;
  const priorAction=actions.find((a:any)=>a.playerId===actor.id&&a.type===effectiveAction);
  if(priorAction&&action!=="wolf_vote")return out({error:"action_already_submitted"},409);
  if(action==="wolf_vote"){
   const deadline=e.wolfRunoff?e.wolfRunoffDeadline:e.wolfTurnDeadline;
   if(!deadline||Date.now()>Number(deadline))return out({error:"wolf_turn_expired"},409);
   if(!target)return out({error:"invalid_target"},400);
   if(e.wolfRunoff&&!(e.wolfRunoffCandidates||[]).includes(target.id))return out({error:"target_not_in_runoff"},400);
   if(target.role==="wolf"&&target.id!==actor.id)return out({error:"cannot_attack_teammate"},400);
   if(target.id===actor.id&&(e.rules||{}).wolfSelfAttack===false)return out({error:"wolf_self_attack_disabled"},403);
   if(priorAction){priorAction.targetPlayerId=target.id;priorAction.createdAt=new Date().toISOString();}else{actions.push({type:effectiveAction,playerId:actor.id,targetPlayerId:target.id,createdAt:new Date().toISOString()});}
   // Persist the wolf's choice per night and ballot so history survives nightly action resets.
   e.wolfSelectionHistory=Array.isArray(e.wolfSelectionHistory)?e.wolfSelectionHistory:[];
   const ballot=effectiveAction==="wolf_runoff_vote"?"second":"first";
   const historyRow={round:Number(e.round||1),playerId:actor.id,playerSeat:actor.seat,playerName:actor.name,targetSeat:target.seat,targetName:target.name,ballot,updatedAt:new Date().toISOString()};
   e.wolfSelectionHistory=e.wolfSelectionHistory.filter((x:any)=>!(Number(x.round)===historyRow.round&&x.playerId===actor.id&&x.ballot===ballot));
   e.wolfSelectionHistory.push(historyRow);
   const wolves=players.filter((p:any)=>alive(p)&&p.role==="wolf");
   const voteType=(e.wolfVoteFinalType||(e.wolfRunoff?"wolf_runoff_vote":"wolf_vote"));
   const votes=actions.filter((a:any)=>a.type===voteType&&wolves.some((p:any)=>p.id===a.playerId));
   const counts:Record<string,number>={};for(const v of votes)counts[v.targetPlayerId]=(counts[v.targetPlayerId]||0)+1;
   const max=Object.values(counts).length?Math.max(...Object.values(counts)):0;
   const leaders=Object.keys(counts).filter(k=>counts[k]===max);
   const tied=max>0&&leaders.length>1;
   const summary={submitted:votes.length,total:wolves.length,leader:!tied&&max?leaders[0]:null,tied,runoff:!!e.wolfRunoff};
   for(const p of wolves)events.push({audience:"player_private",recipient_player_id:p.id,event_type:"wolf_vote_progress",payload:summary});
   events.push({audience:"host",event_type:"player_action_submitted",payload:{seat:actor.seat,role:actor.role,action}});
  }else if(action==="seer_check"){
   if(!target||target.id===actor.id)return out({error:"invalid_target"},400);
   const result={targetPlayerId:target.id,seat:target.seat,name:target.name,alignment:target.role==="wolf"?"wolf":"good",checkedAt:new Date().toISOString()};
   actor.privateResult=result;
   privateState.privateResult=result;
   addPrivate("seer_result",{...result,alignmentName:result.alignment==="wolf"?"噬夜者":"好人"});
   actions.push({type:action,playerId:actor.id,targetPlayerId:target.id,createdAt:new Date().toISOString()});
   events.push({audience:"host",event_type:"player_action_submitted",payload:{seat:actor.seat,role:actor.role,action}});
  }else if(action==="witch_save"){
   if(used.save)return out({error:"witch_save_already_used"},409);
    if(actions.some((a:any)=>a.playerId===actor.id&&(a.type==="witch_save"||a.type==="witch_poison")))return out({error:"witch_action_already_used_this_night"},409);
   const wolfVoteType=(e.wolfVoteFinalType||(e.wolfRunoff?"wolf_runoff_vote":"wolf_vote"));
   const wolfVotes=actions.filter((a:any)=>a.type===wolfVoteType&&players.some((p:any)=>p.id===a.playerId&&alive(p)&&p.role==="wolf"));
   const counts:Record<string,number>={};for(const v of wolfVotes)if(players.some((p:any)=>p.id===v.targetPlayerId&&alive(p)))counts[v.targetPlayerId]=(counts[v.targetPlayerId]||0)+1;
   const vals=Object.values(counts),max=vals.length?Math.max(...vals):0,leaders=Object.keys(counts).filter(k=>counts[k]===max);
   const wolfTarget=!max||leaders.length!==1?null:players.find((p:any)=>p.id===leaders[0]&&alive(p));
   if(!wolfTarget)return out({error:"no_unique_wolf_target"},409);
   if(wolfTarget.id===actor.id&&(e.rules||{}).witchSelfSave!==true)return out({error:"witch_self_save_disabled"},403);
   used.save=true;privateState.used=used;actor.used={...(actor.used||{}),save:true};
   actions.push({type:action,playerId:actor.id,targetPlayerId:wolfTarget.id,createdAt:new Date().toISOString()});
   addPrivate("witch_action_ack",{action,used,success:true});
   events.push({audience:"host",event_type:"player_action_submitted",payload:{seat:actor.seat,role:actor.role,action}});
  }else if(action==="witch_poison"){
   if(used.poison)return out({error:"witch_poison_already_used"},409);
    if(actions.some((a:any)=>a.playerId===actor.id&&(a.type==="witch_save"||a.type==="witch_poison")))return out({error:"witch_action_already_used_this_night"},409);
   if(!target||target.id===actor.id)return out({error:"invalid_target"},400);
   used.poison=true;privateState.used=used;actor.used={...(actor.used||{}),poison:true};
   actions.push({type:action,playerId:actor.id,targetPlayerId:target.id,createdAt:new Date().toISOString()});
   addPrivate("witch_action_ack",{action,used,success:true});
   events.push({audience:"host",event_type:"player_action_submitted",payload:{seat:actor.seat,role:actor.role,action}});
  }else return out({error:"unsupported_action"},400);
  e.actions=actions;
  const hs={...(r.host_state||{}),activeRole:e.activeRole||null,nightActionCounts:Object.fromEntries((e.nightQueue||[]).map((role:string)=>[role,actions.filter((a:any)=>a.type.startsWith(role==="wolf"?"wolf":role==="seer"?"seer":"witch")).length]))};
  const publicState=r.public_state||{};
  const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:publicState,p_host_state:hs,p_status:r.status,p_phase:r.phase,p_player_updates:[{id:actor.id,private_state:privateState}],p_events:events});
  if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
  return out({ok:true,submitted:true,action,version:v});
 }catch(err){console.error("acho-werewolf-player",err);return out({error:"internal_error"},500);}
});
function actionRole(action:string){return ({wolf_vote:"wolf",seer_check:"seer",witch_save:"witch",witch_poison:"witch"} as Record<string,string>)[action]||"";}
