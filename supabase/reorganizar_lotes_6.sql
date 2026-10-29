-- Reorganiza os lotes existentes em grupos de 6 veículos (LOTE_CAPACITY = 6).
-- Mantém a ordem atual (Lote 1, 2, 3... e posição dentro do lote), cria os lotes
-- que faltarem e remove os que ficarem vazios no fim. Veículos vendidos não são tocados.
-- Rode no SQL Editor do Supabase, um passo por vez, e de preferência fora do horário de disparo.

-- 0) Backup (rode uma vez)
create table if not exists lotes_backup_cap6 as select * from lotes;
create table if not exists veiculos_backup_lotes_cap6 as
  select id, lote_id, posicao_lote, status from veiculos;

-- 1) Prévia (não altera nada): quantos lotes haverá depois
select count(*) as veiculos_na_fila,
       ceil(count(*) / 6.0)::int as lotes_necessarios,
       (select count(*) from lotes where nome <> 'Vendidos') as lotes_hoje
from veiculos
where lote_id is not null and status <> 'vendido'
  and lote_id in (select id from lotes where nome <> 'Vendidos');

-- 2) Reorganização (rode como UM bloco só, depois de conferir a prévia)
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
  where l.nome <> 'Vendidos' and v.status <> 'vendido';

  select count(*) into v_total from fila;
  if v_total = 0 then
    raise exception 'Nenhum veículo na fila; nada a fazer.';
  end if;
  v_lotes := ceil(v_total / 6.0)::int;

  select user_id into v_user from lotes where nome <> 'Vendidos' and user_id is not null limit 1;

  -- Cria os lotes que faltam ("Lote N") até chegar ao total necessário
  insert into lotes (user_id, nome, lote_da_vez)
  select v_user, 'Lote ' || n, false
  from generate_series(1, v_lotes) n
  where not exists (
    select 1 from lotes l
    where l.nome <> 'Vendidos' and (regexp_match(l.nome, '(\d+)'))[1]::int = n
  );

  -- Redistribui: 6 por lote, na ordem atual
  update veiculos v
  set lote_id = l.id,
      posicao_lote = ((f.rn - 1) % 6) + 1,
      updated_at = now()
  from fila f
  join lotes l
    on l.nome <> 'Vendidos'
   and (regexp_match(l.nome, '(\d+)'))[1]::int = ceil(f.rn / 6.0)::int
  where v.id = f.id;

  -- Remove lotes que ficaram vazios (ex.: números acima do necessário)
  delete from lotes l
  where l.nome <> 'Vendidos'
    and not exists (select 1 from veiculos v where v.lote_id = l.id);

  -- Zera o ponteiro "da vez": o sistema reinicializa sozinho ao abrir a Programação
  update lotes set lote_da_vez = false;
end
$$;

-- 3) Conferência final: nenhum lote com mais de 6 veículos
select l.nome, count(v.id) as veiculos
from lotes l
left join veiculos v on v.lote_id = l.id and v.status <> 'vendido'
where l.nome <> 'Vendidos'
group by l.nome
order by coalesce((regexp_match(l.nome, '(\d+)'))[1]::int, 2147483647)
limit 100;

-- 4) Horários permitidos: 8h às 17h (também dá para ajustar em Admin > horários)
update dispatch_config
set horas_permitidas = '{8,9,10,11,12,13,14,15,16,17}'
where id = 1;
