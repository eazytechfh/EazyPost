"use server";

import { createSupabaseServerClient } from "@/lib/supabase-server";
import {
  LOTE_CAPACITY,
  FILTRO_LOTES_ESPECIAIS,
  STATUS_EM_LOTE_DISPARO,
  ordenarLotesPorNumero,
  proximoNumeroLote,
  selecionarProximoLoteSequencial
} from "@/lib/lote-queue";

// ---------------------------------------------------------------------------
// Registra um log gerado automaticamente pelo sistema (sem sessão de usuário)
// ---------------------------------------------------------------------------
async function registrarLogSistema(
  acao: string,
  detalhes: Record<string, unknown>
) {
  const supabase = createSupabaseServerClient();
  const { error } = await supabase.from("logs_auditoria").insert({
    user_email: "sistema",
    user_id: null,
    acao,
    entidade: "disparo_automatico",
    entidade_id: null,
    detalhes: {
      ...detalhes,
      executado_em: new Date().toISOString()
    }
  });
  if (error) {
    console.error("[EazyPost] Erro ao registrar log do sistema:", error.message);
  }
}

export type LoteProgramacao = {
  id: string;
  nome: string;
  lote_da_vez: boolean;
  total_veiculos: number;
  veiculos_ativos: number;
  created_at: string;
  posicao: number; // posição na fila (1 = próximo a disparar)
};

// ---------------------------------------------------------------------------
// Retorna lotes ordenados pela sequência numérica do nome (Lote 1, 2, 3...),
// que é a mesma ordem seguida pela fila circular de disparo.
// ---------------------------------------------------------------------------
export async function getProgramacaoAction(): Promise<{
  data: LoteProgramacao[];
  error?: string;
}> {
  const supabase = createSupabaseServerClient();

  const [lotesResult, allVehiclesResult, activeVehiclesResult] = await Promise.all([
    supabase.from("lotes").select("id, nome, lote_da_vez, created_at").not("nome", "in", FILTRO_LOTES_ESPECIAIS),
    supabase.from("veiculos").select("lote_id").not("lote_id", "is", null),
    supabase
      .from("veiculos")
      .select("lote_id")
      .not("lote_id", "is", null)
      .eq("status", "ativo")
  ]);

  if (lotesResult.error) return { data: [], error: lotesResult.error.message };

  // Conta por lote
  const totalMap = new Map<string, number>();
  const activeMap = new Map<string, number>();

  for (const v of allVehiclesResult.data ?? []) {
    const lid = (v as { lote_id: string }).lote_id;
    totalMap.set(lid, (totalMap.get(lid) ?? 0) + 1);
  }
  for (const v of activeVehiclesResult.data ?? []) {
    const lid = (v as { lote_id: string }).lote_id;
    activeMap.set(lid, (activeMap.get(lid) ?? 0) + 1);
  }

  const semOrdenar = (lotesResult.data ?? []).map((lote) => ({
    id: lote.id,
    nome: lote.nome as string,
    lote_da_vez: lote.lote_da_vez as boolean,
    total_veiculos: totalMap.get(lote.id) ?? 0,
    veiculos_ativos: activeMap.get(lote.id) ?? 0,
    created_at: lote.created_at as string,
    posicao: 0
  }));

  // Ordenação: sequência numérica do lote (1, 2, 3, ...)
  const list = ordenarLotesPorNumero(semOrdenar);

  // Atribui posição
  list.forEach((l, i) => { l.posicao = i + 1; });

  return { data: list };
}

// ---------------------------------------------------------------------------
// Garante que exista um ponteiro lote_da_vez válido. Chamado ao montar a
// página Programação.
//
// IMPORTANTE: o flag lote_da_vez representa o ÚLTIMO lote disparado (a fila
// avança a partir dele) — não o próximo. Por isso esta função NUNCA deve
// mexer num flag que já existe: se já há um lote marcado, ele reflete o
// estado real da fila e recalculá-lo aqui avançaria a fila sozinho, só por
// a página ter sido carregada (era exatamente esse o bug: cada vez que a
// Programação era aberta, o "próximo" pulava um lote adiante).
// Só inicializa quando NENHUM lote está marcado (primeira vez, ou depois de
// renumerar/recriar os lotes) — nesse caso marca o predecessor do primeiro
// lote elegível, para que o próximo a disparar seja o primeiro da sequência.
// ---------------------------------------------------------------------------
export async function sincronizarFilaAction(): Promise<{ error?: string }> {
  const supabase = createSupabaseServerClient();

  const { data: programacao, error } = await getProgramacaoAction();
  if (error) return { error };
  if (!programacao.length) return {};

  const jaTemPonteiro = programacao.some((l) => l.lote_da_vez);
  if (jaTemPonteiro) return {};

  const primeiroElegivel = programacao.find((l) => l.veiculos_ativos > 0);
  if (!primeiroElegivel) return {};

  const idx = programacao.findIndex((l) => l.id === primeiroElegivel.id);
  const predecessor = programacao[(idx - 1 + programacao.length) % programacao.length];

  await supabase
    .from("lotes")
    .update({ lote_da_vez: false })
    .neq("id", "00000000-0000-0000-0000-000000000000");

  await supabase
    .from("lotes")
    .update({ lote_da_vez: true })
    .eq("id", predecessor.id);

  return {};
}

// ---------------------------------------------------------------------------
// Compacta os lotes: nunca deixa buraco no meio da sequência. Sempre que um
// lote perde veículos (venda), puxa veículos dos lotes seguintes/últimos
// para preencher as vagas, na ordem Lote 1, 2, 3, ... — a sobra sempre fica
// concentrada no(s) último(s) lote(s), e lotes finais que ficam vazios são
// removidos. Assim, quando chegar o horário de disparo de qualquer lote da
// sequência, ele sempre tem veículo pra disparar (a não ser que o total de
// veículos ativos seja menor que o número de lotes existentes).
// ---------------------------------------------------------------------------
export async function compactarLotesAction(): Promise<{
  veiculosRealocados: number;
  lotesRemovidos: number;
  error?: string;
}> {
  const supabase = createSupabaseServerClient();

  // Fecha buracos/duplicatas na numeração dos nomes antes de compactar
  await renumerarLotesAction();

  const { data: lotesRaw, error: lotesErr } = await supabase
    .from("lotes")
    .select("id, nome, created_at")
    .not("nome", "in", FILTRO_LOTES_ESPECIAIS);

  if (lotesErr) return { veiculosRealocados: 0, lotesRemovidos: 0, error: lotesErr.message };

  const lotesOrdenados = ordenarLotesPorNumero(
    (lotesRaw ?? []) as { id: string; nome: string; created_at: string }[]
  );
  if (lotesOrdenados.length === 0) return { veiculosRealocados: 0, lotesRemovidos: 0 };

  const loteIds = lotesOrdenados.map((l) => l.id);

  // Todos os veículos ainda "no ciclo" (não vendidos) nesses lotes
  const { data: veiculosRaw, error: veicErr } = await supabase
    .from("veiculos")
    .select("id, lote_id, posicao_lote")
    .in("lote_id", loteIds)
    .in("status", STATUS_EM_LOTE_DISPARO)
    .order("posicao_lote", { ascending: true });

  if (veicErr) return { veiculosRealocados: 0, lotesRemovidos: 0, error: veicErr.message };

  const veiculos = (veiculosRaw ?? []) as { id: string; lote_id: string; posicao_lote: number }[];
  if (veiculos.length === 0) return { veiculosRealocados: 0, lotesRemovidos: 0 };

  // Achata mantendo a ordem: veículos do Lote 1 primeiro, depois Lote 2, ...
  const loteIndexById = new Map(lotesOrdenados.map((l, i) => [l.id, i]));
  const fila = [...veiculos].sort((a, b) => {
    const idxA = loteIndexById.get(a.lote_id) ?? Number.POSITIVE_INFINITY;
    const idxB = loteIndexById.get(b.lote_id) ?? Number.POSITIVE_INFINITY;
    if (idxA !== idxB) return idxA - idxB;
    return a.posicao_lote - b.posicao_lote;
  });

  // Reempacota: os primeiros LOTE_CAPACITY vão pro Lote 1, os próximos pro
  // Lote 2, e assim por diante — nunca deixando buraco no meio da sequência.
  let veiculosRealocados = 0;
  const atualizacoes: PromiseLike<unknown>[] = [];

  fila.forEach((veiculo, i) => {
    const loteDestino = lotesOrdenados[Math.floor(i / LOTE_CAPACITY)];
    if (!loteDestino) return; // faltam lotes para tanta gente; nunca deve ocorrer (a alocação cria lotes)
    const novaPosicao = (i % LOTE_CAPACITY) + 1;

    if (veiculo.lote_id !== loteDestino.id || veiculo.posicao_lote !== novaPosicao) {
      veiculosRealocados++;
      atualizacoes.push(
        supabase
          .from("veiculos")
          .update({ lote_id: loteDestino.id, posicao_lote: novaPosicao, updated_at: new Date().toISOString() })
          .eq("id", veiculo.id)
      );
    }
  });

  await Promise.all(atualizacoes);

  // Remove lotes finais que ficaram vazios após a compactação
  const lotesNecessarios = Math.ceil(fila.length / LOTE_CAPACITY);
  const lotesVaziosNoFim = lotesOrdenados.slice(lotesNecessarios);

  let lotesRemovidos = 0;
  if (lotesVaziosNoFim.length > 0) {
    // Segurança: nunca apaga um lote que ainda tenha algum veículo (qualquer status)
    const { data: aindaOcupados } = await supabase
      .from("veiculos")
      .select("lote_id")
      .in("lote_id", lotesVaziosNoFim.map((l) => l.id));
    const ocupados = new Set(((aindaOcupados ?? []) as { lote_id: string }[]).map((v) => v.lote_id));
    const idsParaRemover = lotesVaziosNoFim.map((l) => l.id).filter((id) => !ocupados.has(id));
    const { error: delErr } = await supabase.from("lotes").delete().in("id", idsParaRemover);
    if (!delErr) lotesRemovidos = idsParaRemover.length;
  }

  // Renumera os nomes de novo (fecha gaps deixados pelas remoções) e garante
  // que o ponteiro da fila continue válido (caso o lote removido fosse o
  // "lote_da_vez", sincronizarFilaAction reinicializa a partir do primeiro).
  await renumerarLotesAction();
  await sincronizarFilaAction();

  if (veiculosRealocados > 0 || lotesRemovidos > 0) {
    await registrarLogSistema(
      `Sistema compactou os lotes — ${veiculosRealocados} veículo${veiculosRealocados !== 1 ? "s" : ""} realocado${veiculosRealocados !== 1 ? "s" : ""}` +
        (lotesRemovidos > 0
          ? `, ${lotesRemovidos} lote${lotesRemovidos !== 1 ? "s" : ""} vazio${lotesRemovidos !== 1 ? "s" : ""} removido${lotesRemovidos !== 1 ? "s" : ""}`
          : ""),
      { acao: "lotes_compactados", veiculos_realocados: veiculosRealocados, lotes_removidos: lotesRemovidos }
    );
  }

  return { veiculosRealocados, lotesRemovidos };
}

// ---------------------------------------------------------------------------
// Dispara o próximo lote elegível na sequência circular (1, 2, 3, ..., N,
// 1, 2, ...), a partir de onde parou (lote_da_vez). Retorna o lote que foi
// disparado (para payload do webhook).
// ---------------------------------------------------------------------------
export async function avancarLoteDaVezAction(): Promise<{
  loteFoiDisparado: { id: string; nome: string } | null;
  error?: string;
}> {
  const supabase = createSupabaseServerClient();

  const { data: programacao, error } = await getProgramacaoAction();
  if (error || !programacao.length) return { loteFoiDisparado: null, error };

  const ativosPorId = new Map(programacao.map((l) => [l.id, l.veiculos_ativos]));
  const proximo = selecionarProximoLoteSequencial(programacao, ativosPorId);

  if (!proximo) {
    // Nenhum lote ativo — verifica se há veículos "enviado" para reiniciar o ciclo
    const { count: enviadosCount } = await supabase
      .from("veiculos")
      .select("id", { count: "exact", head: true })
      .eq("status", "enviado");

    if (enviadosCount && enviadosCount > 0) {
      // Ciclo completo: reseta todos "enviado" → "ativo"
      await supabase
        .from("veiculos")
        .update({ status: "ativo", updated_at: new Date().toISOString() })
        .eq("status", "enviado");

      await registrarLogSistema(
        `Sistema resetou o ciclo — ${enviadosCount} veículo${enviadosCount !== 1 ? "s" : ""} voltaram de "enviado" para "ativo"`,
        { acao: "ciclo_resetado", veiculos_resetados: enviadosCount }
      );
    } else {
      // Sem ativos e sem enviados — nenhuma ação possível
      await registrarLogSistema(
        "Sistema verificou a fila mas não há veículos para disparar",
        { acao: "sem_veiculos" }
      );
    }

    return { loteFoiDisparado: null };
  }

  // Próximo lote da sequência circular é quem dispara agora
  const loteDisparado = proximo;

  // Limpa todos os flags
  await supabase
    .from("lotes")
    .update({ lote_da_vez: false })
    .neq("id", "00000000-0000-0000-0000-000000000000");

  // Marca o lote disparado como lote_da_vez — na próxima chamada a fila
  // avança para o próximo elegível na sequência (1, 2, 3, ..., N, 1, ...)
  const { error: setErr } = await supabase
    .from("lotes")
    .update({ lote_da_vez: true })
    .eq("id", loteDisparado.id);

  if (setErr) return { loteFoiDisparado: { id: loteDisparado.id, nome: loteDisparado.nome }, error: setErr.message };

  // Carimba a data/hora do envio nos veículos ativos do lote que acabou de disparar
  await supabase
    .from("veiculos")
    .update({ ultimo_envio_em: new Date().toISOString() })
    .eq("lote_id", loteDisparado.id)
    .eq("status", "ativo");

  await registrarLogSistema(
    `Sistema disparou o webhook para o lote "${loteDisparado.nome}" (${loteDisparado.veiculos_ativos} veículo${loteDisparado.veiculos_ativos !== 1 ? "s" : ""} ativo${loteDisparado.veiculos_ativos !== 1 ? "s" : ""})`,
    {
      acao: "webhook_disparado",
      lote_id: loteDisparado.id,
      lote_nome: loteDisparado.nome,
      veiculos_ativos: loteDisparado.veiculos_ativos
    }
  );

  return {
    loteFoiDisparado: { id: loteDisparado.id, nome: loteDisparado.nome }
  };
}

// ---------------------------------------------------------------------------
// Rebalanceia lotes: move veículos excedentes (posição > LOTE_CAPACITY) para
// lotes com espaço disponível, criando novos lotes se necessário.
// ---------------------------------------------------------------------------
export async function rebalancearLotesAction(): Promise<{
  lotesAfetados: number;
  veiculosMigrados: number;
  novosLotesCriados: number;
  error?: string;
}> {
  const supabase = createSupabaseServerClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { lotesAfetados: 0, veiculosMigrados: 0, novosLotesCriados: 0, error: "Não autenticado." };

  // 1. Busca todos os lotes exceto Vendidos, em ordem de criação
  const { data: lotesRaw, error: lotesErr } = await supabase
    .from("lotes")
    .select("id, nome")
    .not("nome", "in", FILTRO_LOTES_ESPECIAIS)
    .order("created_at", { ascending: true });

  if (lotesErr) return { lotesAfetados: 0, veiculosMigrados: 0, novosLotesCriados: 0, error: lotesErr.message };

  const lotes = (lotesRaw ?? []) as { id: string; nome: string }[];
  if (lotes.length === 0) return { lotesAfetados: 0, veiculosMigrados: 0, novosLotesCriados: 0 };

  // 2. Busca todos os veículos não-vendidos desses lotes, ordenados por posição
  const { data: veiculosRaw } = await supabase
    .from("veiculos")
    .select("id, lote_id, posicao_lote")
    .not("lote_id", "is", null)
    .in("status", STATUS_EM_LOTE_DISPARO)
    .in("lote_id", lotes.map((l) => l.id))
    .order("posicao_lote", { ascending: true });

  const veiculos = (veiculosRaw ?? []) as { id: string; lote_id: string; posicao_lote: number }[];

  // 3. Agrupa veículos por lote mantendo a ordem
  const porLote = new Map<string, { id: string; lote_id: string; posicao_lote: number }[]>();
  for (const lote of lotes) porLote.set(lote.id, []);
  for (const v of veiculos) {
    const arr = porLote.get(v.lote_id);
    if (arr) arr.push(v);
  }

  // 4. Identifica excedentes (veículos além do LOTE_CAPACITY em cada lote)
  const excedentes: { id: string; lote_id: string }[] = [];
  const lotesComExcesso = new Set<string>();

  for (const lote of lotes) {
    const arr = porLote.get(lote.id) ?? [];
    if (arr.length > LOTE_CAPACITY) {
      excedentes.push(...arr.slice(LOTE_CAPACITY).map((v) => ({ id: v.id, lote_id: v.lote_id })));
      lotesComExcesso.add(lote.id);
    }
  }

  if (excedentes.length === 0) return { lotesAfetados: 0, veiculosMigrados: 0, novosLotesCriados: 0 };

  // 5. Contagem in-memory por lote (apenas os que ficam, descontando excedentes)
  const contagens = new Map<string, number>();
  for (const lote of lotes) {
    const arr = porLote.get(lote.id) ?? [];
    contagens.set(lote.id, Math.min(arr.length, LOTE_CAPACITY));
  }

  let novosLotesCriados = 0;
  let veiculosMigrados = 0;
  const lotesDestinoNovos: { id: string; nome: string }[] = [];

  // 6. Realoca cada excedente para o primeiro lote com espaço (ou cria novo)
  for (const exc of excedentes) {
    let destino: { id: string; nome: string } | null = null;

    for (const lote of [...lotes, ...lotesDestinoNovos]) {
      if (lote.id === exc.lote_id) continue;
      if ((contagens.get(lote.id) ?? 0) < LOTE_CAPACITY) {
        destino = lote;
        break;
      }
    }

    // Nenhum lote disponível — cria um novo
    if (!destino) {
      const nomesExistentes = [...lotes, ...lotesDestinoNovos].map((l) => l.nome);
      const nomeLote = `Lote ${proximoNumeroLote(nomesExistentes)}`;
      const { data: novoLote, error: loteErr } = await supabase
        .from("lotes")
        .insert({ user_id: user.id, nome: nomeLote, lote_da_vez: false })
        .select("id, nome")
        .single();

      if (loteErr || !novoLote) continue;

      const nl = novoLote as { id: string; nome: string };
      lotesDestinoNovos.push(nl);
      contagens.set(nl.id, 0);
      novosLotesCriados++;
      destino = nl;
    }

    const novaPosicao = (contagens.get(destino.id) ?? 0) + 1;

    const { error: moveErr } = await supabase
      .from("veiculos")
      .update({ lote_id: destino.id, posicao_lote: novaPosicao })
      .eq("id", exc.id);

    if (!moveErr) {
      contagens.set(destino.id, novaPosicao);
      veiculosMigrados++;
    }
  }

  // 7. Renumera posições nos lotes de origem para fechar as lacunas
  for (const loteId of Array.from(lotesComExcesso)) {
    const { data: restantes } = await supabase
      .from("veiculos")
      .select("id")
      .eq("lote_id", loteId)
      .in("status", STATUS_EM_LOTE_DISPARO)
      .order("posicao_lote", { ascending: true });

    if (!restantes) continue;

    await Promise.all(
      (restantes as { id: string }[]).map((v, idx) =>
        supabase.from("veiculos").update({ posicao_lote: idx + 1 }).eq("id", v.id)
      )
    );
  }

  // 8. Log
  await registrarLogSistema(
    `Rebalanceamento de lotes: ${veiculosMigrados} veículo${veiculosMigrados !== 1 ? "s" : ""} redistribuído${veiculosMigrados !== 1 ? "s" : ""} de ${lotesComExcesso.size} lote${lotesComExcesso.size !== 1 ? "s" : ""}`,
    {
      acao: "rebalanceamento_lotes",
      lotes_com_excesso: lotesComExcesso.size,
      veiculos_migrados: veiculosMigrados,
      novos_lotes_criados: novosLotesCriados
    }
  );

  return { lotesAfetados: lotesComExcesso.size, veiculosMigrados, novosLotesCriados };
}

// ---------------------------------------------------------------------------
// Move um único veículo para o próximo lote da sequência numérica (Lote 1 ->
// Lote 2 -> ... -> Lote N -> Lote 1, circular), usado pelo botão "Mover para
// o próximo lote" da aba Relatórios. Insere o veículo no fim do lote destino
// e fecha a lacuna deixada no lote de origem renumerando as posições.
// ---------------------------------------------------------------------------
export async function moverParaProximoLoteAction(
  veiculoId: string
): Promise<{ loteDestino?: { id: string; nome: string }; error?: string }> {
  const supabase = createSupabaseServerClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Não autenticado." };

  const { data: veiculoRaw, error: veicErr } = await supabase
    .from("veiculos")
    .select("id, lote_id, nome_anuncio, posicao_lote")
    .eq("id", veiculoId)
    .single();

  if (veicErr || !veiculoRaw) return { error: veicErr?.message ?? "Veículo não encontrado." };
  const veiculo = veiculoRaw as { id: string; lote_id: string | null; nome_anuncio: string; posicao_lote: number };

  const { data: lotesRaw, error: lotesErr } = await supabase
    .from("lotes")
    .select("id, nome, created_at")
    .not("nome", "in", FILTRO_LOTES_ESPECIAIS);

  if (lotesErr) return { error: lotesErr.message };

  const lotesOrdenados = ordenarLotesPorNumero(
    (lotesRaw ?? []) as { id: string; nome: string; created_at: string }[]
  );
  if (lotesOrdenados.length === 0) return { error: "Nenhum lote cadastrado." };

  const idxAtual = veiculo.lote_id ? lotesOrdenados.findIndex((l) => l.id === veiculo.lote_id) : -1;
  const loteDestino = idxAtual === -1
    ? lotesOrdenados[0]
    : lotesOrdenados[(idxAtual + 1) % lotesOrdenados.length];

  if (veiculo.lote_id === loteDestino.id) {
    return { error: "Só existe um lote na sequência — não há próximo lote para mover." };
  }

  const { count: countDestino } = await supabase
    .from("veiculos")
    .select("id", { count: "exact", head: true })
    .eq("lote_id", loteDestino.id)
    .in("status", STATUS_EM_LOTE_DISPARO);

  const agora = new Date().toISOString();

  if ((countDestino ?? 0) >= LOTE_CAPACITY) {
    // Destino cheio: troca de lugar com o último veículo do destino, que vai para o
    // lote de origem na posição que este veículo deixou.
    // (idxAtual === -1: sem lote ou em lote de guarda — não há origem de disparo para a troca)
    if (!veiculo.lote_id || idxAtual === -1) {
      return { error: `O lote "${loteDestino.nome}" está cheio (${LOTE_CAPACITY} veículos).` };
    }

    const { data: ultimoRaw } = await supabase
      .from("veiculos")
      .select("id, posicao_lote")
      .eq("lote_id", loteDestino.id)
      .in("status", STATUS_EM_LOTE_DISPARO)
      .order("posicao_lote", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!ultimoRaw) {
      return { error: `O lote "${loteDestino.nome}" está cheio (${LOTE_CAPACITY} veículos).` };
    }
    const ultimo = ultimoRaw as { id: string; posicao_lote: number };

    const { error: swapErr1 } = await supabase
      .from("veiculos")
      .update({ lote_id: veiculo.lote_id, posicao_lote: veiculo.posicao_lote, updated_at: agora })
      .eq("id", ultimo.id);
    if (swapErr1) return { error: swapErr1.message };

    const { error: swapErr2 } = await supabase
      .from("veiculos")
      .update({ lote_id: loteDestino.id, posicao_lote: ultimo.posicao_lote, updated_at: agora })
      .eq("id", veiculoId);
    if (swapErr2) return { error: swapErr2.message };

    await supabase.from("logs_auditoria").insert({
      user_email: user.email ?? "",
      user_id: user.id,
      acao: `Usuario ${user.email ?? ""} trocou o veículo [${veiculo.nome_anuncio}] de lote: foi para [${loteDestino.nome}] e o último veículo de lá voltou para o lote de origem`,
      entidade: "veiculo",
      entidade_id: veiculoId,
      detalhes: { lote_anterior: veiculo.lote_id, lote_destino: loteDestino.id, veiculo_trocado: ultimo.id }
    });

    return { loteDestino: { id: loteDestino.id, nome: loteDestino.nome } };
  }

  const { error: moveErr } = await supabase
    .from("veiculos")
    .update({
      lote_id: loteDestino.id,
      posicao_lote: (countDestino ?? 0) + 1,
      updated_at: new Date().toISOString()
    })
    .eq("id", veiculoId);

  if (moveErr) return { error: moveErr.message };

  // Fecha a lacuna deixada no lote de origem, renumerando as posições restantes
  if (veiculo.lote_id) {
    const { data: restantes } = await supabase
      .from("veiculos")
      .select("id")
      .eq("lote_id", veiculo.lote_id)
      .in("status", STATUS_EM_LOTE_DISPARO)
      .order("posicao_lote", { ascending: true });

    await Promise.all(
      ((restantes ?? []) as { id: string }[]).map((v, idx) =>
        supabase.from("veiculos").update({ posicao_lote: idx + 1 }).eq("id", v.id)
      )
    );
  }

  await supabase.from("logs_auditoria").insert({
    user_email: user.email ?? "",
    user_id: user.id,
    acao: `Usuario ${user.email ?? ""} moveu o veículo [${veiculo.nome_anuncio}] para o próximo lote [${loteDestino.nome}]`,
    entidade: "veiculo",
    entidade_id: veiculoId,
    detalhes: { lote_anterior: veiculo.lote_id, lote_destino: loteDestino.id, lote_destino_nome: loteDestino.nome }
  });

  return { loteDestino: { id: loteDestino.id, nome: loteDestino.nome } };
}

// ---------------------------------------------------------------------------
// Renumera todos os lotes (exceto "Vendidos") em ordem de criação, fechando
// buracos (ex.: 6, 8, 10 -> 6, 7, 8) e corrigindo nomes duplicados que podem
// ter surgido de criações concorrentes. Chamado automaticamente sempre que
// um veículo é vendido (ver venderVeiculoAction) e também pode ser disparado
// manualmente pela tela de Programação para corrigir o histórico existente.
// ---------------------------------------------------------------------------
export async function renumerarLotesAction(): Promise<{
  lotesRenomeados: number;
  error?: string;
}> {
  const supabase = createSupabaseServerClient();

  const { data: lotesRaw, error: lotesErr } = await supabase
    .from("lotes")
    .select("id, nome, created_at")
    .not("nome", "in", FILTRO_LOTES_ESPECIAIS)
    .order("created_at", { ascending: true });

  if (lotesErr) return { lotesRenomeados: 0, error: lotesErr.message };

  const lotes = (lotesRaw ?? []) as { id: string; nome: string; created_at: string }[];
  const ordenados = ordenarLotesPorNumero(lotes);

  let lotesRenomeados = 0;

  for (let i = 0; i < ordenados.length; i++) {
    const nomeCorreto = `Lote ${i + 1}`;
    if (ordenados[i].nome === nomeCorreto) continue;

    const { error: updateErr } = await supabase
      .from("lotes")
      .update({ nome: nomeCorreto })
      .eq("id", ordenados[i].id);

    if (!updateErr) lotesRenomeados++;
  }

  if (lotesRenomeados > 0) {
    await registrarLogSistema(
      `Sistema renumerou ${lotesRenomeados} lote${lotesRenomeados !== 1 ? "s" : ""} para fechar buracos/duplicatas na sequência`,
      { acao: "lotes_renumerados", lotes_renomeados: lotesRenomeados }
    );
  }

  return { lotesRenomeados };
}
