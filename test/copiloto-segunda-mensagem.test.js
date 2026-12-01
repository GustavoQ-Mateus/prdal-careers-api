const assert = require('node:assert/strict');
const test = require('node:test');
const { HttpException } = require('@nestjs/common');
const { AxiosError } = require('axios');
const { turnoTexto, turnoTool, turnosEmMemoria } = require('./helpers/turnos');
const { ChatService } = require('../dist/copiloto/chat.service');
const { SITUACAO_INICIAL, transicionar, verificarOrdem } = require('../dist/pipeline-ats/maquina');
const { TransicaoRecusada } = require('../dist/pipeline-ats/pipeline-ats.service');

const VAGA = 'vaga-1';
const USUARIO = { userId: 'usuario-1' };

function conversaEmMemoria({ mensagens = [], pendencia = null } = {}) {
  const banco = {
    id: 'conversa-1',
    usuarioId: USUARIO.userId,
    modo: 'assistido',
    oportunidadeId: VAGA,
    mensagens,
    pendencia,
    criadoEm: new Date(),
    atualizadoEm: new Date(),
  };
  const alteracoes = [];
  const confirmacoes = [];
  const conversas = {
    banco,
    alteracoes,
    confirmacoes,
    async abrir(_usuarioId, conversaId, modo, oportunidadeId) {
      if (conversaId) {
        alteracoes.push({ modo, oportunidadeId });
        banco.modo = modo;
      }
      return structuredClone(banco);
    },
    async buscar() {
      return structuredClone(banco);
    },
    async anexar(_conversaId, mensagem) {
      banco.mensagens.push(structuredClone(mensagem));
    },
    async definirPendencia(_conversaId, pendencia) {
      banco.pendencia = pendencia;
    },
    async definirResumo() {},
    async atualizarOportunidade() {},
    async registrarConfirmacao(_conversaId, confirmacao) {
      confirmacoes.push(confirmacao);
    },
    async confirmarPendencia(_conversaId, callId) {
      if (!banco.pendencia || banco.pendencia.callId !== callId || banco.pendencia.executando) return null;
      banco.pendencia = { ...banco.pendencia, executando: true };
      return banco.pendencia;
    },
    async buscarConfirmacao() {
      return null;
    },
  };
  return conversas;
}

function pipelineEmMemoria(estado) {
  const pipeline = {
    situacaoAtual: { ...SITUACAO_INICIAL, estado, jobId: estado === 'GERANDO' ? 'job-1' : null },
    async situacao() {
      return pipeline.situacaoAtual;
    },
    async conferir(_usuarioId, _vagaId, tool, args) {
      return { fora: verificarOrdem(tool, args, pipeline.situacaoAtual) ? foraParaFalha(tool, args) : null, aviso: null };
    },
    async aplicar(_usuarioId, _vagaId, evento) {
      const transicao = transicionar(pipeline.situacaoAtual, evento);
      if (!transicao.aceita) throw new TransicaoRecusada(pipeline.situacaoAtual, transicao, evento.tipo);
      pipeline.situacaoAtual = transicao.situacao;
      return pipeline.situacaoAtual;
    },
  };
  function foraParaFalha(tool, args) {
    const fora = verificarOrdem(tool, args, pipeline.situacaoAtual);
    return { modelo: fora.motivo, candidato: fora.motivo };
  }
  return pipeline;
}

function respostaSse() {
  const eventos = [];
  const res = {
    eventos,
    writableEnded: false,
    destroyed: false,
    headers: {},
    setHeader(nome, valor) {
      res.headers[nome] = valor;
    },
    flushHeaders() {},
    on() {},
    write(chunk) {
      eventos.push(chunk);
    },
    end() {
      res.writableEnded = true;
    },
  };
  return res;
}

function eventosDo(res, nome) {
  return res.eventos
    .join('')
    .split('\n\n')
    .filter((bloco) => bloco.startsWith(`event: ${nome}\n`))
    .map((bloco) => JSON.parse(bloco.split('data: ')[1]));
}

function executorRegistrando() {
  const chamadas = [];
  return {
    chamadas,
    async executar(_usuarioId, tool, args) {
      chamadas.push({ tool: tool.nome, args });
      if (tool.nome === 'status_geracao') return { estado: 'GERANDO', etapa: 2, totalEtapas: 4 };
      if (tool.nome === 'gerar_curriculo') return { jobId: `job-${chamadas.length}`, estado: 'na_fila' };
      return {};
    },
  };
}

function travaDaApi(turnos) {
  return async (conversaId) => turnos.manter(await turnos.exigir(conversaId));
}

function pendenciaDeGeracao() {
  return {
    callId: 'toolu_geracao_1',
    tool: 'gerar_curriculo',
    efeito: 'escrita',
    args: { oportunidadeId: VAGA },
    resumo: 'Etapa 1 (Análise ATS) concluída. Podemos prosseguir para a Etapa 2 (Reescrita otimizada)?',
  };
}

function historicoAguardandoConfirmacao() {
  return [
    { papel: 'user', conteudo: 'gere meu currículo para esta vaga' },
    {
      papel: 'assistant',
      conteudo: '',
      blocos: [{ type: 'tool_use', id: 'toolu_geracao_1', name: 'gerar_curriculo', input: { oportunidadeId: VAGA } }],
    },
  ];
}

test('segunda mensagem enquanto o primeiro turno espera o ai-service nao altera a conversa nem embaralha o historico', async () => {
  const conversas = conversaEmMemoria({ mensagens: [{ papel: 'user', conteudo: 'oi' }, { papel: 'assistant', conteudo: 'olá' }] });
  let liberarPrimeiro;
  const primeiroTurno = new Promise((resolver) => {
    liberarPrimeiro = resolver;
  });
  let chamadasAi = 0;
  const ai = {
    async prontidao() {},
    async copilotoTurnStream() {
      chamadasAi++;
      return chamadasAi === 1 ? primeiroTurno : turnoTexto('resposta da segunda');
    },
  };
  const servico = new ChatService(conversas, ai, executorRegistrando(), {}, pipelineEmMemoria('ANALISADA'));
  const trava = travaDaApi(turnosEmMemoria());
  const primeira = servico.chat(respostaSse(), USUARIO, { conversaId: 'conversa-1', mensagem: 'gere meu currículo', modo: 'assistido' }, trava);
  while (chamadasAi === 0) await new Promise((resolver) => setImmediate(resolver));
  const resSegunda = respostaSse();

  const segunda = await servico
    .chat(resSegunda, USUARIO, { conversaId: 'conversa-1', mensagem: 'e aí, já foi?', modo: 'autopiloto' }, trava)
    .then(() => null, (err) => err);
  liberarPrimeiro(turnoTexto('vou começar a análise'));
  await primeira;

  assert.deepEqual(conversas.alteracoes.map((alteracao) => alteracao.modo), ['assistido']);
  assert.equal(conversas.banco.modo, 'assistido');
  const ordem = conversas.banco.mensagens.map((mensagem) => `${mensagem.papel}:${mensagem.conteudo}`);
  assert.deepEqual(ordem.slice(0, 4), ['user:oi', 'assistant:olá', 'user:gere meu currículo', 'assistant:vou começar a análise']);
  assert.equal(segunda, null, `a segunda mensagem deveria ter resposta, nao excecao: ${segunda?.message}`);
  assert.equal(eventosDo(resSegunda, 'fim_turno').length, 1);
});

test('segunda mensagem com a confirmacao da geracao pendente registra o destino da pendencia', async () => {
  const conversas = conversaEmMemoria({ mensagens: historicoAguardandoConfirmacao(), pendencia: pendenciaDeGeracao() });
  const pipeline = pipelineEmMemoria('AGUARDANDO_CONFIRMACAO');
  const ai = { prontidao: async () => {}, copilotoTurnStream: async () => turnoTexto('certo, me diga o que ajustar') };
  const executor = executorRegistrando();

  await new ChatService(conversas, ai, executor, {}, pipeline).chat(
    respostaSse(),
    USUARIO,
    { conversaId: 'conversa-1', mensagem: 'espera, antes quero mudar o resumo', modo: 'assistido' },
  );

  const mensagens = conversas.banco.mensagens;
  const indiceNovaMensagem = mensagens.findIndex((mensagem) => mensagem.conteudo === 'espera, antes quero mudar o resumo');
  const indiceResultado = mensagens.findIndex(
    (mensagem) => mensagem.papel === 'tool' && mensagem.dados?.callId === 'toolu_geracao_1',
  );
  assert.ok(indiceResultado >= 0, 'a pendencia descartada deveria ganhar um resultado no historico');
  assert.ok(indiceResultado < indiceNovaMensagem, 'o resultado da pendencia deveria vir antes da nova mensagem');
  assert.equal(conversas.confirmacoes.length, 1, 'a pendencia descartada deveria ficar registrada como confirmacao encerrada');
  assert.notEqual(pipeline.situacaoAtual.estado, 'AGUARDANDO_CONFIRMACAO');
  assert.equal(executor.chamadas.filter((chamada) => chamada.tool === 'gerar_curriculo').length, 0);
});

test('segunda mensagem com a geracao confirmada e em andamento responde com o andamento sem duplicar a geracao', async () => {
  const conversas = conversaEmMemoria({
    mensagens: [
      ...historicoAguardandoConfirmacao(),
      {
        papel: 'tool',
        tool: 'gerar_curriculo',
        conteudo: '{"jobId":"job-1","estado":"na_fila"}',
        blocos: [{ type: 'tool_result', tool_use_id: 'toolu_geracao_1', content: '{"jobId":"job-1"}' }],
        dados: { callId: 'toolu_geracao_1', efeito: 'escrita', args: { oportunidadeId: VAGA }, ok: true },
      },
    ],
  });
  const pipeline = pipelineEmMemoria('GERANDO');
  const turnos = [turnoTool('gerar_curriculo', { oportunidadeId: VAGA }), turnoTexto('não consegui gerar de novo')];
  const ai = { prontidao: async () => {}, copilotoTurnStream: async () => turnos.shift() ?? turnoTexto('fim') };
  const executor = executorRegistrando();
  const res = respostaSse();

  await new ChatService(conversas, ai, executor, {}, pipeline).chat(
    res,
    USUARIO,
    { conversaId: 'conversa-1', mensagem: 'gera o currículo', modo: 'assistido' },
  );

  assert.equal(executor.chamadas.filter((chamada) => chamada.tool === 'gerar_curriculo').length, 0);
  assert.equal(eventosDo(res, 'confirmacao').length, 0);
  assert.equal(pipeline.situacaoAtual.estado, 'GERANDO');
  assert.ok(
    executor.chamadas.some((chamada) => chamada.tool === 'status_geracao'),
    'com uma geracao em andamento a api deveria consultar e devolver o andamento, sem depender do modelo',
  );
  assert.ok(eventosDo(res, 'tool_resultado').some((evento) => evento.tool === 'status_geracao' && evento.ok));
});

for (const [cenario, falhaAi] of [
  ['conexao recusada', () => new AxiosError('connect ECONNREFUSED 127.0.0.1:8000', 'ECONNREFUSED')],
  [
    '/ready diferente de 200',
    () => new AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', undefined, undefined, {
      status: 503,
      data: { detail: 'modelo ainda carregando' },
    }),
  ],
]) {
  test(`mensagem com o ai-service sem prontidao (${cenario}) responde 503 sem mexer na conversa`, async () => {
    const conversas = conversaEmMemoria({ mensagens: historicoAguardandoConfirmacao(), pendencia: pendenciaDeGeracao() });
    const mensagensAntes = structuredClone(conversas.banco.mensagens);
    const ai = {
      async prontidao() {
        throw falhaAi();
      },
      async copilotoTurnStream() {
        throw falhaAi();
      },
    };
    const res = respostaSse();

    const erro = await new ChatService(conversas, ai, executorRegistrando(), {}, pipelineEmMemoria('AGUARDANDO_CONFIRMACAO'))
      .chat(res, USUARIO, { conversaId: 'conversa-1', mensagem: 'e agora?', modo: 'assistido' })
      .then(() => null, (err) => err);

    assert.deepEqual(conversas.banco.pendencia, pendenciaDeGeracao(), 'a pendencia nao pode ser descartada');
    assert.deepEqual(conversas.banco.mensagens, mensagensAntes, 'o historico nao pode ganhar mensagem sem turno');
    assert.ok(erro instanceof HttpException, 'a api deveria responder com erro HTTP antes de abrir o turno');
    assert.equal(erro.getStatus(), 503);
    assert.ok(Number(erro.getResponse().retryAfter) > 0, 'a resposta 503 deveria trazer Retry-After');
  });
}
