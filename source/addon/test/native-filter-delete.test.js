/* MCP for Thunderbird - Paulo Edition.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFileSync} from "node:fs";
const source = readFileSync(new URL("../api/pauloFilters/implementation.js",import.meta.url),"utf8");

// Run the actual privileged implementation in a controlled XPCOM mock.
// This does not claim to test a real Thunderbird filter file.
function fixture(opts={}) {
  const files=new Map([["/mail",{dir:true}]]);
  const trace=[];
  class File {
    constructor(path){this.path=path;}
    get parent(){return new File(this.path.slice(0,this.path.lastIndexOf("/")));}
    get leafName(){return this.path.split("/").at(-1);}
    clone(){return new File(this.path);}
    append(n){this.path+="/"+n;}
    exists(){return files.has(this.path);}
    isFile(){return this.exists()&&!files.get(this.path).dir;}
    isDirectory(){return !!files.get(this.path)?.dir;}
    isSymlink(){return !!files.get(this.path)?.symlink;}
    create(_type,mode){files.set(this.path,{dir:true,mode});}
    get fileSize(){return files.get(this.path).data.length;}
    set permissions(mode){files.get(this.path).mode=mode;}
    copyTo(dir,n){trace.push("backup"); if(opts.backupFailure)throw Error("backup failed");files.set(dir.path+"/"+n,{data:files.get(this.path).data});}
  }
  const make=(name)=>({filterName:name,filterDesc:"",enabled:false,temporary:false,unparseable:false,
    filterType:16,searchTerms:[],actionCount:1,getActionAt:()=>({type:7})});
  const original=[make("Before"),make("Target"),make("After")];
  let filters=[...original]; const snapshot=()=>JSON.stringify(filters.map(x=>[x.filterName,x.filterDesc,x.enabled]));
  const file=new File("/mail/msgFilterRules.dat");
  const previous=snapshot(); if(!opts.noFile)files.set(file.path,{data:previous});
  let saves=0;
  const list={defaultFile:file,get filterCount(){return filters.length;},getFilterAt:i=>filters[i],
    removeFilterAt(i){trace.push("remove");filters.splice(i,1);if(opts.removeFailure)throw Error("native removal failed after mutation");},
    insertFilterAt(i,f){trace.push("restore");filters.splice(i,0,f);},
    saveToDefaultFile(){trace.push("save");saves++;if(opts.saveFailure&&saves===1)throw Error("save failed");files.set(file.path,{data:snapshot()});}
  };
  const sandbox={ChromeUtils:{importESModule(uri){if(uri.includes("ExtensionCommon"))return {ExtensionCommon:{ExtensionAPI:class{}}};
    if(uri.includes("MailServices"))return {MailServices:{accounts:{getAccount:()=>({incomingServer:{canHaveFilters:true,getFilterList:()=>list}})}}};
    return {MailUtils:{}};}},Components:{interfaces:{nsIFile:{DIRECTORY_TYPE:1},nsMsgFilterAction:{MoveToFolder:1,CopyToFolder:16,MarkFlagged:7,Custom:99,AddTag:17,Forward:6,Reply:5,ChangePriority:2,JunkScore:14}}}};
  vm.runInNewContext(source,sandbox);
  const api=new sandbox.pauloFilters().getAPI({}).pauloFilters;
  const approved=async()=>JSON.stringify(await api.read("a1","Target"));
  const remove=async()=>api.delete("a1","Target",await approved());
  return {api,approved,remove,original,list,files,trace,previous,filters:()=>filters};
}

test("native deletion backs up before removal and saves exact remaining order",async()=>{
  const f=fixture();const r=await f.remove();
  assert.equal(r.deleted,true);assert.deepEqual(f.trace,["backup","remove","save"]);
  assert.deepEqual(f.filters(),[f.original[0],f.original[2]]);
  const backup=f.files.get("/mail/paulo-filter-backups/"+r.backup.name);
  assert.equal(backup.mode,0o600);assert.equal(backup.data,f.previous);
  assert.equal(f.files.get("/mail/paulo-filter-backups").mode,0o700);
  assert.deepEqual(JSON.parse(f.files.get("/mail/msgFilterRules.dat").data).map(x=>x[0]),["Before","After"]);
});
test("native deletion refuses enabled, temporary, unparseable filters",async()=>{
  for(const key of ["enabled","temporary","unparseable"]){const f=fixture();f.original[1][key]=true;
    await assert.rejects(f.remove());assert.deepEqual(f.trace,[]);}
});
test("native deletion refuses changed snapshot, duplicate or absent name",async()=>{
  const f=fixture();const approved=await f.approved();f.original[1].filterDesc="changed";
  await assert.rejects(f.api.delete("a1","Target",approved),/changed/);assert.deepEqual(f.trace,[]);
  f.original[0].filterName="Target";await assert.rejects(f.api.delete("a1","Target",approved),/ambiguous/);
  await assert.rejects(f.api.delete("a1","Missing",approved),/ambiguous/);
  assert.deepEqual(f.trace,[]);
});
test("native deletion stops if backup is missing or fails",async()=>{
  for(const opts of [{noFile:true},{backupFailure:true}]){const f=fixture(opts);await assert.rejects(f.remove());
    assert.ok(!f.trace.includes("remove"));assert.equal(f.filters().length,3);}
});
test("native save failure restores original filter and order, preserving backup",async()=>{
  const f=fixture({saveFailure:true});await assert.rejects(f.remove(),/Rollback attempted/);
  assert.deepEqual(f.trace,["backup","remove","save","restore","save"]);
  assert.deepEqual(f.filters(),f.original);assert.equal(f.files.get("/mail/msgFilterRules.dat").data,f.previous);
  assert.equal([...f.files.keys()].filter(x=>x.endsWith(".dat")).length,2);
});
test("native removal failure after mutation restores filter and order",async()=>{
  const f=fixture({removeFailure:true});await assert.rejects(f.remove(),/Rollback attempted/);
  assert.deepEqual(f.trace,["backup","remove","restore","save"]);assert.deepEqual(f.filters(),f.original);
});
