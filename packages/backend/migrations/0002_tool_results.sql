-- A tool call has at most one result. A write is recorded before it runs, so it can never run twice.
create unique index messages_one_result_per_call on messages (conversation_id, (content->>'callId')) where role = 'tool';
