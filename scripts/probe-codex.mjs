import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const child = spawn(process.env.CODEX_EXECUTABLE || 'codex', ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
const lines = createInterface({ input: child.stdout });
let next = 0;
const pending = new Map();
const request = (method, params) => new Promise((resolve, reject) => { const id = ++next; pending.set(id, {resolve, reject}); child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
lines.on('line', line => { const m = JSON.parse(line); const p = pending.get(m.id); if(p) {pending.delete(m.id);m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);} });
let stderr = '';child.stderr.on('data', chunk => {stderr = (stderr + chunk).slice(-2000);});
const timeout = setTimeout(() => { console.error('Codex protocol probe timed out.',stderr);child.kill('SIGTERM');process.exitCode=1; },30000);
try {
 const init=await request('initialize',{clientInfo:{name:'agent_git_desktop',title:'Agent Git',version:'0.1.0'},capabilities:null});
 child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
 const account=await request('account/read',{refreshToken:false});
 console.log(JSON.stringify({initialized:true,userAgent:init.userAgent,authenticated:!!account.account,accountType:account.account?.type,requiresOpenaiAuth:account.requiresOpenaiAuth}));
} catch(error) {console.error(error.message);process.exitCode=1;} finally {clearTimeout(timeout);child.kill('SIGTERM');}
