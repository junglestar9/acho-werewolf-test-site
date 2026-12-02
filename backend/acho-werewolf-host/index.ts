import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
const hash=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
const ROLES=["villager","wolf","witch","hunter","seer"];
const NAMES:Record<string,string>={villager:"平民",wolf:"噬夜者",witch:"秘药师",hunter:"夜行者",seer:"言灵师"};
const DEFAULT_RULES={witchSelfSave:false,hunterPoisonShot:false,victoryMode:"parity",tieMode:"runoff",lastWordsEnabled:true,wolfSelfAttack:true,revealVotes:false};
const SCENES=["lobby","night","day","speech","voting","results","elimination","victory","blank","announcement"];
const TITLES:Record<string,string>={lobby:"月夜大厅",night:"天黑请闭眼",day:"天亮了",speech:"玩家发言",voting:"投票进行中",results:"投票结果",elimination:"玩家出局",victory:"本局胜利",blank:""};
const alive=(p:any)=>p.is_alive!==false;
function pub(p:any){return{id:p.id,seat:p.seat,name:p.display_name,alive:alive(p),online:p.is_online,isBot:!!p.private_state?.isTestBot};}
function roleConfigFor(n:number){const wolf=Math.max(1,Math.floor(n/4)),seer=1,witch=1,hunter=n>=9?1:0;return{villager:Math.max(0,n-wolf-seer-witch-hunter),wolf,witch,hunter,seer};}
async function authenticateHostSession(roomId:string,credential:string,legacyHash:string){
 const suppliedHash=await hash(credential);
 const {data:session,error}=await db.from("ww_host_sessions").select("id,slot,last_seen_at").eq("room_id",roomId).eq("session_token_hash",suppliedHash).is("released_at",null).maybeSingle();
 if(error)throw error;
 if(session&&new Date(session.last_seen_at).getTime()>Date.now()-5*60*1000)return {sessionId:session.id,slot:Number(session.slot),legacy:false};
 const {count,error:countError}=await db.from("ww_host_sessions").select("id",{count:"exact",head:true}).eq("room_id",roomId);
 if(countError)throw countError;
 if((count||0)>0)return null;
 if(eq(suppliedHash,legacyHash))return {sessionId:null,slot:1,legacy:true};
 return null;
}
Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return out({error:"method_not_allowed"},405);
 try{
  const b=await req.json(),code=String(b.roomCode||"").trim(),token=String(b.hostToken||"");
  if(!/^[A-Z0-9]{4,12}$/.test(code)||!token)return out({error:"missing_credentials"},400);
  const {data:r,error:re}=await db.from("ww_rooms").select("*").eq("room_code",code.toUpperCase()).is("deleted_at",null).maybeSingle();
  if(re)throw re;if(!r||new Date(r.expires_at).getTime()<=Date.now())return out({error:"room_not_found_or_expired"},404);
  const hostAuth=await authenticateHostSession(r.id,token,String(r.host_token_hash||""));if(!hostAuth)return out({error:"invalid_host_token"},403);
  const logHostAction=async()=>{const target=b.seat??b.targetSeat??b.toSeat??null;const {error}=await db.from("ww_host_action_logs").insert({room_id:r.id,host_session_id:hostAuth.sessionId,actor_slot:hostAuth.slot,actor_label:"主持端 "+hostAuth.slot,action:String(b.action||"unknown"),target:target===null?null:String(target),result:"success",details:{phaseBefore:r.phase,requestId:String(b.requestId||"")}});if(error)throw error;};

  if(String(b.action||"")==="wolf_chat_send"){
   if(r.status!=="in_game")return out({error:"wolf_chat_closed"},409);
   const message=String(b.message||"").trim();if(!message||[...message].length>300)return out({error:"invalid_message"},400);
   const {data:inserted,error:insertError}=await db.from("ww_wolf_chat").insert({room_id:r.id,player_id:null,seat:0,sender_name:"主持人",sender_type:"host",message}).select("id,seat,sender_name,sender_type,message,created_at").single();
   if(insertError)throw insertError;await logHostAction();return out({ok:true,message:inserted});
  }
  const {data:dbps,error:pe}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,role,private_state,token_hash").eq("room_id",r.id).order("seat");
  if(pe)throw pe;
  const players=dbps||[], e=structuredClone(r.engine_state||{}), hs=structuredClone(r.host_state||{});
  e.players=players.map((p:any)=>({id:p.id,seat:p.seat,name:p.display_name,role:p.role,alive:alive(p),online:p.is_online,isBot:!!p.private_state?.isTestBot,used:p.private_state?.used||{save:false,poison:false},privateResult:p.private_state?.privateResult||null,lastWords:p.private_state?.lastWords||null}));
  e.rules={...DEFAULT_RULES,...(e.rules||{})};e.roleConfig=e.roleConfig||roleConfigFor(r.max_players);e.lockedSeats=Array.isArray(e.lockedSeats)?e.lockedSeats:[];
  hs.room=hs.room||r.public_state||{};hs.screenScene=hs.screenScene||"lobby";hs.screenTitle=hs.screenTitle??"月夜大厅";hs.screenMessage=hs.screenMessage??"等待玩家入场";hs.screenControlMode=hs.screenControlMode==="manual"?"manual":"auto";hs.screenPreset=[1,2,3,4].includes(Number(hs.screenPreset))?Number(hs.screenPreset):1;
  let status=r.status,phase=r.phase,updates:any[]=[],events:any[]=[],result:any={ok:true},action=String(b.action||"");
  const hostEvent=(type:string,payload:any={})=>events.push({audience:"host",event_type:type,payload});
  const screenEvent=(type:string,payload:any={})=>events.push({audience:"screen",event_type:type,payload});
  const privateRoleEvents=(assigned:any[])=>assigned.map((p:any)=>({audience:"player_private",recipient_player_id:p.id,event_type:"role_assigned",payload:{role:p.role,roleName:NAMES[p.role]}}));
  if(action==="set_screen_presentation"){
   if(b.preset!==undefined){const preset=Number(b.preset);if(![1,2,3,4].includes(preset))return out({error:"invalid_screen_preset"},400);hs.screenPreset=preset;}
   if(b.mode!==undefined){
    const mode=String(b.mode);if(!["auto","manual"].includes(mode))return out({error:"invalid_screen_control_mode"},400);
    hs.screenControlMode=mode;
    if(mode==="auto"){hs.manualScreenScene=null;}
   }
   if(String(b.mode||hs.screenControlMode)==="manual"&&b.scene!==undefined){
    const scene=String(b.scene);if(!SCENES.includes(scene))return out({error:"invalid_screen_scene"},400);
    if(scene==="victory"&&status!=="ended")return out({error:"game_not_ended"},409);
    hs.screenControlMode="manual";hs.manualScreenScene=scene;hs.screenScene=scene;hs.screenAnimationNonce=Number(hs.screenAnimationNonce||0)+1;
    hs.screenTitle=scene==="announcement"?(hs.screenTitle||"主持人公告"):(TITLES[scene]??"");
    if(scene==="elimination"){
     const deaths=Array.isArray(e.lastNight?.deaths)?e.lastNight.deaths:[];
     const departed=deaths.map((d:any)=>{const p=players.find((x:any)=>x.id===d.playerId);return p?{seat:p.seat,name:p.display_name}:null;}).filter(Boolean);
     hs.screenTitle="昨天夜晚";hs.screenMessage=departed.length?departed.map((p:any)=>`${p.seat}号玩家 ${p.name} 出局了`).join("\\n"):"昨夜平安，无人出局";
    }else if(scene!=="announcement"){hs.screenMessage=scene==="night"?"夜晚行动中，请所有玩家闭眼":scene==="day"?"天亮了，请存活玩家开始发言":scene==="voting"?"请玩家进行投票":"";}
    screenEvent("screen_scene",{scene,title:hs.screenTitle,message:hs.screenMessage,phase,round:e.round||0,manual:true});
   }
   hostEvent("screen_presentation_updated",{mode:hs.screenControlMode,scene:hs.manualScreenScene||hs.screenScene,preset:hs.screenPreset});
  }else if(action==="pause_game"){
   if(status!=="in_game"||e.paused)return out({error:"game_not_running"},409);
   const now=Date.now();e.pauseState={pausedAt:now,remaining:{wolfTurnDeadline:e.wolfTurnDeadline?Math.max(0,Number(e.wolfTurnDeadline)-now):null,roleTurnDeadline:e.roleTurnDeadline?Math.max(0,Number(e.roleTurnDeadline)-now):null,wolfRunoffDeadline:e.wolfRunoffDeadline?Math.max(0,Number(e.wolfRunoffDeadline)-now):null,roleIntroDeadline:e.roleIntroDeadline?Math.max(0,Number(e.roleIntroDeadline)-now):null}};e.paused=true;hostEvent("game_paused",{pausedAt:now});
  }else if(action==="resume_game"){
   if(!e.paused||!e.pauseState)return out({error:"game_not_paused"},409);
   const now=Date.now(),rem=e.pauseState.remaining||{};for(const [key,val] of Object.entries({wolfTurnDeadline:rem.wolfTurnDeadline,roleTurnDeadline:rem.roleTurnDeadline,wolfRunoffDeadline:rem.wolfRunoffDeadline,roleIntroDeadline:rem.roleIntroDeadline}))e[key]=val===null||val===undefined?null:now+Number(val);e.paused=false;e.pauseState=null;hostEvent("game_resumed",{resumedAt:now});
  }else if(action==="end_game"){
   if(status==="waiting"){const {error:chatClearError}=await db.from("ww_wolf_chat").delete().eq("room_id",r.id);if(chatClearError)throw chatClearError;}
   status="waiting";phase="waiting";e.status=status;e.phase=phase;e.paused=false;e.pauseState=null;e.players=(e.players||[]).map((p:any)=>({...p,role:null,alive:true,used:{save:false,poison:false},privateResult:null,lastWords:null}));e.actions=[];e.actionLog=[];e.seerHistory=[];e.witchHistory=[];e.wolfSelectionHistory=[];e.hunterHistory=[];e.lastNight=null;e.nightHistory=[];e.dayVoteHistory=[];e.nightActionCounts={seer:0,wolf:0,witch:0};e.publicEvents=["本局已结束，等待下一局"];e.pendingHunters=[];e.nightQueue=[];e.nightStep=-1;e.activeRole=null;e.pendingRole=null;e.roleIntroDeadline=null;e.roleTurnDeadline=null;e.wolfTurnDeadline=null;e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;e.wolfVoteFinalType=null;e.nightComplete=false;e.winner=null;e.winReason=null;e.round=0;e.runoffCandidates=[];e.lastVoteResults=[];updates=players.map((p:any)=>({player_id:p.id,role:null,is_alive:true,private_state:{isTestBot:!!p.private_state?.isTestBot,avatar:p.private_state?.avatar||null,used:{save:false,poison:false},privateResult:null,lastWords:null}}));hostEvent("game_ended_to_lobby",{});
  }else if(e.paused&&["set_night_role","reset_night","next_night_role"].includes(action)){
   return out({error:"game_paused"},409);
  }else if(action==="replace_player"){
   const seat=Number(b.seat),newName=String(b.name||"").trim();
   if(!Number.isInteger(seat)||seat<1)return out({error:"invalid_seat"},400);
   if(!newName||[...newName].length>16)return out({error:"invalid_player_name"},400);
   const target=players.find((x:any)=>x.seat===seat);
   if(!target)return out({error:"player_not_found"},404);
   if(players.some((x:any)=>x.id!==target.id&&x.display_name===newName))return out({error:"player_name_taken"},409);
   const recoveryCode=[...crypto.getRandomValues(new Uint8Array(8))].map(x=>x.toString(16).padStart(2,"0")).join("");
   const recoveryHash=await hash(recoveryCode),expiresAt=new Date(Date.now()+10*60*1000).toISOString();
   const invalidatedToken=[...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join("");
   const {avatar:_oldAvatar,...previousPrivateState}=target.private_state||{};const privateState={...previousPrivateState,avatar:null,recoveryHash,recoveryExpiresAt:expiresAt};
   const updatedPlayers=players.map((x:any)=>x.id===target.id?{...x,display_name:newName,private_state:privateState}:x);
   const updatedEnginePlayers=(e.players||[]).map((x:any)=>x.id===target.id?{...x,name:newName}:x);
   e.players=updatedEnginePlayers;
   const publicPlayers=updatedPlayers.map((x:any)=>pub(x));
   const publicState={...(r.public_state||{}),roomCode:code,status,phase,round:e.round||0,maxPlayers:r.max_players,specialCardsEnabled:!!r.special_cards_enabled,players:publicPlayers,events:(e.publicEvents||[]).slice(-8),winner:status==="ended"?e.winner:null};
   const hostPlayers=(e.players||[]).map((x:any)=>({...x,roleName:NAMES[x.role]}));
   publicState.dayFlow=e.dayFlow||null;hs.dayFlow=e.dayFlow||null;hs.room=publicState;hs.players=hostPlayers;
   const {data:v,error:replaceError}=await db.rpc("ww_replace_player",{p_room_id:r.id,p_expected_version:r.version,p_player_id:target.id,p_display_name:newName,p_token_hash:await hash(invalidatedToken),p_private_state:privateState,p_engine_state:e,p_public_state:publicState,p_host_state:hs});
   if(replaceError){if(replaceError.code==="40001")return out({error:"state_conflict_retry"},409);throw replaceError;}
   await logHostAction();
   return out({ok:true,replaced:true,seat,name:newName,recoveryCode,expiresAt,expiresInSeconds:600,version:v,phase});
  }else if(action==="issue_recovery_code"){
   const seat=Number(b.seat),p=players.find((x:any)=>x.seat===seat);
   if(!Number.isInteger(seat)||!p)return out({error:"player_not_found"},404);
   const recoveryCode=[...crypto.getRandomValues(new Uint8Array(8))].map(x=>x.toString(16).padStart(2,"0")).join(""),recoveryHash=await hash(recoveryCode),expiresAt=new Date(Date.now()+10*60*1000).toISOString();
   const privateState={...(p.private_state||{}),recoveryHash,recoveryExpiresAt:expiresAt};
   const {error:updateError}=await db.from("ww_players").update({private_state:privateState,updated_at:new Date().toISOString()}).eq("id",p.id).eq("room_id",r.id);
   if(updateError)throw updateError;
   await logHostAction();
   return out({ok:true,seat,name:p.display_name,recoveryCode,expiresAt,expiresInSeconds:600});
  }else if(action==="start_day_flow"){
   if(phase!=="day")return out({error:"not_day_phase"},409);
   if(e.dayFlow&&["speech","discussion","voting"].includes(e.dayFlow.stage))return out({error:"day_flow_already_started"},409);
   const speakerSeats=players.filter((p:any)=>alive(p)).sort((a:any,b:any)=>a.seat-b.seat).map((p:any)=>p.seat);
   if(!speakerSeats.length)return out({error:"no_alive_players"},409);
   const now=Date.now();e.dayFlow={stage:"speech",speakerSeats,index:0,currentSeat:speakerSeats[0],deadline:now+20000,startedAt:now,speakerDuration:20000};
   hs.daySpeakerMessage="天亮了，按号码顺序依次发言";
   screenEvent("day_flow_started",{stage:"speech",seat:speakerSeats[0],deadline:e.dayFlow.deadline,round:e.round||0});
   hostEvent("day_flow_started",{stage:"speech",speakerSeats});
  }else if(action==="next_day_speaker"){
   const flow=e.dayFlow;
   if(phase!=="day"||!flow||flow.stage!=="speech")return out({error:"speech_not_active"},409);
   const seats=(flow.speakerSeats||[]).filter((seat:number)=>players.some((p:any)=>p.seat===seat&&alive(p)));
   let index=Number(flow.index||0)+1;
   while(index<seats.length&&!players.some((p:any)=>p.seat===seats[index]&&alive(p)))index++;
   flow.speakerSeats=seats;flow.index=index;
   if(index>=seats.length){flow.currentSeat=null;flow.stage="speech_complete";flow.deadline=0;
    screenEvent("day_speech_complete",{stage:"speech_complete",round:e.round||0});hostEvent("day_speech_complete",{stage:"speech_complete"});
   }else{flow.currentSeat=seats[index];flow.deadline=Date.now()+20000;flow.speakerDuration=20000;
    const speaker=players.find((p:any)=>p.seat===flow.currentSeat&&alive(p));
    hs.daySpeakerMessage=`请 ${speaker?.seat}号玩家 ${speaker?.name} 开始发言`;
    screenEvent("day_speaker_selected",{seat:speaker?.seat,name:speaker?.name,message:hs.daySpeakerMessage,phase,round:e.round||0});
    hostEvent("day_speaker_selected",{seat:speaker?.seat,name:speaker?.name,index,total:seats.length});
   }
  }else if(action==="start_day_discussion"){
   const flow=e.dayFlow;
   if(phase!=="day"||!flow||!["speech","speech_complete"].includes(flow.stage))return out({error:"speech_not_active"},409);
   // Host may force-end individual speeches and start the public discussion timer at any time.
   const now=Date.now();flow.stage="discussion";flow.currentSeat=null;flow.deadline=now+300000;flow.discussionStartedAt=now;
   screenEvent("day_discussion_started",{stage:"discussion",deadline:flow.deadline,round:e.round||0});
   hostEvent("day_discussion_started",{deadline:flow.deadline});
  }else if(action==="start_day_voting"){
   const flow=e.dayFlow;
   if(phase!=="day"||!flow||flow.stage!=="discussion")return out({error:"discussion_not_active"},409);
   flow.stage="voting";flow.deadline=Date.now()+20000;e.phase="voting";e.actions=[];e.lastVoteResults=[];
   screenEvent("day_voting_started",{stage:"voting",deadline:flow.deadline,round:e.round||0});
   hostEvent("day_voting_started",{deadline:flow.deadline});
  }else if(action==="day_flow_tick"){
   const flow=e.dayFlow;if(!flow||!["day","voting"].includes(phase))return out({error:"day_flow_not_active"},409);
   if(e.dayMode==="manual")return out({error:"manual_day_mode"},409);
   if(Date.now()<Number(flow.deadline||0))return out({error:"day_flow_not_expired"},409);
   const now=Date.now();
   if(flow.stage==="speech"){
    return out({error:"speech_requires_host_advance"},409);
   }else if(flow.stage==="speech_complete"){
    return out({error:"speech_already_complete"},409);
   }else if(flow.stage==="discussion"){
    flow.stage="voting";flow.deadline=now+20000;phase="voting";e.phase="voting";e.actions=[];e.lastVoteResults=[];
    screenEvent("day_discussion_started",{stage:"discussion",deadline:flow.deadline,round:e.round||0});
    hostEvent("day_discussion_started",{deadline:flow.deadline});
   }else return out({error:"day_flow_stage_invalid"},409);
  }else if(action==="set_screen_scene"){
   const scene=String(b.scene||"");if(!SCENES.includes(scene))return out({error:"invalid_screen_scene"},400);
   if(scene==="victory"&&status!=="ended")return out({error:"game_not_ended"},409);
   hs.screenControlMode="manual";hs.manualScreenScene=scene;hs.screenAnimationNonce=Number(hs.screenAnimationNonce||0)+1;hs.screenScene=scene;
   if(scene==="elimination"){
    const deaths=Array.isArray(e.lastNight?.deaths)?e.lastNight.deaths:[];
    const departed=deaths.map((d:any)=>{
     const p=players.find((x:any)=>x.id===d.playerId);
     return p?{seat:p.seat,name:p.display_name}:null;
    }).filter(Boolean);
    hs.screenTitle="昨天夜晚";
    const lines=departed.length
     ? departed.map((p:any)=>`${p.seat}号玩家 ${p.name} 出局了`)
     : ["昨夜平安，无人出局"];
    hs.screenMessage=lines.join("\n");
   }else{
    hs.screenTitle=scene==="announcement"?(hs.screenTitle||"主持人公告"):(TITLES[scene]??"");
    hs.screenMessage=hs.screenMessage||"";
   }
   screenEvent("screen_scene",{scene,title:hs.screenTitle,message:hs.screenMessage,phase,round:e.round||0});
   hostEvent("screen_scene_changed",{scene});
  }else if(action==="set_day_speaker"){
   if(phase!=="day")return out({error:"not_day_phase"},409);
   const seat=Number(b.seat);
   if(!Number.isInteger(seat))return out({error:"invalid_speaker_seat"},400);
   const speaker=players.find((p:any)=>p.seat===seat&&alive(p));
   if(!speaker)return out({error:"speaker_not_alive_or_not_found"},404);
   hs.daySpeakerMessage=`天亮了，请 ${speaker.seat}号玩家 ${speaker.display_name} 开始发言`;
   screenEvent("day_speaker_selected",{seat:speaker.seat,name:speaker.display_name,message:hs.daySpeakerMessage,phase,round:e.round||0});
   hostEvent("day_speaker_selected",{seat:speaker.seat,name:speaker.display_name});
  }else if(action==="set_screen_message"){
   hs.screenTitle=String(b.title||"主持人公告").trim().slice(0,40)||"主持人公告";
   hs.screenMessage=String(b.message||"").trim().slice(0,240);
   hs.screenControlMode="manual";hs.manualScreenScene="announcement";hs.screenAnimationNonce=Number(hs.screenAnimationNonce||0)+1;hs.screenScene="announcement";
   screenEvent("screen_scene",{scene:"announcement",title:hs.screenTitle,message:hs.screenMessage,phase,round:e.round||0,manual:true});
   hostEvent("screen_announcement_published",{title:hs.screenTitle});
  }else if(action==="set_special_cards_for_match"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   if(!r.special_cards_enabled)return out({error:"special_cards_disabled_for_room"},409);
   const enabled=!!b.enabled;
   e.specialCardsForMatch=enabled;hs.specialCardsForMatch=enabled;
   hostEvent("special_cards_for_match_updated",{enabled});
   result={...result,specialCardsForMatch:enabled};
  }else if(action==="set_room_capacity"){
    if(status!=="waiting")return out({error:"game_already_started"},409);
    const max=Number(b.maxPlayers);if(!Number.isInteger(max)||max<4||max>20)return out({error:"invalid_room_capacity"},400);
    if(players.length>max)return out({error:"capacity_below_current_players",players:players.length,maxPlayers:max},409);
    const {error:capacityError}=await db.from("ww_rooms").update({max_players:max}).eq("id",r.id);if(capacityError)throw capacityError;r.max_players=max;
    hostEvent("room_capacity_updated",{maxPlayers:max});
   }else if(action==="set_auto_role_mode"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   e.manualRoleMode=false;e.manualAssignments={};
   hostEvent("auto_role_mode_enabled",{roleConfig:e.roleConfig||roleConfigFor(players.length)});
  }else if(action==="set_manual_role_mode"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   e.manualRoleMode=true;e.manualAssignments=e.manualAssignments||{};
   hostEvent("manual_role_mode_enabled",{});
  }else if(action==="set_manual_roles"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   const assignments=b.assignments||{},next:Record<string,string>={},cfg:any={villager:0,wolf:0,witch:0,hunter:0,seer:0};
   for(const p of players){
    const selected=String(assignments[String(p.seat)]||"");
    const role=selected===""?"villager":selected;
    if(!ROLES.includes(role))return out({error:"invalid_manual_role",seat:p.seat},400);
    next[String(p.seat)]=role;cfg[role]++;
   }
   if(cfg.wolf<1)return out({error:"at_least_one_wolf_required"},400);
   e.manualAssignments=next;e.manualRoleMode=true;e.roleConfig=cfg;
   hostEvent("manual_roles_assigned",{roleConfig:cfg});
  }else if(action==="set_roles"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   const cfg:any={};for(const role of ROLES){const n=Number(b.roles?.[role]??0);if(!Number.isInteger(n)||n<0||n>20)return out({error:"invalid_role_config"},400);cfg[role]=n;}
   if(Object.values(cfg).reduce((a:any,v:any)=>a+v,0)!==players.length)return out({error:"role_count_must_match_players",players:players.length,roles:Object.values(cfg).reduce((a:any,v:any)=>a+v,0)},409);
   if(cfg.wolf<1)return out({error:"at_least_one_wolf_required"},400);
   e.roleConfig=cfg;e.manualRoleMode=false;e.manualAssignments={};hostEvent("role_config_updated",{roleConfig:cfg,mode:"auto"});
  }else if(action==="set_rules"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   const x=b.rules||{};
   e.rules={witchSelfSave:!!x.witchSelfSave,hunterPoisonShot:!!x.hunterPoisonShot,victoryMode:["parity","edge","city"].includes(x.victoryMode)?x.victoryMode:"parity",tieMode:["runoff","no_kill","random"].includes(x.tieMode)?x.tieMode:"runoff",lastWordsEnabled:x.lastWordsEnabled!==false,wolfSelfAttack:x.wolfSelfAttack!==false,revealVotes:!!x.revealVotes};
   if(e.rules.victoryMode==="edge"&&(!(e.roleConfig.villager>0)||!(e.roleConfig.seer+e.roleConfig.witch+e.roleConfig.hunter>0)))return out({error:"edge_mode_requires_villager_and_god_role"},400);
   hostEvent("rules_updated",{rules:e.rules});
  }else if(action==="add_test_bot"){
   if(status!=="waiting")return out({error:"bots_only_before_game"},409);
   const name=String(b.name||"").trim();
   if(!name||[...name].length>16)return out({error:"invalid_player_name"},400);
   if(players.length>=r.max_players)return out({error:"room_full"},409);
   if(players.some((p:any)=>p.display_name===name))return out({error:"player_name_taken"},409);
   const used=new Set(players.map((p:any)=>Number(p.seat))),locked=new Set<number>(e.lockedSeats);
   const seat=Math.max(0,...used)+1;
   if(!seat)return out({error:"no_available_seat"},409);
   e.roleConfig=e.roleConfig||roleConfigFor(players.length);const special=Number(e.roleConfig.wolf||0)+Number(e.roleConfig.witch||0)+Number(e.roleConfig.hunter||0)+Number(e.roleConfig.seer||0);
   const hiddenToken=[...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join("");
   const privateState={isTestBot:true,used:{save:false,poison:false},privateResult:null,lastWords:null};
   const {data:bot,error:insertError}=await db.from("ww_players").insert({room_id:r.id,seat,display_name:name,token_hash:await hash(hiddenToken),role:null,is_alive:true,is_online:false,private_state:privateState}).select("id,seat,display_name,is_alive,is_online,role,private_state,token_hash").single();
   if(insertError)throw insertError;
   players.push(bot);players.sort((a:any,b:any)=>a.seat-b.seat);
   e.players=players.map((p:any)=>({id:p.id,seat:p.seat,name:p.display_name,role:p.role,alive:alive(p),online:p.is_online,isBot:!!p.private_state?.isTestBot,used:p.private_state?.used||{save:false,poison:false},privateResult:p.private_state?.privateResult||null,lastWords:p.private_state?.lastWords||null}));
   e.roleConfig.villager=Math.max(0,players.length-special);e.manualRoleMode=false;e.manualAssignments={};
   hostEvent("test_bot_added",{seat,name});
  }else if(action==="remove_test_bot"){
   if(status!=="waiting")return out({error:"bots_only_before_game"},409);
   const seat=Number(b.seat),bot=players.find((p:any)=>p.seat===seat&&p.private_state?.isTestBot);
   if(!bot)return out({error:"test_bot_not_found"},404);
   const special=Number(e.roleConfig?.wolf||0)+Number(e.roleConfig?.witch||0)+Number(e.roleConfig?.hunter||0)+Number(e.roleConfig?.seer||0);if(special>players.length-1)return out({error:"role_config_exceeds_player_count"},409);
   const oldRemaining=players.filter((p:any)=>p.id!==bot.id).sort((a:any,b:any)=>a.seat-b.seat);
   const {error:compactError}=await db.rpc("ww_kick_and_compact_players",{p_room_id:r.id,p_player_id:bot.id});if(compactError)throw compactError;
   const {data:renumberedPlayers,error:renumberReadError}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,role,private_state,token_hash").eq("room_id",r.id).order("seat");
   if(renumberReadError)throw renumberReadError;
   const remaining=renumberedPlayers||[];
   if(remaining.length!==oldRemaining.length||remaining.some((p:any,i:number)=>Number(p.seat)!==i+1))throw new Error("player_renumber_verification_failed");
   const nextAssignments:Record<string,string>={};
   for(let i=0;i<remaining.length;i++){const oldSeat=oldRemaining[i].seat,newSeat=Number(remaining[i].seat);if(e.manualAssignments?.[String(oldSeat)])nextAssignments[String(newSeat)]=e.manualAssignments[String(oldSeat)];}
   e.manualAssignments=nextAssignments;
   players.splice(0,players.length,...remaining);
   e.players=remaining.map((p:any)=>({id:p.id,seat:p.seat,name:p.display_name,role:p.role,alive:alive(p),online:p.is_online,isBot:!!p.private_state?.isTestBot,used:p.private_state?.used||{save:false,poison:false},privateResult:p.private_state?.privateResult||null,lastWords:p.private_state?.lastWords||null}));
   e.roleConfig.villager=players.length-special;e.manualRoleMode=false;
   hostEvent("test_bot_removed",{seat,name:bot.display_name,playersRenumbered:true});
  }else if(action==="lock_seat"||action==="unlock_seat"){
   if(status!=="waiting")return out({error:"seat_management_only_before_game"},409);
   const seat=Number(b.seat);if(!Number.isInteger(seat)||seat<1||seat>r.max_players)return out({error:"invalid_seat"},400);
   if(players.some((p:any)=>p.seat===seat))return out({error:"seat_occupied"},409);
   const set=new Set<number>(e.lockedSeats);if(action==="lock_seat")set.add(seat);else set.delete(seat);e.lockedSeats=[...set].sort((a,b)=>a-b);
   hostEvent("seat_lock_changed",{seat,locked:action==="lock_seat"});
  }else if(action==="swap_player_seats"){
   if(status!=="waiting")return out({error:"seat_management_only_before_game"},409);
   const from=Number(b.fromSeat),to=Number(b.toSeat);if(!Number.isInteger(from)||!Number.isInteger(to)||from<1||to<1||from>r.max_players||to>r.max_players||from===to)return out({error:"invalid_seat"},400);
   const a=players.find((x:any)=>x.seat===from),z=players.find((x:any)=>x.seat===to);if(!a)return out({error:"player_not_found"},404);
   if(z){const {error:swapError}=await db.rpc("ww_swap_player_seats",{p_room_id:r.id,p_player_a:a.id,p_player_b:z.id,p_to_a:to,p_to_b:from});if(swapError)throw swapError;z.seat=from;a.seat=to;}else{const {error:e1}=await db.from("ww_players").update({seat:to}).eq("id",a.id).eq("room_id",r.id);if(e1)throw e1;a.seat=to;}
   const mapped:Record<string,string>={};for(const [seat,role] of Object.entries(e.manualAssignments||{})){const n=Number(seat)===from?to:Number(seat)===to?from:Number(seat);mapped[String(n)]=String(role);}e.manualAssignments=mapped;e.players=players.map((x:any)=>({id:x.id,seat:x.seat,name:x.display_name,role:x.role,alive:alive(x),online:x.is_online,isBot:!!x.private_state?.isTestBot,used:x.private_state?.used||{save:false,poison:false},privateResult:x.private_state?.privateResult||null,lastWords:x.private_state?.lastWords||null}));hostEvent("player_seats_swapped",{fromSeat:from,toSeat:to});
  }else if(action==="kick_player"){
   if(status!=="waiting")return out({error:"kick_only_before_game"},409);
   const seat=Number(b.seat),p=players.find((x:any)=>x.seat===seat);if(!p)return out({error:"player_not_found"},404);
   const oldRemaining=players.filter((x:any)=>x.id!==p.id).sort((a:any,b:any)=>a.seat-b.seat);
   const {error:compactError}=await db.rpc("ww_kick_and_compact_players",{p_room_id:r.id,p_player_id:p.id});if(compactError)throw compactError;
   const {data:renumberedPlayers,error:renumberReadError}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,role,private_state,token_hash").eq("room_id",r.id).order("seat");
   if(renumberReadError)throw renumberReadError;
   const remaining=renumberedPlayers||[];
   if(remaining.length!==oldRemaining.length||remaining.some((x:any,i:number)=>Number(x.seat)!==i+1))throw new Error("player_renumber_verification_failed");
   const nextAssignments:Record<string,string>={};
   for(let i=0;i<remaining.length;i++){const oldSeat=oldRemaining[i].seat,newSeat=Number(remaining[i].seat);if(e.manualAssignments?.[String(oldSeat)])nextAssignments[String(newSeat)]=e.manualAssignments[String(oldSeat)];}
   e.manualAssignments=nextAssignments;e.players=remaining.map((x:any)=>({id:x.id,seat:x.seat,name:x.display_name,role:x.role,alive:alive(x),online:x.is_online,isBot:!!x.private_state?.isTestBot,used:x.private_state?.used||{save:false,poison:false},privateResult:x.private_state?.privateResult||null,lastWords:x.private_state?.lastWords||null}));
   hostEvent("player_kicked",{seat,name:p.display_name,playersRenumbered:true});
  }else if(action==="set_flow_modes"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   const nightMode=String(b.nightMode||"auto"),dayMode=String(b.dayMode||"auto");
   if(!["auto","manual"].includes(nightMode)||!["auto","manual"].includes(dayMode))return out({error:"invalid_flow_mode"},400);
   e.nightMode=nightMode;e.dayMode=dayMode;hostEvent("flow_modes_updated",{nightMode,dayMode});
  }else if(action==="start_game"){
   if(status!=="waiting")return out({error:"game_already_started"},409);
   if(players.length<4||players.length>r.max_players)return out({error:"invalid_player_count"},409);
   const cfg=e.roleConfig||{};if(ROLES.reduce((n,k)=>n+Number(cfg[k]||0),0)!==players.length)return out({error:"role_count_must_match_players"},409);
   if(!Number(cfg.wolf))return out({error:"at_least_one_wolf_required"},400);
   if(e.rules.victoryMode==="edge"&&(!(cfg.villager>0)||!(cfg.seer+cfg.witch+cfg.hunter>0)))return out({error:"edge_mode_requires_villager_and_god_role"},400);
   const bag:string[]=[];for(const role of ROLES)for(let i=0;i<Number(cfg[role]||0);i++)bag.push(role);
   for(let i=bag.length-1;i>0;i--){const j=crypto.getRandomValues(new Uint32Array(1))[0]%(i+1);[bag[i],bag[j]]=[bag[j],bag[i]];}
   if(e.manualRoleMode){
    const completed:Record<string,string>={};
    for(const p of players){const selected=String(e.manualAssignments?.[String(p.seat)]||"");const role=selected===""?"villager":selected;if(!ROLES.includes(role))return out({error:"invalid_manual_role",seat:p.seat},409);completed[String(p.seat)]=role;}
    e.manualAssignments=completed;
    const completedCfg:any={villager:0,wolf:0,witch:0,hunter:0,seer:0};for(const role of Object.values(completed))completedCfg[String(role)]++;
    e.roleConfig=completedCfg;
   }
   const ep=players.map((p:any,i:number)=>({id:p.id,seat:p.seat,name:p.display_name,role:e.manualRoleMode?e.manualAssignments[String(p.seat)]:bag[i],alive:true,online:p.is_online,isBot:!!p.private_state?.isTestBot,used:{save:false,poison:false},privateResult:null,lastWords:null}));
   e.nightMode=e.nightMode||"auto";e.dayMode=e.dayMode||"auto";
   e.players=ep;e.dayFlow=null;e.status="in_game";e.phase="night";e.paused=false;e.pauseState=null;e.round=1;hs.screenScene="night";hs.screenTitle=TITLES.night;hs.screenMessage="第一夜降临，请所有玩家闭眼，等待主持人引导。";hs.daySpeakerMessage="";e.actions=[];e.actionLog=[];e.seerHistory=[];e.witchHistory=[];e.wolfSelectionHistory=[];e.hunterHistory=[];e.nightHistory=[];e.dayVoteHistory=[];e.publicEvents=["第一夜降临"];e.pendingHunters=[];e.runoffCandidates=[];e.winner=null;e.winReason=null;
   e.nightQueue=["wolf","witch","seer"].filter(role=>ep.some((p:any)=>p.alive&&p.role===role));e.nightStep=-1;e.activeRole=null;e.wolfTurnDeadline=null;e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;e.wolfVoteFinalType=null;e.nightComplete=e.nightQueue.length===0;
   status="in_game";phase="night";
   updates=ep.map((p:any)=>({player_id:p.id,role:p.role,is_alive:true,private_state:{isTestBot:!!p.isBot,avatar:players.find((x:any)=>x.id===p.id)?.private_state?.avatar||null,used:p.used,privateResult:null,lastWords:null}}));
   events.push(...privateRoleEvents(ep));hostEvent("game_started",{phase,round:1,playerCount:players.length});
   // Screen is deliberately not switched here. Only an explicit host action changes the projection.
   result={...result,started:true,playerCount:players.length};
  }else if(action==="next_night_role"){
   if(phase!=="night")return out({error:"not_night_phase"},409);
   if(e.nightComplete)return out({error:"night_actions_complete"},409);
   e.nightStep=Number(e.nightStep??-1)+1;
   if(e.nightStep>=e.nightQueue.length){e.activeRole=null;e.pendingRole=null;e.roleIntroDeadline=null;e.nightComplete=true;hostEvent("night_roles_complete",{round:e.round});}
   else{e.pendingRole=e.nightQueue[e.nightStep];e.activeRole=null;e.roleIntroDeadline=Date.now()+3000;e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;e.wolfTurnDeadline=null;e.roleTurnDeadline=null;hostEvent("night_role_countdown",{role:e.pendingRole,roleName:NAMES[e.pendingRole],step:e.nightStep,seconds:3});}
  }else if(action==="set_night_role"){
   if(phase!=="night")return out({error:"not_night_phase"},409);
   const role=String(b.role||"");
   if(!["wolf","seer","witch"].includes(role))return out({error:"invalid_night_role"},400);
   if(!(e.players||[]).some((p:any)=>p.alive&&p.role===role))return out({error:"role_not_in_game"},409);
   const queue=Array.isArray(e.nightQueue)?e.nightQueue:[];
   const index=queue.indexOf(role);
   if(index<0)return out({error:"role_not_in_night_queue"},409);
   e.nightStep=index;e.activeRole=null;e.pendingRole=role;e.roleIntroDeadline=Date.now()+3000;e.nightComplete=false;e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;e.wolfTurnDeadline=null;e.roleTurnDeadline=null;
   hostEvent("night_role_countdown",{role,roleName:NAMES[role],step:index,manual:true,seconds:3});
  }else if(action==="reset_night"){
   if(phase!=="night")return out({error:"not_night_phase"},409);
   e.actions=(e.actions||[]).filter((a:any)=>!["wolf_vote","seer_check","witch_save","witch_poison"].includes(a.type));
   e.nightStep=-1;e.activeRole=null;e.wolfTurnDeadline=null;e.roleTurnDeadline=null;e.nightComplete=e.nightQueue.length===0;
   hostEvent("night_reset",{round:e.round});
  }else return out({error:"unsupported_action"},400);
  const hostPlayers=(e.players||[]).map((p:any)=>({...p,roleName:NAMES[p.role]}));
  const publicPlayers=status==="waiting"&&Array.isArray(e.players)&&e.players.length?e.players.map((p:any)=>({id:p.id,seat:p.seat,name:p.name,alive:true,online:p.online})):players.filter((p:any)=>p.id!==b.removedPlayerId).map((p:any)=>pub(p));
  const publicState={...(r.public_state||{}),roomCode:code,status,phase,round:e.round||0,maxPlayers:r.max_players,specialCardsEnabled:!!r.special_cards_enabled,players:publicPlayers,events:(e.publicEvents||[]).slice(-8),winner:status==="ended"?e.winner:null};
  hs.room=publicState;hs.players=hostPlayers;hs.roleConfig=e.roleConfig;hs.manualRoleMode=!!e.manualRoleMode;hs.manualAssignments=e.manualAssignments||{};hs.rules=e.rules;hs.activeRole=e.activeRole||null;hs.nightStep=e.nightStep??-1;hs.nightQueue=e.nightQueue||[];hs.nightComplete=!!e.nightComplete;hs.lockedSeats=e.lockedSeats;
  const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:publicState,p_host_state:hs,p_status:status,p_phase:phase,p_player_updates:updates,p_events:events});
  if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
  await logHostAction();
  let chatCleared=false,chatDeletedCount=0;
  if(action==="end_game"||action==="start_game"){
   const {data:deletedChats,error:chatClearError}=await db.from("ww_wolf_chat").delete().eq("room_id",r.id).select("id");
   if(chatClearError)throw chatClearError;
   chatDeletedCount=(deletedChats||[]).length;
   const {count:remainingChats,error:verifyChatError}=await db.from("ww_wolf_chat").select("id",{count:"exact",head:true}).eq("room_id",r.id);
   if(verifyChatError)throw verifyChatError;
   if((remainingChats||0)>0)throw new Error("wolf_chat_clear_verification_failed");
   chatCleared=true;
  }
  return out({...result,version:v,phase,screenScene:hs.screenScene,chatCleared,chatDeletedCount});
 }catch(err){console.error("acho-werewolf-host",err);return out({error:"internal_error"},500);}
});