import { readFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const contract=JSON.parse(readFileSync(new URL('./contract.json',import.meta.url),'utf8'));
const repository=contract.repository;
const repoID=contract.repository_id;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const identifier = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const bot = 'github-actions[bot]';
const protect = value => String(value).replace(/[&<>@\[\]]/g, c => `&#${c.charCodeAt(0)};`);
const requirements=contract.requirements;

export function eventIdentity(event, env) {
  const pr=event.pull_request;
  if(env.GITHUB_EVENT_NAME!=='pull_request'||env.GITHUB_REPOSITORY!==repository||event.repository?.id!==repoID||
      event.repository.private!==false||pr?.head?.repo?.id!==repoID||pr?.base?.repo?.id!==repoID||pr.base.ref!=='main'||
      !Number.isSafeInteger(pr.number)||env.GITHUB_REF!==`refs/pull/${pr.number}/merge`||
      ![pr.head.sha,pr.base.sha,env.GITHUB_SHA].every(sha)||![env.GITHUB_RUN_ID,env.GITHUB_RUN_ATTEMPT].every(identifier)) throw Error('Ineligible public PR');
  return {mode:env.PUBLIC_REVIEW_MODE,pr:pr.number,head:pr.head.sha,baseTip:pr.base.sha,merge:env.GITHUB_SHA,
    run:env.GITHUB_RUN_ID,attempt:env.GITHUB_RUN_ATTEMPT};
}

export function validateRoutes(response,identity) {
  const run=`${identity.run}/${identity.attempt}`;
  if(!Array.isArray(response?.routes)||response.routes.length!==requirements.length||response.routes.some(row=>
    row.pool!=='github'||Object.keys(row.selectors||{}).length!==1||JSON.stringify(JSON.parse(row.selectors[run]))!==JSON.stringify([contract.standard_runner]))) throw Error('Invalid public placement');
  return response.routes;
}

export function validateReport(response,identity) {
  if(!response||!['review_pass','findings','reviewer_unavailable',...(identity.mode==='coherence'?['planned']:[])].includes(response.decision)||
      response.mode!==identity.mode||response.head!==identity.head||response.merge!==identity.merge||response.run!==identity.run||response.attempt!==identity.attempt||
      typeof response.summary!=='string'||sensitive.test(JSON.stringify(response))||!Array.isArray(response.findings)||!Array.isArray(response.advisories)||
      (response.decision==='findings')!==(response.findings.length>0)||response.findings.length>20||response.advisories.length>20)throw Error('Invalid public review report');
  for(const row of response.findings)if(!['critical','high','medium','low'].includes(row.severity)||!Number.isFinite(row.confidence)||
    row.confidence<0||row.confidence>1||!Number.isSafeInteger(row.line)||row.line<1||!['old','new'].includes(row.side)||
    ![row.file,row.impact,row.fix,row.verification].every(v=>typeof v==='string'&&v.length>0))throw Error('Invalid finding');
  return response;
}

async function worker(path,body) {
  const endpoint=JSON.parse(readFileSync(new URL('./endpoint.json',import.meta.url),'utf8')).url;
  const url=new URL(endpoint||'');
  if(url.protocol!=='https:'||url.pathname!=='/'||url.username||url.password||url.search||url.hash)throw Error('Public review service not qualified');
  const identity=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if(identity.protocol!=='https:'||!identity.hostname.endsWith('.actions.githubusercontent.com'))throw Error('Invalid identity endpoint');
  identity.searchParams.set('audience',contract.audience);
  const auth=await fetch(identity,{headers:{Authorization:`Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!auth.ok)throw Error('OIDC unavailable');
  const {value}=await auth.json();
  const response=await fetch(new URL(path,url),{method:'POST',headers:{Authorization:`Bearer ${value}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(path==='/plan-public'?30000:22*60*1000)});
  if(!response.ok)throw Error('Public reviewer unavailable');
  const raw=await response.text();if(raw.length>60000)throw Error('Oversized response');
  return JSON.parse(raw);
}

function gitHub(token) {
  return async(path,method='GET',data)=>{
    const response=await fetch(`https://api.github.com${path}`,{method,headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},
      body:data===undefined?undefined:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(30000)});
    if(!response.ok){const error=Error('GitHub publication unavailable');error.status=response.status;throw error;}
    return response.json();
  };
}

async function pages(api,path) {
  const rows=[];
  for(let page=1;page<=20;page++){const row=await api(`${path}?per_page=100&page=${page}`);rows.push(...row);if(row.length<100)return rows;}
  throw Error('Review history exceeds bounds');
}

function digest(mode,row) {return createHash('sha256').update(JSON.stringify([mode,row.file,row.side,row.line,row.impact.trim().toLowerCase().replace(/\s+/g,' ')])).digest('hex');}
function marked(row,marker) {return row.user?.login===bot&&row.user?.type==='Bot'&&row.body?.includes(marker);}
const sensitive=/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|sk-(?:proj-)?[A-Za-z0-9_-]{24,})\b/;
const unavailable=()=>({decision:'reviewer_unavailable',summary:'A valid review could not be obtained.',findings:[],advisories:[]});

export async function publish(api,identity,obtain) {
  const path=`/repos/${repository}/pulls/${identity.pr}`;
  const statusPath=`/repos/${repository}/statuses/${identity.merge}`;
  const context=contract.contexts[identity.mode];
  const marker=`<!-- lacneu-codex-review:v1:${identity.mode}:${identity.pr}:${identity.head}:${identity.merge}:`;
  const findingMarker=id=>`<!-- lacneu-codex-finding:v1:${identity.mode}:${identity.head}:${id} -->`;
  const current=async()=>{const pr=await api(path);return pr.state==='open'&&pr.head.sha===identity.head&&pr.base.sha===identity.baseTip&&pr.merge_commit_sha===identity.merge&&pr.head.repo.id===repoID&&pr.base.repo.id===repoID;};
  const status=(state,description)=>api(statusPath,'POST',{context,state,description});
  if(!await current())return;
  const reviews=await pages(api,`${path}/reviews`);
  const saved=reviews.find(row=>row.commit_id===identity.head&&marked(row,marker+'complete -->'));
  const comments=await pages(api,`${path}/comments`);
  const expected=saved?(/<!-- lacneu-fingerprints:([a-f0-9,]+) -->/.exec(saved.body)?.[1].split(',')||[]):[];
  const anyDigest=id=>comments.some(row=>marked(row,`:${id} -->`)&&row.body.includes(`lacneu-codex-finding:v1:${identity.mode}:`));
  if(saved&&expected.every(anyDigest)){await status('success','Review already published');return;}
  await status('pending','Independent review publication pending');
  let report=unavailable();try{report=validateReport(await obtain(),identity);}catch{}
  let complete=report.decision!=='reviewer_unavailable';const fingerprints=[];
  const unresolved=async id=>{
    let after=null;
    const query='query($after:String){repository(owner:"lacneu",name:"atrium"){pullRequest(number:'+identity.pr+'){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved comments(first:1){nodes{body author{__typename login}}}}}}}}';
    for(let page=0;page<20;page++){
      const result=await api('/graphql','POST',{query,variables:{after}});const threads=result.data?.repository?.pullRequest?.reviewThreads;
      if(result.errors||!threads)throw Error('Review threads unavailable');
      if(threads.nodes.some(t=>!t.isResolved&&t.comments.nodes.some(c=>c.author?.__typename==='Bot'&&c.author.login==='github-actions'&&c.body.includes(`lacneu-codex-finding:v1:${identity.mode}:`)&&c.body.includes(`:${id} -->`))))return true;
      if(!threads.pageInfo.hasNextPage)return false;after=threads.pageInfo.endCursor;
    }throw Error('Review history exceeds bounds');
  };
  try {
    for(const row of report.findings){
      if(!await current())return;
      const id=digest(identity.mode,row);const tag=findingMarker(id);
      if(!comments.some(c=>c.commit_id===identity.head&&marked(c,tag))&&!(anyDigest(id)&&await unresolved(id))){
        const body=[tag,`**${protect(row.severity)}** (${row.confidence})`,`${protect(row.file)}:${row.line} (${row.side})`,protect(row.impact),`Fix: ${protect(row.fix)}`,`Verification: ${protect(row.verification)}`,row.documentation?`Reference: ${protect(row.documentation)}\nImplementation: ${protect(row.implementation)}\nStatus: ${protect(row.status)}`:''].join('\n\n');
        try{await api(`${path}/comments`,'POST',{body,path:row.file,commit_id:identity.head,line:row.line,side:row.side==='old'?'LEFT':'RIGHT'});}
        catch(error){if(error.status!==422)throw error;await api(`${path}/comments`,'POST',{body,path:row.file,commit_id:identity.head,subject_type:'file'});}
      }fingerprints.push(id);
    }
  }catch{complete=false;report=unavailable();}
  if(!await current())return;
  const body=[marker+(complete?'complete':'unavailable')+' -->',`## Independent ${identity.mode} review`,
    `Head: \`${identity.head}\` — **${report.decision}**`,protect(report.summary),
    fingerprints.length?`<!-- lacneu-fingerprints:${fingerprints.join(',')} -->`:'',
    ...report.advisories.map(row=>`- Advisory (${protect(row.level)}): ${protect(row.file)} — ${protect(row.suggestion)}`)].join('\n\n');
  const prior=reviews.find(r=>r.commit_id===identity.head&&marked(r,marker+'unavailable -->'));
  if(prior)await api(`${path}/reviews/${prior.id}`,'PUT',{body});
  else await api(`${path}/reviews`,'POST',{commit_id:identity.head,event:'COMMENT',body});
  if(complete&&await current()){
    const after=await pages(api,`${path}/reviews`);const threads=await pages(api,`${path}/comments`);
    if(after.some(row=>row.commit_id===identity.head&&marked(row,marker+'complete -->'))&&fingerprints.every(id=>threads.some(row=>marked(row,`:${id} -->`)&&row.body.includes(`lacneu-codex-finding:v1:${identity.mode}:`))))await status('success','Review and conversations published');
  }
}

async function main(){
  const event=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));const identity=eventIdentity(event,process.env);
  if(identity.mode==='plan'){
    const routes=validateRoutes(await worker('/plan-public',{...identity,requirements}),identity);
    appendFileSync(process.env.GITHUB_OUTPUT,`routes=${JSON.stringify(routes)}\n`);return;
  }
  if(!['adversarial','coherence'].includes(identity.mode))throw Error('Invalid mode');
  await publish(gitHub(process.env.PUBLIC_REVIEW_GITHUB_TOKEN),identity,()=>worker('/review-public',identity));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,'Independent public reviewer unavailable; merge publication not granted.\n');
  console.error('Independent public reviewer unavailable');
});
