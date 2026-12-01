import { Logger } from '@nestjs/common';
import { connect, type Channel, type ChannelModel } from 'amqplib';
import { EXCHANGE_SINAIS } from './ids';

const ESPERA_INICIAL_MS = 1_000;
const ESPERA_MAXIMA_MS = 15_000;
const TEMPO_CONEXAO_MS = 2_000;

export class ConexaoDemo {
  private readonly logger = new Logger('DemoGrafo');
  private modelo: ChannelModel | null = null;
  private canalAtual: Channel | null = null;
  private espera = ESPERA_INICIAL_MS;
  private relogio: NodeJS.Timeout | null = null;
  private encerrada = false;
  private conectando = false;
  private readonly aoConectar = new Set<(canal: Channel) => void>();

  constructor(private readonly url: string) {}

  iniciar(): void {
    this.encerrada = false;
    void this.conectar();
  }

  canal(): Channel | null {
    return this.canalAtual;
  }

  quandoConectar(ouvinte: (canal: Channel) => void): () => void {
    this.aoConectar.add(ouvinte);
    if (this.canalAtual) ouvinte(this.canalAtual);
    return () => this.aoConectar.delete(ouvinte);
  }

  async encerrar(): Promise<void> {
    this.encerrada = true;
    if (this.relogio) clearTimeout(this.relogio);
    const modelo = this.modelo;
    this.modelo = null;
    this.canalAtual = null;
    await modelo?.close().catch((erro: unknown) => this.logger.warn({ mensagem: 'falha ao fechar conexao da demo', erro: String(erro) }));
  }

  private async conectar(): Promise<void> {
    if (this.encerrada || this.conectando) return;
    this.conectando = true;
    try {
      const modelo = await connect(this.url, { timeout: TEMPO_CONEXAO_MS });
      const canal = await modelo.createChannel();
      await canal.assertExchange(EXCHANGE_SINAIS, 'fanout', { durable: false, autoDelete: false });
      modelo.on('error', (erro: unknown) => this.logger.warn({ mensagem: 'conexao da demo com erro', erro: String(erro) }));
      modelo.on('close', () => this.perder());
      canal.on('error', (erro: unknown) => this.logger.warn({ mensagem: 'canal da demo com erro', erro: String(erro) }));
      canal.on('close', () => this.perder());
      this.modelo = modelo;
      this.canalAtual = canal;
      this.espera = ESPERA_INICIAL_MS;
      this.logger.log({ mensagem: 'conexao da demo pronta' });
      for (const ouvinte of this.aoConectar) ouvinte(canal);
    } catch (erro) {
      this.logger.warn({ mensagem: 'rabbitmq indisponivel para a demo, sinais descartados', erro: String(erro) });
      this.agendar();
    } finally {
      this.conectando = false;
    }
  }

  private perder(): void {
    if (!this.canalAtual && !this.modelo) return;
    this.canalAtual = null;
    const modelo = this.modelo;
    this.modelo = null;
    modelo?.close().catch(() => undefined);
    this.agendar();
  }

  private agendar(): void {
    if (this.encerrada || this.relogio) return;
    const espera = this.espera;
    this.espera = Math.min(this.espera * 2, ESPERA_MAXIMA_MS);
    this.relogio = setTimeout(() => {
      this.relogio = null;
      void this.conectar();
    }, espera);
    this.relogio.unref();
  }
}
