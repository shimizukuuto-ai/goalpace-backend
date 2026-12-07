'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {standings,rules,register,weekly}=require('../growthLeagueV10');
const cohort=(points,tier=1)=>points.map((points,id)=>({points,tier,id:String(id)}));
test('promotion, demotion, tier boundaries, ties, small cohorts, zero weeks',()=>{
 assert.deepEqual(standings(cohort([25,20,15,10,0])).map(r=>r.nextTier),[2,1,1,1,0]);
 assert.deepEqual(standings(cohort([25,25,15,0,0])).map(r=>r.rank),[1,1,3,4,4]);
 for(const p of [[25,25,15,0,0],[0,0,0,0,0],[30,20,10,0],[]])assert.ok(standings(cohort(p)).every(r=>r.nextTier===1));
 assert.equal(standings(cohort([25,20,15,10,0],4))[0].nextTier,4);
 assert.equal(standings(cohort([25,20,15,10,0],0)).at(-1).nextTier,0);
 assert.equal(rules.dailyMax,25);
});
test('failed transaction rolls back and releases',async()=>{
 const calls=[];const client={query:async sql=>{calls.push(sql);if(sql.includes('statement_timestamp'))throw Error('fixture');},release:()=>calls.push('release')};
 await assert.rejects(weekly({connect:async()=>client},{mode:'device',actorId:'fixture-device'}),/fixture/);
 assert.deepEqual(calls.slice(-2),['ROLLBACK','release']);
});
test('production registration disabled without DB; schema failure keeps feature off',async()=>{
 const app={get(){},post(){},put(){},delete(){}};
 const disabled=register({app,db:{DB_ENABLED:false},auth:{},ensureShared:async()=>{throw Error('must not call');}});
 await disabled.init();assert.equal(disabled.isReady(),false);
 const unavailable=register({app,db:{DB_ENABLED:true,pool:{query:async()=>{throw Error('fixture schema failure');}}},auth:{},ensureShared:async()=>{}});
 await unavailable.init();assert.equal(unavailable.isReady(),false);
});
test('production DB + HTTP integration, device and Apple-account modes',{skip:!process.env.GROWTH_V10_TEST_SOCKET},async()=>{
 const socket=process.env.GROWTH_V10_TEST_SOCKET,port=process.env.GROWTH_V10_TEST_PORT;
 assert.ok(/^\/(private\/)?(var\/folders\/[^/]+\/[^/]+\/T|tmp)\//.test(socket) && /gp-growth-v10/.test(socket));
 assert.ok(/^\d+$/.test(port));
 // Never use a production DATABASE_URL or .env. The installer starts a fresh disposable cluster.
 process.env.DATABASE_URL='postgresql://gp_growth_test@localhost/postgres?host='+encodeURIComponent(socket)+'&port='+port;
 process.env.GROWTH_LEAGUE='true';process.env.NODE_ENV='production';process.env.REQUIRE_AUTH='false';process.env.SESSION_JWT_SECRET=crypto.randomBytes(32).toString('hex');
 const db=require('../db'),auth=require('../auth'),express=require('express');const servers=[];
 async function open(mode){process.env.REQUIRE_AUTH=mode==='account'?'true':'false';const app=express();app.use(express.json());const shared=require('../sharedGoals').register({app,db,auth});const growth=register({app,db,auth,ensureShared:shared.ensure});await growth.init();assert.equal(growth.isReady(),true);const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});servers.push(server);return `http://127.0.0.1:${server.address().port}/api/`;}
 async function req(url,route,headers={},method='GET',body,expected=200){const res=await fetch(url+route,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});const data=await res.json().catch(()=>({}));assert.equal(res.status,expected,`${method} ${route} ${JSON.stringify(data)}`);return data;}
 try{
  await db.initDb();const url=await open('device'), route='growth/weekly';
  const users=[];for(let n=0;n<5;n++){const h={'X-Device-Id':'fixture-v10-device-'+n};const c=await req(url,'growth/credential',h,'POST');h['X-Growth-Credential']=c.credential;users.push(h);assert.equal((await req(url,route,h)).enrolled,false);assert.equal((await req(url,route,h,'PUT',{enrolled:true})).myPoints,0);}
  const a=users[0];await req(url,route,{'X-Device-Id':a['X-Device-Id']},'GET',undefined,409);
  await req(url,route,{...a,'X-Growth-Credential':'0'.repeat(64)},'PUT',{enrolled:false},409);
  await req(url,'growth/checkin',a,'POST',{tasks:4},400);
  assert.equal((await req(url,'growth/checkin',a,'POST',{tasks:3})).myPoints,25);
  assert.equal((await req(url,'growth/checkin',a,'POST',{tasks:3})).myPoints,25);
  assert.equal((await req(url,'growth/checkin',a,'POST',{tasks:1})).myPoints,15);
  const full=await req(url,route,a);assert.equal(full.participants,5);assert.equal(full.myRank,1);assert.equal(full.todayTasks,1);assert.ok(!JSON.stringify(full).includes(a['X-Device-Id']));assert.ok(!JSON.stringify(full).includes(a['X-Growth-Credential']));
  // Actual existing shared-goal API, valid Apple session, and legacy device identity.
  const {rows:[u]}=await db.pool.query("INSERT INTO users(apple_user_id) VALUES('growth-fixture-v10') RETURNING id");
  const signed={...a,Authorization:'Bearer '+auth.issueSessionToken(u.id)};
  const {goal}=await req(url,'shared-goals',signed,'POST',{title:'Private fixture V10',target:800,deadline:'2099-12-01'});
  const base='shared-goals/'+goal.id;await req(url,base+'/contribute',signed,'POST',{amount:3,note:'Private note V10'});
  assert.equal((await req(url,route,a)).myPoints,15); // no duplicate record XP
  for(let i=0;i<3;i++){const t=await req(url,base+'/tasks',signed,'POST',{title:'Private task '+i});const id=t.goal.tasks.find(t=>t.title==='Private task '+i).id;await req(url,base+'/tasks/'+id+'/toggle',signed,'POST',{});}
  const shared=await req(url,route,a);assert.equal(shared.myPoints,25);assert.ok(!JSON.stringify(shared).includes('Private'));
  // Real rollover, snapshots and concurrent idempotence, with five participants in one tier.
  await db.pool.query(`UPDATE growth_v10_members SET tier=1, week=week-7,joined_at=((week-7)::timestamp AT TIME ZONE 'Asia/Tokyo') WHERE mode='device'`);
  for(let i=0;i<4;i++)await db.pool.query(`INSERT INTO growth_v10_daily(member_id,day,task_count,created_at) SELECT id,week,$2,(week::timestamp AT TIME ZONE 'Asia/Tokyo')+interval '1 hour' FROM growth_v10_members WHERE actor_id=$1`,[users[i]['X-Device-Id'],3-i]);
  const results=await Promise.all([req(url,route,a),req(url,route,a)]);assert.equal(results[0].tier,'Bloom');assert.equal(results[0].lastWeek.points,25);assert.deepEqual(results[0].rows,results[1].rows);
  assert.equal((await req(url,route,users[4])).tier,'Seed');
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM growth_v10_history')).rows[0].n,5);
  assert.equal((await req(url,route,a,'PUT',{enrolled:false})).enrolled,false);
  assert.equal((await req(url,route,a,'PUT',{enrolled:true})).enrolled,true);
  assert.equal((await req(url,route,a,'DELETE')).enrolled,false);
  assert.equal((await req(url,'shared-goals',signed)).goals.length,1); // league erase does not erase goals
  const accountUrl=await open('account');await req(accountUrl,route,a,'GET',undefined,401);
  const accountHeaders={Authorization:'Bearer '+auth.issueSessionToken(u.id)};
  assert.equal((await req(accountUrl,route,accountHeaders,'PUT',{enrolled:true})).enrolled,true);
  assert.equal((await req(accountUrl,'growth/checkin',accountHeaders,'POST',{tasks:2})).myPoints,20);
 }finally{for(const s of servers)await new Promise(resolve=>s.close(resolve));await db.pool.end();}
});
