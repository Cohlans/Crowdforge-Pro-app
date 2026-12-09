// ===== EDIT ME (in GitHub: open this file, click the pencil, change, commit) =====
const SUPPORT_EMAIL='theacohlans@gmail.com';   // support address
const YOUTUBE_URL='https://youtu.be/IiUht5Tgeww?si=YwxOo4tC0lhgRuYH';                           // paste your YouTube demo link here, e.g. 'https://youtu.be/AbCdEfGhIjK'
const GALLERY=['01.jpg','02.jpg','03.jpg','04.jpg','05.jpg','06.jpg','07.jpg','08.jpg','09.jpg','10.jpg','11.jpg','12.jpg','13.jpg','14.jpg','15.jpg','16.jpg']; // files in assets/gallery
// =================================================================================
document.querySelectorAll('[data-mail]').forEach(a=>a.href='mailto:'+SUPPORT_EMAIL);
// reveal
const io=new IntersectionObserver(e=>e.forEach(x=>{if(x.isIntersecting){x.target.classList.add('in');io.unobserve(x.target)}}),{threshold:.12});
document.querySelectorAll('.rv').forEach(n=>io.observe(n));
// ===== product gallery: YouTube demo first, then screenshots =====
const fmt=n=>n.toLocaleString('en-US');
const gal=document.getElementById('track'),strip=document.getElementById('strip'),ctr=document.getElementById('ctr');
const ytId=(u=>{const m=u.match(/(?:youtu\.be\/|v=|embed\/|shorts\/)([\w-]{11})/);return m?m[1]:''})(YOUTUBE_URL);
const slides=[{t:'video'},...GALLERY.map(f=>({t:'img',src:'/assets/gallery/'+f}))];let cur=0;
function videoSlide(el){el.innerHTML='';
 if(!ytId){el.innerHTML='<div class="soon">Demo video coming soon.</div>';return}
 const b=document.createElement('button');b.className='play';b.setAttribute('aria-label','Play demo video');
 b.style.backgroundImage='url(https://i.ytimg.com/vi/'+ytId+'/hqdefault.jpg)';b.innerHTML='<span>▶</span>';
 b.onclick=()=>{el.innerHTML='<iframe src="https://www.youtube-nocookie.com/embed/'+ytId+'?autoplay=1&rel=0" title="CrowdForge demo" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>'};el.append(b)}
slides.forEach((s,i)=>{const el=document.createElement('div');el.className='slide';
 if(s.t==='video')videoSlide(el);else{const im=new Image();im.src=s.src;im.alt='CrowdForge screenshot '+i;im.loading=i<3?'eager':'lazy';im.onclick=()=>openLB(s.src);el.append(im)}
 gal.append(el);const t=document.createElement('button');t.setAttribute('aria-label',s.t==='video'?'Demo video':'Screenshot '+i);
 t.innerHTML=s.t==='video'?(ytId?'<img src="https://i.ytimg.com/vi/'+ytId+'/mqdefault.jpg" alt=""><span>▶</span>':'<span>▶</span>'):'<img src="'+s.src+'" alt="" loading="lazy">';
 t.onclick=()=>go(i);strip.append(t)});
function go(i){const t=Math.max(0,Math.min(slides.length-1,i));gal.scrollTo({left:t*gal.clientWidth,behavior:'smooth'})}
function sync(){const i=Math.round(gal.scrollLeft/gal.clientWidth);if(i===cur&&ctr.textContent)return;if(i<0||i>=slides.length)return;
 if(i!==cur&&slides[cur].t==='video')videoSlide(gal.children[cur]);cur=i;ctr.textContent=(cur+1)+' / '+slides.length;
 [...strip.children].forEach((b,k)=>b.setAttribute('aria-current',k===cur));{const t=strip.children[cur];strip.scrollTo({left:strip.scrollLeft+t.getBoundingClientRect().left-strip.getBoundingClientRect().left-(strip.clientWidth-t.clientWidth)/2,behavior:'smooth'})}}
gal.addEventListener('scroll',()=>{clearTimeout(sync.t);sync.t=setTimeout(sync,60)});sync();
document.getElementById('prev').onclick=()=>go(cur-1);document.getElementById('next').onclick=()=>go(cur+1);
gal.onkeydown=e=>{if(e.key==='ArrowRight')go(cur+1);if(e.key==='ArrowLeft')go(cur-1)};
addEventListener('resize',()=>gal.scrollTo({left:cur*gal.clientWidth}));
// click a screenshot to enlarge
function openLB(src){const d=document.createElement('div');d.className='lb';d.innerHTML='<img src="'+src+'" alt="">';d.onclick=()=>d.remove();
 addEventListener('keydown',function k(e){if(e.key==='Escape'){d.remove();removeEventListener('keydown',k)}});document.body.append(d)}
// right-hand buy card scrolls together with the page: it sticks only once its bottom is in view
const aside=document.querySelector('.pd aside');
function fitAside(){aside.style.top=innerWidth>960?Math.min(76,innerHeight-aside.offsetHeight-16)+'px':''}
fitAside();addEventListener('resize',fitAside);addEventListener('load',fitAside);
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
