import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const standIn = `
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
const send = (value) => console.log(JSON.stringify(value));
const t = 'native-thread'; const turn = 'native-turn';
let settings;
const done = (text) => {
  send({method:'item/completed',params:{threadId:t,turnId:turn,item:{type:'agentMessage',id:'msg',text}}});
  send({method:'turn/completed',params:{threadId:t,turn:{id:turn,status:'completed',items:[]}}});
};
for await (const line of createInterface({input:process.stdin})) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'approval') { done(result?.decision); continue; }
  if (method === 'initialized') continue;
  let value;
  if (method === 'initialize') value = {userAgent:'dsh/0.180.0'};
  if (method === 'account/read') value = {requiresOpenaiAuth:true,account:{type:'chatgpt'}};
  if (method === 'config/read') value = {config:{}};
  if (method === 'thread/resume') assert.equal(params.threadId, t);
  if (method === 'thread/start' || method === 'thread/resume') {
    settings = params;
    value = {cwd:params.cwd,model:'gpt-fixture',modelProvider:'openai',approvalPolicy:params.approvalPolicy,
      approvalsReviewer:'user',thread:{id:t,cwd:params.cwd,modelProvider:'openai',status:{type:'idle'}},
      sandbox:params.sandbox === 'workspace-write' ? {type:'workspaceWrite',excludeSlashTmp:true,excludeTmpdirEnvVar:true,writableRoots:[]}
        : {type:params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'readOnly'}};
  }
  if (method === 'review/start') {
    assert.equal(settings.sandbox, 'read-only');
    send({id,result:{reviewThreadId:t,turn:{id:turn,status:'inProgress'}}});
    const item={type:'exitedReviewMode',id:'review',review:JSON.stringify(params.target)};
    send({method:'turn/completed',params:{threadId:t,turn:{id:turn,status:'completed',items:[item]}}});
    continue;
  }
  if (method === 'turn/steer') {
    assert.equal(params.expectedTurnId, turn);
    send({id,result:{turnId:turn}});
    done(params.input[0].text);
    continue;
  }
  if (method === 'turn/interrupt') { send({id,result:{}}); continue; }
  if (method === 'turn/start') value = {turn:{id:turn,status:'inProgress'}};
  if (!value) process.exit(9);
  send({id,result:value});
  if (method === 'turn/start') {
    send({method:'turn/started',params:{threadId:t,turn:{id:turn}}});
    assert.equal(params.approvalPolicy, settings.approvalPolicy);
    assert.equal(params.sandboxPolicy.type, {'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'}[settings.sandbox]);
    if (params.input[0].text === 'wait for steering') continue;
    if (settings.approvalPolicy === 'on-request') send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:t,turnId:turn,itemId:'cmd',cwd:params.cwd,command:'echo test'}});
    else done(params.input[0].text);
  }
}
`

export async function fakeCodex(dir) {
  const bin = join(dir, 'codex-fixture')
  // Native shell wrapper preserves executable paths containing spaces.
  const shQuote = value => `'${value.replaceAll("'", "'\\''")}'`
  const electron = process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  await writeFile(bin, `#!/bin/sh\n${electron}exec ${shQuote(process.execPath)} "$0.mjs" "$@"\n`, { mode: 0o700 })
  await writeFile(`${bin}.mjs`, standIn)
  return bin
}
