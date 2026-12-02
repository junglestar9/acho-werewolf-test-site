import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json"}});
const hash=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
const alive=(p:any)=>p?.alive!==false;
const roleName:Record<string,string>={villager:"平民",wolf:"噬夜者",witch:"秘药师",hunter:"夜行者",seer:"言灵师"};
function victory(players:any[],rules:any){
 const live=players.filter(alive),wolves=live.filter(p=>p.role==="wolf").length,good=live.length-wolves;
 const villagers=live.filter(p=>p.role==="villager").length,gods=live.filter(p=>["seer","witch","hunter"].includes(p.role)).length;
 const mode=rules?.victoryMode||"parity";
 if(!wolves)return {winner:"好人阵营",reason:"所有噬夜者已出局，好人阵营获胜！"};
 if(mode==="parity"&&wolves>=good)return {winner:"狼人阵营",reason:"噬夜者数量达到或超过好人，噬夜者阵营获胜！"};
 if(mode==="city"&&good===0)return {winner:"狼人阵营",reason:"所有好人均已出局，噬夜者阵营获胜！"};
 if(mode==="edge"&&villagers===0)return {winner:"狼人阵营",reason:"所有平民均已出局，噬夜者屠边获胜！"};
 if(mode==="edge"&&gods===0)return {winner:"狼人阵营",reason:"所有神职均已出局，噬夜者屠边获胜！"};
 return null;
}
function die(e:any,p:any,reason:string){
 if(!p||!alive(p))return false;
 p.alive=false;p.lastWords=null;
 if(p.role==="hunter"){
  const poisoned=reason.includes("中毒");
  if(!poisoned||(e.rules||{}).hunterPoisonShot)e.pendingHunters.push(p.seat);
 }
 (e.publicEvents??=[]).push({text:reason,seat:p.seat,name:p.name});
 return true;
}
function finishAfterDeaths(e:any,players:any[],resume:string){
 if(e.pendingHunters.length){e.resumePhase=resume;e.phase="hunter";e.hunterIntroDeadline=Date.now()+3000;e.hunterTurnDeadline=Date.now()+13000;return null;}
 const win=victory(players,e.rules);
 if(win){e.status="ended";e.phase="ended";e.winner=win.winner;e.winReason=win.reason;return win;}
 e.phase=resume;
 if(resume==="night"){e.round=(e.round||1)+1;e.nightStep=-1;e.activeRole=null;e.nightComplete=false;e.actions=[];e.nightQueue=["wolf","seer","witch"].filter(role=>players.some((p:any)=>alive(p)&&p.role===role));}
 return null;
}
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
  const b=await req.json(),code=String(b.roomCode||""),action=String(b.action||""),token=String(b.token||"");
  if(!/^[A-Z0-9]{4,12}$/.test(code)||!token||!action)return out({error:"invalid_input"},400);
  const {data:r,error:re}=await db.from("ww_rooms").select("*").eq("room_code",code.toUpperCase()).is("deleted_at",null).maybeSingle();
  if(re)throw re;if(!r||(r.status!=="in_game"&&new Date(r.expires_at).getTime()<=Date.now()))return out({error:"room_not_found_or_expired"},404);
  if(r.status==="waiting"){
   const {error:touchError}=await db.from("ww_rooms").update({expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",r.id);
   if(touchError)throw touchError;
  }
  const e=structuredClone(r.engine_state||{}),players=Array.isArray(e.players)?e.players:[];
  let actor:any=null,host=false,hostAuth:any=null;
  if(b.role==="host"){
   hostAuth=await authenticateHostSession(r.id,token,String(r.host_token_hash||""));if(!hostAuth)return out({error:"invalid_host_token"},403);
   host=true;
  }else{
   const {data:dbps,error:pe}=await db.from("ww_players").select("id,token_hash").eq("room_id",r.id);
   if(pe)throw pe;
   const th=await hash(token),record=(dbps||[]).find((p:any)=>eq(p.token_hash,th));
   if(!record)return out({error:"invalid_player_token"},403);
   actor=players.find((p:any)=>p.id===record.id);
   if(!actor)return out({error:"player_state_missing"},409);
  }
  const updates:any[]=[],events:any[]=[];
  let result:any={ok:true};
  if(action==="speech_timeout"){
   if(host||!actor)return out({error:"players_only"},403);
   const flow=e.dayFlow;
   if(e.phase!=="day"||!flow||flow.stage!=="speech")return out({error:"speech_not_active"},409);
   if(!alive(actor)||Number(flow.currentSeat)!==Number(actor.seat))return out({error:"not_your_speech_turn"},409);
   if(Date.now()<Number(flow.deadline||0))return out({error:"speech_not_expired"},409);
   const seats=(flow.speakerSeats||[]).filter((seat:number)=>players.some((p:any)=>p.seat===seat&&alive(p)));
   let index=Number(flow.index||0)+1;
   while(index<seats.length&&!players.some((p:any)=>p.seat===seats[index]&&alive(p)))index++;
   flow.speakerSeats=seats;flow.index=index;
   if(index>=seats.length){
    flow.currentSeat=null;flow.stage="speech_complete";flow.deadline=0;
    events.push({audience:"host",event_type:"day_speech_complete",payload:{stage:"speech_complete"}});
    events.push({audience:"screen",event_type:"day_speech_complete",payload:{stage:"speech_complete"}});
   }else{
    flow.currentSeat=seats[index];flow.deadline=Date.now()+20000;flow.speakerDuration=20000;
    const speaker=players.find((p:any)=>p.seat===flow.currentSeat&&alive(p));
    events.push({audience:"host",event_type:"day_speaker_selected",payload:{seat:speaker?.seat,name:speaker?.name,index,total:seats.length}});
    events.push({audience:"screen",event_type:"day_speaker_selected",payload:{seat:speaker?.seat,name:speaker?.name,index,total:seats.length}});
   }
   result={...result,advanced:true,currentSeat:flow.currentSeat,stage:flow.stage};
  }else if(action==="submit_vote"){
   if(host)return out({error:"players_only"},403);
   const expected=e.phase==="runoff"?"runoff_vote":"vote";
   if(!["voting","runoff"].includes(e.phase)||String(b.kind||"")!==expected)return out({error:"not_voting_phase"},409);
   if(!alive(actor))return out({error:"player_eliminated"},403);
   const abstain=b.abstain===true,targetSeat=Number(b.targetSeat);
   let target=null;
   if(!abstain){
    target=players.find((p:any)=>alive(p)&&p.seat===targetSeat);
    if(!target||target.id===actor.id)return out({error:"invalid_vote_target"},400);
    if(e.phase==="runoff"&&!(e.runoffCandidates||[]).includes(targetSeat))return out({error:"target_not_in_runoff"},400);
   }
   const actions=Array.isArray(e.actions)?e.actions:[];
   if(["vote","runoff_vote"].includes(expected)&&e.dayFlow?.stage==="voting"&&Date.now()>=Number(e.dayFlow.deadline||0))return out({error:"voting_closed"},409);
   const previous=actions.find((a:any)=>a.playerId===actor.id&&a.kind===expected);
   e.actions=[...actions.filter((a:any)=>!(a.playerId===actor.id&&a.kind===expected)),{kind:expected,playerId:actor.id,target:abstain?null:targetSeat,abstain,updatedAt:new Date().toISOString()}];
   events.push({audience:"host",event_type:previous?"vote_changed":"vote_submitted",payload:{seat:actor.seat,kind:expected,targetSeat:abstain?null:targetSeat}});
   result={...result,submitted:true,updated:!!previous,abstain,targetSeat:abstain?null:targetSeat};
   const eligible=players.filter(alive).length,submitted=e.actions.filter((a:any)=>a.kind===expected).length;
   if(e.autoVote&&submitted>=eligible)result.allVotesSubmitted=true;
  }else if(action==="start_voting"){
   if(!host)return out({error:"host_only"},403);
   if(!["day","runoff"].includes(e.phase))return out({error:"not_day_or_runoff_phase"},409);
   const isRunoff=e.phase==="runoff";
   if(!isRunoff)e.phase="voting";
   const voteNow=Date.now();e.dayFlow={stage:"voting",deadline:voteNow+(isRunoff?10000:20000),startedAt:voteNow,runoff:isRunoff};
   e.actions=[];e.lastVoteResults=[];
   events.push({audience:"host",event_type:"voting_started",payload:{round:e.round,phase:e.phase}});
   
   result={...result,phase:"voting"};
  }else if(action==="resolve_vote"){
   if(!host)return out({error:"host_only"},403);
   if(!["voting","runoff"].includes(e.phase))return out({error:"not_voting_phase"},409);
   const phase=e.phase,kind=phase==="runoff"?"runoff_vote":"vote";
   const submissions=(e.actions||[]).filter((a:any)=>a.kind===kind);
   const eligible=players.filter(alive);
   const seen=new Set(submissions.map((a:any)=>a.playerId));
   for(const p of eligible)if(!seen.has(p.id))submissions.push({kind,playerId:p.id,target:null,abstain:true});
   const votes=submissions.filter((a:any)=>!a.abstain&&eligible.some((p:any)=>p.seat===Number(a.target)));
   const counts:Record<string,number>={};for(const v of votes)counts[String(v.target)]=(counts[String(v.target)]||0)+1;
   const vals=Object.values(counts),max=vals.length?Math.max(...vals):0;
   const tied=Object.keys(counts).filter(k=>counts[k]===max);
   const reveal=e.rules?.revealVotes===true;
   e.lastVoteResults=reveal?submissions.map((v:any)=>{const voter=players.find((p:any)=>p.id===v.playerId),t=players.find((p:any)=>p.seat===Number(v.target));return{seat:voter?.seat,target:v.abstain?null:Number(v.target),targetName:v.abstain?"弃票":t?.name||"玩家",abstain:!!v.abstain};}):[];
   e.actions=[];e.dayFlow=null;
   let deaths:any[]=[];
   if(!votes.length){
    e.publicEvents=[...(e.publicEvents||[]),submissions.length?"本轮所有投票均为弃票，无人出局":"本轮无人投票，无人出局"];
    e.runoffCandidates=[];
    const win=finishAfterDeaths(e,players,"day");
    result={...result,phase:e.phase,winner:win?.winner||null};
   }else if(tied.length>1){
    const mode=e.rules?.tieMode||"runoff";
    if(mode==="random"){
     const seat=Number(tied[crypto.getRandomValues(new Uint32Array(1))[0]%tied.length]);
     const p=players.find((x:any)=>x.seat===seat);if(p&&die(e,p,"平票后随机抽选放逐")){deaths.push(p);updates.push({id:p.id,is_alive:false});}
     e.runoffCandidates=[];
     const win=finishAfterDeaths(e,players,"day");
     result={...result,phase:e.phase,eliminatedSeat:seat,winner:win?.winner||null};
    }else if(mode==="no_kill"||phase==="runoff"){
     e.publicEvents=[...(e.publicEvents||[]),phase==="runoff"?"二次投票仍然平票，本轮无人出局":"投票平票，本轮无人出局"];
     e.runoffCandidates=[];
     const win=finishAfterDeaths(e,players,"day");
     result={...result,phase:e.phase,winner:win?.winner||null};
    }else{
     e.runoffCandidates=tied.map(Number);e.phase="runoff";const runoffNow=Date.now();e.dayFlow={stage:"voting",deadline:runoffNow+10000,startedAt:runoffNow,runoff:true};
     e.publicEvents=[...(e.publicEvents||[]),`出现平票，进入二次投票：${e.runoffCandidates.map((x:number)=>x+"号").join("、")}`];
     result={...result,phase:"runoff",runoffCandidates:e.runoffCandidates};
    }
   }else{
    const seat=Number(tied[0]),p=players.find((x:any)=>x.seat===seat);
    if(p&&die(e,p,"被投票放逐")){deaths.push(p);updates.push({id:p.id,is_alive:false});}
    e.runoffCandidates=[];
    const win=finishAfterDeaths(e,players,"day");
    result={...result,phase:e.phase,eliminatedSeat:seat,winner:win?.winner||null};
   }
   

   e.dayVoteHistory=Array.isArray(e.dayVoteHistory)?e.dayVoteHistory:[];
   const voterLabel=(id:string)=>{const p=players.find((x:any)=>x.id===id);return p?{playerId:p.id,seat:p.seat,name:p.name}:null;};
   const ballotRows=submissions.map((v:any)=>({voter:voterLabel(v.playerId),abstain:!!v.abstain,target:v.abstain?null:(()=>{const p=players.find((x:any)=>x.seat===Number(v.target));return p?{seat:p.seat,name:p.name}:null;})()}));
   const countRows=Object.entries(counts).map(([seat,count])=>{const p=players.find((x:any)=>x.seat===Number(seat));return{target:p?{seat:p.seat,name:p.name}:{seat:Number(seat),name:"未知玩家"},votes:count};});
   e.dayVoteHistory.push({round:e.round||1,ballot:phase==="runoff"?"第二轮复投":"第一轮投票",at:Date.now(),votes:ballotRows,counts:countRows,abstentions:ballotRows.filter((v:any)=>v.abstain).map((v:any)=>v.voter),tiedSeats:tied.length>1?tied.map(Number):[],resultPhase:e.phase,runoffStarted:e.phase==="runoff",eliminated:deaths.map((p:any)=>({seat:p.seat,name:p.name})),outcome:String(result.phase||e.phase),eliminatedSeat:result.eliminatedSeat??null});
   events.push({audience:"host",event_type:"vote_resolved",payload:{phase:e.phase,result,eliminated:deaths.map((p:any)=>({seat:p.seat,name:p.name})),voteReveal:e.lastVoteResults}});
  }else if(action==="start_next_night"){
   if(!host)return out({error:"host_only"},403);
   if(e.phase!=="day")return out({error:"not_day_phase"},409);
   e.pendingHunters=Array.isArray(e.pendingHunters)?e.pendingHunters:[];
   if(e.pendingHunters.length)return out({error:"hunter_action_pending"},409);
   const latest=e.dayVoteHistory?.[e.dayVoteHistory.length-1];
   if(!latest||Number(latest.round)!==Number(e.round||1))return out({error:"day_vote_not_resolved"},409);
   finishAfterDeaths(e,players,"night");
   e.dayFlow=null;
   events.push({audience:"host",event_type:"next_night_started",payload:{round:e.round,nightQueue:e.nightQueue}});
   events.push({audience:"screen",event_type:"night_started",payload:{round:e.round}});
   result={...result,phase:e.phase,round:e.round,nightQueue:e.nightQueue||[],winner:e.winner||null};
  }else if(action==="force_skip_hunters"){
   if(!host)return out({error:"host_only"},403);
   if(e.phase!=="hunter"||!Array.isArray(e.pendingHunters)||!e.pendingHunters.length)return out({error:"no_pending_hunter_action"},409);
   const skipped=[...e.pendingHunters];
   e.hunterHistory=Array.isArray(e.hunterHistory)?e.hunterHistory:[];
   for(const hunterSeat of skipped)e.hunterHistory.push({round:e.round,hunterSeat,targetSeat:null,action:"forced_skip"});
   e.pendingHunters=[];
   delete e.hunterTurnDeadline;delete e.hunterIntroDeadline;
   const resume=e.resumePhase||"day",win=finishAfterDeaths(e,players,resume);
   events.push({audience:"host",event_type:"hunter_forced_skipped",payload:{hunterSeats:skipped,phase:e.phase,winner:win?.winner||null}});
   events.push({audience:"screen",event_type:"hunter_phase_skipped",payload:{phase:e.phase}});
   result={...result,phase:e.phase,skippedHunterSeats:skipped,winner:win?.winner||null};
  }else if(action==="hunter_shot"||action==="hunter_pass"){
   if(host||!actor)return out({error:"players_only"},403);
   if(e.phase!=="hunter"||e.pendingHunters?.[0]!==actor.seat||actor.role!=="hunter"||alive(actor))return out({error:"not_your_hunter_turn"},409);
   if(Date.now()<Number(e.hunterIntroDeadline||0))return out({error:"hunter_intro_not_expired"},409);
   if(Date.now()>=Number(e.hunterTurnDeadline||0)&&action==="hunter_shot")return out({error:"hunter_turn_expired"},409);
   let target=null;
   if(action==="hunter_shot"){
    const seat=Number(b.targetSeat);target=players.find((p:any)=>alive(p)&&p.seat===seat);
    if(!target||target.id===actor.id)return out({error:"invalid_hunter_target"},400);
    if(die(e,target,"被夜行者开枪带走"))updates.push({id:target.id,is_alive:false});
    e.hunterHistory=Array.isArray(e.hunterHistory)?e.hunterHistory:[];e.hunterHistory.push({round:e.round,hunterSeat:actor.seat,targetSeat:target.seat,action:"shot"});
    events.push({audience:"host",event_type:"hunter_shot",payload:{hunterSeat:actor.seat,targetSeat:target.seat}});
   }else{
    e.hunterHistory=Array.isArray(e.hunterHistory)?e.hunterHistory:[];e.hunterHistory.push({round:e.round,hunterSeat:actor.seat,targetSeat:null,action:"pass"});
    events.push({audience:"host",event_type:"hunter_passed",payload:{hunterSeat:actor.seat}});
   }
   e.pendingHunters.shift();
   let win=null;
   if(e.pendingHunters.length){e.phase="hunter";e.hunterIntroDeadline=Date.now()+3000;e.hunterTurnDeadline=Date.now()+13000;}
   else{delete e.hunterTurnDeadline;delete e.hunterIntroDeadline;win=finishAfterDeaths(e,players,e.resumePhase||"day");}
   result={...result,phase:e.phase,targetSeat:target?.seat||null,winner:win?.winner||null};
   
  }else if(action==="submit_last_words"){
   if(host||!actor)return out({error:"players_only"},403);
   return out({error:"last_words_disabled"},403);
   if(alive(actor)||actor.lastWords||actor.privateState?.lastWords)return out({error:"last_words_not_allowed"},409);
   const text=String(b.text||"").trim();
   if(!text||[...text].length>240)return out({error:"invalid_last_words"},400);
   actor.lastWords=text;
   updates.push({id:actor.id,private_state:{...(actor.private_state||{}),lastWords:text}});
   events.push({audience:"host",event_type:"last_words_submitted",payload:{seat:actor.seat,name:actor.name,text}});
   events.push({audience:"screen",event_type:"last_words_notice",payload:{seat:actor.seat,name:actor.name}});
   result={...result,submitted:true};
  }else return out({error:"unsupported_action"},400);

  e.status=e.status||r.status;
  const status=e.status,phase=e.phase;
  const publicPlayers=players.map((p:any)=>({id:p.id,seat:p.seat,name:p.name,alive:alive(p),online:p.online}));
  const publicState={...(r.public_state||{}),specialCardsEnabled:!!r.special_cards_enabled,status,phase,round:e.round,dayFlow:e.dayFlow||null,dayReactions:(e.dayReactions||[]).slice(-60),players:publicPlayers,events:(e.publicEvents||[]).slice(-8),winner:status==="ended"?e.winner:null,winReason:status==="ended"?e.winReason:null,runoffCandidates:phase==="runoff"?(e.runoffCandidates||[]):[]};
  const hostState={...(r.host_state||{}),room:{...(r.host_state?.room||{}),status,phase,round:e.round},screenScene:status==="ended"?"victory":(r.host_state||{}).screenScene,screenTitle:status==="ended"?"本局胜利":(r.host_state||{}).screenTitle,screenMessage:status==="ended"?(e.winReason||((e.winner||"好人阵营")+"获胜！")):(r.host_state||{}).screenMessage,players:players.map((p:any)=>({...p,roleName:roleName[p.role]})),actions:e.actions||[],pendingHunterSeat:e.pendingHunters?.[0]||null,runoffCandidates:e.runoffCandidates||[],lastVoteResults:e.lastVoteResults||[],winner:e.winner||null,winReason:e.winReason||null};
  const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:publicState,p_host_state:hostState,p_status:status,p_phase:phase,p_player_updates:updates,p_events:events});
  if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
   if(host){const {error:logError}=await db.from("ww_host_action_logs").insert({room_id:r.id,host_session_id:hostAuth?.sessionId||null,actor_slot:hostAuth?.slot||1,actor_label:"主持端 "+(hostAuth?.slot||1),action,target:b.seat??b.targetSeat??null,result:"success",details:{phaseBefore:r.phase,phaseAfter:phase}});if(logError)throw logError;}
  if(status==="ended"){
   const {data:activeMatch,error:matchReadError}=await db.from("ww_awakening_matches").select("id,match_number").eq("room_id",r.id).eq("status","active").maybeSingle();
   if(matchReadError)throw matchReadError;
   if(activeMatch){
    const endedAt=new Date().toISOString();
    const {error:matchEndError}=await db.from("ww_awakening_matches").update({status:"ended",ended_at:endedAt}).eq("id",activeMatch.id).eq("status","active");
    if(matchEndError)throw matchEndError;
    const {error:matchLogError}=await db.from("ww_awakening_event_logs").insert({match_id:activeMatch.id,room_id:r.id,room_code_snapshot:code,actor_type:"system",actor_label:"系统",event_type:"match_ended",payload:{matchNumber:activeMatch.match_number,roomStatus:"ended",source:"game_victory",endedAt}});
    if(matchLogError)throw matchLogError;
   }
  }
  return out({...result,version:v});
 }catch(err){console.error("acho-werewolf-day",err);return out({error:"internal_error"},500);}
});