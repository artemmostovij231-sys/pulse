create table if not exists users (
  id bigserial primary key,
  phone text unique,                      -- null для аккаунтов без номера (этап OWNER)
  password_hash text,                     -- только для аккаунтов без номера
  username text not null,
  display_name text not null,
  bio text not null default '',
  role text not null default 'user' check (role in ('user','moderator','admin','owner')),
  is_blocked boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create unique index if not exists users_username_lower on users (lower(username));

create table if not exists otp_codes (
  id bigserial primary key,
  phone text not null,
  code_hash text not null,
  attempts int not null default 0,
  used boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists otp_phone_idx on otp_codes (phone, created_at desc);

create table if not exists signup_tickets (
  token_hash text primary key,
  phone text not null,
  expires_at timestamptz not null
);

create table if not exists sessions (
  token_hash text primary key,
  user_id bigint not null references users(id) on delete cascade,
  user_agent text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists sessions_user_idx on sessions (user_id);

create table if not exists chats (
  id bigserial primary key,
  type text not null default 'direct' check (type in ('direct','group','channel')),
  direct_key text unique,
  created_at timestamptz not null default now()
);

create table if not exists chat_members (
  chat_id bigint not null references chats(id) on delete cascade,
  user_id bigint not null references users(id) on delete cascade,
  last_read_id bigint not null default 0,
  joined_at timestamptz not null default now(),
  primary key (chat_id, user_id)
);
create index if not exists chat_members_user_idx on chat_members (user_id);

create table if not exists messages (
  id bigserial primary key,
  chat_id bigint not null references chats(id) on delete cascade,
  sender_id bigint not null references users(id) on delete cascade,
  text text not null,
  reply_to bigint references messages(id) on delete set null,
  edited_at timestamptz,
  deleted boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists messages_chat_idx on messages (chat_id, id desc);

create table if not exists admin_log (
  id bigserial primary key,
  actor_id bigint references users(id) on delete set null,
  action text not null,
  target_id bigint references users(id) on delete set null,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists admin_log_idx on admin_log (id desc);

create table if not exists settings (
  key text primary key,
  value text not null
);

create table if not exists admin_sessions (
  token_hash text primary key,
  expires_at timestamptz not null
);

create table if not exists telegram_links (
  phone text primary key,
  chat_id bigint not null,
  created_at timestamptz not null default now()
);
