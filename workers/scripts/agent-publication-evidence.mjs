// Maintenance only. Keep the minimum join keys in memory and report aggregates, never row contents.
// No side effect, no credential or account configuration, and no claim of publication attribution.
export const publicationKeys=`SELECT i.id AS attempt,
  CASE WHEN a.status='APPROVED' AND a.user_id=c.user_id AND a.run_version=i.run_version
    AND a.conversation_id=i.conversation_id AND a.tool_name=i.tool_name
    AND CASE WHEN json_valid(a.summary_json) THEN json_type(a.summary_json,'$.deliveryTrack') IS NULL END
    AND i.parent_invocation_id IS NULL AND i.execution_owner IS NULL
    AND c.status IN ('ready','failed') AND c.run_version>i.run_version THEN c.user_id END AS owner,
  CASE WHEN json_valid(i.arguments_json) THEN CASE WHEN json_type(i.arguments_json,'$.postId')='integer'
    AND coalesce(json_type(i.arguments_json,'$.force'),'false')='false'
    THEN json_extract(i.arguments_json,'$.postId') END END AS post,
  CASE WHEN json_valid(i.arguments_json) THEN CASE WHEN json_extract(i.arguments_json,'$.platform')
    IN ('csdn','juejin','wechat_mp') THEN json_extract(i.arguments_json,'$.platform') END END AS platform,
  a.decided_at AS approved, i.updated_at AS recorded
  FROM agent_tool_invocation i LEFT JOIN agent_conversation c ON c.id=i.conversation_id
  LEFT JOIN agent_approval a ON a.invocation_id=i.invocation_id
  WHERE i.tool_name='publish_post' AND i.status='UNKNOWN' ORDER BY i.id LIMIT 101`;

// Content's current receipt has a unique (negative article ID, platform) key, NOT an Agent
// invocation ID. A later retry or unsync may supersede it. Only check strict owner matches.
export const publicationEvidence=`WITH wanted AS (
  SELECT json_extract(value,'$.owner') AS owner,json_extract(value,'$.post') AS post,
    json_extract(value,'$.platform') AS platform, json_extract(value,'$.approved') AS approved,
    json_extract(value,'$.recorded') AS recorded FROM json_each(?)
), observations AS (
  SELECT w.platform, w.owner, w.post,
    CASE WHEN r.id IS NULL THEN 'missing'
      WHEN r.status='PENDING' THEN 'pending'
      WHEN r.status='FAILED' THEN 'failed_record'
      WHEN r.status<>'SUCCEEDED' OR r.external_id IS NULL OR trim(r.external_id)='' THEN 'incomplete'
      WHEN r.delivery='published' THEN 'published'
      WHEN r.delivery='draft' THEN 'draft' ELSE 'unspecified_delivery' END AS evidence,
    CASE WHEN r.id IS NULL OR julianday(r.updated_at) IS NULL THEN 'unavailable'
      WHEN julianday(r.updated_at)<julianday(w.approved) THEN 'before_approval'
      WHEN julianday(r.updated_at)>julianday(w.recorded) THEN 'after_unknown'
      ELSE 'within_window' END AS timing,
    CASE WHEN r.attempts>1 THEN 1 ELSE 0 END AS multiple_attempts
  FROM wanted w LEFT JOIN blog_publish_record r ON r.task_id=-w.post AND r.user_id=w.owner AND r.platform=w.platform
)
SELECT platform,evidence,timing,count(*) AS requests,sum(multiple_attempts) AS multiple
FROM observations GROUP BY platform,evidence,timing ORDER BY platform,evidence,timing`;

const platforms=['csdn','juejin','wechat_mp'];
function check(value) {if(!value) throw Error('Unverified publication history; reconcile with the owner before cutover');}
function positive(n) {return Number.isSafeInteger(n) && n>0;}
function time(v) {return typeof v==='string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?Z?$/.test(v) && Number.isFinite(Date.parse(v));}

function snapshot(rows) {
  check(Array.isArray(rows) && rows.length>0 && rows.length<=100);
  const snapshot=[];
  for(const row of rows) {
    check(row && typeof row==='object');
    const {attempt,owner,post,platform,approved,recorded}=row;
    check(positive(attempt) && positive(owner) && positive(post) && platforms.includes(platform) &&
      time(approved) && time(recorded) && Date.parse(approved)<=Date.parse(recorded));
    snapshot.push({attempt,owner,post,platform,approved,recorded});
  }
  check(new Set(rows.map(r=>r.attempt)).size===rows.length);
  return snapshot.sort((a,b)=>a.attempt-b.attempt);
}

export async function inspectPublicationEvidence(agentRead,contentRead) {
  const rows=snapshot(await agentRead(publicationKeys));
  const keys=rows.map(({attempt,...target})=>target);
  const targets=new Set(keys.map(k=>`${k.owner}:${k.post}:${k.platform}`));
  const result=await contentRead(publicationEvidence,[JSON.stringify(keys)]);
  check(Array.isArray(result) && result.length>0 && result.length<=keys.length);
  const groups=result.map(({platform,evidence,timing,requests,multiple})=>{
    check(platforms.includes(platform) && ['pending','missing','failed_record','incomplete','published','draft','unspecified_delivery'].includes(evidence));
    check(['unavailable','before_approval','after_unknown','within_window'].includes(timing) && positive(requests) &&
      Number.isSafeInteger(multiple) && multiple>=0 && multiple<=requests);
    return {platform,evidence,timing,requests,multiple};
  });
  for (const platform of platforms) check(groups.filter(g=>g.platform===platform).reduce((s,g)=>s+g.requests,0)===keys.filter(k=>k.platform===platform).length);
  const after=snapshot(await agentRead(publicationKeys));
  check(JSON.stringify(rows)===JSON.stringify(after));
  return {requests:rows.length,distinctTargets:targets.size,groups,requiresReview:true};
}
