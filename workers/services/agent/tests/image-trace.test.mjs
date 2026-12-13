import test from 'node:test';
import assert from 'node:assert/strict';
import {tracedImageFetch} from '../.test-build/mappers/image-http-trace.js';
test('admin trace captures the actual multipart binary metadata and status but no credentials',async()=>{
 let trace;
 const db={prepare:()=>({bind:(...args)=>({run:async()=>{trace=JSON.parse(args.at(-1));}})})};
 const call=tracedImageFetch(db,{conversationId:4,runVersion:3},undefined,async()=>new Response('body',{status:429,headers:{'x-request-id':'req-1'}}));
 const body=new FormData();body.append('image',new Blob(['binary-secret'],{type:'image/png'}),'source.png');body.append('n','1');
 await call('https://example.org/v1/images/edits?secret=123',{method:'POST',headers:{Authorization:'Bearer secret'},body});
 assert.equal(trace.request.fields.image.bytes,13);assert.equal(trace.response.status,429);assert.equal(trace.response.requestId,'req-1');assert.doesNotMatch(JSON.stringify(trace),/secret/);
});
