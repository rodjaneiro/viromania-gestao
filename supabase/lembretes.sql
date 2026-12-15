-- =============================================================
-- VIROMANIA GESTÃO — LEMBRETES COM NOTIFICAÇÃO NO CELULAR
--
-- • Aba Lembretes: "o que", dia e hora, e quanto tempo antes avisar.
-- • Na hora de avisar, TODOS que ativaram as notificações no aparelho
--   (e estão logados) recebem a notificação.
-- • Quem manda: o próprio banco confere a cada minuto (pg_cron) se tem
--   lembrete na hora e chama o site (/api/lembretes/enviar), que envia.
--   O segredo dessa chamada é criado aqui dentro e nunca sai do banco.
-- • As chaves das notificações (VAPID) são criadas pelo site na
--   primeira vez e guardadas aqui (tabela fechada, ninguém lê).
-- • Só cria tabelas NOVAS: não mexe em eventos, caixa nem fechamentos.
--
-- Rode no SQL Editor do Supabase ANTES de publicar o site.
-- Pode rodar mais de uma vez.
-- =============================================================

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- -------------------------------------------------------------
-- 1) Lembretes
-- -------------------------------------------------------------
create table if not exists public.lembretes (
  id uuid default gen_random_uuid() primary key,
  titulo text not null check (length(btrim(titulo)) between 1 and 200),
  observacao text,
  -- dia e hora do compromisso
  quando timestamp with time zone not null,
  -- quantos minutos antes avisar (0 = na hora)
  antecedencia_min integer not null default 0 check (antecedencia_min between 0 and 525600),
  -- calculado sozinho: quando - antecedência
  avisar_em timestamp with time zone not null default now(),
  -- teste de notificação: vai só para quem pediu
  so_para uuid references auth.users(id) on delete cascade,
  enviado_em timestamp with time zone,
  concluido boolean not null default false,
  criado_por uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamp with time zone default now() not null
);

create index if not exists lembretes_a_enviar_idx
  on public.lembretes (avisar_em) where enviado_em is null and not concluido;
create index if not exists lembretes_quando_idx on public.lembretes (quando);

-- Calcula a hora do aviso; mudou o dia/hora/antecedência → avisa de novo
create or replace function public.lembretes_calcular_aviso()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.avisar_em := new.quando - make_interval(mins => new.antecedencia_min);
  if tg_op = 'UPDATE'
     and (new.quando is distinct from old.quando
          or new.antecedencia_min is distinct from old.antecedencia_min) then
    new.enviado_em := null;
  end if;
  return new;
end;
$$;

drop trigger if exists lembretes_calcular_aviso on public.lembretes;
create trigger lembretes_calcular_aviso
  before insert or update on public.lembretes
  for each row execute function public.lembretes_calcular_aviso();

alter table public.lembretes enable row level security;
drop policy if exists logados on public.lembretes;
create policy logados on public.lembretes for all to authenticated
  using (true) with check (true);

-- -------------------------------------------------------------
-- 2) Aparelhos que recebem notificação (um por celular/computador)
-- -------------------------------------------------------------
create table if not exists public.push_inscricoes (
  id uuid default gen_random_uuid() primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  aparelho text,
  created_at timestamp with time zone default now() not null,
  atualizado_em timestamp with time zone default now() not null
);
create index if not exists push_inscricoes_user_idx on public.push_inscricoes (user_id);

alter table public.push_inscricoes enable row level security;
drop policy if exists proprio_aparelho on public.push_inscricoes;
create policy proprio_aparelho on public.push_inscricoes for select to authenticated
  using (user_id = (select auth.uid()));

-- Liga as notificações deste aparelho para quem está logado nele
create or replace function public.registrar_push(
  p_endpoint text, p_p256dh text, p_auth text, p_aparelho text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Faça login.';
  end if;
  insert into public.push_inscricoes (user_id, endpoint, p256dh, auth, aparelho)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth, left(p_aparelho, 200))
  on conflict (endpoint) do update
    set user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        aparelho = excluded.aparelho,
        atualizado_em = now();
end;
$$;

-- Desliga as notificações deste aparelho (ao sair da conta ou desativar)
create or replace function public.remover_push(p_endpoint text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.push_inscricoes
  where endpoint = p_endpoint and user_id = auth.uid();
$$;

-- -------------------------------------------------------------
-- 3) Configuração do envio (fechada: só as funções abaixo leem)
-- -------------------------------------------------------------
create table if not exists public.lembretes_config (
  id integer primary key default 1 check (id = 1),
  segredo text not null,
  site text not null,
  vapid_publica text,
  vapid_privada text
);
alter table public.lembretes_config enable row level security;
revoke all on table public.lembretes_config from anon, authenticated;

insert into public.lembretes_config (id, segredo, site)
values (
  1,
  replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  'https://viromania-gestao.vercel.app'
)
on conflict (id) do nothing;

create or replace function public.lembretes_chave_publica()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select vapid_publica from public.lembretes_config where id = 1;
$$;

create or replace function public.lembretes_salvar_vapid(
  p_segredo text, p_publica text, p_privada text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.lembretes_config
  set vapid_publica = p_publica, vapid_privada = p_privada
  where id = 1 and segredo = p_segredo and vapid_publica is null;
end;
$$;

-- Pega os lembretes na hora de avisar (e já marca como enviados, para
-- nunca mandar duas vezes) com os aparelhos de quem deve receber.
create or replace function public.lembretes_para_enviar(p_segredo text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  cfg public.lembretes_config;
  itens jsonb;
begin
  select * into cfg from public.lembretes_config where id = 1;
  if cfg.segredo is null or p_segredo is distinct from cfg.segredo then
    raise exception 'Sem permissão.';
  end if;

  with pegos as (
    update public.lembretes l
    set enviado_em = now()
    where l.enviado_em is null
      and not l.concluido
      and l.avisar_em <= now()
      and l.avisar_em > now() - interval '1 day'
    returning l.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id,
    'titulo', p.titulo,
    'observacao', p.observacao,
    'quando', p.quando,
    'banda', null,
    'inscricoes', coalesce((
      select jsonb_agg(jsonb_build_object('endpoint', i.endpoint, 'p256dh', i.p256dh, 'auth', i.auth))
      from public.push_inscricoes i
      where p.so_para is null or i.user_id = p.so_para
    ), '[]'::jsonb)
  )), '[]'::jsonb)
  into itens
  from pegos p;

  return jsonb_build_object(
    'vapid_publica', cfg.vapid_publica,
    'vapid_privada', cfg.vapid_privada,
    'site', cfg.site,
    'itens', itens
  );
end;
$$;

create or replace function public.lembretes_remover_inscricoes(p_segredo text, p_endpoints text[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.lembretes_config where id = 1 and segredo = p_segredo) then
    raise exception 'Sem permissão.';
  end if;
  delete from public.push_inscricoes where endpoint = any(p_endpoints);
end;
$$;

-- -------------------------------------------------------------
-- 4) Permissões
-- -------------------------------------------------------------
revoke all on function public.registrar_push(text, text, text, text) from public, anon;
revoke all on function public.remover_push(text) from public, anon;
revoke all on function public.lembretes_chave_publica() from public, anon;
grant execute on function public.registrar_push(text, text, text, text) to authenticated;
grant execute on function public.remover_push(text) to authenticated;
grant execute on function public.lembretes_chave_publica() to authenticated;
grant execute on function public.lembretes_salvar_vapid(text, text, text) to anon;
grant execute on function public.lembretes_para_enviar(text) to anon;
grant execute on function public.lembretes_remover_inscricoes(text, text[]) to anon;

-- -------------------------------------------------------------
-- 5) A cada minuto: tem lembrete na hora? chama o site para enviar
-- -------------------------------------------------------------
select cron.schedule(
  'viromania-lembretes',
  '* * * * *',
  $cron$
  select net.http_get(
    url := c.site || '/api/lembretes/enviar',
    headers := jsonb_build_object('x-segredo', c.segredo),
    timeout_milliseconds := 25000
  )
  from public.lembretes_config c
  where c.id = 1
    and (
      c.vapid_publica is null
      or exists (
        select 1 from public.lembretes l
        where l.enviado_em is null and not l.concluido
          and l.avisar_em <= now() and l.avisar_em > now() - interval '1 day'
      )
    );
  $cron$
);
