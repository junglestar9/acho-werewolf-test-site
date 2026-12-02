import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
const hash=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
const NAMES:Record<string,string>={villager:"平民",wolf:"噬夜者",witch:"秘药师",hunter:"夜行者",seer:"言灵师"};
const pub=(p:any)=>({id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive!==false,online:p.is_online,avatar:p.private_state?.avatar||null});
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
  const b=await req.json(),code=String(b.roomCode||"").trim(),mode=String(b.mode||"");
  if(!/^[A-Z0-9]{4,12}$/.test(code)||!["host","player","screen"].includes(mode))return out({error:"invalid_input"},400);
  const {data:r,error:re}=await db.from("ww_rooms").select("id,room_code,expires_at,status,phase,version,public_state,host_state,engine_state,host_token_hash,host_topic,screen_topic,created_at,special_cards_enabled").eq("room_code",code.toUpperCase()).is("deleted_at",null).maybeSingle();
  if(re)throw re;if(!r||new Date(r.expires_at).getTime()<=Date.now())return out({error:"room_not_found_or_expired"},404);
  const publicState={...(r.public_state||{roomCode:code,status:r.status,phase:r.phase,players:[]}),specialCardsEnabled:!!r.special_cards_enabled};
  if(mode==="screen"){
   const topic=String(b.screenTopic||"");if(!topic||!eq(topic,r.screen_topic))return out({error:"invalid_screen_token"},403);
   const hs=r.host_state||{},gamePhase=String(r.engine_state?.phase||r.phase||""),dayStage=String(r.engine_state?.dayFlow?.stage||""),manualMode=hs.screenControlMode==="manual",autoScene=r.status==="ended"?"victory":r.status!=="in_game"?"lobby":gamePhase==="night"?"night":["voting","runoff"].includes(gamePhase)||dayStage==="voting"?"voting":gamePhase==="hunter"?"elimination":gamePhase==="day"&&dayStage==="speech"?"speech":gamePhase==="day"?"day":"lobby",scene=r.status==="ended"?"victory":manualMode?String(hs.manualScreenScene||hs.screenScene||"lobby"):autoScene,autoTitle:Record<string,string>={lobby:"月夜大厅",night:"天黑请闭眼",day:"天亮了",speech:"玩家发言",voting:"投票进行中",results:"投票结果",elimination:"玩家出局",victory:"本局胜利",blank:""},autoMessage=scene==="day"?(hs.daySpeakerMessage||"天亮了，请存活玩家开始发言"):scene==="speech"?(hs.daySpeakerMessage||"请当前玩家开始发言"):scene==="night"?"夜晚行动中，请所有玩家闭眼":scene==="voting"?"请玩家进行投票":scene==="elimination"?"玩家出局":scene==="victory"?(r.engine_state?.winReason||((r.engine_state?.winner||"好人阵营")+"获胜！")):"",state:any={roomCode:code,screenScene:scene,screenTitle:r.status==="ended"?"本局胜利":manualMode?(hs.screenTitle??autoTitle[scene]??""):(autoTitle[scene]??""),screenMessage:r.status==="ended"?(r.engine_state?.winReason||((r.engine_state?.winner||"好人阵营")+"获胜！")):manualMode?String(hs.screenMessage||""):autoMessage,status:r.status,phase:gamePhase,round:r.engine_state?.round||0,winner:r.engine_state?.winner||null,winReason:r.engine_state?.winReason||null,screenControlMode:manualMode?"manual":"auto",screenPreset:[1,2,3,4].includes(Number(hs.screenPreset))?Number(hs.screenPreset):1,screenAnimationNonce:Number(hs.screenAnimationNonce||0),dayFlow:r.engine_state?.dayFlow?{stage:String(r.engine_state.dayFlow.stage||""),currentSeat:Number(r.engine_state.dayFlow.currentSeat||0)||null,deadline:Number(r.engine_state.dayFlow.deadline||0),speakerSeats:Array.isArray(r.engine_state.dayFlow.speakerSeats)?r.engine_state.dayFlow.speakerSeats.map((n:number)=>Number(n)).filter((n:number)=>Number.isInteger(n)&&n>0):[]}:null};
   const {data:ps,error:pe}=await db.from("ww_players").select(scene==="victory"?"id,seat,display_name,is_alive,is_online,role,private_state":"id,seat,display_name,is_alive,is_online,private_state").eq("room_id",r.id).order("seat");
   if(pe)throw pe;
   // Use the committed engine player state as the source of truth for elimination display.
   const enginePlayers=Array.isArray(r.engine_state?.players)?r.engine_state.players:[];
   const publicPlayers=(ps||[]).map((p:any)=>{const ep=enginePlayers.find((x:any)=>x.id===p.id);return {...pub(p),alive:ep?ep.alive!==false:p.is_alive!==false};});
   if(["lobby","night","day","speech","voting","results","elimination"].includes(scene))state.players=publicPlayers;
   if(["day","results","elimination"].includes(scene))state.events=scene==="elimination"?[(hs.daySpeakerMessage||"请存活玩家开始发言")]:scene==="day"?(hs.daySpeakerMessage?[hs.daySpeakerMessage]:["请存活玩家开始发言"]):(r.engine_state?.publicEvents||[]).slice(-5);
   if(scene==="voting"||scene==="results"){
    const kind=r.phase==="runoff"?"runoff_vote":"vote",acts=r.engine_state?.actions||[];
    state.voteProgress={active:["voting","runoff"].includes(r.phase),submitted:new Set(acts.filter((a:any)=>a.kind===kind).map((a:any)=>a.playerId)).size,total:publicPlayers.filter((p:any)=>p.alive).length};
   }
   const latestDayVote=Array.isArray(r.engine_state?.dayVoteHistory)?r.engine_state.dayVoteHistory[r.engine_state.dayVoteHistory.length-1]:null;
   const dayVoteResolved=scene==="day"&&r.phase==="day"&&Number(latestDayVote?.round)===Number(r.engine_state?.round||1)&&Array.isArray(r.engine_state?.lastVoteResults)&&r.engine_state.lastVoteResults.length>0;
   if(r.engine_state?.rules?.revealVotes===true&&!["voting","runoff"].includes(r.phase)&&(scene==="results"||dayVoteResolved))state.voteReveal=r.engine_state?.lastVoteResults||[];
   if(scene==="victory"&&r.status==="ended"){
    state.winner=r.engine_state?.winner||"";
    state.players=(ps||[]).map((p:any)=>({...pub(p),role:p.role,roleName:NAMES[p.role]}));
   }
   return out({ok:true,mode,version:r.version,serverNow:Date.now(),publicState:state});
  }
  if(mode==="host"){
   const token=String(b.hostToken||"");if(!token)return out({error:"missing_credentials"},400);
   const hostAuth=await authenticateHostSession(r.id,token,String(r.host_token_hash||""));if(!hostAuth)return out({error:"invalid_host_token"},403);
   const {data:hostPlayers,error:hpe}=await db.from("ww_players").select("id,seat,display_name,is_alive,is_online,role,private_state,updated_at").eq("room_id",r.id).order("seat");if(hpe)throw hpe;
   const onlineCutoff=new Date(Date.now()-20000).toISOString();
   const stale=(hostPlayers||[]).filter((p:any)=>p.is_online===true&&p.updated_at&&p.updated_at<onlineCutoff);
   if(stale.length){const ids=stale.map((p:any)=>p.id);const {error:offlineError}=await db.from("ww_players").update({is_online:false}).in("id",ids).eq("room_id",r.id);if(offlineError)throw offlineError;for(const p of stale)p.is_online=false;}
   const syncedPublicState={...publicState,specialCardsEnabled:!!r.special_cards_enabled,status:r.status,phase:r.engine_state?.phase||r.phase,round:r.engine_state?.round||publicState.round||0,players:(r.engine_state?.players||[]).map((p:any)=>({id:p.id,seat:p.seat,name:p.name,alive:p.alive!==false,online:p.online})) ,runoffCandidates:Array.isArray(r.engine_state?.runoffCandidates)?r.engine_state.runoffCandidates:[],dayFlow:r.engine_state?.dayFlow||null,winner:r.engine_state?.winner||null,winReason:r.engine_state?.winReason||null};const hostState={...(r.host_state||{}),screenControlMode:r.host_state?.screenControlMode==="manual"?"manual":"auto",screenPreset:[1,2,3,4].includes(Number(r.host_state?.screenPreset))?Number(r.host_state.screenPreset):1,manualScreenScene:r.host_state?.manualScreenScene||null,winner:r.engine_state?.winner||null,winReason:r.engine_state?.winReason||null,players:(hostPlayers||[]).map((p:any)=>({id:p.id,seat:p.seat,name:p.display_name,alive:p.is_alive!==false,is_online:p.is_online===true,online:p.is_online===true,avatar:p.private_state?.avatar||null,isBot:!!p.private_state?.isTestBot,role:p.role||null,roleName:p.role?NAMES[p.role]||p.role:null}))};let wolfChat:any[]=[];const canWolfChat=r.status==="in_game";if(canWolfChat){const {data:chat,error:chatError}=await db.from("ww_wolf_chat").select("id,seat,sender_name,sender_type,message,created_at").eq("room_id",r.id).order("created_at",{ascending:true}).limit(100);if(chatError)throw chatError;wolfChat=chat||[];}const {data:hostSessions,error:hostSessionsError}=await db.from("ww_host_sessions").select("slot,last_seen_at").eq("room_id",r.id).is("released_at",null).gt("last_seen_at",new Date(Date.now()-5*60*1000).toISOString()).order("slot");if(hostSessionsError)throw hostSessionsError;
   return out({ok:true,mode,version:r.version,serverNow:Date.now(),publicState:syncedPublicState,hostState,engineState:r.engine_state||{},hostTopic:r.host_topic,screenTopic:r.screen_topic,canWolfChat,wolfChat,hostSlot:hostAuth.slot,hostSessions:(hostSessions||[]).map(v=>({slot:Number(v.slot),lastSeenAt:v.last_seen_at}))});
  }
  const token=String(b.playerToken||"");if(!token)return out({error:"missing_credentials"},400);
  const th=await hash(token);const {data:me,error:pe}=await db.from("ww_players").select("id,seat,display_name,role,is_alive,is_online,private_state,updated_at").eq("room_id",r.id).eq("token_hash",th).maybeSingle();
  if(pe)throw pe;
  if(!me)return out({error:"invalid_player_token"},403);
  // Player state polling doubles as a heartbeat. Refresh at most every 10 seconds.
  if(!me.updated_at||Date.now()-new Date(me.updated_at).getTime()>10000||me.is_online!==true){
   const {error:heartbeatError}=await db.from("ww_players").update({is_online:true,updated_at:new Date().toISOString()}).eq("id",me.id).eq("room_id",r.id);
   if(heartbeatError)throw heartbeatError;
  }
  const e=r.engine_state||{},acts=Array.isArray(e.actions)?e.actions:[];
  const role=me.role||null,storedPrivateState=me.private_state||{},used=storedPrivateState.used||{};
  const myNightActions=acts.filter((a:any)=>a.playerId===me.id).map((a:any)=>a.type);
  // Recover a seer result from the private engine action if the player row private_state was not persisted.
  const seerAction=role==="seer"?acts.find((a:any)=>a.type==="seer_check"&&a.playerId===me.id):null;
  const seerTarget=seerAction?((e.players||[]).find((p:any)=>p.id===seerAction.targetPlayerId)||(publicState.players||[]).find((p:any)=>p.id===seerAction.targetPlayerId)):null;
  const allSeerActions=[...(Array.isArray(e.seerHistory)?e.seerHistory:[]),...acts.filter((a:any)=>a.type==="seer_check")];
  const seerHistory=role==="seer"?allSeerActions.map((a:any)=>{const target=(e.players||[]).find((p:any)=>p.id===a.targetPlayerId)||(publicState.players||[]).find((p:any)=>p.id===a.targetPlayerId);return target?{targetPlayerId:target.id,seat:target.seat,name:target.name||target.display_name||"玩家",alignment:target.role==="wolf"?"wolf":"good",checkedAt:a.createdAt||null}:null;}).filter(Boolean):[];
  const seerResult=seerHistory.length?seerHistory[seerHistory.length-1]:(role==="seer"?storedPrivateState.privateResult||null:null);
  const privateState=role==="seer"&&seerResult?{...storedPrivateState,privateResult:seerResult}:storedPrivateState;
  const allWitchActions=[...(Array.isArray(e.witchHistory)?e.witchHistory:[]),...acts.filter((a:any)=>a.type==="witch_save"||a.type==="witch_poison")];
  const witchHistory=role==="witch"?allWitchActions.map((a:any)=>{const target=(e.players||[]).find((p:any)=>p.id===a.targetPlayerId)||(publicState.players||[]).find((p:any)=>p.id===a.targetPlayerId);return target?{action:a.type,seat:target.seat,name:target.name||target.display_name||"玩家",checkedAt:a.createdAt||null}:null;}).filter(Boolean):[];
  const myVoteKind=r.phase==="runoff"?"runoff_vote":"vote";
  const myVoteAction=acts.filter((a:any)=>a.playerId===me.id&&a.kind===myVoteKind).slice(-1)[0]||null;
  const myVote=!!myVoteAction;
  const myVoteTargetSeat=myVoteAction&&!myVoteAction.abstain?Number(myVoteAction.target):null;
  const activeTurn=!e.paused&&r.status==="in_game"&&r.phase==="night"&&e.activeRole===role&&me.is_alive!==false;
  const canWolfVote=activeTurn&&role==="wolf";
  const wolfTeamVotes=role==="wolf"&&me.is_alive!==false&&r.status==="in_game"&&r.phase==="night"?(e.players||[]).filter((p:any)=>p.role==="wolf").map((w:any)=>{const own=acts.filter((a:any)=>a.playerId===w.id&&["wolf_vote","wolf_runoff_vote"].includes(a.type));const first=own.filter((a:any)=>a.type==="wolf_vote").slice(-1)[0],second=own.filter((a:any)=>a.type==="wolf_runoff_vote").slice(-1)[0],latest=second||first,target=latest?(e.players||[]).find((p:any)=>p.id===latest.targetPlayerId):null,firstTarget=first?(e.players||[]).find((p:any)=>p.id===first.targetPlayerId):null,secondTarget=second?(e.players||[]).find((p:any)=>p.id===second.targetPlayerId):null;return {seat:w.seat,name:w.name,targetSeat:target?.seat||null,targetName:target?.name||null,firstTargetSeat:firstTarget?.seat||null,firstTargetName:firstTarget?.name||null,secondTargetSeat:secondTarget?.seat||null,secondTargetName:secondTarget?.name||null};}):[];
  const canSeerCheck=activeTurn&&role==="seer"&&!myNightActions.includes("seer_check");
  const witchActedThisNight=myNightActions.some((t:string)=>t==="witch_save"||t==="witch_poison");
  const canWitchSave=activeTurn&&role==="witch"&&!used.save&&!witchActedThisNight;
  const canWitchPoison=activeTurn&&role==="witch"&&!used.poison&&!witchActedThisNight;
  let witchVictim:any=null;
  if(role==="witch"&&r.status==="in_game"&&r.phase==="night"){
   const wolves=(e.players||[]).filter((p:any)=>p.alive&&p.role==="wolf");
   const votes=acts.filter((a:any)=>a.type===((e.wolfVoteFinalType||(e.wolfRunoff?"wolf_runoff_vote":"wolf_vote")))&&wolves.some((w:any)=>w.id===a.playerId)&& (e.players||[]).some((p:any)=>p.id===a.targetPlayerId&&p.alive));
   const counts:Record<string,number>={};for(const v of votes)counts[v.targetPlayerId]=(counts[v.targetPlayerId]||0)+1;
   const vals=Object.values(counts),max=vals.length?Math.max(...vals):0,leaders=Object.keys(counts).filter(k=>counts[k]===max);
   if(max>0&&leaders.length===1){const victim=(e.players||[]).find((p:any)=>p.id===leaders[0]&&p.alive);if(victim)witchVictim={seat:victim.seat,name:victim.name};}
  }
  const canHunterShot=role==="hunter"&&me.is_alive===false&&r.phase==="hunter"&&(e.pendingHunters||[])[0]===me.seat;
  const canLastWords=!e.paused&&me.is_alive===false&&e.rules?.lastWordsEnabled!==false&&!me.private_state?.lastWords;
  let wolfChat:any[]=[];const canWolfChat=r.status==="in_game"&&role==="wolf"&&me.is_alive!==false;
  if(canWolfChat){const {data:chat,error:chatError}=await db.from("ww_wolf_chat").select("id,seat,sender_name,sender_type,message,created_at").eq("room_id",r.id).order("created_at",{ascending:true}).limit(100);if(chatError)throw chatError;wolfChat=chat||[];}
  let eliminationStatus="存活";
  if(me.is_alive===false){
   const seat=Number(me.seat);
   const votedOut=(e.dayVoteHistory||[]).some((h:any)=>(h.eliminated||[]).some((x:any)=>Number(x.seat)===seat)||Number(h.eliminatedSeat)===seat);
   const takenAway=(e.hunterHistory||[]).some((h:any)=>h.action==="shot"&&Number(h.targetSeat)===seat);
   const poisoned=[...(e.witchHistory||[]),...acts.filter((a:any)=>a.type==="witch_poison")].some((a:any)=>Number(a.targetSeat)===seat||a.targetPlayerId===me.id);
   eliminationStatus=poisoned?"被毒走":takenAway?"被带走":votedOut?"被票离":"被带走";
  }
  const playerRoster=(e.players||[]).map((p:any)=>({id:p.id,seat:p.seat,name:p.name,alive:p.alive!==false}));
  return out({ok:true,mode,version:r.version,serverNow:Date.now(),publicState:{...publicState,status:r.status,phase:e.phase||r.phase,round:e.round||publicState.round||0,players:playerRoster,runoffCandidates:Array.isArray(e.runoffCandidates)?e.runoffCandidates:[],dayFlow:e.dayFlow||null,dayReactions:(e.dayReactions||publicState.dayReactions||[]).slice(-60),winner:e.winner||null,winReason:e.winReason||null},me:{id:me.id,seat:me.seat,name:me.display_name,alive:me.is_alive,online:me.is_online,avatar:me.private_state?.avatar||null,status:eliminationStatus},privateState,seerResult,seerHistory,witchHistory,paused:!!e.paused,pendingRole:e.pendingRole===role?e.pendingRole:null,roleIntroDeadline:e.pendingRole===role?e.roleIntroDeadline||null:null,seerDebug:role==="seer"?{activeRole:e.activeRole||null,phase:r.phase,status:r.status,actionsCount:acts.length,actionFound:!!seerAction,actionTargetId:seerAction?.targetPlayerId||null,targetFound:!!seerTarget,targetSeat:seerTarget?.seat||null,targetRole:seerTarget?.role||null,privateResultFound:!!seerResult,deadline:e.roleTurnDeadline||null,playerId:me.id}:null,role,roleName:role?NAMES[role]:null,roleAssigned:!!role,canAct:canWolfVote||canSeerCheck||canWitchSave||canWitchPoison,wolfTurnDeadline:role==="wolf"&&me.is_alive===true&&r.status==="in_game"&&r.phase==="night"&&e.activeRole==="wolf"?e.wolfTurnDeadline||null:null,wolfRunoff:role==="wolf"&&!!e.wolfRunoff,wolfRunoffCandidates:role==="wolf"?(e.wolfRunoffCandidates||[]).map((id:string)=>{const p=(e.players||[]).find((x:any)=>x.id===id);return p?{id:p.id,seat:p.seat,name:p.name}:null}).filter(Boolean):[],wolfRunoffDeadline:role==="wolf"?(e.wolfRunoffDeadline||null):null,wolfSelectionHistory:role==="wolf"?(e.wolfSelectionHistory||[]):[],roleTurnDeadline:(role==="seer"||role==="witch")&&activeTurn&&((role==="seer"&&canSeerCheck)||(role==="witch"&&(canWitchSave||canWitchPoison)))?e.roleTurnDeadline||null:null,witchVictim,wolfTeamVotes,canWolfVote,canSeerCheck,canWitchSave,canWitchPoison,canHunterShot,hunterIntroDeadline:canHunterShot?e.hunterIntroDeadline||null:null,hunterTurnDeadline:canHunterShot?e.hunterTurnDeadline||null:null,canLastWords,canWolfChat,wolfChat,submittedVote:myVote,myVoteTargetSeat,nightActionSubmitted:myNightActions});
 }catch(err){console.error("acho-werewolf-state",err);const x:any=err||{};const detail=JSON.stringify({name:x.name||null,message:x.message||null,code:x.code||null,details:x.details||null,hint:x.hint||null,status:x.status||null,stack:typeof x.stack==="string"?x.stack.slice(0,500):null});return out({error:"internal_error",detail:detail.slice(0,1200)},500);}
});