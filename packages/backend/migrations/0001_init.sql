-- Employees, keyed by their Microsoft Entra tenant and object ids ("tid:oid").
create table users (
  id text primary key,
  email text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table conversations (
  id text primary key,
  owner_id text not null references users (id),
  agent text not null,
  title text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index conversations_by_owner on conversations (owner_id, updated_at desc);

-- One row per transcript entry. content is JSON so later entries (tool calls and results) need no migration.
create table messages (
  conversation_id text not null references conversations (id) on delete cascade,
  seq integer not null,
  role text not null,
  content jsonb not null,
  created_at timestamptz not null default now(),
  primary key (conversation_id, seq)
);

-- What each employee did, and when. Metadata only: never prompts, replies, or file contents.
create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  user_id text not null references users (id),
  action text not null,
  details jsonb not null default '{}'
);

create index audit_log_by_user on audit_log (user_id, at desc);
