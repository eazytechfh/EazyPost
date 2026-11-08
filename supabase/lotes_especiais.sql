-- Lotes de guarda: Pendentes, Inativos e Devolvidos (além do Vendidos que já existe).
-- Os lotes de disparo (Lote 1, 2, 3...) passam a ter SOMENTE veículos "ativo" ou "enviado", 6 por lote.
-- Rode no SQL Editor do Supabase, um passo por vez. Faça o deploy do código novo junto.

-- 0) Backup (rode uma vez)
create table if not exists veiculos_backup_lotes_especiais as
  select id, lote_id, posicao_lote, status from veiculos;
create table if not exists lotes_backup_especiais as select * from lotes;

-- 1) Prévia (não altera nada): quantos veículos serão tirados dos lotes de disparo
select v.status, count(*) as veiculos
from veiculos v
join lotes l on l.id = v.lote_id
where l.nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos')
  and v.status in ('pendente', 'inativo', 'devolvido', 'vendido')
group by v.status
order by 2 desc;

-- 2) Cria os lotes de guarda e move cada veículo para o lote do seu status
do $$
declare
  v_user uuid;
begin
  select user_id into v_user from lotes where user_id is not null limit 1;

  insert into lotes (user_id, nome, lote_da_vez)
  select v_user, n, false
  from (values ('Pendentes'), ('Inativos'), ('Devolvidos'), ('Vendidos')) as t(n)
  where not exists (select 1 from lotes l where l.nome = t.n);

  update veiculos v
  set lote_id = l.id,
      posicao_lote = 0,
      updated_at = now()
  from lotes l
  where l.nome = case v.status
                   when 'pendente'  then 'Pendentes'
                   when 'inativo'   then 'Inativos'
                   when 'devolvido' then 'Devolvidos'
                   when 'vendido'   then 'Vendidos'
                 end
    and v.lote_id is distinct from l.id;
end
$$;

-- 3) Reorganiza os lotes de disparo (só ativo/enviado) em grupos de 6, na ordem atual.
--    Rode como UM bloco só.
do $$
declare
  v_total int;
  v_lotes int;
  v_user uuid;
begin
  create temp table fila on commit drop as
  select v.id,
         row_number() over (
           order by coalesce((regexp_match(l.nome, '(\d+)'))[1]::int, 2147483647), l.created_at, v.posicao_lote, v.id
         ) as rn
  from veiculos v
  join lotes l on l.id = v.lote_id
  where l.nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos')
    and v.status in ('ativo', 'enviado');

  select count(*) into v_total from fila;
  if v_total = 0 then
    raise exception 'Nenhum veículo ativo/enviado na fila; nada a fazer.';
  end if;
  v_lotes := ceil(v_total / 6.0)::int;

  select user_id into v_user
  from lotes
  where nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos') and user_id is not null
  limit 1;

  insert into lotes (user_id, nome, lote_da_vez)
  select v_user, 'Lote ' || n, false
  from generate_series(1, v_lotes) n
  where not exists (
    select 1 from lotes l
    where l.nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos')
      and (regexp_match(l.nome, '(\d+)'))[1]::int = n
  );

  update veiculos v
  set lote_id = l.id,
      posicao_lote = ((f.rn - 1) % 6) + 1,
      updated_at = now()
  from fila f
  join lotes l
    on l.nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos')
   and (regexp_match(l.nome, '(\d+)'))[1]::int = ceil(f.rn / 6.0)::int
  where v.id = f.id;

  -- Remove lotes de disparo que ficaram sem nenhum veículo
  delete from lotes l
  where l.nome not in ('Vendidos', 'Pendentes', 'Inativos', 'Devolvidos')
    and not exists (select 1 from veiculos v where v.lote_id = l.id);

  -- O sistema reinicializa o ponteiro "da vez" ao abrir a Programação
  update lotes set lote_da_vez = false;
end
$$;

-- 4) Conferência: lotes de disparo (esperado: 6 por lote, só o último pode ter menos)
select l.nome, count(v.id) as veiculos,
       count(*) filter (where v.status not in ('ativo', 'enviado')) as fora_do_padrao
from lotes l
left join veiculos v on v.lote_id = l.id
group by l.nome
order by coalesce((regexp_match(l.nome, '(\d+)'))[1]::int, 2147483647), l.nome
limit 200;
