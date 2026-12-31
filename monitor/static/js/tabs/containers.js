/**
 * Monitor do Servidor — Aba Containers Docker.
 */

'use strict';

import { $, esc, formatBytes } from '../utils.js';
import { api, toast } from '../api.js';
import { pedirSudo, mostrarOutput, setGauge } from '../ui.js';

// Nomes de containers com a linha de stats expandida — preservado entre
// refreshes silenciosos, que re-renderizam a tabela inteira via innerHTML.
const expandidos = new Set();

// Última lista de containers carregada — usada para montar a árvore de
// dependências na modal de remoção.
let ultimosContainers = [];

// Projetos com ação em lote em andamento — os botões ficam desabilitados mesmo
// que a tabela seja re-renderizada no meio da execução.
const projetosOcupados = new Set();

export async function carregarContainers(silencioso = false) {
  if (!silencioso) {
    $('#tbody-containers').innerHTML = '<tr><td colspan="6" class="loading-row">Carregando...</td></tr>';
  }

  const dados = await api('/api/services');
  if (!dados) return;

  const ctnDados = dados.containers ?? {};
  const comparar = (a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base', numeric: true });
  const containers = [...(ctnDados.containers ?? [])].sort((a, b) => comparar(a.nome, b.nome));
  const stacks = ctnDados.stacks ?? [];
  ultimosContainers = containers;

  // Mapear container → stack (diretório)
  const containerParaStack = {};
  stacks.forEach(stack => {
    stack.containers.forEach(nome => {
      containerParaStack[nome] = { nome: stack.nome, diretorio: stack.diretorio };
    });
  });

  if (containers.length === 0) {
    $('#tbody-containers').innerHTML = '<tr><td colspan="6" class="loading-row">Nenhum container encontrado (ou Docker não está rodando)</td></tr>';
    return;
  }

  // Agrupa por projeto compose: projetos em ordem alfabética, containers
  // avulsos (sem projeto) no fim. Dentro de cada grupo a ordem alfabética
  // de `containers` é preservada.
  const grupos = new Map();
  containers.forEach(c => {
    const projeto = c.compose_project || '';
    if (!grupos.has(projeto)) grupos.set(projeto, []);
    grupos.get(projeto).push(c);
  });
  const projetos = [...grupos.keys()].sort((a, b) => (!a) - (!b) || comparar(a, b));

  $('#tbody-containers').innerHTML = projetos.map(projeto => {
    const membros = grupos.get(projeto);
    const rodando = membros.filter(c => c.estado === 'running').length;
    const cabecalho = `<tr class="grupo-projeto-row">
      <td colspan="6">
        <span class="grupo-projeto-nome">${projeto ? esc(projeto) : 'Sem projeto'}</span>
        <span class="grupo-projeto-contagem">${rodando}/${membros.length} rodando</span>
        ${projeto ? botoesProjeto(projeto, membros) : ''}
      </td>
    </tr>`;
    return cabecalho + membros.map(c => linhaContainer(c, containerParaStack)).join('');
  }).join('');

  // Gauges são SVG com atributos próprios — precisam ser inicializados via
  // setGauge() depois de inseridos no DOM (innerHTML não executa isso sozinho).
  containers.forEach(c => {
    if (c.stats?.cpu_pct != null) setGauge(`gauge-ctn-${c.id}`, c.stats.cpu_pct);
  });
}

function linhaContainer(c, containerParaStack) {
    const badgeClass = {
      running:    'badge-running',
      exited:     'badge-stopped',
      paused:     'badge-paused',
      restarting: 'badge-restarting',
      dead:       'badge-failed',
    }[c.estado] ?? 'badge-unknown';

    const imagemHtml = `<div>${esc(c.imagem_nome)}</div>
      <span class="versao-chip">${esc(c.imagem_tag)}</span>`;

    const portasHtml = c.portas
      ? `<code style="font-size:11px">${esc(c.portas)}</code>`
      : '—';

    const stack = containerParaStack[c.nome];
    const updateBtn = stack
      ? `<button class="btn btn-warning btn-xs"
           onclick="atualizarContainer('${esc(stack.nome)}', '${esc(stack.diretorio)}')">
           Atualizar</button>`
      : '';

    const idGauge = `gauge-ctn-${esc(c.id)}`;
    const expandido = expandidos.has(c.nome);

    return `<tr>
      <td>
        <button class="btn-expandir${expandido ? ' expandido' : ''}"
          onclick="toggleStatsContainer(this, '${esc(c.nome)}')" title="Ver uso de recursos">▶</button>
      </td>
      <td>
        <div><strong>${esc(c.nome)}</strong></div>
        <div style="font-size:11px;color:var(--text-dim)">${esc(c.id)}</div>
      </td>
      <td>${imagemHtml}</td>
      <td>
        <span class="badge ${badgeClass}">${esc(c.estado)}</span>
        <div style="font-size:11px;color:var(--text-dim);margin-top:2px">${esc(c.status_texto)}</div>
      </td>
      <td>${portasHtml}</td>
      <td>
        <div class="acoes">
          <button class="btn btn-ghost btn-sm" onclick="acaoContainer('restart', '${esc(c.nome)}')">Reiniciar</button>
          <button class="btn btn-ghost btn-sm" onclick="acaoContainer('stop',    '${esc(c.nome)}')">Parar</button>
          <button class="btn btn-ghost btn-sm" onclick="acaoContainer('start',   '${esc(c.nome)}')">Iniciar</button>
          ${updateBtn}
          <button class="btn btn-danger btn-sm" onclick="removerContainer('${esc(c.nome)}')">Remover</button>
        </div>
      </td>
    </tr>
    <tr class="container-stats-row${expandido ? '' : ' hidden'}" data-stats-de="${esc(c.nome)}">
      <td colspan="6">${renderizarStatsContainer(c.stats, idGauge)}</td>
    </tr>`;
}

// ── Ações em lote por projeto ────────────────────────────────────────────────

const ACOES_PROJETO = {
  restart: { rotulo: 'Reiniciar', alvo: () => true },
  stop:    { rotulo: 'Parar',     alvo: c => c.estado !== 'exited' },
  start:   { rotulo: 'Iniciar',   alvo: c => !['running', 'paused'].includes(c.estado) },
};

function botoesProjeto(projeto, membros) {
  const botoes = Object.entries(ACOES_PROJETO).map(([acao, { rotulo, alvo }]) => {
    const desabilitado = projetosOcupados.has(projeto) || !membros.some(alvo);
    return `<button class="btn btn-ghost btn-sm" title="${rotulo} todos os containers do projeto"
      onclick="acaoProjeto('${acao}', '${esc(projeto)}')"${desabilitado ? ' disabled' : ''}>${rotulo} todos</button>`;
  }).join('');
  return `<span class="grupo-projeto-acoes">${botoes}</span>`;
}

async function acaoProjeto(acao, projeto) {
  if (projetosOcupados.has(projeto)) return;
  const { rotulo, alvo } = ACOES_PROJETO[acao];
  const nomes = ultimosContainers
    .filter(c => c.compose_project === projeto && alvo(c))
    .map(c => c.nome);
  if (!nomes.length) return;
  if (acao !== 'start' && !confirm(`${rotulo} ${nomes.length} container(es) do projeto "${projeto}"?\n\n${nomes.join('\n')}`)) return;

  // Parar: quem depende vai primeiro. Iniciar/reiniciar: dependências primeiro.
  const ordem = ordenarRemocao(nomes, mapaDependentes());
  if (acao !== 'stop') ordem.reverse();

  projetosOcupados.add(projeto);
  const falhas = [];
  try {
    await carregarContainers(true);
    toast(`${rotulo} projeto ${projeto}...`, 'aviso', 5000);
    for (const container of ordem) {
      const r = await api('/api/container/action', {
        method: 'POST',
        body: { action: acao, container }
      });
      if (!r?.success) falhas.push(`${container} (${r?.error || r?.erro || 'falha'})`);
    }
  } finally {
    projetosOcupados.delete(projeto);
  }

  if (falhas.length) {
    toast(`Erro em ${falhas.length} de ${ordem.length}: ${falhas.join('; ')}`, 'erro', 7000);
  } else {
    toast(`${acao} no projeto ${projeto}: OK (${ordem.length})`, 'ok');
  }
  await carregarContainers(true);
}
window.acaoProjeto = acaoProjeto;

function nivelClasse(pct) {
  if (pct == null) return '';
  return pct >= 90 ? 'nivel-critico' : pct >= 70 ? 'nivel-aviso' : '';
}

function renderizarStatsContainer(stats, idGauge) {
  if (!stats) {
    return '<div class="container-stats-sem-dados">Sem dados de uso (container parado ou stats indisponível)</div>';
  }

  const memPct = stats.mem_pct;
  const memBarClass = nivelClasse(memPct);

  const cpuHtml = `<div class="stat-item">
    <span class="stat-item-label">CPU</span>
    <div class="gauge-wrap gauge-wrap-sm">
      <svg class="gauge" viewBox="0 0 120 120">
        <circle class="gauge-track" cx="60" cy="60" r="50"/>
        <circle class="gauge-fill" id="${idGauge}" cx="60" cy="60" r="50" stroke-dasharray="0 314"/>
      </svg>
      <div class="gauge-center"><span class="gauge-value">${stats.cpu_pct != null ? stats.cpu_pct.toFixed(1) + '%' : '—'}</span></div>
    </div>
  </div>`;

  const memHtml = `<div class="stat-item">
    <span class="stat-item-label">Memória</span>
    <div class="stat-bar-wrap"><div class="stat-bar ${memBarClass}" style="width:${memPct ?? 0}%"></div></div>
    <span class="stat-item-valor">${stats.mem_usado != null ? `${formatBytes(stats.mem_usado)} / ${formatBytes(stats.mem_limite)}` : '—'}</span>
  </div>`;

  const redeHtml = `<div class="stat-item">
    <span class="stat-item-label">Rede (rx / tx)</span>
    <span class="stat-item-valor">${stats.net_rx != null ? `↓ ${formatBytes(stats.net_rx)} / ↑ ${formatBytes(stats.net_tx)}` : '—'}</span>
  </div>`;

  const discoHtml = `<div class="stat-item">
    <span class="stat-item-label">Disco (leitura / escrita)</span>
    <span class="stat-item-valor">${stats.disco_leitura != null ? `${formatBytes(stats.disco_leitura)} / ${formatBytes(stats.disco_escrita)}` : '—'}</span>
  </div>`;

  const swapHtml = `<div class="stat-item">
    <span class="stat-item-label">Swap</span>
    <span class="stat-item-valor">${stats.swap_usado != null ? (stats.swap_usado > 0 ? formatBytes(stats.swap_usado) : 'Sem swap') : '—'}</span>
  </div>`;

  return `<div class="container-stats-grid">${cpuHtml}${memHtml}${redeHtml}${discoHtml}${swapHtml}</div>`;
}

function toggleStatsContainer(botao, nome) {
  if (expandidos.has(nome)) {
    expandidos.delete(nome);
  } else {
    expandidos.add(nome);
  }

  botao.classList.toggle('expandido');
  $(`tr[data-stats-de="${nome}"]`)?.classList.toggle('hidden');
}
window.toggleStatsContainer = toggleStatsContainer;

async function acaoContainer(acao, container) {
  const r = await api('/api/container/action', {
    method: 'POST',
    body: { action: acao, container }
  });
  if (r?.success) {
    toast(`${acao} em ${container}: OK`, 'ok');
    await carregarContainers(true);
  } else {
    toast(`Erro: ${r?.error ?? r?.erro ?? 'Falha'}`, 'erro', 5000);
  }
}
window.acaoContainer = acaoContainer;

async function atualizarContainer(nome, caminho) {
  pedirSudo(
    `Atualizar o container "${nome}" requer sudo (para docker pull e docker compose up).`,
    async (sudoPass) => {
      toast(`Atualizando container ${nome}...`, 'aviso', 10000);
      const r = await api('/api/update/container', {
        method: 'POST',
        body: { nome, caminho, sudo_pass: sudoPass }
      });
      if (r?.success) {
        toast(`Container ${nome} atualizado!`, 'ok');
        mostrarOutput(r.output);
        await carregarContainers(true);
      } else {
        toast(`Erro: ${r?.erro ?? 'Falha na atualização'}`, 'erro', 6000);
      }
    }
  );
}
window.atualizarContainer = atualizarContainer;

// ── Remoção (com árvore de dependência) ──────────────────────────────────────

// Mapa nome → nomes dos containers que dependem dele (inverso de depende_de).
function mapaDependentes() {
  const mapa = {};
  ultimosContainers.forEach(c => {
    (c.depende_de ?? []).forEach(dep => (mapa[dep] ??= []).push(c.nome));
  });
  return mapa;
}

// Fecho transitivo a partir de `inicio` seguindo `vizinhos(nome)`.
function alcancaveis(inicio, vizinhos) {
  const vistos = new Set();
  const pilha = [...vizinhos(inicio)];
  while (pilha.length) {
    const n = pilha.pop();
    if (n === inicio || vistos.has(n)) continue;
    vistos.add(n);
    pilha.push(...vizinhos(n));
  }
  return vistos;
}

// Ordena para remoção: quem depende vem antes de quem é dependência.
function ordenarRemocao(nomes, dependentes) {
  const conjunto = new Set(nomes);
  const ordem = [];
  const visitados = new Set();
  const visitar = n => {
    if (visitados.has(n)) return;
    visitados.add(n);
    (dependentes[n] ?? []).filter(d => conjunto.has(d)).forEach(visitar);
    ordem.push(n);
  };
  nomes.forEach(visitar);
  return ordem;
}

let remocaoAlvo = null;
let remocaoAvisada = false; // 2º clique após o aviso de dependentes confirma

function removerContainer(nome) {
  const dependentes = mapaDependentes();
  const dependeDe = Object.fromEntries(ultimosContainers.map(c => [c.nome, c.depende_de ?? []]));

  // Quem quebra sem o alvo (sugeridos) e do que a árvore depende (opcionais).
  const quebram = alcancaveis(nome, n => dependentes[n] ?? []);
  const dependencias = new Set();
  [nome, ...quebram].forEach(n => alcancaveis(n, m => dependeDe[m] ?? []).forEach(d => dependencias.add(d)));
  quebram.forEach(n => dependencias.delete(n));
  dependencias.delete(nome);

  remocaoAlvo = nome;
  $('#remover-ctn-descricao').innerHTML = `Remover o container <strong>${esc(nome)}</strong>? Esta ação não pode ser desfeita.`;
  $('#remover-ctn-volumes').checked = false;
  $('#remover-ctn-erro').classList.add('hidden');
  $('#remover-ctn-confirmar').textContent = 'Remover';
  remocaoAvisada = false;

  const itens = [
    { nome, marcado: true, travado: true, relacao: 'selecionado' },
    ...[...quebram].sort().map(n => ({ nome: n, marcado: true, relacao: `depende de ${(dependeDe[n] ?? []).join(', ')}` })),
    ...[...dependencias].sort().map(n => ({ nome: n, marcado: false, relacao: `usado por ${(dependentes[n] ?? []).join(', ')}` })),
  ];

  const temArvore = itens.length > 1;
  $('#remover-ctn-arvore').classList.toggle('hidden', !temArvore);
  $('#remover-ctn-lista').innerHTML = temArvore ? itens.map(i => `<li><label>
      <input type="checkbox" value="${esc(i.nome)}"${i.marcado ? ' checked' : ''}${i.travado ? ' disabled' : ''}>
      <span>${esc(i.nome)}</span>
      <span class="relacao">${esc(i.relacao)}</span>
    </label></li>`).join('') : '';

  $('#remover-ctn-modal').classList.remove('hidden');
}
window.removerContainer = removerContainer;

function fecharModalRemocao() {
  $('#remover-ctn-modal').classList.add('hidden');
  remocaoAlvo = null;
}

// Marcar um container marca também quem depende dele (dentro da lista).
$('#remover-ctn-lista')?.addEventListener('change', e => {
  remocaoAvisada = false;
  $('#remover-ctn-confirmar').textContent = 'Remover';
  $('#remover-ctn-erro').classList.add('hidden');
  if (!e.target.checked) return;
  const dependentes = mapaDependentes();
  alcancaveis(e.target.value, n => dependentes[n] ?? []).forEach(n => {
    const cb = $(`#remover-ctn-lista input[value="${n}"]`);
    if (cb) cb.checked = true;
  });
});

$('#remover-ctn-cancelar')?.addEventListener('click', fecharModalRemocao);

$('#remover-ctn-confirmar')?.addEventListener('click', async () => {
  if (!remocaoAlvo) return;
  const dependentes = mapaDependentes();
  const marcados = [remocaoAlvo, ...[...document.querySelectorAll('#remover-ctn-lista input:checked:not(:disabled)')].map(cb => cb.value)];
  const conjunto = new Set(marcados);

  // Avisa (uma vez) se algo removido continuaria sendo usado por quem fica.
  const orfaos = marcados.flatMap(n => (dependentes[n] ?? []).filter(d => !conjunto.has(d)).map(d => `${d} → ${n}`));
  if (orfaos.length && !remocaoAvisada) {
    const erroEl = $('#remover-ctn-erro');
    erroEl.textContent = `Estes containers vão ficar sem a dependência (dependente → dependência): ${orfaos.join(', ')}. Clique de novo para remover mesmo assim.`;
    erroEl.classList.remove('hidden');
    $('#remover-ctn-confirmar').textContent = 'Remover mesmo assim';
    remocaoAvisada = true;
    return;
  }

  const ordem = ordenarRemocao(marcados, dependentes);
  const volumes = $('#remover-ctn-volumes').checked;
  fecharModalRemocao();
  toast(`Removendo ${ordem.join(', ')}...`, 'aviso', 5000);

  const r = await api('/api/container/remove', {
    method: 'POST',
    body: { containers: ordem, volumes }
  });
  if (r?.success) {
    toast(`Removido(s): ${r.removidos.join(', ')}`, 'ok');
  } else {
    const parcial = r?.removidos?.length ? ` (já removidos: ${r.removidos.join(', ')})` : '';
    toast(`Erro: ${r?.error || r?.erro || r?.output || 'Falha'}${parcial}`, 'erro', 7000);
  }
  await carregarContainers(true);
});

$('#btn-refresh-containers')?.addEventListener('click', () => carregarContainers());
