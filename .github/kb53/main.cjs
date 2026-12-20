const {app, BrowserWindow, ipcMain} = require('electron');
const {spawn, spawnSync} = require('node:child_process');
const {join} = require('node:path');
const fs = require('node:fs');
const {performance} = require('node:perf_hooks');
const {createHash} = require('node:crypto');
const dir = __dirname;
app.setPath('userData', join(dir, 'electron-profile'));
app.disableHardwareAcceleration();
const udid = fs.readFileSync(join(dir,'device'),'utf8').trim();
if (!/^[0-9A-F-]{36}$/.test(udid)) throw Error('Invalid target');
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
let win, active, sequence = 0, previousHash, stopping = false;
let stream, latest, streamSeq = 0, streamNext, streamArgs;
let cmdActive = 0, resultQueue=[];
const resources = [];
function report(name, values) {
  fs.writeFileSync(join(dir, name + '.json'), JSON.stringify(values, null, 2));
}
function resourceSample(stage) {
  const electron = app.getAppMetrics().map(item => ({
    type:item.type, pid:item.pid, cpu:item.cpu.percentCPUUsage,
    rssMiB:item.memory.workingSetSize / 1024
  }));
  const native = [];
  for (const [name, proc] of [['simctl',active], ['capture helper',stream],
     ['idb companion',process.env.KB53_COMPANION_PID ? {pid:Number(process.env.KB53_COMPANION_PID)} : null]]) {
    if (!proc?.pid) continue;
    try {
      const [rss,cpu] = spawnSync('/bin/ps',['-o','rss=,%cpu=','-p',String(proc.pid)],
        {encoding:'utf8',timeout:500}).stdout.trim().split(/\s+/).map(Number);
      if (rss) native.push({name,pid:proc.pid,rssMiB:rss/1024,cpu});
    } catch {}
  }
  resources.push({stage,electron,native,active:!!active,focused:win.isFocused()});
}
function frameResult(bytes, capture) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const unique = hash !== previousHash;
  previousHash = hash;
  return { bytes, capture, seq:++sequence, unique };
}
async function pullFrame() {
  if (stopping) return null;
  if (streamArgs) {
    if (!stream) startStream();
    if (latest) { const frame = latest; latest = null; return frame; }
    return new Promise(resolve => {
      const timeout = setTimeout(() => { streamNext = null; resolve(null); }, 1000);
      streamNext = (frame) => { clearTimeout(timeout); streamNext = null; resolve(frame); };
    });
  }
  if (active) return null;
  const started = performance.now();
  return new Promise(resolve => {
    const path = join(dir, 'current-frame.jpg');
    const proc = spawn('/usr/bin/xcrun',['simctl','io',udid,'screenshot','--type=jpeg',path],
      {stdio:['ignore','ignore','ignore']});
    active = proc;
    const timeout = setTimeout(()=>proc.kill('SIGKILL'), 2000);
    proc.on('error', () => resolve(null));
    proc.on('close', code => {
      clearTimeout(timeout);
      if (active === proc) active = undefined;
      let bytes;
      try {
        const size=fs.statSync(path).size;
        if (code === 0 && size > 0 && size <= 2*1024*1024 && !stopping) bytes=fs.readFileSync(path);
      } catch {}
      fs.rmSync(path,{force:true});
      resolve(bytes ? frameResult(bytes,performance.now()-started) : null);
    });
  });
}
function startStream() {
  if (stream) return;
  stream = spawn(streamArgs[0],streamArgs.slice(1),{stdio:['pipe','pipe','inherit','pipe']});
  const proc = stream;
  let buffer = Buffer.alloc(0);
  proc.stdio[3].on('data', chunk => {
    buffer = Buffer.concat([buffer,chunk]);
    if (buffer.length > 2*1024*1024) { buffer = Buffer.alloc(0); return; }
    for (;;) {
      const start = buffer.indexOf(Buffer.from([255,216]));
      if (start === -1) { buffer = buffer.subarray(-1); break; }
      const end = buffer.indexOf(Buffer.from([255,217]),start+2);
      if (end === -1) { buffer = buffer.subarray(start); break; }
      const frame = frameResult(Buffer.from(buffer.subarray(start,end+2)),0);
      streamSeq++;
      buffer = buffer.subarray(end+2);
      if (streamNext) streamNext(frame); else latest = frame;
    }
  });
  proc.on('error', error => report('stream-error',{message:error.message}));
  const reader = require('node:readline').createInterface({input:proc.stdout});
  reader.on('line', line => resultQueue.shift()?.(JSON.parse(line)));
  proc.stdin.on('error', () => resultQueue.shift()?.({ok:false,error:'Input pipe closed'}));
  proc.on('close', () => {
    reader.close();
    if (stream===proc) stream=undefined;
    resultQueue.shift()?.({ok:false,error:'Bridge closed'});
    streamNext?.(null);
  });
}
async function stop() {
  const start = performance.now();
  stopping = true;
  const proc = active ?? stream;
  latest = null;
  if (proc) {
    const exited = new Promise(resolve=>proc.once('close',resolve));
    proc.kill('SIGTERM');
    await Promise.race([exited,delay(250)]);
    if (active===proc || stream===proc) { proc.kill('SIGKILL'); await Promise.race([exited,delay(750)]); }
  }
  stopping = false;
  return {durationMs:performance.now()-start,quiet:!active && !stream};
}
function register(name, action) {
  ipcMain.handle('spike:'+name,(event,...args)=>{
    if (event.sender!==win.webContents || event.senderFrame?.url!==win.webContents.mainFrame.url) throw Error('Wrong preview');
    return action(...args);
  });
}
async function input(action,payload) {
  const inputPath = process.env.KB53_INPUT;
  if (!inputPath) return {ok:false,why:'no adapter'};
  if (cmdActive || !['tap','swipe','text','backspace','home','motion','finish'].includes(action)) {
    return {ok:false,why:'busy or invalid'};
  }
  if (['tap','swipe'].includes(action) && (!Array.isArray(payload) ||
      payload.length !== (action==='tap'?2:4) || !payload.every(v=>Number.isFinite(v)&&v>=0&&v<=1))) return {ok:false,why:'invalid location'};
  if (action==='text' && (typeof payload!=='string' || payload.length>64)) return {ok:false,why:'invalid text'};
  cmdActive++;
  const start = performance.now();
  const client = stream;
  if (!client) { cmdActive--; return {ok:false,error:'No capture connection'}; }
  const result=await new Promise(resolve=>{
    const timeout=setTimeout(()=>{
      resultQueue.shift();
      client.kill('SIGTERM');
      resolve({ok:false,error:'Input client timeout'});
    },8000);
    resultQueue.push(value=>{clearTimeout(timeout);resolve(value);});
    client.stdin.write(JSON.stringify([action,payload ?? null])+'\n');
  });
  cmdActive--;
  return {...result,ms:performance.now()-start,focused:win.isFocused()};
}
const evaluate = (code)=>win.webContents.executeJavaScript(code);
async function bench() {
  const mode = process.env.KB53_MODE ?? 'poll';
  if (process.env.KB53_STREAM) streamArgs=JSON.parse(process.env.KB53_STREAM);
  const stats = { mode };
  let timer;
  try {
    for (let i=0;i<3;i++) { resourceSample('idle'); await delay(1000); }
    timer=setInterval(()=>resourceSample('active'), 1000);
    const start=performance.now();
    await evaluate('startFrames()');
    let first;
    while (performance.now()-start<12000) {
      const frames=await evaluate('getStats()');
      if (frames.length) { first=performance.now()-start; break; }
      await delay(20);
    }
    stats.firstFrameMs=first;
    if (!first) throw Error('No live frames in five seconds');
    await delay(300);
    const statePath = process.env.KB53_STATE;
    stats.keyboard = [];
    const keyboardActions = [];
    const focusDeadline = performance.now() + 5000;
    let fixtureFocused;
    do {
      try { fixtureFocused = JSON.parse(fs.readFileSync(statePath,'utf8')).focused === 'yes'; } catch {}
      if (fixtureFocused) break;
      await delay(50);
    } while (performance.now() < focusDeadline);
    stats.fixtureFocused = Boolean(fixtureFocused);
    let expected = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      expected += 'Nakama 53';
      keyboardActions.push(['text','Nakama 53','text',expected]);
      expected = expected.slice(0,-1);
      keyboardActions.push(['backspace',null,'text',expected]);
      expected += 'é';
      keyboardActions.push(['text','é','text',expected]);
    }
    for (const [action,payload,key,value] of fixtureFocused ? keyboardActions : []) {
      const began = performance.now();
      const result = await evaluate(`exercise(${JSON.stringify(action)},${JSON.stringify(payload)})`);
      let observed;
      const deadline = performance.now() + 2000;
      do {
        try { observed = JSON.parse(fs.readFileSync(statePath,'utf8'))[key]; } catch {}
        if (observed === value) break;
        await delay(50);
      } while (performance.now() < deadline);
      stats.keyboard.push({action,expected:value,observed,observedMs:performance.now()-began,...result});
      if (!result.ok || observed !== value) break;
    }
    stats.keyboardPassed = Boolean(fixtureFocused) && stats.keyboard.length === keyboardActions.length &&
      stats.keyboard.every(step=>step.ok && step.observed===step.expected);

    if (process.env.KB53_INPUT) {
      const coords = JSON.parse(process.env.KB53_TAP ?? '[0.5,0.087]');
      stats.inputs=[];
      resourceSample('before-input');
      const tries=Number(process.env.KB53_INPUT_TRIES ?? 0);
      for (let i=0;i<tries;i++) {
        const reply=await evaluate(`timedTap(${JSON.stringify(coords)})`);
        stats.inputs.push({action:'tap',...reply});
      }
    }
    await evaluate('clearStats()');
    const windowTime=Number(process.env.KB53_SECONDS ?? 60);
    await delay(windowTime*1000);
    const frames=await evaluate('getStats()');
    stats.frames=frames;
    stats.elapsed=windowTime;
    stats.streamFrames=streamSeq;
    const extra=JSON.parse(process.env.KB53_ACTIONS ?? '[]');
    for (let i=0;i<extra.length;i++) {
      const [action,payload]=extra[i];
      const reply=await evaluate(`exercise(${JSON.stringify(action)},${JSON.stringify(payload)})`);
      stats.inputs.push({action,reply});
      await delay(450);
      fs.writeFileSync(join(dir,`${mode}-action-${i}-${action}.png`),(await win.webContents.capturePage()).toPNG());
    }
    clearInterval(timer);
    await evaluate('stopFrames()');
    stats.cycles=[];
    for (let i=0;i<Number(process.env.KB53_CYCLES ?? 20);i++) {
      await evaluate('clearStats(); startFrames()');
      await delay(100);
      const started=performance.now();
      const before = (await evaluate('getStats()')).length;
      await evaluate('stopFrames()');
      const elapsed = performance.now()-started;
      const afterStop = (await evaluate('getStats()')).length;
      await delay(40);
      stats.cycles.push({ms:elapsed,nativeRunning:!!(active||stream),framesBefore:before,lateFrames:(await evaluate('getStats()')).length-afterStop});
    }
    resourceSample('closed');
  } catch (error) {
    stats.error=error.message;
  } finally {
    clearInterval(timer);

    await stop();
    stats.resources=resources;
    report(mode,stats);
    app.quit();
  }
}
app.whenReady().then(async()=>{
  win=new BrowserWindow({width:540,height:840,show:true,webPreferences:{preload:join(dir,'preload.cjs'),sandbox:true,contextIsolation:true}});
  register('frame',pullFrame);
  register('stop',stop);
  register('input',input);
  register('info',()=>({focused:win.isFocused()}));
  await win.loadFile(join(dir,'preview.html'));
  if (process.env.KB53_FOCUS) { app.focus({steal:true}); win.focus(); }
  await bench();
});
app.on('before-quit',()=>{active?.kill('SIGKILL');stream?.kill('SIGKILL');});
