// Optional browser check for the isolated workbook preview. Requires the local
// workflow and Chromium already present in the Replit development environment.
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'process-browser-'));
  const browser = spawn('/repl/tools/bin/chromium', [
    '--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    '--user-data-dir='+profile, 'about:blank',
  ], {stdio:['ignore','ignore','pipe']});
  let socket;
  try {
    const endpoint = await new Promise((resolve,reject) => {
      let log = '';
      const timer = setTimeout(()=>reject(new Error('Chromium timeout')),20000);
      browser.stderr.on('data',buffer => {
        log += buffer;
        const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    socket = new WebSocket(endpoint);
    await new Promise(resolve=>socket.once('open',resolve));
    let sequence = 0;
    const pending = new Map(), errors = [], writes = [];
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      if (message.id) {
        const promise = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) promise.reject(new Error(JSON.stringify(message.error)));
        else promise.resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails.text);
      } else if (message.method === 'Network.requestWillBeSent' && message.params.request.method !== 'GET') {
        writes.push(message.params.request.url);
      }
    });
    const command = (method,params={},sessionId) => new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{resolve,reject});
      socket.send(JSON.stringify({id,method,params,sessionId}));
    });
    const {targetId} = await command('Target.createTarget',{url:'about:blank'});
    const {sessionId} = await command('Target.attachToTarget',{targetId,flatten:true});
    const send = (method,params={})=>command(method,params,sessionId);
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const wait = async expression => {
      for(let i=0;i<70;i++) {
        if(await evaluate(`Boolean(${expression})`)) return;
        await pause(100);
      }
      throw new Error('Condition timed out: '+expression);
    };
    const button = "document.querySelector('[aria-label=\"Технологический процесс\"]')";
    const tip = "document.querySelector('[role=tooltip]')";
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:'http://127.0.0.1:5000/?process-preview=1'});
    await wait(button);
    // Hover alone must reveal instructions.
    const rect = await evaluate(`(()=>{const b=${button}.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...rect});
    await wait(`${tip}?.textContent.includes('180')`);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2});
    await wait(`!${tip}`);
    await evaluate(`${button}.click()`);
    await wait(`${tip}?.textContent.includes('нарезать кубиком')`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await wait(`!${tip}`);
    // Keyboard focus reopens the same tooltip.
    await evaluate(`${button}.blur(); ${button}.focus()`);
    await wait(`!!${tip}`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await wait(`!${tip}`);
    await evaluate("document.querySelectorAll('[aria-label=\"Технологический процесс\"]')[1].click()");
    await wait(`${tip}?.textContent.includes('семенное гнездо')`);
    assert.ok(!(await evaluate(`${tip}.textContent`)).includes('180'));
    await evaluate("document.querySelector('h1').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
    await wait(`!${tip}`);
    console.log('PASS desktop: hover, parent/child text, keyboard focus, Escape, outside dismissal');

    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
    const tap = async () => {
      const point = await evaluate(`(()=>{const b=${button}.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
      await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    };
    await tap();
    await wait(`!!${tip}`);
    await pause(250);
    const box = await evaluate(`(()=>{const b=${tip}.getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:innerWidth,height:innerHeight}})()`);
    assert.ok(box.left>=0 && box.right<=box.width+1 && box.top>=0 && box.bottom<=box.height+1,JSON.stringify(box));
    const screenshot = await send('Page.captureScreenshot',{format:'png'});
    const out = path.join(__dirname,'../../generated-artifacts');
    fs.mkdirSync(out,{recursive:true});
    fs.writeFileSync(path.join(out,'process-tooltip-mobile.png'),Buffer.from(screenshot.data,'base64'));
    await tap();
    await wait(`!${tip}`);
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
    console.log('PASS mobile: touch opens/closes, long text stays inside viewport');
    console.log('PASS no browser exceptions or write requests');
  } finally {
    if(socket) socket.close();
    browser.kill('SIGTERM');
    setTimeout(()=>fs.rmSync(profile,{recursive:true,force:true}),500).unref();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
