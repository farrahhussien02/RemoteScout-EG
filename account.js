(function(){
'use strict';
const API_BASE=String(window.REMOTE_SCOUT_API_BASE||'').replace(/\/$/,'');
const TOKEN_KEY='rs_session_token';
const USER_KEY='rs_session_user';
const token=()=>sessionStorage.getItem(TOKEN_KEY)||'';
const user=()=>{try{return JSON.parse(sessionStorage.getItem(USER_KEY)||'null')}catch{return null}};
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let preferences={categories:[],employment_types:[],experience_level:'any'};
let lastRecommendationSignature='';
let modal,dialog,notice;
const types=[['full_time','Full-time'],['part_time','Part-time'],['freelance','Freelance'],['contract','Contract'],['internship','Internship'],['temporary','Temporary'],['other','Other']];
async function api(path,options={}){
 if(!API_BASE)throw new Error('The account backend is not connected yet. Guest browsing remains available while setup is completed.');
 const headers={'Content-Type':'application/json',...(options.headers||{})};
 if(token())headers.Authorization='Bearer '+token();
 const response=await fetch(API_BASE+path,{...options,headers});
 const data=await response.json().catch(()=>({}));
 if(!response.ok){const error=new Error(data.error||'Request failed. Please try again.');error.status=response.status;throw error;}
 return data;
}
function setSession(data){sessionStorage.setItem(TOKEN_KEY,data.token);sessionStorage.setItem(USER_KEY,JSON.stringify(data.user));updateTrigger();}
function clearSession(){sessionStorage.removeItem(TOKEN_KEY);sessionStorage.removeItem(USER_KEY);preferences={categories:[],employment_types:[],experience_level:'any'};updateTrigger();refreshCards();}
function updateTrigger(){const button=document.getElementById('rsAccountTrigger');if(button)button.textContent=user()?'My dashboard':'Sign in / Create account';}
function ensureModal(){
 if(modal)return;
 modal=document.createElement('div');modal.className='rs-modal';modal.hidden=true;modal.innerHTML='<section class="rs-dialog" role="dialog" aria-modal="true" aria-labelledby="rsDialogTitle"><div class="rs-dialog-head"><h2 id="rsDialogTitle">Your Remote Scout account</h2><button class="rs-close" type="button" data-rs-action="close" aria-label="Close">Close ✕</button></div><div id="rsDialogBody"></div></section>';
 document.body.appendChild(modal);dialog=modal.querySelector('#rsDialogBody');
 modal.addEventListener('click',e=>{if(e.target===modal)closeModal()});
 modal.addEventListener('click',handleModalClick);
 modal.addEventListener('submit',handleSubmit);
}
function openModal(){ensureModal();modal.hidden=false;document.body.style.overflow='hidden';if(user())showDashboard();else showAuth('login');}
function closeModal(){if(!modal)return;modal.hidden=true;document.body.style.overflow='';}
function message(text,type='error'){notice='<div class="'+(type==='success'?'rs-success':'rs-error')+'">'+esc(text)+'</div>';}
function showAuth(tab='login',extra=''){
 ensureModal();
 const tabs='<div class="rs-tabs"><button type="button" data-rs-tab="login" aria-selected="'+(tab==='login')+'">Sign in</button><button type="button" data-rs-tab="register" aria-selected="'+(tab==='register')+'">Create account</button><button type="button" data-rs-tab="recover" aria-selected="'+(tab==='recover')+'">Recover password</button></div>';
 let form='';
 if(tab==='login')form='<form class="rs-form" data-rs-form="login"><label>Username<input name="username" autocomplete="username" required minlength="3" maxlength="24"></label><label>Password<input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128"></label><button class="rs-primary">Sign in</button></form>';
 if(tab==='register')form='<form class="rs-form" data-rs-form="register"><label>Choose a username<input name="username" autocomplete="username" required minlength="3" maxlength="24" pattern="[A-Za-z0-9_-]+"></label><label>Create a password<input name="password" type="password" autocomplete="new-password" required minlength="10" maxlength="128"></label><p class="rs-muted">Use at least 10 characters. No email address is requested.</p><button class="rs-primary">Create my account</button></form>';
 if(tab==='recover')form='<form class="rs-form" data-rs-form="recover"><label>Username<input name="username" autocomplete="username" required minlength="3" maxlength="24" pattern="[A-Za-z0-9_-]+"></label><label>Recovery code<input name="recovery_code" required minlength="16" maxlength="64" autocomplete="off"></label><label>New password<input name="new_password" type="password" autocomplete="new-password" required minlength="10" maxlength="128"></label><button class="rs-primary">Reset password</button></form>';
 dialog.innerHTML='<p class="rs-muted">Browse every vacancy without an account. An account is optional and keeps your saved jobs, applied list, and preferences private to you.</p>'+tabs+(extra||'')+(notice||'')+form+'<p class="rs-muted">Your applied list is a manual personal tracker. Employers do not send application updates to Remote Scout EG.</p>';
 notice='';
}
async function handleSubmit(event){
 const form=event.target.closest('form[data-rs-form]');if(!form)return;
 event.preventDefault();const data=Object.fromEntries(new FormData(form).entries());const submit=form.querySelector('button[type=submit],button:not([type])');if(submit)submit.disabled=true;
 try{
  if(form.dataset.rsForm==='login'){
   const result=await api('/api/auth/login',{method:'POST',body:JSON.stringify(data)});setSession(result);await showDashboard();
  }else if(form.dataset.rsForm==='register'){
   const result=await api('/api/auth/register',{method:'POST',body:JSON.stringify(data)});setSession(result);
   dialog.innerHTML='<h3>Save your recovery code now</h3><div class="rs-success">This code is shown only once. Store it somewhere safe. If you lose both your password and this code, the account cannot be recovered.</div><code class="rs-code">'+esc(result.recovery_code)+'</code><button class="rs-primary" type="button" data-rs-action="recovery-saved">I saved my recovery code</button>';
  }else if(form.dataset.rsForm==='recover'){
   const result=await api('/api/auth/recover',{method:'POST',body:JSON.stringify(data)});
   message(result.message,'success');showAuth('login','<div class="rs-success">Your new recovery code: <code class="rs-code">'+esc(result.recovery_code)+'</code> Save it now. Your previous sessions have been signed out.</div>');
  }
 }catch(error){message(error.message);showAuth(form.dataset.rsForm==='recover'?'recover':form.dataset.rsForm==='register'?'register':'login');}
 finally{if(submit)submit.disabled=false;}
}
async function showDashboard(){
 ensureModal();const who=user();if(!who){showAuth();return}
 dialog.innerHTML='<p class="rs-muted">Signed in as <strong>'+esc(who.username)+'</strong></p><div class="rs-dashboard-grid"><div class="rs-stat"><strong id="rsSavedCount">—</strong>Saved jobs</div><div class="rs-stat"><strong id="rsAppliedCount">—</strong>Marked applied</div></div><div class="rs-tabs"><button type="button" data-rs-action="tab" data-tab="saved" aria-selected="true">Saved jobs</button><button type="button" data-rs-action="tab" data-tab="applied">Applied jobs</button><button type="button" data-rs-action="tab" data-tab="preferences">My preferences</button></div><div id="rsDashboardContent"><p class="rs-muted">Loading your private tracker…</p></div><div class="rs-section"><button class="rs-secondary" type="button" data-rs-action="logout">Sign out</button></div><p class="rs-muted">Only this signed-in account can access these records. Applied status is manual; it is not confirmed by the employer.</p>';
 try{
  const [tracker,pref]=await Promise.all([api('/api/tracker'),api('/api/preferences')]);preferences=pref.preferences||preferences;refreshCards();
  document.getElementById('rsSavedCount').textContent=tracker.saved.length;document.getElementById('rsAppliedCount').textContent=tracker.applied.length;
  renderTrackerTab('saved',tracker);
 }catch(error){if(error.status===401){clearSession();message(error.message);showAuth('login');return;}message(error.message);document.getElementById('rsDashboardContent').innerHTML='<div class="rs-error">'+esc(error.message)+'</div>';}
}
let trackerCache={saved:[],applied:[]};
function renderTrackerTab(tab,tracker=trackerCache){
 trackerCache=tracker;
 const content=document.getElementById('rsDashboardContent');if(!content)return;
 if(tab==='preferences'){renderPreferences(content);return}
 const rows=tracker[tab]||[];
 content.innerHTML=rows.length?rows.map(row=>{const j=row.job_snapshot||{};return '<div class="rs-job-row"><div><strong>'+esc(j.title||'Saved vacancy')+'</strong><span class="rs-muted">'+esc(j.company_name||'')+'</span><br><a href="'+esc(j.url||'#')+'" target="_blank" rel="noopener">Open original listing ↗</a></div><button type="button" data-rs-action="remove" data-kind="'+tab+'" data-job-id="'+esc(j.id||'')+'">Remove</button></div>'}).join(''):'<p class="rs-muted">No '+(tab==='saved'?'saved':'applied')+' jobs yet. You can add them from any vacancy card.</p>';
}
function renderPreferences(container){
 const categories=[...document.querySelectorAll('#category option')].map(o=>o.value).filter(Boolean);
 const categoryOptions=categories.map(c=>'<label><span><input type="checkbox" name="category" value="'+esc(c)+'" '+(preferences.categories.includes(c)?'checked':'')+'> '+esc(c)+'</span></label>').join('');
 const typeOptions=types.map(([v,label])=>'<label><span><input type="checkbox" name="employment_type" value="'+v+'" '+(preferences.employment_types.includes(v)?'checked':'')+'> '+label+'</span></label>').join('');
 container.innerHTML='<p class="rs-muted">Choose what you want to see first. These preferences rank matching vacancies; they never hide other jobs. All opportunities remain fully remote.</p><form id="rsPreferencesForm"><div class="rs-pref"><div class="wide"><strong>Job categories</strong><div class="rs-pref">'+(categoryOptions||'<span class="rs-muted">Categories load with the job feed.</span>')+'</div></div><div class="wide"><strong>Employment type</strong><div class="rs-pref">'+typeOptions+'</div></div><label>Experience level<select name="experience_level"><option value="any">Any experience</option><option value="entry">Entry level</option><option value="mid">Mid-level</option><option value="senior">Senior</option></select></label><div class="wide"><button class="rs-primary">Save preferences</button></div></div></form>';
 container.querySelector('[name=experience_level]').value=preferences.experience_level||'any';
}
async function handleModalClick(event){
 const tab=event.target.closest('[data-rs-tab]');if(tab){showAuth(tab.dataset.rsTab);return}
 const action=event.target.closest('[data-rs-action]');if(!action)return;
 const name=action.dataset.rsAction;
 if(name==='close'){closeModal();return}
 if(name==='recovery-saved'){await showDashboard();return}
 if(name==='logout'){try{await api('/api/auth/logout',{method:'POST'})}catch{}clearSession();showAuth('login');return}
 if(name==='tab'){dialog.querySelectorAll('[data-rs-action=tab]').forEach(b=>b.setAttribute('aria-selected',String(b===action)));if(action.dataset.tab==='preferences'){const c=document.getElementById('rsDashboardContent');renderPreferences(c)}else renderTrackerTab(action.dataset.tab);return}
 if(name==='remove'){
  try{await api('/api/tracker/'+action.dataset.kind+'/'+encodeURIComponent(action.dataset.jobId),{method:'DELETE'});await showDashboard();}catch(error){message(error.message);showDashboard()}return;
 }
}
async function savePreferences(form){
 const categories=[...form.querySelectorAll('[name=category]:checked')].map(x=>x.value);
 const employment_types=[...form.querySelectorAll('[name=employment_type]:checked')].map(x=>x.value);
 const experience_level=form.querySelector('[name=experience_level]').value;
 const result=await api('/api/preferences',{method:'PUT',body:JSON.stringify({categories,employment_types,experience_level})});
 preferences=result.preferences;refreshCards();message('Your preferences have been saved. Matching jobs are now prioritized.','success');showDashboard();
}
async function handlePreferencesSubmit(event){
 if(event.target.id!=='rsPreferencesForm')return;event.preventDefault();
 try{await savePreferences(event.target)}catch(error){message(error.message);showDashboard()}
}
async function handleCardAction(event){
 const button=event.target.closest('[data-rs-job-action]');if(!button)return;
 event.preventDefault();const jobId=button.dataset.jobId;
 if(!user()){openModal();return}
 const job=(window.RS_PUBLIC_JOBS||[]).find(j=>String(j.id)===jobId);
 if(!job)return;
 try{
  const kind=button.dataset.rsJobAction;
  await api('/api/tracker/'+kind,{method:'POST',body:JSON.stringify({job})});
  button.textContent=kind==='saved'?'Saved ✓':'Marked applied ✓';button.disabled=true;
 }catch(error){if(error.status===401)clearSession();openModal();message(error.message);showAuth('login')}
}
function jobExperience(job){const text=(job.title+' '+job.description).toLowerCase();if(/senior|staff|principal|lead|director|head of/.test(text))return 'senior';if(/junior|entry.level|graduate|intern|associate|trainee/.test(text))return 'entry';return 'mid'}
function categoryForJob(job){const card=[...document.querySelectorAll('#jobs .category-section .card')].find(c=>{const a=c.querySelector('.apply');return a&&a.href===job.url});return card?.closest('.category-section')?.dataset.categoryName||''}
function scoreJob(job){
 let score=0;const category=categoryForJob(job);const type=String(job.job_type||'').toLowerCase().replace(/[\s-]+/g,'_');
 if(preferences.categories.includes(category))score+=5;
 if(preferences.employment_types.some(t=>type.includes(t)))score+=3;
 if(preferences.experience_level!=='any'&&jobExperience(job)===preferences.experience_level)score+=1;
 return score;
}
function renderRecommendations(){
 const host=document.getElementById('jobs');if(!host)return;
 if(!user()||(!preferences.categories.length&&!preferences.employment_types.length&&preferences.experience_level==='any')){
  host.querySelector('.rs-recommended')?.remove();lastRecommendationSignature='';return;
 }
 const ranked=(window.RS_PUBLIC_JOBS||[]).map(job=>({job,score:scoreJob(job)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,4);
 const signature=JSON.stringify([preferences,ranked.map(x=>x.job.id)]);
 if(host.querySelector('.rs-recommended')&&signature===lastRecommendationSignature)return;
 host.querySelector('.rs-recommended')?.remove();
 lastRecommendationSignature=signature;
 if(!ranked.length)return;
 const section=document.createElement('section');section.className='rs-recommended';
 section.innerHTML='<div class="category-heading"><h2>Recommended for you</h2><span>Based on your preferences</span></div><p class="rs-recommended-note">Your preferences prioritize these matches. The full vacancy list remains available below.</p><div class="grid"></div>';
 const grid=section.querySelector('.grid');
 for(const item of ranked){const original=[...host.querySelectorAll('.category-section .card')].find(c=>c.querySelector('.apply')?.href===item.job.url);if(original)grid.appendChild(original.cloneNode(true))}
 if(grid.children.length)host.prepend(section);
}
function enhanceCards(){
 const host=document.getElementById('jobs');if(!host)return;
 host.querySelectorAll('.category-section .card').forEach(card=>{
  if(card.querySelector('.rs-actions'))return;
  const link=card.querySelector('.apply');if(!link)return;
  const job=(window.RS_PUBLIC_JOBS||[]).find(j=>j.url===link.href);if(!job)return;
  const actions=document.createElement('div');actions.className='rs-actions';
  actions.innerHTML='<button class="rs-job-action" type="button" data-rs-job-action="saved" data-job-id="'+esc(job.id)+'">☆ Save job</button><button class="rs-job-action" type="button" data-rs-job-action="applied" data-job-id="'+esc(job.id)+'">✓ Mark applied</button>';
  card.appendChild(actions);
 });
 renderRecommendations();
}
function refreshCards(){enhanceCards();updateTrigger()}
function init(){
 const header=document.querySelector('.top');if(header){const button=document.createElement('button');button.id='rsAccountTrigger';button.className='rs-account-trigger';button.type='button';button.addEventListener('click',openModal);header.appendChild(button);updateTrigger()}
 document.addEventListener('click',handleCardAction);
 document.addEventListener('submit',handlePreferencesSubmit);
 const host=document.getElementById('jobs');if(host){new MutationObserver(()=>enhanceCards()).observe(host,{childList:true,subtree:true});enhanceCards()}
 updateTrigger();
 if(user())api('/api/preferences').then(r=>{preferences=r.preferences||preferences;refreshCards()}).catch(()=>{clearSession()});
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
window.RSAccount={refresh:refreshCards};
})();