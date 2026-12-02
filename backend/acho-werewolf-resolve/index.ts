import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json"}});
const hash=async(s:string)=>{const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("")};
const eq=(a:string,b:string)=>a.length===b.length&&[...a].reduce((n,c,i)=>n|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;
const alive=(p:any)=>p?.alive!==false;
function victory(players:any[],rules:any){
 const living=players.filter(alive),wolves=living.filter(p=>p.role==="wolf").length,good=living.length-wolves;
 const villagers=living.filter(p=>p.role==="villager").length,gods=living.filter(p=>["seer","witch","hunter"].includes(p.role)).length;
 const mode=rules?.victoryMode||"parity";
 if(!wolves)return {winner:"好人阵营",reason:"所有噬夜者已出局，好人阵营获胜！"};
 if(mode==="parity"&&wolves>=good)return {winner:"狼人阵营",reason:"噬夜者数量达到或超过好人，噬夜者阵营获胜！"};
 if(mode==="city"&&good===0)return {winner:"狼人阵营",reason:"所有好人均已出局，噬夜者阵营获胜！"};
 if(mode==="edge"&&villagers===0)return {winner:"狼人阵营",reason:"所有平民均已出局，噬夜者屠边获胜！"};
 if(mode==="edge"&&gods===0)return {winner:"狼人阵营",reason:"所有神职均已出局，噬夜者屠边获胜！"};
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
  const b=await req.json(),code=String(b.roomCode||""),token=String(b.hostToken||"");
  if(!/^[A-Z0-9]{4,12}$/.test(code)||!token)return out({error:"missing_credentials"},400);
  const {data:r,error:re}=await db.from("ww_rooms").select("*").eq("room_code",code.toUpperCase()).is("deleted_at",null).maybeSingle();
  if(re)throw re;if(!r||(r.status!=="in_game"&&new Date(r.expires_at).getTime()<=Date.now()))return out({error:"room_not_found_or_expired"},404);
  if(r.status==="waiting"){
   const {error:touchError}=await db.from("ww_rooms").update({expires_at:new Date(Date.now()+24*60*60*1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",r.id);
   if(touchError)throw touchError;
  }
  const hostAuth=await authenticateHostSession(r.id,token,String(r.host_token_hash||""));if(!hostAuth)return out({error:"invalid_host_token"},403);
  if(r.status!=="in_game"||r.phase!=="night")return out({error:"not_in_night_phase"},409);
  const e=structuredClone(r.engine_state||{});
  // 主持人可强制结算：保留已写入 actions 的行动，跳过尚未提交行动的当前职业及后续职业。\n  e.nightComplete=true;e.activeRole=null;
  const players=Array.isArray(e.players)?e.players:[];
  const actions=Array.isArray(e.actions)?e.actions:[];
  e.seerHistory=Array.isArray(e.seerHistory)?e.seerHistory:[];
  e.witchHistory=Array.isArray(e.witchHistory)?e.witchHistory:[];
  e.seerHistory.push(...actions.filter((a:any)=>a.type==="seer_check"));
  e.witchHistory.push(...actions.filter((a:any)=>a.type==="witch_save"||a.type==="witch_poison"));
  const wolves=players.filter((p:any)=>alive(p)&&p.role==="wolf");
  const voteType=e.wolfVoteFinalType||(e.wolfRunoff?"wolf_runoff_vote":"wolf_vote");
  const wolfVotes=actions.filter((a:any)=>a.type===voteType&&wolves.some((p:any)=>p.id===a.playerId)&&players.some((p:any)=>p.id===a.targetPlayerId&&alive(p)));
  const counts:Record<string,number>={};
  for(const a of wolfVotes)counts[a.targetPlayerId]=(counts[a.targetPlayerId]||0)+1;
  const values=Object.values(counts),max=values.length?Math.max(...values):0;
  const leaders=Object.keys(counts).filter(id=>counts[id]===max);
  const wolfTied=max>0&&leaders.length>1;
  const wolfTargetId=!wolfTied&&max>0?leaders[0]:null;
  const save=actions.find((a:any)=>a.type==="witch_save");
  const poison=actions.find((a:any)=>a.type==="witch_poison");
  const deaths:{id:string;reason:string}[]=[];
  if(wolfTied)e.publicEvents=[...(e.publicEvents||[]),e.wolfRunoff?"噬夜者第二轮袭击仍平票，今晚无人被袭击":"噬夜者袭击投票平票，今晚无人被袭击"].slice(-30);
  if(wolfTargetId&&!save)deaths.push({id:wolfTargetId,reason:"昨夜出局"});
  if(poison?.targetPlayerId&&!deaths.some(d=>d.id===poison.targetPlayerId)&&players.some((p:any)=>p.id===poison.targetPlayerId&&alive(p)))
    deaths.push({id:poison.targetPlayerId,reason:"昨夜中毒出局"});
  const pendingHunters=Array.isArray(e.pendingHunters)?e.pendingHunters:[];
  const updates:any[]=[];
  const publicEvents:string[]=[];
  for(const d of deaths){
   const p=players.find((x:any)=>x.id===d.id);
   if(!p||!alive(p))continue;
   p.alive=false;
   const dbp={player_id:p.id,is_alive:false};
   updates.push(dbp);
   publicEvents.push(d.reason);
   if(p.role==="hunter"&&(d.reason!=="昨夜中毒出局"||(e.rules||{}).hunterPoisonShot===true))pendingHunters.push(p.seat);
  }
  if(!deaths.length)publicEvents.push("昨夜是平安夜");
  e.lastNight={wolfTargetId,witchSave:!!save,poisonTargetId:poison?.targetPlayerId||null,deaths:deaths.map(d=>({playerId:d.id,reason:d.reason})),wolfTied};
  const playerLabel=(id:string)=>{const p=players.find((x:any)=>x.id===id);return p?{playerId:p.id,seat:p.seat,name:p.name}:null;};
  const seerChecks=actions.filter((a:any)=>a.type==="seer_check").map((a:any)=>{const target=players.find((p:any)=>p.id===a.targetPlayerId);return{seer:playerLabel(a.playerId),target:playerLabel(a.targetPlayerId),result:target?(target.role==="wolf"?"噬夜者":"好人"):"目标不存在"};});
  const wolfVoteRows=actions.filter((a:any)=>["wolf_vote","wolf_runoff_vote"].includes(a.type)&&wolves.some((p:any)=>p.id===a.playerId)).map((a:any)=>({roundType:a.type==="wolf_runoff_vote"?"第二轮":"第一轮",voter:playerLabel(a.playerId),target:playerLabel(a.targetPlayerId)}));
  const countRows=Object.entries(counts).map(([id,count])=>({target:playerLabel(id),votes:count}));
  const witchActions=actions.filter((a:any)=>["witch_save","witch_poison"].includes(a.type)).map((a:any)=>({action:a.type==="witch_save"?"解药":"毒药",target:playerLabel(a.targetPlayerId)}));
  e.nightHistory=Array.isArray(e.nightHistory)?e.nightHistory:[];
  e.nightHistory.push({round:e.round||1,at:Date.now(),wolfVotes:wolfVoteRows,wolfCounts:countRows,wolfTied,wolfTieTargets:leaders.map(playerLabel).filter(Boolean),wolfFinalTarget:playerLabel(wolfTargetId),witchActions,seerChecks,deathResults:deaths.map(d=>({target:playerLabel(d.id),reason:d.reason}))});

  e.actions=[];e.activeRole=null;e.nightComplete=false;e.pendingHunters=pendingHunters;e.wolfRunoff=false;e.wolfRunoffCandidates=[];e.wolfRunoffDeadline=null;e.wolfTurnDeadline=null;e.wolfVoteFinalType=null;
  e.publicEvents=[...(e.publicEvents||[]),...publicEvents].slice(-30);
  let status="in_game",phase="day",winner=null,winReason=null;
  if(pendingHunters.length){phase="hunter";e.resumePhase="day";}
  else{
   const result=victory(players,e.rules);
   if(result){status="ended";phase="ended";winner=result.winner;winReason=result.reason;e.winner=winner;e.winReason=winReason;}
  }
  e.status=status;e.phase=phase;
  const hostPlayers=players.map((p:any)=>({...p,roleName:({villager:"平民",wolf:"噬夜者",witch:"秘药师",hunter:"夜行者",seer:"言灵师"} as any)[p.role]}));
  const hostState={...(r.host_state||{}),screenControlMode:"auto",screenScene:phase==="hunter"?"elimination":"day",screenTitle:phase==="hunter"?"玩家出局":"天亮了",screenMessage:phase==="hunter"?"夜晚结算完成，等待夜行者反击":"天亮了，请存活玩家开始发言",room:{...(r.host_state?.room||{}),status,phase,round:e.round},screenScene:status==="ended"?"victory":phase==="hunter"?"elimination":"day",screenTitle:status==="ended"?"本局胜利":phase==="hunter"?"玩家出局":"天亮了",screenMessage:status==="ended"?(winReason||((winner||"好人阵营")+"获胜！")):phase==="hunter"?"夜晚结算完成，等待夜行者反击":"天亮了，请存活玩家开始发言",players:hostPlayers,actions:[],activeRole:null,nightComplete:false,pendingHunterSeat:pendingHunters[0]||null,lastNight:e.lastNight,winner,winReason};
  const publicState={...(r.public_state||{}),status,phase,round:e.round,players:players.map((p:any)=>({id:p.id,seat:p.seat,name:p.name,alive:alive(p),online:p.online})),events:[...(r.public_state?.events||[]),"夜间结算完成"].slice(-30),winner,winReason};
  const events=[
   {audience:"host",event_type:"night_resolved",payload:{phase,status,deaths:deaths.map(d=>({playerId:d.id,reason:d.reason})),wolfTargetId,witchSaved:!!save,poisonTargetId:poison?.targetPlayerId||null,pendingHunterSeat:pendingHunters[0]||null,winner,winReason}},
   ];
  const {data:v,error:ce}=await db.rpc("ww_commit_game_state",{p_room_id:r.id,p_expected_version:r.version,p_engine_state:e,p_public_state:publicState,p_host_state:hostState,p_status:status,p_phase:phase,p_player_updates:updates,p_events:events});
  if(ce){if(ce.code==="40001")return out({error:"state_conflict_retry"},409);throw ce;}
   const {error:logError}=await db.from("ww_host_action_logs").insert({room_id:r.id,host_session_id:hostAuth.sessionId,actor_slot:hostAuth.slot,actor_label:"主持端 "+hostAuth.slot,action:"resolve_night",result:"success",details:{phaseBefore:r.phase,phaseAfter:phase,deathCount:deaths.length}});if(logError)throw logError;
  return out({ok:true,version:v,status,phase,deathCount:deaths.length,pendingHunterSeat:pendingHunters[0]||null,winner,winReason});
 }catch(err){console.error("acho-werewolf-resolve-night",err);return out({error:"internal_error"},500);}
});