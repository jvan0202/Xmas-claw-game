const http=require('node:http'), crypto=require('node:crypto'), fs=require('node:fs'), {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:4});
const page=fs.readFileSync(__dirname+'/index.html');
const secret=process.env.SESSION_SECRET;
if(!secret||!process.env.DATABASE_URL)throw Error('Required server configuration missing');
const profiles=Object.fromEntries([1,2,3].map(i=>[i,JSON.parse(process.env['PLAYER_'+i]||'null')]));
if(Object.values(profiles).some(p=>!p||!p.name||!/^\d{6}$/.test(p.pin)))throw Error('Player configuration missing');
const palette=['#ce3d54','#219d8a','#5069cb','#a45ac4','#e49b31','#37a76b'];
function pile(id){let n=Number(id)*1297+55;const r=()=>{n=(Math.imul(n,1664525)+1013904223)>>>0;return n/4294967296};let a=[];let winning=2+Math.floor(r()*10);for(let i=0;i<24;i++){let base=i%12,layer=Math.floor(i/12),x=75+(base%4)*150+(r()-.5)*36,y=76+Math.floor(base/4)*108+(r()-.5)*24;a.push({id:i,x,y,z:layer,color:palette[Math.floor(r()*palette.length)],gold:i===winning})}return a}
function sign(s){return crypto.createHmac('sha256',secret).update(s).digest('base64url')}
function token(id){let payload=id+'.'+(Date.now()+86400000)+'.'+crypto.randomBytes(16).toString('hex');return payload+'.'+sign(payload)}
function auth(req,id){let t=(req.headers.authorization||'').replace(/^Bearer /,'');let p=t.split('.');if(p.length!==4||p[0]!==id||Number(p[1])<Date.now())return false;let s=sign(p.slice(0,3).join('.'));return s.length===p[3].length&&crypto.timingSafeEqual(Buffer.from(s),Buffer.from(p[3]))}
const send=(res,status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});res.end(type==='application/json'?JSON.stringify(data):data)};
async function body(req){let s='';for await(const ch of req){s+=ch;if(s.length>2048)throw Error('request too large')}return JSON.parse(s||'{}')}
const limits=new Map();function blocked(id){let a=limits.get(id)||{n:0,start:Date.now()};if(Date.now()-a.start>60000)a={n:0,start:Date.now()};a.n++;limits.set(id,a);return a.n>12}
function state(id,row){return {name:profiles[id].name,gifts:pile(id).filter(g=>!row.removed.includes(g.id)),won:row.won,attempts:row.attempts}}
async function row(id){const q=await pool.query('SELECT * FROM claw_players WHERE id=$1',[id]);return q.rows[0]}
async function init(){await pool.query('CREATE TABLE IF NOT EXISTS claw_players (id int PRIMARY KEY, removed int[] NOT NULL DEFAULT ARRAY[]::int[], won boolean NOT NULL DEFAULT false, attempts int NOT NULL DEFAULT 0, last_drop timestamptz)');for(let i=1;i<=3;i++)await pool.query('INSERT INTO claw_players(id) VALUES($1) ON CONFLICT DO NOTHING',[i]);http.createServer(async(req,res)=>{try{
const path=new URL(req.url,'http://localhost').pathname;
if(path==='/healthz'){await pool.query('SELECT 1');return send(res,200,{ok:true})}
if(req.method==='GET'&&(path==='/'||/^\/[123]$/.test(path)))return send(res,200,page,'text/html; charset=utf-8')
let match=path.match(/^\/api\/([123])\/(login|drop)$/);if(!match||req.method!=='POST')return send(res,404,{error:'Not found'});
let [,id,action]=match;
if(action==='login'){if(blocked(id))return send(res,429,{error:'Too many tries. Wait one minute.'});const b=await body(req);const pin=String(b.pin||'');const expected=profiles[id].pin;if(pin.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(pin),Buffer.from(expected)))return send(res,401,{error:'Incorrect PIN.'});return send(res,200,{token:token(id),...state(id,await row(id))})}
if(!auth(req,id))return send(res,401,{error:'Enter your PIN again.'});const b=await body(req);let x=b.x,y=b.y;if(typeof x!=='number'||typeof y!=='number'||!Number.isFinite(x)||!Number.isFinite(y)||x<20||x>600||y<20||y>340)return send(res,400,{error:'Invalid claw position'});
const c=await pool.connect();try{await c.query('BEGIN');let q=await c.query('SELECT * FROM claw_players WHERE id=$1 FOR UPDATE',[id]);let s=q.rows[0];if(s.won){await c.query('COMMIT');return send(res,200,{...state(id,s),result:'won'})}if(s.last_drop&&Date.now()-new Date(s.last_drop).getTime()<1100){await c.query('ROLLBACK');return send(res,429,{error:'Give the claw a moment.'})}let gifts=pile(id).filter(g=>!s.removed.includes(g.id));let hit=gifts.filter(g=>Math.abs(x-g.x)<=32&&Math.abs(y-g.y)<=27).sort((a,b)=>b.z-a.z||Math.hypot(x-a.x,y-a.y)-Math.hypot(x-b.x,y-b.y))[0];let caught=hit&&Math.hypot(x-hit.x,y-hit.y)<=23;if(caught)s.removed.push(hit.id);s.won=!!(caught&&hit.gold);s.attempts++;await c.query('UPDATE claw_players SET removed=$2,won=$3,attempts=$4,last_drop=NOW() WHERE id=$1',[id,s.removed,s.won,s.attempts]);await c.query('COMMIT');return send(res,200,{...state(id,s),result:s.won?'won':caught?'decoy':'miss',caught:caught?hit.id:null})}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}catch(e){console.error('Request failed:',e.message);if(!res.headersSent)send(res,500,{error:'Please try again in a moment.'})}}).listen(Number(process.env.PORT)||10000,'0.0.0.0')}
init().catch(e=>{console.error('Startup failed:',e.message);process.exit(1)});
