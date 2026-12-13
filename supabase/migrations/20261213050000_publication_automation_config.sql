create table if not exists public.publication_automation_config (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  schedule_times text[] not null default '{}',
  timezone text not null default 'America/Sao_Paulo',
  token_hash text not null,
  lease_token uuid,
  lease_until timestamptz,
  last_slot_key text,
  last_run_at timestamptz,
  last_result jsonb,
  updated_at timestamptz not null default now()
);

alter table public.publication_automation_config enable row level security;
revoke all on public.publication_automation_config from public, anon, authenticated;
grant all on public.publication_automation_config to service_role;

do $$
declare
  v_token text;
begin
  if not exists (select 1 from vault.secrets where name = 'publication_automation_token') then
    v_token := encode(extensions.gen_random_bytes(32), 'hex');
    perform vault.create_secret(v_token, 'publication_automation_token', 'Token interno para o robô de publicação Meta.IA');
    insert into public.publication_automation_config (id, enabled, schedule_times, token_hash)
    values (1, false, '{}', encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex'))
    on conflict (id) do nothing;
  else
    insert into public.publication_automation_config (id, enabled, schedule_times, token_hash)
    select 1, false, '{}', encode(extensions.digest(convert_to(decrypted_secret, 'UTF8'), 'sha256'), 'hex')
    from vault.decrypted_secrets where name = 'publication_automation_token'
    on conflict (id) do nothing;
  end if;
end $$;
