const SUPPORT_EMAIL='theacohlans@gmail.com'; // <-- change to your support address
document.querySelectorAll('[data-mail]').forEach(a=>a.href='mailto:'+SUPPORT_EMAIL);
// reveal
const io=new IntersectionObserver(e=>e.forEach(x=>{if(x.isIntersecting){x.target.classList.add('in');io.unobserve(x.target)}}),{threshold:.12});
document.querySelectorAll('.rv').forEach(n=>io.observe(n));
// crowd preview canvas: procedural stadium wave / street walkers
const cv=document.getElementById('stage'),cx=cv.getContext('2d'),vid=document.getElementById('vid'),soon=document.getElementById('soon');let W,H,mode='stadium',pts=[],t=0,still=matchMedia('(prefers-reduced-motion:reduce)').matches;
const fmt=n=>n.toLocaleString('en-US');
function build(){W=cv.width=cv.offsetWidth*devicePixelRatio;H=cv.height=cv.offsetHeight*devicePixelRatio;pts=[];if(!W)return;const u=W/1000;
 if(mode==='stadium'){const cxm=W*.5,cym=H*.56;for(let r=0;r<18;r++)for(let a=0;a<Math.PI*2;a+=1/(1+r*.6)*.3){const R=(70+r*21)*u;pts.push({x:cxm+Math.cos(a)*R*1.45,y:cym+Math.sin(a)*R*.5-r*3*u,a,ph:a*3})}}
 else{for(let i=0;i<450;i++)pts.push({x:Math.random()*W,y:H*.3+Math.random()*H*.65,v:(Math.random()<.5?-1:1)*(.3+Math.random()*.7),ph:Math.random()*6})}
 document.getElementById('cnt').textContent=fmt(mode==='stadium'?pts.length*14:pts.length*40)+' people in view'}
function frame(){cx.clearRect(0,0,W,H);const u=W/1000;t+=still?0:.03;
 for(const p of pts){let x=p.x,y=p.y,h=9*u;
  if(mode==='stadium'){const w=Math.max(0,Math.sin(t*1.6-p.a*2.2));y-=w*w*20*u;h+=w*7*u;cx.fillStyle=`rgba(56,232,255,${.25+w*.7})`}
  else{x=(p.x+t*60*p.v*u+W*2)%W;y+=Math.sin(t*5+p.ph)*3*u;h=(7+(p.y/H)*12)*u;cx.fillStyle=`rgba(139,92,246,${.35+p.y/H*.6})`}
  cx.fillRect(x,y-h,3.4*u,h);cx.beginPath();cx.arc(x+1.7*u,y-h-3*u,2.8*u,0,7);cx.fill()}
 requestAnimationFrame(frame)}
build();frame();addEventListener('resize',build);
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>{const v=b.dataset.view;document.querySelectorAll('[data-view]').forEach(x=>x.setAttribute('aria-pressed',x===b));
 if(v==='video'){cv.hidden=true;document.getElementById('cnt').hidden=true;vid.hidden=false;vid.onerror=()=>{vid.hidden=true;soon.style.display='grid'};vid.querySelector('source').onerror=vid.onerror;vid.load()}
 else{vid.pause();vid.hidden=true;soon.style.display='none';cv.hidden=false;document.getElementById('cnt').hidden=false;mode=v;build()}});
// scale lab (triangle counts come from the add-on's detail levels)
const TRIS={ultra:320,std:640,hi:2000,det:5000,max:7200};let lod='std';
const sl=document.getElementById('scale'),out=document.getElementById('tri'),pp=document.getElementById('ppl');
function calc(){const n=+sl.value,tr=n*TRIS[lod];pp.textContent=fmt(n)+' people';out.textContent=tr>=1e6?(tr/1e6).toFixed(1)+' M':fmt(tr);
 document.getElementById('gate').textContent=n<=30?'Included in Free.':'Needs CrowdForge Pro.'}
sl.oninput=calc;document.querySelectorAll('[data-lod]').forEach(b=>b.onclick=()=>{lod=b.dataset.lod;document.querySelectorAll('[data-lod]').forEach(x=>x.setAttribute('aria-pressed',x===b));calc()});calc();
// state chips
const ST={IDLE:'Standing and breathing. The base for any background crowd.',WALK:'Pedestrians on pavements, crossings and plazas.',RUN:'Faster movement for evacuations, races and chases.',WAVE:'Greeting and signalling for close-up groups.',CLAP:'Applause for audiences and stands.',CHEER:'Arms up for goals, finales and big moments.',DANCE:'Festival floors and celebration scenes.'};
const sc=document.getElementById('states'),sd=document.getElementById('sdesc');
Object.keys(ST).forEach((k,i)=>{const b=document.createElement('button');b.textContent=k[0]+k.slice(1).toLowerCase();b.setAttribute('aria-pressed',i==0);b.onclick=()=>{sc.querySelectorAll('button').forEach(x=>x.setAttribute('aria-pressed',x===b));sd.textContent=ST[k]};sc.append(b)});sd.textContent=ST.IDLE;
// plans + checkout
let plan='annual';const pl=document.querySelectorAll('[data-plan]');
pl.forEach(b=>b.onclick=()=>{plan=b.dataset.plan;pl.forEach(x=>x.setAttribute('aria-pressed',x===b))});
document.getElementById('buy-form').onsubmit=async e=>{e.preventDefault();const btn=e.target.querySelector('button'),er=document.getElementById('err');er.textContent='';btn.disabled=true;btn.textContent='Opening Paystack…';
 try{const r=await fetch('/api/checkout',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:e.target.email.value,plan})});const tx=await r.text();let d;try{d=JSON.parse(tx)}catch{throw new Error('Payment server is not responding (the /functions folder may not be deployed). Contact support.')}if(!r.ok)throw new Error(d.error);location.href=d.url}
 catch(x){er.textContent=x.message||'Checkout failed. Try again or contact support.';btn.disabled=false;btn.textContent='Pay with Paystack'}};
