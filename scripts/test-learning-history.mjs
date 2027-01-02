import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const now=1_800_000_000_000;
const rows=[
 ['samples/known',{vector:[1,1,0,0,0],final:[2,1],startScore:[0,0],baseLeft:[1,1],settledAt:now-1}],
 ['samples/future',{vector:[1,1,0,0,0],final:[5,5],startScore:[0,0],baseLeft:[1,1],settledAt:now+1}],
 ['samples/legacy',{vector:[1,1,0,0,0],final:[4,4],startScore:[0,0],baseLeft:[1,1]}]
];
const bucket={list:async()=>({objects:rows.map(([key,example])=>({key,customMetadata:{example:JSON.stringify(example)}})),truncated:false})};
const context={Response,Date,Map,console,bucket};
vm.createContext(context);
vm.runInContext(fs.readFileSync('worker/audit.mjs','utf8'),context);
const examples=await vm.runInContext('learningExamples(bucket,[1,1,0,0,0],'+now+')',context);
assert.equal(examples.length,1);
assert.deepEqual(Array.from(examples[0].final),[2,1]);
console.log('Learning history test passed: only outcomes settled before forecast time are eligible');
