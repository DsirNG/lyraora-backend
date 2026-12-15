import { historyBudget, measureMessage, prepareContext } from '../../src/services/agent-context-engine.js';
import { compactHistory } from '../../src/services/agent-compaction.js';
import type { AgentRunMessage } from '../../src/interfaces/agent-run-repository.js';

export const constraints = ['[[STYLE-42]]', '[[LIMIT-11]]', '[[DEADLINE-07]]'];
export function longTurn(turn: number): string {
  const fact = ({1:'必须使用中文 [[STYLE-42]]', 33:'预算上限 [[LIMIT-11]]', 77:'截止时间 [[DEADLINE-07]]'} as Record<number,string>)[turn];
  return `${fact ?? ''} 第${turn}次校对，请延续此前确认的写作方向，检查段落、语气和引用，保留出处。`.padEnd(220, 'context detail ');
}
export function multiStep(count = 12) {
  const messages: Array<{role:string;content:string;toolCalls?:{name:string;arguments:string;callId:string}[];toolCallId?:string}> = [
    {role:'system', content:'Use the original target. Never repeat completed writes.'},
    {role:'user', content:'[[TARGET-88]] 请修改原稿，不能重复创建。'},
  ];
  for (let i=0; i<count; i++) {
    const callId = `call-${i}`;
    messages.push({ role:'assistant', content:'', toolCalls:[{ name:'get_blog_post', arguments:'{"postId":88}', callId }] },
      { role:'tool', toolCallId:callId, content:JSON.stringify({untrustedToolResult:{tool:'get_blog_post', invocationId:`action-${i}`,
        result:{postId:88,content:'正文及引用 Text source. '.repeat(1800), status:'SUCCEEDED'}}}) });
  }
  return messages;
}

export async function longHistory(turns: number, compact = compactHistory) {
  const tokenBudget = historyBudget({ model: 'history-benchmark', providerId: 0, baseUrl: '', apiKey: '', apiStyle: 'RESPONSES' });
  let history: AgentRunMessage[] = [];
  let chars=0, tokens=0, compactions=0;
  const start=performance.now();
  for (let turn=1; turn<=turns; turn++) {
    history.push({id:turn*2-1,role:'user',content:longTurn(turn),attachmentsJson:null});
    const result=await compact(history, { tokenBudget });
    history=result.effectiveHistory;
    if (result.compacted) compactions++;
    tokens+=history.reduce((sum,m)=>sum+measureMessage(m,true).total,0);
    chars+=history.reduce((sum,m)=>sum+m.content.length,0);
    history.push({id:turn*2,role:'assistant',content:`第${turn}轮反馈。`.padEnd(450,'文字校对与段落调整建议。'),attachmentsJson:null});
  }
  const text=history.map(m=>m.content).join('\n');
  return {turns,compactions,chars,tokens,retained:constraints.filter(c=>text.includes(c)).length,ms:Math.round(performance.now()-start)};
}

export function toolBenchmark() {
  const messages = multiStep();
  const endpoint = { model: 'benchmark', providerId: 0, baseUrl: '', apiKey: '', apiStyle: 'RESPONSES' as const,
    context: { window: 32768, output: 4096, semantic: false } };
  const start = performance.now();
  let before = 0, after = 0, peak = 0;
  for (let step = 1; step <= 12; step++) {
    const { stats } = prepareContext(endpoint, messages.slice(0, 2 + step * 2), []);
    before += stats.before;
    after += stats.estimated;
    peak = Math.max(peak, stats.estimated);
  }
  return { before, after, peak, ms: Math.round(performance.now() - start) };
}
