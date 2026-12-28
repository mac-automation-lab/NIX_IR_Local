import assert from "node:assert/strict";
import test from "node:test";
import { compare, parseRelease, progress, update, verified } from "./updater.mjs";

const target = "3.26.0", local = "3.25.3";
const url = "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/" + "a".repeat(40);
const ruby = ['cask "nix-ir" do', '  version "'+target+'"', '  sha256 "'+"b".repeat(64)+'"',
  '  url "'+url+'"', 'end', ''].join("\n");
const release = parseRelease(ruby);
const prior = {state:"available", version:target, fingerprint:release.fingerprint};
const proof = {status:"verified", composer:"active", hooks:3,
  stats:{directHook:true, modelCalls:0, decision:"block"}};

function rig(overrides = {}) {
  const states = [];
  let version = local;
  const options = {
    previous:prior, save: row => states.push(row), getRelease: () => release, getVersion: () => version,
    pending: () => false, now: () => 1e9,
    perform: async (next, send) => {
      send({state:"hooks"});
      version = next.version;
      send({state:"access"});
      send({state:"verifying"});
    },
    ...overrides,
  };
  return {states, run:(mode="apply",wanted=target) => update(mode,wanted,options)};
}

test("stable versions are numeric and strict", () => {
  assert.equal(compare("3.10.0","3.9.99"),1);
  assert.equal(compare("4.0.0","4.0.0"),0);
  assert.equal(compare("4.0.0","4.0.1"),-1);
  for (const invalid of ["3.00.0", "v1.2.3", "4.0", "3.2.5-dev", "1.2.3/", "latest"])
    assert.throws(() => compare(invalid,local));
});

test("release data requires the correct project, pinned archive and unique fields", () => {
  for (const wrong of [ruby.replace("nix-ir","wrong"),ruby.replace(url,"https://example.com/a"),
    ruby.replace("mac-automation-lab","someone"),ruby.replace("a".repeat(40),"main"),
    ruby.replace("b".repeat(64),"f"),ruby.replace(target,"$(command)"),ruby+'  version "7.0.0"\n',
    ruby + "a".repeat(16385)]) assert.throws(() => parseRelease(wrong));
});

test("a manual check can announce but never install", async () => {
  for (const [version,result] of [[local,"available"],[target,"current"],["4.0.0","current"]]) {
    const r=rig({getVersion:()=>version,perform:()=>assert.fail()});
    assert.equal(await r.run("check"),true);
    assert.deepEqual(r.states.map(s=>s.state),["checking",result]);
    assert.ok(r.states.every(s=>!JSON.stringify(s).includes(url)));
  }
});

test("startup and hourly polls share one 24h cooldown, manual checks bypass it", async () => {
  let calls=0;
  const r=rig({previous:{...prior,at:1e9-86399999},getRelease:()=>{calls++;return release;}});
  await r.run("daily");
  assert.equal(calls,0);
  assert.equal(r.states.length,0);
  await r.run("check");
  assert.equal(calls,1);
  const old=rig({previous:{...prior,at:1e9-86400000}});
  await old.run("daily");
  assert.equal(old.states.at(-1).state,"available");
});

test("rejects stale buttons, release replacement and downgrades before execution", async () => {
  for(const override of [{previous:{}},{previous:{...prior,version:local}},
    {getRelease:()=>parseRelease(ruby.replace("b".repeat(64),"c".repeat(64)))},
    {getRelease:()=>({...release,version:"4.0.0"})},{getVersion:()=>target},{getVersion:()=>"5.0.0"}]){
    let calls=0;
    const r=rig({...override,perform:()=>calls++});
    assert.equal(await r.run(),false);
    assert.equal(calls,0);
    assert.equal(r.states.at(-1).code,"changed");
  }
});

test("verified is published only after approval, process success and matching local version", async () => {
  const r=rig();
  assert.equal(await r.run(),true);
  assert.deepEqual(r.states.map(s=>s.state),["updating","hooks","access","verifying","verified"]);
  assert.equal(r.states.at(-1).installed,target);
  const noChange=rig({perform:async()=>{}});
  await noChange.run();
  assert.equal(noChange.states.at(-1).code,"verification");
});

test("same-version approval timeout is resumable even after the app was replaced", async () => {
  const r=rig({pending:()=>true,getVersion:()=>target});
  await r.run("check");
  const previous=r.states.at(-1);
  assert.equal(previous.code,"timeout");
  const retry=rig({pending:()=>true,getVersion:()=>target,previous});
  assert.equal(await retry.run(),true);
});

test("errors never forward a URL, a command or arbitrary failure text into status", async () => {
  const r=rig({getRelease:()=>{throw Object.assign(Error(url),{reason:"network"});}});
  await r.run("check");
  assert.equal(r.states.at(-1).code,"network");
  assert.ok(!JSON.stringify(r.states).includes(url));
  assert.equal(progress({status:"waiting",phase:"hooks",message:url}).state,"hooks");
  assert.equal(progress({status:"waiting",phase:"access",timedOut:true}).code,"timeout");
  assert.equal(progress({status:"failed",rollback:{conflicts:["composer"]}}).code,"conflict");
  assert.equal(progress({step:"plugin:verify"}).state,"verifying");
});

test("approval, successful exit or a partial verification cannot stand in for proof", () => {
  assert.equal(verified(proof),true);
  for(const changes of [{status:"waiting"},{composer:"access"},{hooks:2},{stats:{}},
    {stats:{...proof.stats,modelCalls:1}},{stats:{...proof.stats,directHook:false}}])
    assert.equal(verified({...proof,...changes}),false);
});
