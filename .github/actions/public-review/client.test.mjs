import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {eventIdentity,validateRoutes,validateReport,publish} from './client.mjs';
const repo={id:1269494089,private:false};
const identity={mode:'coherence',pr:7,head:'a'.repeat(40),baseTip:'b'.repeat(40),merge:'c'.repeat(40),run:'10',attempt:'1'};
const env={GITHUB_EVENT_NAME:'pull_request',GITHUB_REPOSITORY:'lacneu/atrium',GITHUB_REF:'refs/pull/7/merge',GITHUB_SHA:identity.merge,
  GITHUB_RUN_ID:'10',GITHUB_RUN_ATTEMPT:'1',PUBLIC_REVIEW_MODE:'coherence'};
const event={repository:repo,pull_request:{number:7,head:{sha:identity.head,repo},base:{sha:identity.baseTip,ref:'main',repo}}};
const report=(decision,findings=[])=>({...identity,decision,summary:'Fixture review',findings,advisories:[]});
const finding={severity:'high',confidence:0.95,file:'src/example.ts',side:'new',line:1,impact:'Missing reference',fix:'Document behavior',verification:'Check reference',documentation:'No reference',implementation:'src/example.ts:1',status:'undocumented'};

test('public event excludes a fork or mismatched exact revision',()=>{
  assert.deepEqual(eventIdentity(event,env),identity);
  assert.throws(()=>eventIdentity({...event,pull_request:{...event.pull_request,head:{...event.pull_request.head,repo:{id:2}}}},env));
  assert.throws(()=>eventIdentity(event,{...env,GITHUB_REF:'refs/pull/8/merge'}));
});
test('public placement accepts only a bound standard GitHub runner',()=>{
  const route={pool:'github',selectors:{'10/1':'["ubuntu-24.04"]'}};
  assert.equal(validateRoutes({routes:[route,route]},identity).length,2);
  assert.throws(()=>validateRoutes({routes:[route,{pool:'desktop',selectors:route.selectors}]},identity));
  assert.throws(()=>validateRoutes({routes:[route,{pool:'github',selectors:{'10/2':'["ubuntu-24.04"]'}}]},identity));
});
test('report must bind exact mode and revision, and findings consistency',()=>{
  assert.equal(validateReport(report('planned'),identity).decision,'planned');
  assert.throws(()=>validateReport(report('findings'),identity));
  assert.throws(()=>validateReport({...report('review_pass'),merge:'d'.repeat(40)},identity));
});
function fixture() {
  const user={login:'github-actions[bot]',type:'Bot'};
  const state={reviews:[],comments:[],statuses:[],stale:false,failSummary:false,failLine:false,head:identity.head,merge:identity.merge};
  const api=async(path,method,data)=>{
    if(path.endsWith('/pulls/7'))return{state:'open',head:{sha:state.stale?'d'.repeat(40):state.head,repo},base:{sha:identity.baseTip,repo},merge_commit_sha:state.merge};
    if(path.includes('/reviews?'))return state.reviews;
    if(path.includes('/comments?'))return state.comments;
    if(path.includes('/statuses/')){state.statuses.push(data);return{};}
    if(path==='/graphql')return {data:{repository:{pullRequest:{reviewThreads:{pageInfo:{hasNextPage:false},nodes:state.comments.map(row=>({isResolved:row.resolved===true,comments:{nodes:[{body:row.body,author:{__typename:'Bot',login:'github-actions'}}]}}))}}}}};
    if(path.endsWith('/comments')){if(state.failLine&&data.line){const err=Error('bad line');err.status=422;throw err;}state.comments.push({...data,user});return{};}
    if(path.endsWith('/reviews')&&method==='POST'){if(state.failSummary)throw Error('unavailable');state.reviews.push({...data,user,id:state.reviews.length+1});return{};}
    if(path.includes('/reviews/')&&method==='PUT'){state.reviews[Number(path.split('/').at(-1))-1].body=data.body;return{};}
    throw Error('Unexpected public API call');
  };return {state,api};
}
test('findings publish a conversation and success status; repeated head is idempotent',async()=>{
  const {state,api}=fixture();state.failLine=true;
  await publish(api,identity,async()=>report('findings',[finding]));
  assert.equal(state.comments.length,1);assert.equal(state.comments[0].subject_type,'file');
  assert.equal(state.statuses.at(-1).state,'success');assert.equal(state.statuses.at(-1).context,'lacneu/review/reference-published');
  await publish(api,identity,async()=>{throw Error('do not rerun');});assert.equal(state.comments.length,1);assert.equal(state.reviews.length,1);
  state.stale=true;const before=state.statuses.length;await publish(api,identity,async()=>report('review_pass'));assert.equal(state.statuses.length,before);
});
test('unavailable remains pending; a failed summary cannot attest publication',async()=>{
  const {state,api}=fixture();await publish(api,identity,async()=>{throw Error('offline');});
  assert.equal(state.statuses.at(-1).state,'pending');assert.equal(state.reviews.length,1);
  await publish(api,identity,async()=>report('review_pass'));assert.equal(state.statuses.at(-1).state,'success');assert.equal(state.reviews.length,1);
  const failed=fixture();failed.state.failSummary=true;await assert.rejects(publish(failed.api,identity,async()=>report('findings',[finding])));
  assert.equal(failed.state.statuses.at(-1).state,'pending');
});


test('public-only contract projection matches the agreed version',()=>{
  const bytes=readFileSync(new URL('./contract.json',import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),'d9def9a8914d1bb85d0937bffbac60f6cdedd80ba09721607227d482e60c5828');
});


test('public publication reuses an unresolved bot thread across heads',async()=>{
  const {state,api}=fixture();
  await publish(api,identity,async()=>report('findings',[finding]));
  const next={...identity,head:'d'.repeat(40),merge:'e'.repeat(40)};
  state.head=next.head;state.merge=next.merge;
  await publish(api,next,async()=>({...report('findings',[finding]),...next}));
  assert.equal(state.comments.length,1);assert.equal(state.statuses.at(-1).state,'success');
  state.comments[0].resolved=true;
  const later={...next,head:'f'.repeat(40),merge:'1'.repeat(40)};
  state.head=later.head;state.merge=later.merge;
  await publish(api,later,async()=>({...report('findings',[finding]),...later}));
  assert.equal(state.comments.length,2);assert.equal(state.statuses.at(-1).state,'success');
});
