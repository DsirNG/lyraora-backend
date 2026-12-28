// Evaluate inside the same D1 statement that reserves a tool or creates an approval.
// Look up the last applied cursor only when the run actually has a correction.
export const currentInstructions = (conversation: "agent_conversation" | "c" = "agent_conversation") => `NOT EXISTS (
  SELECT 1 FROM agent_message m WHERE m.conversation_id=${conversation}.id
    AND m.run_version=${conversation}.run_version AND m.kind='message'
    AND m.invocation_id GLOB 'steer:*'
    AND m.id > COALESCE((SELECT json_extract(e.data_content, '$.messageId')
      FROM agent_event e WHERE e.conversation_id=m.conversation_id AND e.run_version=m.run_version
        AND e.event_type='steering_applied' ORDER BY e.id DESC LIMIT 1), 0)
)`;
