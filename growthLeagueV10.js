'use strict';
const crypto = require('node:crypto');
const tiers = ['Seed', 'Sprout', 'Bloom', 'Canopy', 'Aurora'];
const rules = {dailyRecord:10, sharedRecord:10, task:5, dailyTaskLimit:3, dailyMax:35, goalRateMax:10, automatic:true};
const schema = `
CREATE TABLE IF NOT EXISTS growth_v10_members (
 id BIGSERIAL PRIMARY KEY,
 mode TEXT NOT NULL CHECK (mode IN ('account','device')),
 actor_id TEXT NOT NULL,
 account_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
 credential_hash TEXT,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 tier INTEGER NOT NULL DEFAULT 0 CHECK(tier BETWEEN 0 AND 4),
 week DATE NOT NULL,
 joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(mode,actor_id),
 CHECK ((mode='account' AND account_id IS NOT NULL AND credential_hash IS NULL) OR
        (mode='device' AND account_id IS NULL AND credential_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS growth_v10_week_idx ON growth_v10_members(mode,week,tier) WHERE active;
CREATE TABLE IF NOT EXISTS growth_v10_daily (
 member_id BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 day DATE NOT NULL,
 task_count INTEGER NOT NULL CHECK(task_count BETWEEN 0 AND 3),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(member_id,day)
);
CREATE TABLE IF NOT EXISTS growth_v11_auto (
 member_id BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 day DATE NOT NULL, task_count INTEGER NOT NULL CHECK(task_count BETWEEN 0 AND 3),
 goal_rate INTEGER CHECK(goal_rate BETWEEN 0 AND 100), logged BOOLEAN NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(member_id,day)
);
CREATE TABLE IF NOT EXISTS growth_v10_history (
 member_id BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 week DATE NOT NULL,
 tier INTEGER NOT NULL,
 next_tier INTEGER NOT NULL,
 points INTEGER NOT NULL,
 rank INTEGER NOT NULL,
 PRIMARY KEY(member_id,week)
);
CREATE TABLE IF NOT EXISTS growth_v12_codes (
 member_id BIGINT PRIMARY KEY REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 code TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS growth_v12_challenges (
 id BIGSERIAL PRIMARY KEY,
 sender BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 recipient BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 week DATE NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','cancelled')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 CHECK(sender<>recipient)
);
CREATE UNIQUE INDEX IF NOT EXISTS growth_v12_challenge_pair ON growth_v12_challenges(week,least(sender,recipient),greatest(sender,recipient));
CREATE TABLE IF NOT EXISTS growth_v12_cheers (
 sender BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 recipient BIGINT NOT NULL REFERENCES growth_v10_members(id) ON DELETE CASCADE,
 event_id BIGINT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(sender,event_id), CHECK(sender<>recipient)
);
CREATE INDEX IF NOT EXISTS growth_v12_cheers_recipient ON growth_v12_cheers(recipient,created_at);
CREATE INDEX IF NOT EXISTS growth_v10_contrib_score_idx ON shared_goal_contributions(user_id,created_at);
CREATE INDEX IF NOT EXISTS growth_v10_tasks_score_idx ON shared_goal_task_completions(user_id,created_at);
`;
function standings(members) {
 const sorted = [...members].sort((a,b)=>b.points-a.points || String(a.id).localeCompare(String(b.id),'en',{numeric:true}));
 const n=sorted.length, up=n>=5?Math.max(1,Math.round(n*.20)):0, down=n>=5?Math.max(1,Math.round(n*.15)):0;
 const out=[];
 for(let start=0;start<n;) {
  let end=start+1; while(end<n && sorted[end].points===sorted[start].points) end++;
  const shift=end<=up && sorted[start].points>0?1:start>=n-down && sorted[0].points>0?-1:0;
  for(const m of sorted.slice(start,end)) out.push({...m,rank:start+1,nextTier:Math.max(0,Math.min(4,m.tier+shift))});
  start=end;
 }
 return out;
}
function hash(s){return crypto.createHash('sha256').update(s).digest('hex');}
function fail(status,ja,en){const e=new Error(en);e.status=status;e.ja=ja;throw e;}
function validCredential(v){return typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);}
function clockSQL(){return `SELECT statement_timestamp() AS now,
 to_char(date_trunc('week',statement_timestamp() AT TIME ZONE 'Asia/Tokyo'),'YYYY-MM-DD') AS week,
 to_char(statement_timestamp() AT TIME ZONE 'Asia/Tokyo','YYYY-MM-DD') AS day,
 (date_trunc('week',statement_timestamp() AT TIME ZONE 'Asia/Tokyo')+interval '7 days') AT TIME ZONE 'Asia/Tokyo' AS end`;}
// Only counts server-timestamped records. Self-reported task counts are capped, not verified achievements.
async function scores(client,mode,week){
 const {rows}=await client.query(`WITH members AS (
 SELECT * FROM growth_v10_members WHERE active AND mode=$1 AND week=$2::date
 ), events AS (
 SELECT m.id AS member_id,c.created_at,NULL::bigint AS task_id,0 AS reported,true AS logged
 FROM members m JOIN shared_goal_contributions c ON c.user_id=m.actor_id AND c.created_at>=m.joined_at
 WHERE c.created_at>=($2::date::timestamp AT TIME ZONE 'Asia/Tokyo') AND c.created_at<(($2::date+7)::timestamp AT TIME ZONE 'Asia/Tokyo')
 UNION ALL
 SELECT m.id,c.created_at,c.task_id,0,false FROM members m JOIN shared_goal_task_completions c ON c.user_id=m.actor_id AND c.created_at>=m.joined_at
 WHERE c.created_at>=($2::date::timestamp AT TIME ZONE 'Asia/Tokyo') AND c.created_at<(($2::date+7)::timestamp AT TIME ZONE 'Asia/Tokyo')
 UNION ALL
 SELECT m.id,d.created_at,NULL::bigint,d.task_count,true FROM members m JOIN growth_v10_daily d ON d.member_id=m.id
 WHERE d.day>=$2::date AND d.day<$2::date+7 AND d.created_at>=m.joined_at

 UNION ALL
 SELECT m.id,a.created_at,NULL::bigint,a.task_count,a.logged FROM members m JOIN growth_v11_auto a ON a.member_id=m.id
 WHERE a.day>=$2::date AND a.day<$2::date+7 AND a.created_at>=m.joined_at
 ), daily AS (
 SELECT member_id,(created_at AT TIME ZONE 'Asia/Tokyo')::date AS day,
 ((CASE WHEN bool_or(logged) THEN 10 ELSE 0 END)+least(3,greatest(count(DISTINCT task_id),max(reported)))*5)::int AS points
 FROM events GROUP BY member_id,day
 ), daily_points AS (
 SELECT member_id,sum(points)::int AS points FROM daily GROUP BY member_id
 ), auto_points AS (
 SELECT a.member_id,sum(floor(coalesce(a.goal_rate,0)/10.0))::int AS points
 FROM growth_v11_auto a JOIN members m ON m.id=a.member_id
 WHERE a.day>=$2::date AND a.day<$2::date+7 AND a.created_at>=m.joined_at
 GROUP BY a.member_id
 ) SELECT m.id,m.tier,p.display_name AS name,p.avatar_color AS avatar_color,
 (coalesce(d.points,0)+coalesce(a.points,0))::int AS points
 FROM members m LEFT JOIN daily_points d ON d.member_id=m.id
 LEFT JOIN auto_points a ON a.member_id=m.id
 LEFT JOIN online_profiles p ON p.user_id=m.actor_id`,[mode,week]);
 return rows;
}
async function settle(client,mode,currentWeek){
 for(;;){
  const {rows:[oldest]}=await client.query("SELECT to_char(min(week),'YYYY-MM-DD') AS week FROM growth_v10_members WHERE active AND mode=$1 AND week<$2::date",[mode,currentWeek]);
  if(!oldest.week)return;
  const members=await scores(client,mode,oldest.week);
  for(let tier=0;tier<tiers.length;tier++)for(const row of standings(members.filter(m=>m.tier===tier))){
   await client.query(`INSERT INTO growth_v10_history(member_id,week,tier,next_tier,points,rank) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[row.id,oldest.week,row.tier,row.nextTier,row.points,row.rank]);
   await client.query('UPDATE growth_v10_members SET tier=$1,week=$2::date+7 WHERE id=$3',[row.nextTier,oldest.week,row.id]);
  }
 }
}
// Challenge participants explicitly accept sharing only the count of active days.
// No challenge or cheer ever affects league XP. Keep public event visibility checks server-side.
function displayName(name,id){return (typeof name==='string'&&name.trim()&&!/[\r\n@]|https?:|\d{7,}/i.test(name)?name.trim().slice(0,40):null)||`Grower ${hash('growth-public:'+id).slice(0,5).toUpperCase()}`;}
async function socialState(client,me,clock){
 await client.query('INSERT INTO growth_v12_codes(member_id,code) VALUES($1,$2) ON CONFLICT(member_id) DO NOTHING',[me.id,crypto.randomBytes(16).toString('hex')]);
 const {rows:[code]}=await client.query('SELECT code FROM growth_v12_codes WHERE member_id=$1',[me.id]);
 const {rows:challenges}=await client.query(`SELECT c.id::text,c.status,(c.sender=$1) AS outgoing,m.id AS partner_id,m.active AS partner_active,p.display_name AS name,
  (SELECT count(*)::int FROM growth_v11_auto a WHERE a.member_id=$1 AND a.day>=c.week AND a.day<c.week+7 AND a.logged) AS mine,
  CASE WHEN c.status='accepted' AND m.active THEN (SELECT count(*)::int FROM growth_v11_auto a WHERE a.member_id=m.id AND a.day>=c.week AND a.day<c.week+7 AND a.logged) ELSE NULL END AS theirs
  FROM growth_v12_challenges c JOIN growth_v10_members m ON m.id=CASE WHEN c.sender=$1 THEN c.recipient ELSE c.sender END
  LEFT JOIN online_profiles p ON p.user_id=m.actor_id WHERE (c.sender=$1 OR c.recipient=$1) AND c.week=$2::date AND c.status IN ('pending','accepted') AND m.active ORDER BY c.created_at DESC LIMIT 10`,[me.id,clock.week]);
 const {rows:[exists]}=await client.query("SELECT to_regclass('activity_events') IS NOT NULL AS present");
 let cheers=0;if(exists.present){const {rows:[r]}=await client.query(`SELECT count(*)::int AS n FROM growth_v12_cheers c JOIN activity_events a ON a.id=c.event_id JOIN online_profiles p ON p.user_id=a.owner_user_id AND p.activity_public=true JOIN growth_v10_members sender ON sender.id=c.sender AND sender.active WHERE c.recipient=$1 AND a.owner_user_id=$2 AND NOT a.hidden AND a.created_at>now()-interval '7 days'`,[me.id,me.actor_id]);cheers=r.n;}
 const {rows:[b]}=await client.query('SELECT greatest($2::int,coalesce(max(greatest(tier,next_tier)),0)) AS highest FROM growth_v10_history WHERE member_id=$1',[me.id,me.tier]);
 return {code:code.code,cheers,earnedTiers:tiers.slice(0,b.highest+1),challenges:challenges.map(c=>({id:c.id,status:c.status,outgoing:c.outgoing,name:displayName(c.name,c.partner_id),partnerPublicId:c.status==='accepted'?hash('growth-public:'+c.partner_id).slice(0,16):null,myDays:c.mine,partnerDays:c.theirs,targetDays:4}))};
}
async function socialAction(client,me,clock,action,value){
 if(!me?.active)fail(403,'リーグに参加してください。','Join the league first.');
 if(action==='rotate'){await client.query('INSERT INTO growth_v12_codes(member_id,code) VALUES($1,$2) ON CONFLICT(member_id) DO UPDATE SET code=excluded.code',[me.id,crypto.randomBytes(16).toString('hex')]);return;}
 if(action==='invite'){
  const {rows:[target]}=value.code?await client.query('SELECT m.id FROM growth_v12_codes c JOIN growth_v10_members m ON m.id=c.member_id WHERE c.code=$1 AND m.mode=$2 AND m.active',[value.code,me.mode]):await client.query(`SELECT id FROM growth_v10_members WHERE active AND mode=$1 AND tier=$2 AND week=$3::date AND left(encode(sha256(('growth-public:' || id::text)::bytea),'hex'),16)=$4`,[me.mode,me.tier,clock.week,value.id]);
  if(!target||String(target.id)===String(me.id))fail(404,'招待先が見つかりません。','Partner not found.');
  const {rows:[existing]}=await client.query('SELECT id FROM growth_v12_challenges WHERE week=$1::date AND least(sender,recipient)=least($2::bigint,$3::bigint) AND greatest(sender,recipient)=greatest($2::bigint,$3::bigint)',[clock.week,me.id,target.id]);
  if(existing)fail(409,'今週はすでにこの相手に招待済みです。','A challenge already exists for this pair this week.');
  const {rows:[limit]}=await client.query(`SELECT count(*)::int AS n FROM growth_v12_challenges WHERE week=$1::date AND (sender=$2 OR recipient=$2) AND status IN ('pending','accepted')`,[clock.week,target.id]);
  const {rows:[sent]}=await client.query(`SELECT count(*)::int AS n FROM growth_v12_challenges WHERE week=$1::date AND sender=$2`,[clock.week,me.id]);
  if(limit.n>=3||sent.n>=3)fail(429,'今週の招待上限です。','Weekly invitation limit reached.');
  await client.query('INSERT INTO growth_v12_challenges(sender,recipient,week) VALUES($1,$2,$3)',[me.id,target.id,clock.week]);return;
 }
 if(action==='respond'){
  const {rows:[c]}=await client.query('SELECT * FROM growth_v12_challenges WHERE id=$1 AND week=$2::date AND (sender=$3 OR recipient=$3)',[value.id,clock.week,me.id]);
  if(!c)fail(404,'チャレンジが見つかりません。','Challenge not found.');
  const incoming=String(c.recipient)===String(me.id);
  if(value.status==='accepted'||value.status==='declined'){
   if(!incoming||c.status!=='pending')fail(409,'この招待は操作できません。','Invitation cannot be changed.');
   if(value.status==='accepted'){const {rows:[partner]}=await client.query('SELECT active FROM growth_v10_members WHERE id=$1',[c.sender]);if(!partner?.active)fail(409,'相手は参加していません。','Partner is no longer enrolled.');}
  }else if(!['pending','accepted'].includes(c.status))fail(409,'終了済みです。','Challenge already closed.');
  await client.query('UPDATE growth_v12_challenges SET status=$1 WHERE id=$2',[value.status,c.id]);return;
 }
 if(action==='cheer'){
  const {rows:[target]}=await client.query(`SELECT m.id FROM growth_v10_members m JOIN online_profiles p ON p.user_id=m.actor_id AND p.activity_public=true JOIN activity_events a ON a.owner_user_id=m.actor_id AND NOT a.hidden WHERE m.active AND m.mode=$1 AND m.week=$2::date AND (m.tier=$3 OR EXISTS(SELECT 1 FROM growth_v12_challenges c WHERE c.week=$2::date AND c.status='accepted' AND ((c.sender=$6 AND c.recipient=m.id) OR (c.recipient=$6 AND c.sender=m.id)))) AND left(encode(sha256(('growth-public:' || m.id::text)::bytea),'hex'),16)=$4 AND a.id=$5 AND a.created_at>now()-interval '7 days'`,[me.mode,clock.week,me.tier,value.id,value.event,me.id]);
  if(!target||String(target.id)===String(me.id))fail(404,'公開活動が見つかりません。','Public activity not found.');
  const {rows:[count]}=await client.query("SELECT count(*)::int AS n FROM growth_v12_cheers WHERE sender=$1 AND created_at>=now()-interval '24 hours'",[me.id]);
  if(count.n>=20)fail(429,'今日の応援上限です。','Daily cheer limit reached.');
  await client.query('INSERT INTO growth_v12_cheers(sender,recipient,event_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[me.id,target.id,value.event]);return;
 }
}
function empty(clock,extra={}){return {available:true,enrolled:false,serverTime:clock.now,weekStart:clock.week,weekEnd:clock.end,tier:null,promotionCutoff:null,demotionCutoff:null,participants:0,rows:[],myRank:null,myPoints:null,todayLogged:false,todayTasks:0,bestPoints:0,lastWeek:null,pointsRules:rules,...extra};}
async function weekly(pool,identity,action='get',value){
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(149583902)');
  const {rows:[clock]}=await client.query(clockSQL());
  const {mode,actorId,credential}=identity;
  if(mode==='account'){
   const exists=await client.query('SELECT 1 FROM users WHERE id=$1',[actorId]);
   if(!exists.rowCount)fail(401,'再ログインしてください。','Sign in again.');
  }
  let {rows:[me]}=await client.query('SELECT * FROM growth_v10_members WHERE mode=$1 AND actor_id=$2',[mode,actorId]);
  if(me && mode==='device' && (!validCredential(credential)||me.credential_hash!==hash(credential)))fail(409,'この端末のリーグ認証情報がありません。以前の端末で確認してください。','League credentials are missing or do not match this device.');
  await settle(client,mode,clock.week);
  if(me){({rows:[me]}=await client.query('SELECT * FROM growth_v10_members WHERE id=$1',[me.id]));}
  if(action==='join'){
   if(mode==='device'&&!validCredential(credential))fail(400,'リーグの認証情報が必要です。','League credentials required.');
   const result=await client.query(`INSERT INTO growth_v10_members(mode,actor_id,account_id,credential_hash,week,joined_at)
     VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(mode,actor_id) DO UPDATE SET active=true,
     joined_at=CASE WHEN growth_v10_members.week=excluded.week THEN growth_v10_members.joined_at ELSE excluded.joined_at END,
     week=excluded.week RETURNING *`,[mode,actorId,mode==='account'?actorId:null,mode==='device'?hash(credential):null,clock.week,clock.now]);
   me=result.rows[0];
  }else if(action==='leave'&&me){await client.query('UPDATE growth_v10_members SET active=false WHERE id=$1',[me.id]);me.active=false;await client.query("UPDATE growth_v12_challenges SET status='cancelled' WHERE (sender=$1 OR recipient=$1) AND status IN ('pending','accepted')",[me.id]);}
  else if(action==='delete'&&me){await client.query('DELETE FROM growth_v10_members WHERE id=$1',[me.id]);me=null;}
   else if(action==='sync'){
   if(!me?.active){await client.query('COMMIT');return empty(clock);}
   if(value.day===clock.day){
    await client.query(`INSERT INTO growth_v11_auto(member_id,day,task_count,goal_rate,logged,created_at) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(member_id,day) DO UPDATE SET task_count=excluded.task_count,goal_rate=excluded.goal_rate,logged=excluded.logged`,[me.id,clock.day,value.tasks,value.logged?value.goalRate:0,value.logged,clock.now]);
   }
  }else if(['rotate','invite','respond','cheer'].includes(action)){await socialAction(client,me,clock,action,value);
  }else if(action==='player'){
   if(!me?.active)fail(403,'リーグに参加してください。','Join the league first.');
   const {rows:[target]}=await client.query(`SELECT m.id,m.actor_id,p.routine_public,p.activity_public FROM growth_v10_members m LEFT JOIN online_profiles p ON p.user_id=m.actor_id WHERE m.active AND m.mode=$1 AND m.week=$3::date AND (m.tier=$2 OR EXISTS(SELECT 1 FROM growth_v12_challenges c WHERE c.week=$3::date AND c.status='accepted' AND ((c.sender=$5 AND c.recipient=m.id) OR (c.recipient=$5 AND c.sender=m.id)))) AND left(encode(sha256(('growth-public:' || m.id::text)::bytea),'hex'),16)=$4`,[mode,me.tier,clock.week,value,me.id]);
   if(!target)fail(404,'プレイヤーが見つかりません。','Player not found.');
   let activity=[],routine=null,goalRate=null;
   if(target.activity_public===true){
    const {rows:[exists]}=await client.query("SELECT to_regclass('activity_events') IS NOT NULL AS present");
    if(exists.present){const {rows}=await client.query(`SELECT a.id::text,a.kind,a.text,a.created_at AS "createdAt", EXISTS(SELECT 1 FROM growth_v12_cheers c WHERE c.event_id=a.id AND c.sender=$2) AS cheered FROM activity_events a WHERE a.owner_user_id=$1 AND a.hidden=false AND a.created_at>now()-interval '7 days' ORDER BY a.created_at DESC,a.id DESC LIMIT 20`,[target.actor_id,me.id]);activity=rows;}
    const {rows:[a]}=await client.query('SELECT goal_rate FROM growth_v11_auto WHERE member_id=$1 AND day=$2',[target.id,clock.day]);goalRate=a?.goal_rate??null;
   }
   if(target.routine_public===true){const {rows:[r]}=await client.query('SELECT charts FROM public_routines WHERE user_id=$1',[target.actor_id]);if(r)routine='p_'+hash('gp-public:'+target.actor_id).slice(0,24);}
   await client.query('COMMIT');return empty(clock,{player:{activity,routinePublicId:routine,goalRate,activityPublic:target.activity_public===true}});
  }else if(action==='checkin'){
   if(!me?.active)fail(409,'先にリーグへ参加してください。','Join the league first.');
   await client.query(`INSERT INTO growth_v10_daily(member_id,day,task_count,created_at) VALUES($1,$2,$3,$4)
    ON CONFLICT(member_id,day) DO UPDATE SET task_count=excluded.task_count`,[me.id,clock.day,value,clock.now]);
  }
  if(!me?.active){await client.query('COMMIT');return empty(clock);}
  const members=await scores(client,mode,clock.week);
  const cohort=standings(members.filter(m=>m.tier===me.tier));
  const rows=cohort.map(m=>({id:hash('growth-public:'+m.id).slice(0,16),name:(typeof m.name==='string'&&m.name.trim()&&!/[\r\n@]|https?:|\d{7,}/i.test(m.name)?m.name.trim().slice(0,40):null)||`Grower ${hash('growth-public:'+m.id).slice(0,5).toUpperCase()}`,avatarColor:m.avatar_color,rank:m.rank,points:m.points,isMe:String(m.id)===String(me.id),zone:m.nextTier>m.tier?'up':m.nextTier<m.tier?'down':'stay'}));
  const mine=rows.find(r=>r.isMe);
  const {rows:[daily]}=await client.query('SELECT task_count FROM growth_v10_daily WHERE member_id=$1 AND day=$2',[me.id,clock.day]);
  const {rows:[auto]}=await client.query('SELECT task_count,goal_rate,logged FROM growth_v11_auto WHERE member_id=$1 AND day=$2',[me.id,clock.day]);
  const {rows:[last]}=await client.query("SELECT to_char(week,'YYYY-MM-DD') AS week,points,rank,tier,next_tier FROM growth_v10_history WHERE member_id=$1 ORDER BY week DESC LIMIT 1",[me.id]);
  const {rows:[best]}=await client.query('SELECT coalesce(max(points),0)::int AS points FROM growth_v10_history WHERE member_id=$1',[me.id]);
  const promoted=rows.filter(r=>r.zone==='up'),demoted=rows.filter(r=>r.zone==='down');
  const social=await socialState(client,me,clock);
  await client.query('COMMIT');
  return {...empty(clock),social,enrolled:true,tier:tiers[me.tier],participants:rows.length,rows,myRank:mine?.rank??null,myPoints:mine?.points??0,
   promotionCutoff:promoted.length?promoted.at(-1).rank:null,demotionCutoff:demoted.length?demoted[0].rank:null,
   todayLogged:auto?auto.logged:!!daily,todayTasks:auto?auto.task_count:daily?.task_count??0,todayGoalRate:auto?.goal_rate??null,bestPoints:Math.max(best.points,mine?.points??0),
   lastWeek:last?{week:last.week,points:last.points,rank:last.rank,tier:tiers[last.tier],nextTier:tiers[last.next_tier]}:null};
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
function register({app,db,auth,ensureShared}){
 const enabled=process.env.GROWTH_LEAGUE!=='false'&&db.DB_ENABLED;
 const accountMode=process.env.REQUIRE_AUTH==='true';
 let ready=false;
 const api={isReady:()=>ready,async init(){if(!enabled)return;try{await ensureShared();await db.pool.query(schema);ready=true;}catch(e){console.error('[growth-v10] schema unavailable:',e.code||e.message);}}};
 if(!enabled)return api;
 const hits=new Map();
 function limited(req,res,next){const now=Date.now(),key=req.growthIdentity?req.growthIdentity.mode+':'+req.growthIdentity.actorId:'ip:'+String(req.ip||'unknown');let bucket=hits.get(key);if(!bucket||bucket.end<=now)bucket={end:now+60000,n:0};bucket.n++;hits.set(key,bucket);if(hits.size>10000){for(const [k,v] of hits)if(v.end<=now)hits.delete(k);if(hits.size>10000)hits.delete(hits.keys().next().value);}if(bucket.n>120)return res.status(429).json({error:'Try again in a minute.',errorEn:'Try again in a minute.',errorJa:'少し待って再試行してください。'});next();}
 const guard=(req,res,next)=>{if(!ready)return res.status(503).json({error:'League unavailable',errorJa:'リーグは現在利用できません。',errorEn:'League temporarily unavailable.'});res.set('Cache-Control','no-store');next();};
 function identity(req,res,next){
  if(accountMode)return auth.requireAuth(req,res,()=>{if(!Number.isSafeInteger(Number(req.userId))||Number(req.userId)<=0)return res.sendStatus(401);req.growthIdentity={mode:'account',actorId:String(req.userId)};next();});
  const raw=req.headers['x-device-id'];if(typeof raw!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(raw))return res.status(400).json({error:'Device ID required'});
  req.growthIdentity={mode:'device',actorId:raw,credential:req.headers['x-growth-credential']};next();
 }
 app.post('/api/growth/credential',limited,guard,(req,res)=>res.json({credential:crypto.randomBytes(32).toString('hex')}));
 function handle(action){return async(req,res)=>{try{let value;if(action==='sync'){value=req.body;if(!value||!/^\d{4}-\d{2}-\d{2}$/.test(value.day)||!Number.isInteger(value.tasks)||value.tasks<0||value.tasks>3||typeof value.logged!=='boolean'||!(value.goalRate===null||(Number.isInteger(value.goalRate)&&value.goalRate>=0&&value.goalRate<=100)))return res.sendStatus(400);}if(action==='player'){value=req.params.id;if(!/^[a-f0-9]{16}$/.test(value))return res.sendStatus(400);}if(action==='invite'){value=req.body;if(!value||!((typeof value.code==='string'&&/^[a-f0-9]{32}$/.test(value.code)&&!value.id)||(typeof value.id==='string'&&/^[a-f0-9]{16}$/.test(value.id)&&!value.code)))return res.sendStatus(400);}if(action==='respond'){value=req.body;if(!value||typeof value.id!=='string'||!/^\d{1,18}$/.test(value.id)||!['accepted','declined','cancelled'].includes(value.status))return res.sendStatus(400);}if(action==='cheer'){value=req.body;if(!value||typeof value.id!=='string'||!(/^[a-f0-9]{16}$/.test(value.id))||typeof value.event!=='string'||!/^\d{1,18}$/.test(value.event))return res.sendStatus(400);}if(action==='checkin'){value=req.body?.tasks;if(!Number.isInteger(value)||value<0||value>3)return res.sendStatus(400);}res.json(await weekly(db.pool,req.growthIdentity,action,value));}catch(e){if(!e.status){console.error('[growth-v10]',e.code||e.message);if(process.env.GROWTH_V10_TEST_SOCKET)console.error('[growth-test]',e.message,e.position||'');}res.status(e.status||503).json({error:e.status?e.message:'League unavailable',errorEn:e.status?e.message:'League temporarily unavailable.',errorJa:e.ja||'リーグは現在利用できません。'});}};}
 // Do not mutate a shared closure for participation requests.
 app.get('/api/growth/weekly',guard,identity,limited,handle('get'));
 app.put('/api/growth/weekly',guard,identity,limited,(req,res)=>{if(typeof req.body?.enrolled!=='boolean')return res.sendStatus(400);return handle(req.body.enrolled?'join':'leave')(req,res);});
 app.post('/api/growth/social/invite',guard,identity,limited,handle('invite'));
 app.post('/api/growth/social/respond',guard,identity,limited,handle('respond'));
 app.post('/api/growth/social/cheer',guard,identity,limited,handle('cheer'));
 app.post('/api/growth/social/rotate',guard,identity,limited,handle('rotate'));
 app.post('/api/growth/sync',guard,identity,limited,handle('sync'));
 app.get('/api/growth/player/:id',guard,identity,limited,handle('player'));
 app.post('/api/growth/checkin',guard,identity,limited,handle('checkin'));
 app.delete('/api/growth/weekly',guard,identity,limited,handle('delete'));
 return api;
}
module.exports={register,weekly,standings,schema,rules};
