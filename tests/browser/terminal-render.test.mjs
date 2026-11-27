import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

let cache,server,browser,page;

async function reset(){await page.evaluate(()=>window.terminalFixture.reset());}
async function write(bytes){await page.evaluate(data=>window.terminalFixture.write(data),bytes);}
async function snapshot(){return page.evaluate(()=>window.terminalFixture.snapshot());}

try {
 cache=await mkdtemp(join(tmpdir(),'t462-vite-'));
server=await createServer({cacheDir:cache,server:{host:'127.0.0.1',port:0,strictPort:false},logLevel:'error'});
await server.listen();
browser=await chromium.launch({headless:true});
page=await browser.newPage();
await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/tests/browser/terminal-render.html`);
await page.waitForFunction(()=>!!window.terminalFixture);


 await test('erasing shortened thinking/tool rows clears rendered glyphs and underline runs',async()=>{
  await reset();
  await write('\x1b[4mThinking through a long tool request................\x1b[0m\r\n\x1b[7mRunning tool: inspect repository\x1b[0m');
  await write('\x1b[1A\r\x1b[2KDone\x1b[1B\r\x1b[2KOK');
  const state=await snapshot();
  assert.equal(state.rows[0].text.trimEnd(),'Done');
  assert.equal(state.rows[1].text.trimEnd(),'OK');
  assert.deepEqual(state.rows.slice(0,2).flatMap(row=>row.decorated),[]);
 });
 await test('hiding and showing a stationary cursor updates the rendered cell',async()=>{
  await reset();await write('Thinking');
  assert.equal((await snapshot()).cursors,1);
  await write('\x1b[?25l');assert.equal((await snapshot()).cursors,0);
  await write('\x1b[?25h');assert.equal((await snapshot()).cursors,1);
 });
 await test('wide glyphs consume the same rendered columns as the VT cursor',async()=>{
  await reset();await write('界X\x1b[6n');
  const state=await snapshot();assert.equal(state.cursor.col,3);
  const positions=await page.evaluate(()=>{
   const row=document.querySelector('.term-row:not(.term-scrollback-row)');
   const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);let text;
   while(text=walker.nextNode())if(text.textContent.includes('X')){
    const offset=text.textContent.indexOf('X'),r=document.createRange();r.setStart(text,offset);r.setEnd(text,offset+1);
    const x=r.getBoundingClientRect();const cursor=row.querySelector('.term-cursor').getBoundingClientRect();
    return {right:x.right-row.getBoundingClientRect().left,cursor:cursor.left-row.getBoundingClientRect().left,cell:cursor.width};
   }
  });
  assert.ok(Math.abs(positions.right-3*positions.cell)<1,JSON.stringify(positions));
  assert.ok(Math.abs(positions.cursor-3*positions.cell)<1,JSON.stringify(positions));
 });
 await test('legitimate rendition is preserved, and erase resets foreground/background and attributes',async()=>{
  await reset();await write('\x1b[1;3;4;9;31;44mStyled\x1b[0m');
  const decorated=await page.evaluate(()=>[...document.querySelectorAll('.term-row:not(.term-scrollback-row) span')].some(n=>n.style.fontWeight==='bold'&&n.style.fontStyle==='italic'&&n.style.textDecoration.includes('underline')&&n.style.color&&n.style.background));
  assert.equal(decorated,true);
  await write('\r\x1b[2KPlain');
  const leftovers=await page.evaluate(()=>[...document.querySelectorAll('.term-row:not(.term-scrollback-row) span')].filter(n=>n.style.color||n.style.background||n.style.fontWeight||n.style.fontStyle||n.style.textDecoration||n.style.opacity).map(n=>n.style.cssText));
  assert.deepEqual(leftovers,[]);
 });
 await test('a fitted full row does not introduce horizontal overflow',async()=>{
  for(const glyph of ['X','界']) {
   await reset();const fit=await page.evaluate(()=>terminalFixture.fit());assert.ok(fit?.cols>0);
   await write(glyph.repeat(Math.floor(fit.cols/(glyph==='界'?2:1)))+'\x1b[?25l');
   assert.equal((await snapshot()).overflow,false,glyph);
  }
 });
 await test('split UTF-8 batches and repeated screen redraws match parsed visible cells',async()=>{
  await reset();
  const bytes=[...new TextEncoder().encode('Status: ready ✓\r\n'+('tool row\r\n'.repeat(50)))];
  for(let start=0;start<bytes.length;start+=37)await write(bytes.slice(start,start+37));
  await write('\x1b[H\x1b[2J\x1b[?25lCompleted\r\nNo pending tools');
  const state=await snapshot();
  assert.deepEqual(state.rows.map(row=>row.text.trimEnd()),state.text.split('\n').concat(Array(12-state.text.split('\n').length).fill('')));
  assert.equal(state.cursors,0);
 });
} finally {await browser?.close();await server?.close();if(cache)await rm(cache,{recursive:true,force:true});}
