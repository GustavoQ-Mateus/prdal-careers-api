import type { CopilotoEvento } from './eventos';
import { ConflictException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AxiosError } from 'axios';
import type { Response } from 'express';
import { AuthUser } from '../auth/current-user.decorator';
import { AiClient, CopilotoTurno, TurnoCancelado, TurnoInterrompido } from '../clients/ai.client';
import { CotaTokensEsgotada, MENSAGEM_COTA_ESGOTADA } from '../cota/cota-tokens.service';
import { ConversaCopiloto, MensagemCopiloto } from '../repositorios/tipos';
import { OportunidadesService } from '../oportunidades/oportunidades.service';
import { semContato } from '../perfil/perfil.normalizacao';
import { descreverParaAgente, SUGESTAO_GERAR_DE_NOVO, toolDependeDoPipeline } from '../pipeline-ats/maquina';
import { PipelineAtsService, TransicaoRecusada } from '../pipeline-ats/pipeline-ats.service';
import { ConversasService } from './conversas.service';
import { ChatDto } from './copiloto.dto';
import { BlocoNativo, idDeTool, paraTrocas, resultadoTool } from './historico';
import { oportunidadeDosArgs, prepararArgsTool } from './tool-args';
import { ToolExecutor, validarArgs } from './tool-executor';
import { ToolDef, TOOLS_NATIVAS, TOOLS_POR_NOME } from './tools';
import { MENSAGEM_DESLIGAMENTO, registrarTurnoAberto } from '../observabilidade/desligamento';
import { intervaloHeartbeatMs, MENSAGEM_TURNO_EM_ANDAMENTO } from './turnos.service';

const MAX_PASSOS = 8;
const RETRY_AFTER_AI_SERVICE_S = 15;
const MENSAGEM_AI_SERVICE_INDISPONIVEL =
  'O copiloto está iniciando ou indisponível agora. Nada da conversa foi alterado; tente de novo em alguns segundos.';
const PENDENCIA_SEM_CONFIRMACAO = 'o candidato seguiu a conversa sem confirmar esta escrita; nao repita sem pedir de novo';
const ESCRITAS_SEM_CONFIRMACAO_NO_AUTOPILOTO = new Set(['registrar_nota']);
const ARGS_INVALIDOS_CANDIDATO = 'os dados desta ação vieram incompletos ou inválidos; o copiloto vai ajustar e tentar de novo';

type ToolUse = Extract<BlocoNativo, { type: 'tool_use' }>;

export type TravaTurno = (conversaId: string) => Promise<() => Promise<void>>;

const semTrava: TravaTurno = async () => async () => {};

interface Falha {
  modelo: string;
  candidato: string;
}

interface Conferencia {
  falha: Falha | null;
  aviso: string | null;
}

interface AvisoAcao {
  tipo: 'curriculo_desatualizado';
  mensagem: string;
  sugestao: string;
}

interface ResultadoRegistrado {
  callId: string;
  tool: string;
  efeito: ToolDef['efeito'];
  args: Record<string, unknown>;
  ok: boolean;
  resultado?: unknown;
  erro?: string;
  erroCandidato?: string;
}

function falhaUnica(mensagem: string): Falha {
  return { modelo: mensagem, candidato: mensagem };
}

function avisoDesatualizado(mensagem: string | null): AvisoAcao | null {
  return mensagem ? { tipo: 'curriculo_desatualizado', mensagem, sugestao: SUGESTAO_GERAR_DE_NOVO } : null;
}

function resumoComAviso(resumo: string, aviso: AvisoAcao | null): string {
  return aviso ? `${resumo}. ${aviso.mensagem}` : resumo;
}

export function exigeConfirmacao(tool: ToolDef, modo: 'assistido' | 'autopiloto'): boolean {
  if (tool.efeito !== 'escrita') return false;
  if (modo === 'assistido') return true;
  return !ESCRITAS_SEM_CONFIRMACAO_NO_AUTOPILOTO.has(tool.nome);
}

@Injectable()
export class ChatService {
  constructor(
    private readonly conversas: ConversasService,
    private readonly ai: AiClient,
    private readonly executor: ToolExecutor,
    private readonly oportunidades: OportunidadesService,
    private readonly pipelineAts: PipelineAtsService,
  ) {}

  async chat(
    res: Response,
    user: AuthUser,
    dto: ChatDto,
    travar: TravaTurno = semTrava,
  ): Promise<void> {
    if (dto.oportunidadeId) {
      await this.oportunidades.garantirVaga(user.userId, dto.oportunidadeId);
    }
    const modo = dto.modo ?? 'assistido';
    await this.exigirProntidao(res);
    let soltar: (() => Promise<void>) | null = null;
    if (dto.conversaId) {
      soltar = await this.travarOuAvisar(res, user, dto.conversaId, travar);
      if (!soltar) return;
    }
    let conversa: ConversaCopiloto;
    try {
      conversa = await this.conversas.abrir(user.userId, dto.conversaId, modo, dto.oportunidadeId ?? null);
      soltar ??= await travar(conversa.id);
    } catch (err) {
      await soltar?.();
      throw err;
    }
    const liberar = soltar;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const cancelamento = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) cancelamento.abort();
    });
    const batimento = setInterval(() => this.batimento(res), intervaloHeartbeatMs());
    batimento.unref?.();
    this.enviar(res, 'conversa', { conversaId: conversa.id });
    const removerTurno = registrarTurnoAberto(() => {
      this.enviar(res, 'erro', { escopo: 'servidor', mensagem: MENSAGEM_DESLIGAMENTO, recuperavel: true });
      this.finalizar(res, conversa.id, 'erro');
      cancelamento.abort();
    });

    try {
      if (dto.confirmacao) {
        const seguir = await this.resolverConfirmacao(res, conversa, dto);
        if (!seguir) return;
      } else if (dto.mensagem) {
        await this.encerrarPendenciaSemConfirmacao(conversa);
        await this.registrar(conversa, { papel: 'user', conteudo: dto.mensagem });
        await this.informarAndamentoDaGeracao(res, conversa);
      }

      await this.laco(res, conversa, modo, cancelamento.signal);
    } catch (err) {
      await this.registrarErro(conversa, 'interno', this.mensagemErro(err));
      this.enviar(res, 'erro', {
        escopo: 'interno',
        mensagem: this.mensagemErro(err),
        recuperavel: true,
      });
      this.finalizar(res, conversa.id, 'erro');
    } finally {
      clearInterval(batimento);
      removerTurno();
      await liberar();
    }
  }

  private async exigirProntidao(res: Response): Promise<void> {
    try {
      await this.ai.prontidao();
    } catch {
      res.setHeader('Retry-After', String(RETRY_AFTER_AI_SERVICE_S));
      throw new ServiceUnavailableException({
        message: MENSAGEM_AI_SERVICE_INDISPONIVEL,
        codigo: 'ai_service_indisponivel',
        retryAfter: RETRY_AFTER_AI_SERVICE_S,
      });
    }
  }

  private async travarOuAvisar(
    res: Response,
    user: AuthUser,
    conversaId: string,
    travar: TravaTurno,
  ): Promise<(() => Promise<void>) | null> {
    try {
      return await travar(conversaId);
    } catch (err) {
      if (!(err instanceof ConflictException)) throw err;
      const conversa = await this.conversas.buscar(user.userId, conversaId);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.flushHeaders();
      this.enviar(res, 'conversa', { conversaId: conversa.id });
      this.enviar(res, 'erro', {
        escopo: 'turno_em_andamento',
        mensagem: await this.mensagemDeTurnoEmAndamento(user.userId, conversa.oportunidadeId),
        recuperavel: true,
      });
      this.finalizar(res, conversa.id, 'turno_em_andamento');
      return null;
    }
  }

  private async mensagemDeTurnoEmAndamento(usuarioId: string, oportunidadeId: string | null): Promise<string> {
    if (!oportunidadeId) return MENSAGEM_TURNO_EM_ANDAMENTO;
    try {
      const situacao = await this.pipelineAts.situacao(usuarioId, oportunidadeId);
      if (situacao.estado !== 'GERANDO') return MENSAGEM_TURNO_EM_ANDAMENTO;
      return `${MENSAGEM_TURNO_EM_ANDAMENTO} O currículo desta vaga está em geração; a conclusão aparece aqui na conversa.`;
    } catch {
      return MENSAGEM_TURNO_EM_ANDAMENTO;
    }
  }

  private async encerrarPendenciaSemConfirmacao(conversa: ConversaCopiloto): Promise<void> {
    const pend = conversa.pendencia;
    if (!pend) return;
    await this.conversas.definirPendencia(conversa.id, null);
    conversa.pendencia = null;
    if (pend.tool === 'gerar_curriculo') await this.recusarGeracao(conversa, pend.args);
    await this.conversas.registrarConfirmacao(conversa.id, {
      callId: pend.callId,
      tool: pend.tool,
      decisao: 'recusar',
      erro: PENDENCIA_SEM_CONFIRMACAO,
      concluidaEm: new Date(),
    });
    await this.registrar(conversa, {
      papel: 'tool',
      tool: pend.tool,
      conteudo: PENDENCIA_SEM_CONFIRMACAO,
      blocos: [resultadoTool(pend.callId, PENDENCIA_SEM_CONFIRMACAO, true)],
      dados: { callId: pend.callId, efeito: 'escrita', args: pend.args, ok: false, erro: 'sem confirmacao do candidato' },
    });
  }

  private async informarAndamentoDaGeracao(res: Response, conversa: ConversaCopiloto): Promise<void> {
    const jobId = await this.geracaoEmAndamento(conversa);
    const tool = TOOLS_POR_NOME.get('status_geracao');
    if (!jobId || !tool) return;
    const callId = idDeTool(`andamento_${jobId}_${conversa.mensagens.length}`);
    const args = { jobId };
    this.enviar(res, 'tool_call', { callId, tool: tool.nome, efeito: 'leitura', args, exigeConfirmacao: false });
    await this.executarTool(res, conversa, tool, callId, args);
  }

  private async geracaoEmAndamento(conversa: ConversaCopiloto): Promise<string | null> {
    if (!conversa.oportunidadeId) return null;
    try {
      const situacao = await this.pipelineAts.situacao(conversa.usuarioId, conversa.oportunidadeId);
      return situacao.estado === 'GERANDO' && situacao.jobId ? situacao.jobId : null;
    } catch {
      return null;
    }
  }

  private batimento(res: Response): void {
    if (res.destroyed || res.writableEnded) return;
    res.write(': heartbeat\n\n');
  }

  private async resolverConfirmacao(
    res: Response,
    conversa: ConversaCopiloto,
    dto: ChatDto,
  ): Promise<boolean> {
    const pend = conversa.pendencia;
    const confirmacao = dto.confirmacao!;
    if (!pend || pend.callId !== confirmacao.callId) {
      await this.registrarErro(conversa, 'interno', 'nao ha confirmacao pendente para este passo');
      this.enviar(res, 'erro', {
        escopo: 'interno',
        mensagem: 'nao ha confirmacao pendente para este passo',
        recuperavel: true,
      });
      this.finalizar(res, conversa.id, 'erro');
      return false;
    }

    const pendencia = await this.conversas.confirmarPendencia(conversa.id, confirmacao.callId);
    if (!pendencia) {
      const anterior = await this.conversas.buscarConfirmacao(conversa.id, confirmacao.callId);
      if (anterior) {
        this.enviar(res, 'tool_resultado', { callId: anterior.callId, tool: anterior.tool, ok: !anterior.erro, resultado: anterior.resultado ?? null, erro: anterior.erro ? { mensagem: anterior.erro, recuperavel: true } : null });
        this.finalizar(res, conversa.id, anterior.erro ? 'erro' : 'completo');
        return false;
      }
      this.enviar(res, 'erro', { escopo: 'interno', mensagem: 'este passo ja esta em execucao; consulte o status antes de repetir', recuperavel: true });
      this.finalizar(res, conversa.id, 'erro');
      return false;
    }
    conversa.pendencia = pendencia;

    if (confirmacao.decisao === 'recusar') {
      await this.conversas.definirPendencia(conversa.id, null);
      if (pend.tool === 'gerar_curriculo') await this.recusarGeracao(conversa, pend.args);
      await this.conversas.registrarConfirmacao(conversa.id, { callId: pend.callId, tool: pend.tool, decisao: 'recusar', concluidaEm: new Date() });
      await this.registrar(conversa, {
        papel: 'tool',
        tool: pend.tool,
        conteudo: 'o candidato recusou esta escrita; nao repita',
        blocos: [resultadoTool(pend.callId, 'o candidato recusou esta escrita; nao repita', true)],
        dados: { callId: pend.callId, efeito: 'escrita', args: pend.args, ok: false, erro: 'recusada pelo candidato' },
      });
      return true;
    }

    const tool = TOOLS_POR_NOME.get(pend.tool);
    if (!tool) return true;
    const args = prepararArgsTool({
      tool: tool.nome,
      args: { ...pend.args, ...(confirmacao.ajustes ?? {}) },
      oportunidadeId: conversa.oportunidadeId,
    });
    const { falha } = await this.conferir(conversa, tool, args);
    if (falha) {
      await this.conversas.definirPendencia(conversa.id, null);
      await this.conversas.registrarConfirmacao(conversa.id, {
        callId: pend.callId,
        tool: pend.tool,
        decisao: 'confirmar',
        erro: falha.candidato,
        concluidaEm: new Date(),
      });
      await this.falharTool(res, conversa, tool, pend.callId, args, falha);
      return true;
    }
    this.enviar(res, 'tool_call', {
      callId: pend.callId,
      tool: tool.nome,
      efeito: 'escrita',
      args,
      exigeConfirmacao: false,
    });
    const resultado = await this.executarTool(res, conversa, tool, pend.callId, args);
    const geracaoEmAndamento = tool.nome === 'gerar_curriculo'
      && resultado.ok
      && (await this.estaGerando(conversa, args));
    if (resultado.ok) {
      await this.conversas.definirPendencia(conversa.id, null);
      await this.conversas.registrarConfirmacao(conversa.id, { callId: pend.callId, tool: pend.tool, decisao: 'confirmar', resultado: resultado.valor, concluidaEm: new Date() });
      if (tool.nome === 'registrar_oportunidade' && resultado.valor && typeof resultado.valor === 'object' && 'id' in resultado.valor) {
        await this.aplicarResultadoTool(conversa, tool.nome, resultado.valor);
      }
    } else {
      await this.conversas.definirPendencia(conversa.id, { ...pend, executando: false });
    }
    if (geracaoEmAndamento) {
      this.finalizar(res, conversa.id, 'completo');
      return false;
    }
    return true;
  }

  private async laco(
    res: Response,
    conversa: ConversaCopiloto,
    modo: 'assistido' | 'autopiloto',
    sinal: AbortSignal,
  ): Promise<void> {
    for (let passo = 0; passo < MAX_PASSOS; passo++) {
      if (sinal.aborted) {
        await this.registrarCancelamento(conversa);
        return;
      }
      let turno: CopilotoTurno;
      let transmitido = false;
      try {
        turno = await this.ai.copilotoTurnStream(
          {
            modo,
            oportunidadeId: conversa.oportunidadeId,
            pipelineAts: await this.contextoPipeline(conversa),
            trocas: paraTrocas(conversa.mensagens, conversa.resumo?.ate ?? 0, conversa.inicioJanela),
            resumo: conversa.resumo ?? null,
            tools: TOOLS_NATIVAS,
          },
          { operacao: `conversa:${conversa.id}`, usuarioId: conversa.usuarioId },
          (delta) => {
            transmitido = true;
            this.enviar(res, 'token', { delta });
          },
          sinal,
        );
      } catch (err) {
        if (err instanceof TurnoCancelado || sinal.aborted) {
          await this.registrarCancelamento(conversa);
          return;
        }
        if (err instanceof TurnoInterrompido && err.emitiu) {
          await this.registrarErro(conversa, 'ai-service', `resposta interrompida no meio: ${err.message}`);
          this.enviar(res, 'erro', {
            escopo: 'ai-service',
            mensagem: 'A resposta foi interrompida antes de terminar. Repita para continuar.',
            recuperavel: true,
          });
          this.finalizar(res, conversa.id, 'erro');
          return;
        }
        if (err instanceof CotaTokensEsgotada) {
          await this.registrarErro(conversa, 'cota', MENSAGEM_COTA_ESGOTADA);
          this.enviar(res, 'erro', {
            escopo: 'cota',
            mensagem: MENSAGEM_COTA_ESGOTADA,
            recuperavel: false,
            retryAfter: err.retryAfterSegundos,
          });
          this.finalizar(res, conversa.id, 'erro');
          return;
        }
        await this.registrarErro(conversa, 'ai-service', this.mensagemErro(err));
        this.enviar(res, 'erro', {
          escopo: 'ai-service',
          mensagem: this.mensagemErro(err),
          recuperavel: true,
        });
        this.finalizar(res, conversa.id, 'erro');
        return;
      }

      if (turno.resumo) {
        conversa.resumo = turno.resumo;
        await this.conversas.definirResumo(conversa.id, turno.resumo);
      }

      const blocos = turno.conteudo ?? [];
      const texto = blocos
        .flatMap((bloco) => (bloco.type === 'text' ? [bloco.text] : []))
        .join('\n\n')
        .trim();
      const chamadas = blocos.filter((bloco): bloco is ToolUse => bloco.type === 'tool_use');
      await this.registrar(conversa, { papel: 'assistant', conteudo: texto, blocos });
      if (sinal.aborted) {
        await this.registrarCancelamento(conversa);
        return;
      }
      if (!transmitido && texto) this.enviar(res, 'token', { delta: texto });

      if (chamadas.length === 0) {
        this.finalizar(res, conversa.id, 'completo');
        return;
      }

      const [chamada, ...excedentes] = chamadas;
      for (const extra of excedentes) {
        await this.registrarResultado(conversa, {
          callId: extra.id,
          tool: extra.name,
          efeito: TOOLS_POR_NOME.get(extra.name)?.efeito ?? 'leitura',
          args: extra.input ?? {},
          ok: false,
          erro: 'execute uma tool por vez',
        });
      }

      const callId = chamada.id;
      const tool = TOOLS_POR_NOME.get(chamada.name);
      if (!tool) {
        const erro = `tool desconhecida: ${chamada.name}`;
        this.enviar(res, 'tool_resultado', {
          callId,
          tool: chamada.name,
          ok: false,
          resultado: null,
          erro: { mensagem: erro, recuperavel: true },
        });
        await this.registrarResultado(conversa, {
          callId,
          tool: chamada.name,
          efeito: 'leitura',
          args: chamada.input ?? {},
          ok: false,
          erro,
        });
        continue;
      }

      const args = prepararArgsTool({
        tool: tool.nome,
        args: chamada.input ?? {},
        oportunidadeId: conversa.oportunidadeId,
      });
      const { falha, aviso: textoAviso } = await this.conferir(conversa, tool, args);
      if (falha) {
        await this.falharTool(res, conversa, tool, callId, args, falha);
        continue;
      }
      const aviso = avisoDesatualizado(textoAviso);

      if (tool.nome === 'gerar_curriculo') {
        const pedida = await this.solicitarConfirmacaoGeracao(res, conversa, tool, callId, args);
        if (pedida) return;
        continue;
      }

      if (exigeConfirmacao(tool, modo)) {
        const resumo = resumoComAviso(tool.resumo ? tool.resumo(args) : `Executar ${tool.nome}`, aviso);
        this.enviar(res, 'tool_call', {
          callId,
          tool: tool.nome,
          efeito: 'escrita',
          args,
          exigeConfirmacao: true,
        });
        this.enviar(res, 'confirmacao', {
          callId,
          tool: tool.nome,
          resumo,
          args,
          ...(aviso ? { aviso } : {}),
        });
        await this.conversas.definirPendencia(conversa.id, {
          callId,
          tool: tool.nome,
          efeito: 'escrita',
          args,
          resumo,
          ...(aviso ? { aviso } : {}),
        });
        this.finalizar(res, conversa.id, 'aguardando_confirmacao');
        return;
      }

      if (tool.efeito === 'entrega_externa') {
        this.enviar(res, 'tool_call', {
          callId,
          tool: tool.nome,
          efeito: 'leitura',
          args,
          exigeConfirmacao: false,
        });
        const entregue = await this.entregar(res, conversa, tool, callId, args, aviso);
        this.finalizar(
          res,
          conversa.id,
          entregue ? 'aguardando_acao_externa' : 'erro',
        );
        return;
      }

      this.enviar(res, 'tool_call', {
        callId,
        tool: tool.nome,
        efeito: tool.efeito,
        args,
        exigeConfirmacao: false,
      });
      const execucao = await this.executarTool(res, conversa, tool, callId, args);
      if (execucao.ok) {
        await this.aplicarResultadoTool(conversa, tool.nome, execucao.valor);
        if (tool.nome === 'analisar_ats' && (await this.confirmarAposAnalise(res, conversa, callId, args))) return;
      }
    }

    await this.registrarErro(conversa, 'orquestracao', 'o turno excedeu o limite de passos e foi interrompido');
    this.enviar(res, 'erro', {
      escopo: 'orquestracao',
      mensagem: 'O turno foi interrompido antes de concluir. Repita para continuar.',
      recuperavel: true,
    });
    this.finalizar(res, conversa.id, 'erro');
  }

  private async contextoPipeline(
    conversa: ConversaCopiloto,
  ): Promise<{ oportunidadeId: string; estado: string; descricao: string } | null> {
    if (!conversa.oportunidadeId) return null;
    try {
      const situacao = await this.pipelineAts.situacao(conversa.usuarioId, conversa.oportunidadeId);
      return { oportunidadeId: conversa.oportunidadeId, estado: situacao.estado, descricao: descreverParaAgente(situacao) };
    } catch {
      return null;
    }
  }

  private async conferir(
    conversa: ConversaCopiloto,
    tool: ToolDef,
    args: Record<string, unknown>,
  ): Promise<Conferencia> {
    const invalidos = await validarArgs(tool, args);
    if (invalidos) return { falha: { modelo: invalidos, candidato: ARGS_INVALIDOS_CANDIDATO }, aviso: null };
    const alvo = oportunidadeDosArgs(args);
    if (!alvo || !toolDependeDoPipeline(tool.nome, args)) return { falha: null, aviso: null };
    try {
      const { fora, aviso } = await this.pipelineAts.conferir(conversa.usuarioId, alvo, tool.nome, args);
      return { falha: fora, aviso };
    } catch (err) {
      return { falha: this.falhaDoErro(err), aviso: null };
    }
  }

  private async falharTool(
    res: Response,
    conversa: ConversaCopiloto,
    tool: ToolDef,
    callId: string,
    args: Record<string, unknown>,
    falha: Falha,
  ): Promise<void> {
    this.enviar(res, 'tool_resultado', {
      callId,
      tool: tool.nome,
      ok: false,
      resultado: null,
      erro: { mensagem: falha.candidato, recuperavel: true },
    });
    await this.registrarResultado(conversa, {
      callId,
      tool: tool.nome,
      efeito: tool.efeito,
      args,
      ok: false,
      erro: falha.modelo,
      erroCandidato: falha.candidato,
    });
  }

  private async confirmarAposAnalise(
    res: Response,
    conversa: ConversaCopiloto,
    callIdAnalise: string,
    argsAnalise: Record<string, unknown>,
  ): Promise<boolean> {
    const alvo = oportunidadeDosArgs(argsAnalise);
    if (!alvo) return false;
    try {
      await this.pipelineAts.aplicar(conversa.usuarioId, alvo, { tipo: 'confirmacao_solicitada' });
    } catch {
      return false;
    }
    const tool = TOOLS_POR_NOME.get('gerar_curriculo')!;
    const callId = idDeTool(`auto_${callIdAnalise}`);
    const args = { oportunidadeId: alvo };
    await this.registrar(conversa, {
      papel: 'assistant',
      conteudo: '',
      blocos: [{ type: 'tool_use', id: callId, name: tool.nome, input: args }],
    });
    await this.pedirConfirmacaoGeracao(res, conversa, tool, callId, args);
    return true;
  }

  private async estaGerando(conversa: ConversaCopiloto, args: Record<string, unknown>): Promise<boolean> {
    const alvo = oportunidadeDosArgs(args);
    if (!alvo) return false;
    const situacao = await this.pipelineAts.situacao(conversa.usuarioId, alvo);
    return situacao.estado === 'GERANDO';
  }

  private async recusarGeracao(conversa: ConversaCopiloto, args: Record<string, unknown>): Promise<void> {
    const alvo = oportunidadeDosArgs(args) ?? conversa.oportunidadeId;
    if (!alvo) return;
    try {
      await this.pipelineAts.aplicar(conversa.usuarioId, alvo, { tipo: 'confirmacao_recusada' });
    } catch {
      return;
    }
  }

  private async solicitarConfirmacaoGeracao(
    res: Response,
    conversa: ConversaCopiloto,
    tool: ToolDef,
    callId: string,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      await this.pipelineAts.aplicar(conversa.usuarioId, String(args.oportunidadeId), { tipo: 'confirmacao_solicitada' });
    } catch (err) {
      await this.falharTool(res, conversa, tool, callId, args, this.falhaDoErro(err));
      return false;
    }
    await this.pedirConfirmacaoGeracao(res, conversa, tool, callId, args);
    return true;
  }

  private async pedirConfirmacaoGeracao(
    res: Response,
    conversa: ConversaCopiloto,
    tool: ToolDef,
    callId: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const resumo = 'Etapa 1 (Análise ATS) concluída. Podemos prosseguir para a Etapa 2 (Reescrita otimizada)?';
    this.enviar(res, 'tool_call', {
      callId,
      tool: tool.nome,
      efeito: 'escrita',
      args,
      exigeConfirmacao: true,
    });
    this.enviar(res, 'confirmacao', { callId, tool: tool.nome, resumo, args });
    await this.conversas.definirPendencia(conversa.id, {
      callId,
      tool: tool.nome,
      efeito: 'escrita',
      args,
      resumo,
    });
    this.finalizar(res, conversa.id, 'aguardando_confirmacao');
  }

  private async executarTool(
    res: Response,
    conversa: ConversaCopiloto,
    tool: ToolDef,
    callId: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; valor?: unknown }> {
    try {
      const resultado =
        tool.nome === 'registrar_oportunidade' && conversa.oportunidadeId
          ? {
              ...((await this.executor.executar(
                conversa.usuarioId,
                TOOLS_POR_NOME.get('buscar_oportunidade')!,
                { oportunidadeId: conversa.oportunidadeId },
              )) as Record<string, unknown>),
              reaproveitada: true,
            }
          : await this.executor.executar(conversa.usuarioId, tool, args);
      this.enviar(res, 'tool_resultado', {
        callId,
        tool: tool.nome,
        ok: true,
        resultado,
        erro: null,
      });
      await this.registrarResultado(conversa, {
        callId,
        tool: tool.nome,
        efeito: tool.efeito,
        args,
        ok: true,
        resultado,
      });
      return { ok: true, valor: resultado };
    } catch (err) {
      await this.falharTool(res, conversa, tool, callId, args, this.falhaDoErro(err));
      return { ok: false };
    }
  }

  private async entregar(
    res: Response,
    conversa: ConversaCopiloto,
    tool: ToolDef,
    callId: string,
    args: Record<string, unknown>,
    aviso: AvisoAcao | null = null,
  ): Promise<boolean> {
    try {
      const r = (await this.executor.executar(conversa.usuarioId, tool, args)) as {
        tipo: string;
        titulo: string;
        texto: string;
        destino?: string;
        aviso?: AvisoAcao;
      };
      if (aviso) r.aviso = aviso;
      this.enviar(res, 'entrega_externa', {
        tipo: r.tipo,
        titulo: r.titulo,
        texto: r.texto,
        destino: r.destino ?? '',
        ...(aviso ? { aviso } : {}),
      });
      const conteudo = `texto entregue ao candidato: ${r.titulo}`;
      await this.registrar(conversa, {
        papel: 'tool',
        tool: tool.nome,
        conteudo,
        blocos: [resultadoTool(callId, JSON.stringify({ entregue: true, titulo: r.titulo, texto: r.texto }))],
        dados: {
          callId,
          efeito: 'entrega_externa',
          ok: true,
          entrega: r,
        },
      });
      return true;
    } catch (err) {
      await this.registrarErro(conversa, 'ai-service', this.mensagemErro(err));
      this.enviar(res, 'erro', {
        escopo: 'ai-service',
        mensagem: this.mensagemErro(err),
        recuperavel: true,
      });
      return false;
    }
  }

  private enviar<E extends CopilotoEvento['evento']>(res: Response, evento: E, data: Extract<CopilotoEvento, { evento: E }>['data']): void {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${evento}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private finalizar(res: Response, conversaId: string, motivo: string): void {
    this.enviar(res, 'fim_turno', { motivo, conversaId });
    if (!res.writableEnded) res.end();
  }

  private async registrarCancelamento(conversa: ConversaCopiloto): Promise<void> {
    await this.registrar(conversa, {
      papel: 'evento',
      conteudo: 'A resposta anterior foi interrompida porque a conversa foi fechada antes do fim.',
      dados: { evento: 'cancelado', escopo: 'conexao' },
    });
  }

  private async registrar(
    conversa: ConversaCopiloto,
    mensagem: MensagemCopiloto,
  ): Promise<void> {
    conversa.mensagens.push(mensagem);
    await this.conversas.anexar(conversa.id, mensagem);
  }

  private async registrarResultado(
    conversa: ConversaCopiloto,
    registro: ResultadoRegistrado,
  ): Promise<void> {
    const resumo = registro.ok ? this.resumirResultado(registro.resultado, registro.tool) : null;
    const conteudo = resumo ?? `falha: ${registro.erro}`;
    await this.registrar(conversa, {
      papel: 'tool',
      tool: registro.tool,
      conteudo,
      blocos: [resultadoTool(registro.callId, conteudo, !registro.ok)],
      dados: {
        callId: registro.callId,
        efeito: registro.efeito,
        args: registro.args,
        ok: registro.ok,
        ...(registro.ok
          ? { resultado: JSON.parse(resumo ?? 'null') as unknown }
          : { erro: registro.erroCandidato ?? registro.erro }),
      },
    });
  }

  private async registrarErro(
    conversa: ConversaCopiloto,
    escopo: string,
    mensagem: string,
  ): Promise<void> {
    await this.registrar(conversa, {
      papel: 'evento',
      conteudo: mensagem,
      dados: { evento: 'erro', escopo, erro: mensagem },
    });
  }

  private async aplicarResultadoTool(
    conversa: ConversaCopiloto,
    tool: string,
    resultado: unknown,
  ): Promise<void> {
    if (
      tool !== 'registrar_oportunidade' ||
      !resultado ||
      typeof resultado !== 'object' ||
      !('id' in resultado)
    ) {
      return;
    }
    const oportunidadeId = String((resultado as { id: unknown }).id);
    conversa.oportunidadeId = oportunidadeId;
    await this.conversas.atualizarOportunidade(conversa.id, oportunidadeId);
  }

  private resumirResultado(resultado: unknown, tool: string): string {
    if (tool === 'buscar_curriculo' && resultado && typeof resultado === 'object') {
      const curriculo = resultado as Record<string, unknown>;
      return JSON.stringify({
        id: curriculo.id,
        vagaId: curriculo.vagaId,
        rotulo: curriculo.rotulo,
        score: curriculo.score,
        breakdown: curriculo.breakdown,
        analiseInicial: curriculo.analiseInicial,
        analiseFinal: curriculo.analiseFinal,
        degradacao: curriculo.degradacao,
        markdown: curriculo.markdown,
      });
    }
    const resultadoSeguro =
      tool === 'ler_perfil' && resultado && typeof resultado === 'object'
        ? semContato(resultado as Record<string, unknown>)
        : resultado;
    return JSON.stringify(resultadoSeguro ?? null);
  }

  private falhaDoErro(err: unknown): Falha {
    if (err instanceof TransicaoRecusada) return { modelo: err.paraModelo, candidato: err.message };
    return falhaUnica(this.mensagemErro(err));
  }

  private mensagemErro(err: unknown): string {
    if (err instanceof HttpException) {
      const corpo = err.getResponse() as string | { message?: string | string[] };
      const mensagem = typeof corpo === 'string' ? corpo : corpo?.message;
      if (Array.isArray(mensagem)) return mensagem.join('; ');
      return mensagem ? String(mensagem) : err.message;
    }
    if (err instanceof AxiosError) {
      const data = err.response?.data as { message?: string; detail?: string } | undefined;
      if (data?.message) return String(data.message);
      if (data?.detail) return String(data.detail);
      if (err.code === 'ECONNREFUSED') return 'servico indisponivel';
      return err.message;
    }
    return err instanceof Error ? err.message : 'erro inesperado';
  }
}
