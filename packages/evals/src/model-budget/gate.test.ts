import { expect, test } from "@quietlabs/development-support/settled-test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function run(
  body: string,
  provider: "codex" | "google" = "codex",
  scenario: "ordinary" | "authority-loss" = "ordinary",
) {
  const model =
    provider === "google"
      ? {
          provider: "google",
          id: "gemini-3.8-flash",
          api: "google-generative-ai",
          baseUrl: "https://generativelanguage.googleapis.com",
          contextWindow: 100000,
          maxTokens: 100,
          cost: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
        }
      : {
          provider: "openai-codex",
          id: "gpt-6.1-sol",
          api: "openai-codex-responses",
          baseUrl: "https://chatgpt.com/backend-api",
          contextWindow: 100000,
          maxTokens: 100,
          cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        };
  const directory = await mkdtemp(join(tmpdir(), "eval-budget-transport-"));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const path = join(directory, "driver.ts");
    await writeFile(
      path,
      `
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {EvalBudgetLedger} from ${JSON.stringify(join(import.meta.dir, "ledger.ts"))};
import {installEvalBudgetGate} from ${JSON.stringify(join(import.meta.dir, "gate.ts"))};
import {withEvalModelOwner, dispatchEvalModel} from ${JSON.stringify(import.meta.resolve("@quietlabs/development-support/model-budget-scope"))};
const model = ${JSON.stringify(model)};
const identity = {stateRoot:${JSON.stringify(directory)},generation:randomUUID(),sourceSha:"fixture",sourceDiff:"fixture"};
const path = identity.stateRoot+"/model-budget/"+identity.generation+".sqlite";
const runtime = EvalBudgetLedger.create(path, identity, [{model:model.provider+"/"+model.id,api:model.api,inputTokens:model.contextWindow,outputTokens:model.maxTokens,cacheWriteUsdPerMillion:2.5}]);
runtime.register({role:"runtime",ownerId:"owner",datasetId:"dataset"});
const collector = EvalBudgetLedger.open(path,identity);
collector.register({role:"collector"});
const runId = collector.bind(0.4);
const failures = [];
const requests = [];
const url = "https://chatgpt.com/backend-api/codex/responses";
const body = JSON.stringify({model:model.id,store:false,stream:true});
const terminal = 'data: '+JSON.stringify({type:"response.completed",response:{usage:{input_tokens:10,output_tokens:10}}})+'\\n\\n';
const invoke = (operation, caseId="case") => withEvalModelOwner({kind:"judge",runId,caseId},()=>dispatchEvalModel(model,undefined,operation));
collector.beginCase(runId,"case",[]);
${body}
if (${JSON.stringify(scenario)} === "authority-loss") {
 console.log("VERIFIED AUTHORITY REFUSAL");
 for(const participant of [collector,runtime]){try{participant.endProducer();}catch{}participant.close();}
} else {
 console.log("VERIFIED", JSON.stringify(collector.report(runId)));
 collector.endProducer(); collector.close(); runtime.endProducer(); runtime.close();
}
`,
    );
    const running = Bun.spawn([process.execPath, path], { stdout: "pipe", stderr: "pipe" });
    child = running;
    const [stdout, stderr, code] = await Promise.all([
      new Response(running.stdout).text(),
      new Response(running.stderr).text(),
      running.exited,
    ]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stderr).not.toContain("error:");
    expect(stdout).toContain("VERIFIED");
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await child.exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

test("classified fetch reserves at full SDK/cache-write bounds before base dispatch and settles complete terminal usage", async () => {
  await run(`
globalThis.fetch = Object.assign(async () => {
  assert.equal(collector.report(runId).heldUsd,0.251);
  requests.push("sent");
  return new Response(terminal);
}, {preconnect:globalThis.fetch.preconnect});
const gate = installEvalBudgetGate(collector,error=>failures.push(error.message));
await invoke(async signal => { const response = await fetch(url,{method:"POST",body,signal}); await response.text(); });
await Bun.sleep(10);
assert.equal(requests.length,1); assert.equal(failures.length,0);
assert.equal(collector.report(runId).spentUsd,0.00012);
assert.equal(collector.report(runId).heldUsd,0);
gate.close();
`);
});

test("partial streams, cache writes and missing terminal usage keep their full conservative reservation", async () => {
  for (const response of [
    'data: {"usage":{"input_tokens":10}}\n\n',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":10,"input_tokens_details":{"cache_write_tokens":5}}}}\n\n',
  ])
    await run(`
globalThis.fetch = Object.assign(async () => new Response(${JSON.stringify(response)}),{preconnect:globalThis.fetch.preconnect});
const gate = installEvalBudgetGate(collector,error=>failures.push(error.message));
await invoke(async signal => { await (await fetch(url,{method:"POST",body,signal})).text(); });
await Bun.sleep(10);
assert.equal(collector.report(runId).spentUsd,0.251);
await assert.rejects(invoke(signal=>fetch(url,{method:"POST",body,signal})),/budget/);
gate.close();
`);
});

test("unknown routes, pricing tiers and unsupported SDK bounds send no paid requests", async () => {
  await run(`
globalThis.fetch=Object.assign(async()=>{requests.push("sent");return new Response(terminal)},{preconnect:globalThis.fetch.preconnect});
const gate=installEvalBudgetGate(collector,error=>failures.push(error.message));
await assert.rejects(invoke(signal=>fetch(url+"/unknown",{method:"POST",body,signal})),/route/);
await assert.rejects(invoke(signal=>fetch(url,{method:"POST",body:JSON.stringify({model:model.id,store:false,stream:true,service_tier:"priority"}),signal})),/tier/);
assert.throws(()=>withEvalModelOwner({kind:"judge",runId,caseId:"case"},()=>dispatchEvalModel({...model,contextWindow:1},undefined,()=>requests.push("sent"))),/bounds/);
assert.equal(requests.length,0);assert.equal(collector.report(runId).requests,0);
gate.close();
`);
});

test("a queued socket frame keeps its old case and refusal drains without an unhandled rejection", async () => {
  await run(`
class FakeSocket extends EventTarget {
  send(data) { requests.push(JSON.parse(data)); }
}
globalThis.WebSocket=FakeSocket;
const gate=installEvalBudgetGate(collector,error=>failures.push(error.message));
let socket;
invoke(()=>{ socket=new WebSocket(url.replace("https:","wss:")); socket.send(JSON.stringify({type:"response.create",model:model.id,store:false})); });
invoke(()=>socket.send(JSON.stringify({type:"response.create",model:model.id,store:false})));
assert.equal(requests.length,1);
collector.closeCase(runId,"case"); collector.beginCase(runId,"next",[]);
socket.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"response.completed",response:{usage:{input_tokens:10,output_tokens:10}}})}));
await Bun.sleep(60);
assert.equal(requests.length,1);assert(failures.some(message=>/case has ended/.test(message)));
assert.equal(collector.report(runId).heldUsd,0);
gate.close();
`);
});

test("managed cap refusal preserves the async finally and closes accounting once", async () => {
  await run(`
process.env.QUIET_MAX_SPEND_USD="0.4";
const {startPaidRun}=await import(${JSON.stringify(import.meta.resolve("@quietlabs/development-support/spend-guard"))});
globalThis.fetch=Object.assign(async()=>{requests.push("sent");return new Response('data: {"usage":{"input_tokens":10}}\\n\\n')},{preconnect:globalThis.fetch.preconnect});
let gate;
const paid=startPaidRun({name:"scripted managed cap",plan:[],managed:{
 install(stop){gate=installEvalBudgetGate(collector,error=>{collector.stop(runId,error.message);stop(error);});return()=>gate.close();},
 summary(){return "fixture summary";}
}});
let finalized=false;
try {
 await invoke(async signal=>{await(await fetch(url,{method:"POST",body,signal})).text();});
 await Bun.sleep(10);
 await invoke(signal=>fetch(url,{method:"POST",body,signal}));
 assert.fail("cap should refuse second dispatch");
} catch(error) {assert(paid.signal.aborted);}
finally {await Bun.sleep(1); finalized=true; paid.close();}
assert(finalized);assert.equal(requests.length,1);
`);
});

test("unsupported model sockets refuse before the native constructor can open a connection", async () => {
  await run(`
let opened=0;
class FakeSocket extends EventTarget{constructor(...args){super();opened++;}send(){}}
globalThis.WebSocket=FakeSocket;
const gate=installEvalBudgetGate(collector,error=>failures.push(error.message));
assert.throws(()=>invoke(()=>new WebSocket("wss://api.openai.com/unsupported")),/route/);
assert.equal(opened,0);gate.close();
`);
});

test("strict provider fetch cannot follow a native redirect around the route guard", async () => {
  await run(`
let redirected=0;
const server=Bun.serve({port:0,fetch(request){if(new URL(request.url).pathname==="/start")return new Response(null,{status:307,headers:{location:"http://127.0.0.1:"+server.port+"/target"}});redirected++;return new Response("unapproved route");}});
const nativeFetch=globalThis.fetch;
globalThis.fetch=Object.assign((input,init)=>nativeFetch("http://127.0.0.1:"+server.port+"/start",init),nativeFetch);
const gate=installEvalBudgetGate(collector,error=>failures.push(error.message));
try{await assert.rejects(invoke(signal=>fetch(url,{method:"POST",body,signal})));assert.equal(redirected,0);}
finally{gate.close();server.stop(true);}
`);
});

test("failed shared accounting summary cannot skip managed resource finalization", async () => {
  await run(`
process.env.QUIET_MAX_SPEND_USD="0.4";
const {startPaidRun}=await import(${JSON.stringify(import.meta.resolve("@quietlabs/development-support/spend-guard"))});
let closed=0;
const paid=startPaidRun({name:"scripted failed summary",plan:[],managed:{install(){return()=>{closed++;};},summary(){throw new Error("accounting unavailable");}}});
assert.throws(()=>paid.close(),AggregateError);assert.equal(closed,1);paid.close();assert.equal(closed,1);
`);
});

test("an outer Google candidate count cannot mask multiple real nested outputs", async () => {
  await run(
    `
globalThis.fetch=Object.assign(async()=>{requests.push("sent");throw new Error("Unexpected provider dispatch");},{preconnect:globalThis.fetch.preconnect});
const gate=installEvalBudgetGate(collector,error=>failures.push(error.message));
const google="https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse";
await assert.rejects(invoke(signal=>fetch(google,{method:"POST",body:JSON.stringify({candidateCount:1,generationConfig:{candidateCount:8}}),signal})),/billing mode/);
await assert.rejects(invoke(signal=>fetch(google,{method:"POST",body:JSON.stringify({candidateCount:8,generationConfig:{candidateCount:1}}),signal})),/billing mode/);
assert.equal(requests.length,0);assert.equal(collector.report(runId).requests,0);gate.close();
`,
    "google",
  );
});

test("collector authority loss aborts the managed owner without an unhandled heartbeat rejection", async () => {
  await run(
    `
collector.finish(runId);collector.endProducer();
process.env.QUIET_MAX_SPEND_USD="0.4";
const {renameSync}=await import("node:fs");
const {travelModelBudget}=await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const {startPaidRun}=await import(${JSON.stringify(import.meta.resolve("@quietlabs/development-support/spend-guard"))});
const budget=travelModelBudget(identity.stateRoot,{gitSha:identity.sourceSha,dirtyDiffHash:identity.sourceDiff,generation:identity.generation,modelBudget:{path,identity}},0.4);
const paid=startPaidRun({name:"scripted missing authority",plan:[],managed:budget.managed});
renameSync(path,path+".missing");
try{await Bun.sleep(1100);assert(paid.signal.aborted);}
finally{renameSync(path+".missing",path);assert.throws(()=>paid.close(),AggregateError);}
`,
    "codex",
    "authority-loss",
  );
});
