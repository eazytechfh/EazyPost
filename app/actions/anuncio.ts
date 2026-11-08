"use server";

import { createSupabaseServerClient } from "@/lib/supabase-server";
import {
  FILTRO_LOTES_ESPECIAIS,
  LOTE_CAPACITY,
  LOTE_ESPECIAL_POR_STATUS,
  NOME_LOTE_VENDIDOS,
  STATUS_EM_LOTE_DISPARO,
  ehLoteEspecial,
  ordenarLotesPorNumero,
  proximoNumeroLote
} from "@/lib/lote-queue";
import { buildAutomaticGroupLinks } from "@/lib/anuncio-groups";
import { compactarLotesAction } from "@/app/actions/lotes";

type ActionResult<T> = { data: T; error?: never } | { data?: never; error: string };

type VehiclePayload = {
  nome_anuncio: string;
  quilometragem: string;
  motor: string;
  valor: number;
  cor: string;
  fipe: string;
  placa: string;
  tipo: string;
  local: string;
  texto_anuncio: string;
  imagens: string[];
};

// ---------------------------------------------------------------------------
// Cria o anúncio e auto-aloca em lote (cria novo lote se necessário)
// ---------------------------------------------------------------------------
export async function criarAnuncioAction(
  payload: VehiclePayload
): Promise<ActionResult<{ id: string; lote_nome: string; grupos_salvos: number }>> {
  const supabase = createSupabaseServerClient();

  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return { error: "Nao autenticado." };

  // Garante que o profile existe
  await supabase.from("profiles").upsert({ id: user.id, email: user.email ?? "" });

  // Carrega os grupos antes de criar o veiculo para nao concluir o cadastro
  // caso a associacao automatica nao possa ser preparada.
  const { data: grupos, error: gruposError } = await supabase
    .from("id_dos_grupos")
    .select("id")
    .not("id_do_grupo", "is", null);

  if (gruposError) {
    return { error: `Nao foi possivel carregar os grupos do anuncio: ${gruposError.message}` };
  }

  // 1. Insere o veículo
  const { data: newVehicle, error: insertErr } = await supabase
    .from("veiculos")
    .insert({
      user_id: user.id,
      ...payload,
      status: "pendente",
      lote_id: null,
      posicao_lote: 0
    })
    .select("id")
    .single();

  if (insertErr || !newVehicle) {
    return { error: insertErr?.message ?? "Erro ao inserir anuncio." };
  }

  const vehicleId = (newVehicle as { id: string }).id;

  // Vincula automaticamente o novo anuncio a todos os grupos validos.
  const grupoInserts = buildAutomaticGroupLinks(
    (grupos ?? []) as { id: string }[],
    vehicleId,
    user.id
  );

  if (grupoInserts.length > 0) {
    // upsert ignorando duplicados: se algum trigger do banco ja vinculou o veiculo aos
    // grupos ao inserir, o vinculo existente e mantido em vez de violar a unique constraint.
    const { error: linksError } = await supabase
      .from("anuncio_grupos")
      .upsert(grupoInserts, { onConflict: "veiculo_id,grupo_id", ignoreDuplicates: true });

    if (linksError) {
      // O veiculo ainda nao foi alocado em lote, portanto pode ser removido
      // com seguranca se os vinculos obrigatorios falharem.
      await supabase.from("veiculos").delete().eq("id", vehicleId);
      return { error: `Nao foi possivel salvar o anuncio nos grupos: ${linksError.message}` };
    }
  }

  // 2. Anúncio novo nasce "pendente": fica no lote de guarda "Pendentes" e só
  // entra num lote de disparo quando for programado (status "ativo").
  const lotePendentes = await obterLoteEspecial(supabase, user.id, LOTE_ESPECIAL_POR_STATUS.pendente);
  if ("error" in lotePendentes) {
    return { data: { id: vehicleId, lote_nome: "?", grupos_salvos: grupoInserts.length } };
  }

  await supabase
    .from("veiculos")
    .update({ lote_id: lotePendentes.id, posicao_lote: 0 })
    .eq("id", vehicleId);

  return {
    data: {
      id: vehicleId,
      lote_nome: LOTE_ESPECIAL_POR_STATUS.pendente,
      grupos_salvos: grupoInserts.length
    }
  };
}

type SupabaseServer = ReturnType<typeof createSupabaseServerClient>;

// Encontra (ou cria) um lote de guarda: Vendidos, Pendentes, Inativos ou Devolvidos.
async function obterLoteEspecial(
  supabase: SupabaseServer,
  userId: string,
  nome: string
): Promise<{ id: string } | { error: string }> {
  const { data: existente } = await supabase.from("lotes").select("id").eq("nome", nome).limit(1).maybeSingle();
  if (existente) return { id: (existente as { id: string }).id };

  const { data: novo, error } = await supabase
    .from("lotes")
    .insert({ user_id: userId, nome, lote_da_vez: false })
    .select("id")
    .single();
  if (error || !novo) return { error: error?.message ?? `Erro ao criar o lote ${nome}.` };
  return { id: (novo as { id: string }).id };
}

// Coloca o veículo no primeiro lote de disparo (Lote 1, 2, ...) com vaga, criando
// um novo lote se todos estiverem cheios. PRIORIDADE entra antes dos ALEATORIO.
async function alocarEmLoteDisparo(
  supabase: SupabaseServer,
  userId: string,
  vehicleId: string,
  tipo: string
): Promise<{ lote_nome: string } | { error: string }> {
  const { data: lotes } = await supabase
    .from("lotes")
    .select("id, nome, lote_da_vez, created_at")
    .not("nome", "in", FILTRO_LOTES_ESPECIAIS);

  const lotesList = ordenarLotesPorNumero(
    (lotes ?? []) as { id: string; nome: string; lote_da_vez: boolean; created_at: string }[]
  );

  const { data: veiculosComLote } = await supabase
    .from("veiculos")
    .select("lote_id")
    .in("lote_id", lotesList.map((l) => l.id).length ? lotesList.map((l) => l.id) : ["00000000-0000-0000-0000-000000000000"])
    .in("status", STATUS_EM_LOTE_DISPARO)
    .neq("id", vehicleId);

  const countMap = new Map<string, number>();
  for (const v of veiculosComLote ?? []) {
    const lid = (v as { lote_id: string }).lote_id;
    if (lid) countMap.set(lid, (countMap.get(lid) ?? 0) + 1);
  }

  let targetLote = lotesList.find((l) => (countMap.get(l.id) ?? 0) < LOTE_CAPACITY);

  if (!targetLote) {
    const nomeLote = `Lote ${proximoNumeroLote(lotesList.map((l) => l.nome))}`;
    const { data: novoLote, error: loteErr } = await supabase
      .from("lotes")
      .insert({ user_id: userId, nome: nomeLote, lote_da_vez: lotesList.length === 0 })
      .select("id, nome, lote_da_vez, created_at")
      .single();

    if (loteErr || !novoLote) return { error: loteErr?.message ?? "Erro ao criar lote de disparo." };
    targetLote = novoLote as typeof lotesList[number];
  }

  const { data: loteVehicles } = await supabase
    .from("veiculos")
    .select("id, tipo, posicao_lote")
    .eq("lote_id", targetLote.id)
    .in("status", STATUS_EM_LOTE_DISPARO)
    .order("posicao_lote", { ascending: true });

  const sorted = (loteVehicles ?? []) as { id: string; tipo: string; posicao_lote: number }[];

  let insertIndex: number;
  if (tipo === "prioridade") {
    const firstAleatorio = sorted.findIndex((v) => v.tipo !== "prioridade");
    insertIndex = firstAleatorio === -1 ? sorted.length : firstAleatorio;
  } else {
    insertIndex = sorted.length;
  }

  for (const v of sorted.slice(insertIndex)) {
    await supabase.from("veiculos").update({ posicao_lote: v.posicao_lote + 1 }).eq("id", v.id);
  }

  const { error: assignErr } = await supabase
    .from("veiculos")
    .update({ lote_id: targetLote.id, posicao_lote: insertIndex + 1 })
    .eq("id", vehicleId);
  if (assignErr) return { error: assignErr.message };

  return { lote_nome: targetLote.nome };
}

// ---------------------------------------------------------------------------
// Troca o status de um ou mais veículos e move cada um para o lote certo:
// - vendido/pendente/inativo/devolvido -> lote de guarda correspondente
// - ativo/enviado -> lote de disparo (se ainda não estiver em um)
// Depois compacta os lotes de disparo para não deixar vagas no meio da fila.
// ---------------------------------------------------------------------------
export async function alterarStatusVeiculosAction(
  ids: string[],
  status: string
): Promise<{ error?: string }> {
  if (ids.length === 0) return {};

  const supabase = createSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Nao autenticado." };

  const agora = new Date().toISOString();
  const nomeEspecial = LOTE_ESPECIAL_POR_STATUS[status];

  if (nomeEspecial) {
    const lote = await obterLoteEspecial(supabase, user.id, nomeEspecial);
    if ("error" in lote) return { error: lote.error };

    const { error } = await supabase
      .from("veiculos")
      .update({ status, lote_id: lote.id, posicao_lote: 0, updated_at: agora })
      .in("id", ids);
    if (error) return { error: error.message };
  } else if (STATUS_EM_LOTE_DISPARO.includes(status)) {
    const { data: veiculosRaw, error: getErr } = await supabase
      .from("veiculos")
      .select("id, lote_id, tipo")
      .in("id", ids);
    if (getErr) return { error: getErr.message };
    const veiculos = (veiculosRaw ?? []) as { id: string; lote_id: string | null; tipo: string }[];

    const loteIds = Array.from(new Set(veiculos.map((v) => v.lote_id).filter((l): l is string => Boolean(l))));
    const { data: lotesAtuais } = loteIds.length
      ? await supabase.from("lotes").select("id, nome").in("id", loteIds)
      : { data: [] };
    const nomePorId = new Map(((lotesAtuais ?? []) as { id: string; nome: string }[]).map((l) => [l.id, l.nome]));

    for (const v of veiculos) {
      const nomeAtual = v.lote_id ? nomePorId.get(v.lote_id) : undefined;
      const jaEmLoteDisparo = Boolean(nomeAtual) && !ehLoteEspecial(nomeAtual as string);

      if (!jaEmLoteDisparo) {
        const alocado = await alocarEmLoteDisparo(supabase, user.id, v.id, v.tipo);
        if ("error" in alocado) return { error: alocado.error };
      }

      const { error } = await supabase.from("veiculos").update({ status, updated_at: agora }).eq("id", v.id);
      if (error) return { error: error.message };
    }
  } else {
    return { error: `Status invalido: ${status}` };
  }

  const { error: compactErr } = await compactarLotesAction();
  if (compactErr) return { error: compactErr };

  return {};
}

// ---------------------------------------------------------------------------
// Marca veículo como vendido, move para "Lote Vendidos" e preenche
// a vaga aberta no lote original com o último veículo do lote menor.
// ---------------------------------------------------------------------------
export async function venderVeiculoAction(
  vehicleId: string
): Promise<{ error?: string }> {
  const supabase = createSupabaseServerClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Nao autenticado." };

  // 1. Busca o veículo
  const { data: veiculoRaw, error: getErr } = await supabase
    .from("veiculos")
    .select("id, lote_id, posicao_lote, nome_anuncio")
    .eq("id", vehicleId)
    .single();

  if (getErr || !veiculoRaw) return { error: getErr?.message ?? "Veiculo nao encontrado." };
  const veiculo = veiculoRaw as { id: string; lote_id: string | null; posicao_lote: number; nome_anuncio: string };
  const originalLoteId = veiculo.lote_id;

  // 2. Encontra ou cria o "Lote Vendidos"
  const { data: loteVendidosRaw } = await supabase
    .from("lotes")
    .select("id")
    .eq("nome", NOME_LOTE_VENDIDOS)
    .maybeSingle();

  let loteVendidosId: string;

  if (loteVendidosRaw) {
    loteVendidosId = (loteVendidosRaw as { id: string }).id;
  } else {
    const { data: novoLote, error: loteErr } = await supabase
      .from("lotes")
      .insert({ user_id: user.id, nome: NOME_LOTE_VENDIDOS, lote_da_vez: false })
      .select("id")
      .single();
    if (loteErr || !novoLote) return { error: loteErr?.message ?? "Erro ao criar Lote Vendidos." };
    loteVendidosId = (novoLote as { id: string }).id;
  }

  // 3. Move o veículo para o Lote Vendidos com status "vendido"
  const { error: moveErr } = await supabase
    .from("veiculos")
    .update({ status: "vendido", lote_id: loteVendidosId, posicao_lote: 0, updated_at: new Date().toISOString() })
    .eq("id", vehicleId);

  if (moveErr) return { error: moveErr.message };

  // Log: registra qual veículo entrou no Lote Vendidos
  await supabase.from("logs_auditoria").insert({
    user_email: user.email ?? "",
    user_id: user.id,
    acao: `Veículo [${veiculo.nome_anuncio}] foi movido para o Lote Vendidos`,
    entidade: "lote_vendidos",
    entidade_id: vehicleId,
    detalhes: {
      veiculo_id: vehicleId,
      nome_anuncio: veiculo.nome_anuncio,
      lote_anterior_id: originalLoteId,
      lote_destino: NOME_LOTE_VENDIDOS
    }
  });

  // 4. Compacta os lotes: puxa veículos dos lotes seguintes/últimos para
  // fechar a vaga aberta pela venda, sem deixar buraco no meio da sequência
  // (a sobra sempre fica concentrada no(s) último(s) lote(s)). Também
  // renumera nomes e remove lotes finais que ficaram vazios.
  if (!originalLoteId || originalLoteId === loteVendidosId) return {};

  const { error: compactErr } = await compactarLotesAction();
  if (compactErr) return { error: compactErr };

  return {};
}
