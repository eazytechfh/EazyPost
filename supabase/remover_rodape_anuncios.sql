-- Remove o bloco "🏢 Endereço ... / 📲 WhatsApp de Compras ..." do final dos anúncios.
-- Rode no SQL Editor do Supabase, cada passo separado.

-- 0) Backup dos textos atuais (rode uma vez)
create table if not exists veiculos_backup_texto_antes_remover as
select id, texto_anuncio from veiculos;

-- 1) Conferência (não altera nada): quantos anúncios têm o bloco
select count(*) as serao_atualizados
from veiculos
where position(E'🏢 Endereço: Rua Miguel José Grein' in texto_anuncio) > 0;

-- 2) Atualização: corta tudo a partir de "🏢 Endereço: Rua Miguel José Grein"
update veiculos
set texto_anuncio = rtrim(
      substring(texto_anuncio from 1 for position(E'🏢 Endereço: Rua Miguel José Grein' in texto_anuncio) - 1),
      E' \n\r'),
    updated_at = now()
where position(E'🏢 Endereço: Rua Miguel José Grein' in texto_anuncio) > 0;
