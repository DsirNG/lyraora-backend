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

test('admin trace redacts inline base64 reference images in chat completions and records multipart image[] arrays', async () => {
  const traces = [];
  const db = { prepare: () => ({ bind: (...args) => ({ run: async () => { traces.push(JSON.parse(args.at(-1))); } }) }) };
  const call = tracedImageFetch(db, { conversationId: 9, runVersion: 2 }, undefined, async () => new Response('ok', { status: 200 }));

  const chatBody = JSON.stringify({
    model: 'gpt-image-2.5-flare',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA1111BBBB2222' } },
        { type: 'text', text: 'keep character face consistent' },
      ],
    }],
    modalities: ['image'],
  });
  await call('https://chat.example/v1/chat/completions', { method: 'POST', body: chatBody });
  assert.deepEqual(traces[0].request.fields.messages[0].content[0], {
    type: 'image_url',
    contentType: 'image/png',
    base64Length: 16,
    transfer: 'inline-base64',
  });
  assert.doesNotMatch(JSON.stringify(traces[0]), /AAAA1111BBBB2222/);

  const multiForm = new FormData();
  multiForm.append('model', 'gpt-image-2.5-flare');
  multiForm.append('image[]', new Blob(['ref-one'], { type: 'image/png' }), 'reference-1.png');
  multiForm.append('image[]', new Blob(['ref-two-longer'], { type: 'image/png' }), 'reference-2.png');
  await call('https://images.example/v1/images/edits', { method: 'POST', body: multiForm });
  assert.equal(traces[1].request.fields['image[]'].length, 2);
  assert.equal(traces[1].request.fields['image[]'][0].bytes, 7);
  assert.equal(traces[1].request.fields['image[]'][1].bytes, 14);
});
