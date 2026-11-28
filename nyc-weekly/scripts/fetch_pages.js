const {chromium}=require('playwright');const fs=require('fs');
// Usage: node fetch_pages.js sources.txt outdir   — saves each page's visible text to outdir/<name>.txt
const list=fs.readFileSync(process.argv[2],'utf8').split('\n').map(l=>l.trim()).filter(l=>l&&!l.startsWith('#')).map(l=>l.split(/\s+/));
fs.mkdirSync(process.argv[3],{recursive:true});
const outdir=process.argv[3];
(async()=>{const b=await chromium.launch();
const ctx=await b.newContext({userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'});
let i=0;async function worker(){while(i<list.length){const [n,u]=list[i++];const p=await ctx.newPage();
try{await p.goto(u,{timeout:35000,waitUntil:'domcontentloaded'});await p.waitForTimeout(4000);
const t=await p.evaluate(()=>document.body.innerText);fs.writeFileSync(outdir+'/'+n+'.txt',t);
const links=await p.evaluate(()=>[...document.querySelectorAll('a[href]')].map(a=>{let c=a.closest('article,li,.event,[class*=event],[class*=Event],[class*=card],[class*=item],tr')||a.parentElement;return {text:a.innerText.trim(),ctx:(c?c.innerText:'').slice(0,400),href:a.href}}).filter(l=>l.href.startsWith('http')));
fs.writeFileSync(outdir+'/'+n+'.links.json',JSON.stringify({page:u,links}));console.log('ok',t.length,n);}
catch(e){console.log('fail',n,String(e).slice(0,80));}await p.close();}}
await Promise.all([1,2,3,4,5,6].map(worker));await b.close();})();
