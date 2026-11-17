// Isolated real-browser regression: no backend, credentials, or production data.
// Run: node scripts/test-settings-model-picker.mjs (system google-chrome required).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
const dir = await fs.mkdtemp(new URL('../web/picker-test-', import.meta.url));
await fs.mkdir(new URL('../scratch', import.meta.url), { recursive: true });
const profile = await fs.mkdtemp(new URL('../scratch/chrome-', import.meta.url));
const children = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  await fs.writeFile(`${dir}/index.html`, '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="./main.tsx"></script>');
  await fs.writeFile(`${dir}/main.tsx`, `import React from 'react'; import {createRoot} from 'react-dom/client';
import {SettingsModelPicker} from '../src/components/SettingsModelPicker'; import '../src/index.css';
function App(){const [value,setValue]=React.useState('missing/old');return <><SettingsModelPicker id="picker" label="全局默认模型" value={value} onChange={setValue} models={[
{provider:'openai',id:'gpt-5',name:'GPT 5'},{provider:'other',id:'gpt-5',name:'GPT 5'},
...Array.from({length:50},(_,i)=>({provider:'anthropic',id:'claude-'+i,name:'Claude '+i}))]}/><output>{value}</output></>};createRoot(document.getElementById('root')).render(<App/>);`);
  children.push(spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '3487', '--strictPort'], { cwd: new URL('../web', import.meta.url), stdio: 'ignore' }));
  children.push(spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=9487', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' }));
  let targets;
  for(let i=0;i<100;i++){try{ targets=await (await fetch('http://127.0.0.1:9487/json')).json(); await fetch('http://127.0.0.1:3487'); break;}catch{await sleep(100);}}
  ws = new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise(r=>ws.once('open',r)); let id=0; const pending=new Map();
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}});
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;const timer=setTimeout(()=>reject(Error(method+' timeout')),10000);pending.set(n,m=>{clearTimeout(timer);m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result);});ws.send(JSON.stringify({id:n,method,params}));});
  const run=async(expression)=>{const result=await cdp('Runtime.evaluate',{expression,returnByValue:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.text);return result.result.value;};
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await cdp('Page.navigate',{url:`http://127.0.0.1:3487/${dir.split('/').pop()}/index.html`});
  for(let i=0;i<100 && !await run('!!document.querySelector("#picker")');i++)await sleep(100);
  await run('document.querySelector("#picker").click()'); await sleep(200);
  assert.equal(await run('document.activeElement.type'),'search');
  assert.equal(await run('document.querySelectorAll("legend").length'),3);
  assert.match(await run('document.body.innerText'),/当前不可用/);
  await cdp('Input.insertText',{text:'other'}); await sleep(100);
  assert.equal(await run('document.querySelectorAll("legend").length'),1);
  await run('[...document.querySelectorAll("input")].find(e=>e.value === "other/gpt-5").click()'); await sleep(100);
  assert.equal(await run('document.querySelector("output").textContent'),'other/gpt-5');
  assert.equal(await run('document.activeElement.id'),'picker');
  await run('document.querySelector("#picker").click()'); await sleep(100);
  await cdp('Input.insertText',{text:'zzzz'}); await sleep(100);
  assert.match(await run('document.body.innerText'),/未找到匹配/);
  await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'}); await sleep(100);
  assert.equal(await run('document.activeElement.id'),'picker');
  await run('document.querySelector("#picker").click()'); await sleep(100);
  await run('[...document.querySelectorAll("input[type=radio]")].find(e=>e.value === "").click()'); await sleep(100);
  assert.equal(await run('document.querySelector("output").textContent'),'');
  await run('document.querySelector("#picker").click()'); await sleep(100);
  assert.equal(await run('document.documentElement.scrollWidth <= window.innerWidth'),true);
  if (process.env.PICKER_SCREENSHOT) {
    const shot = await cdp('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(new URL('../scratch/model-picker.png', import.meta.url), Buffer.from(shot.data, 'base64'));
  }
  console.log('PASS: focus, provider grouping/search, duplicate IDs, unavailable value, empty search, auto choice, Escape/focus return (390px viewport)');
} finally {
  ws?.close(); for(const child of children)child.kill();
  await sleep(300); await fs.rm(dir,{recursive:true,force:true}); await fs.rm(profile,{recursive:true,force:true});
}
