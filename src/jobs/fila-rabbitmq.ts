import { Logger } from '@nestjs/common';
import { connect, type ChannelModel, type ConfirmChannel } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { sinalPublicacao } from '../demo/ganchos';
import { requestIdAtual } from '../observabilidade/contexto';
import { Fila, type MensagemJob } from './fila';

export const EXCHANGE_JOBS = 'prdal.jobs';
export const FILA_JOBS = 'prdal.jobs';
export const CHAVE_JOBS = 'prdal.jobs';

const ESPERA_INICIAL_MS = 500;
const ESPERA_MAXIMA_MS = 30_000;

type Env = Record<string, string | undefined>;

export function configuracaoRabbitMq(env: Env = process.env) {
  const url = env.RABBITMQ_URL?.trim();
  if (!url) throw new Error('RABBITMQ_URL ausente; defina a URL do RabbitMQ quando FILA_MODO=rabbitmq');
  return { url };
}

export function esperaDaReconexao(tentativa: number, sorteio: () => number = Math.random): number {
  const teto = Math.min(ESPERA_INICIAL_MS * 2 ** tentativa, ESPERA_MAXIMA_MS);
  return Math.floor(teto / 2 + sorteio() * (teto / 2));
}

interface Conectado {
  conexao: ChannelModel;
  canal: ConfirmChannel;
}

export class FilaRabbitMq extends Fila {
  private readonly logger = new Logger('FilaRabbitMq');
  private readonly url: string;
  private atual: Conectado | null = null;
  private conectando: Promise<Conectado> | null = null;
  private tentativas = 0;
  private religar: NodeJS.Timeout | null = null;
  private encerrada = false;

  constructor(env: Env = process.env) {
    super();
    this.url = configuracaoRabbitMq(env).url;
  }

  override get obrigatoria(): boolean {
    return true;
  }

  async enviar(mensagem: MensagemJob): Promise<void> {
    const { canal } = await this.conectado();
    const correlacaoId = requestIdAtual() ?? mensagem.jobId;
    await new Promise<void>((resolver, rejeitar) => {
      canal.publish(
        EXCHANGE_JOBS,
        CHAVE_JOBS,
        Buffer.from(JSON.stringify({ jobId: mensagem.jobId, tipo: mensagem.tipo })),
        {
          persistent: true,
          contentType: 'application/json',
          messageId: randomUUID(),
          headers: { correlacaoId, ocorridoEm: new Date().toISOString() },
        },
        (erro) => (erro ? rejeitar(new Error(`broker nao confirmou a publicacao: ${String(erro)}`)) : resolver()),
      );
    });
    sinalPublicacao(EXCHANGE_JOBS, { correlacaoId, job: { id: mensagem.jobId, tipo: mensagem.tipo, estado: 'na_fila' } });
  }

  async verificar(): Promise<void> {
    const { conexao } = await this.conectado();
    const canal = await conexao.createChannel();
    canal.on('error', () => undefined);
    try {
      await canal.checkQueue(FILA_JOBS);
    } finally {
      await canal.close().catch(() => undefined);
    }
  }

  async encerrar(): Promise<void> {
    this.encerrada = true;
    if (this.religar) clearTimeout(this.religar);
    const atual = this.atual;
    this.atual = null;
    await atual?.conexao.close().catch(() => undefined);
  }

  private conectado(): Promise<Conectado> {
    if (this.atual) return Promise.resolve(this.atual);
    if (this.encerrada) return Promise.reject(new Error('fila encerrada'));
    this.conectando ??= this.abrir().finally(() => {
      this.conectando = null;
    });
    return this.conectando;
  }

  private async abrir(): Promise<Conectado> {
    try {
      const conexao = await connect(this.url);
      const canal = await conexao.createConfirmChannel();
      const conectado = { conexao, canal };
      conexao.on('error', (erro: Error) => this.logger.warn({ mensagem: 'conexao com o rabbitmq falhou', erro: erro.message }));
      canal.on('error', (erro: Error) => this.logger.warn({ mensagem: 'canal do rabbitmq falhou', erro: erro.message }));
      conexao.on('close', () => this.perder(conectado));
      canal.on('close', () => this.perder(conectado));
      this.atual = conectado;
      this.tentativas = 0;
      this.logger.log({ mensagem: 'rabbitmq conectado' });
      return conectado;
    } catch (erro) {
      this.agendarReconexao();
      throw erro;
    }
  }

  private perder(conectado: Conectado): void {
    if (this.atual !== conectado) return;
    this.atual = null;
    void conectado.conexao.close().catch(() => undefined);
    this.logger.warn({ mensagem: 'canal do rabbitmq perdido; reconectando' });
    this.agendarReconexao();
  }

  private agendarReconexao(): void {
    if (this.encerrada || this.religar) return;
    const espera = esperaDaReconexao(this.tentativas++);
    this.religar = setTimeout(() => {
      this.religar = null;
      this.conectado().catch((erro: Error) =>
        this.logger.warn({ mensagem: 'reconexao ao rabbitmq falhou', erro: erro.message, proximaTentativa: this.tentativas }),
      );
    }, espera);
    this.religar.unref();
  }
}
