import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';
import type { Response } from 'express';
import { ConexaoDemo } from './conexao';
import { notificarSinalRecebido } from './emissor';
import { EXCHANGE_SINAIS } from './ids';
import type { Sinal } from './sinal';
import { SondaEstadoService } from './sonda-estado.service';

const INTERVALO_ESTADO_MS = 2_000;
const INTERVALO_BATIMENTO_MS = 15_000;

type Consumo = { canal: Channel; fila: string; etiqueta: string };

@Injectable()
export class DifusorSinaisService implements OnModuleDestroy {
  private readonly logger = new Logger('DemoGrafo');
  private readonly clientes = new Set<Response>();
  private consumo: Consumo | null = null;
  private pararOuvinte: (() => void) | null = null;
  private relogioEstado: NodeJS.Timeout | null = null;
  private relogioBatimento: NodeJS.Timeout | null = null;
  private coletando = false;

  constructor(
    private readonly conexao: ConexaoDemo,
    private readonly sonda: SondaEstadoService,
  ) {}

  totalClientes(): number {
    return this.clientes.size;
  }

  adicionar(res: Response): void {
    this.clientes.add(res);
    res.on('close', () => this.remover(res));
    if (this.clientes.size === 1) this.ligar();
    void this.enviarEstado();
  }

  async onModuleDestroy(): Promise<void> {
    for (const cliente of this.clientes) cliente.end();
    this.clientes.clear();
    await this.desligar();
  }

  private remover(res: Response): void {
    if (!this.clientes.delete(res)) return;
    if (this.clientes.size === 0) void this.desligar();
  }

  private ligar(): void {
    this.pararOuvinte = this.conexao.quandoConectar((canal) => void this.consumir(canal));
    this.relogioEstado = setInterval(() => void this.enviarEstado(), INTERVALO_ESTADO_MS);
    this.relogioBatimento = setInterval(() => this.escrever(': batimento\n\n'), INTERVALO_BATIMENTO_MS);
  }

  private async desligar(): Promise<void> {
    this.pararOuvinte?.();
    this.pararOuvinte = null;
    if (this.relogioEstado) clearInterval(this.relogioEstado);
    if (this.relogioBatimento) clearInterval(this.relogioBatimento);
    this.relogioEstado = null;
    this.relogioBatimento = null;
    const consumo = this.consumo;
    this.consumo = null;
    if (!consumo) return;
    try {
      await consumo.canal.cancel(consumo.etiqueta);
      await consumo.canal.deleteQueue(consumo.fila);
    } catch (erro) {
      this.logger.warn({ mensagem: 'falha ao fechar a fila de sinais', erro: String(erro) });
    }
  }

  private async consumir(canal: Channel): Promise<void> {
    if (this.clientes.size === 0) return;
    try {
      const { queue } = await canal.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      await canal.bindQueue(queue, EXCHANGE_SINAIS, '');
      const { consumerTag } = await canal.consume(queue, (mensagem) => this.receber(mensagem), { noAck: true });
      this.consumo = { canal, fila: queue, etiqueta: consumerTag };
      if (this.clientes.size === 0) await this.desligar();
    } catch (erro) {
      this.logger.warn({ mensagem: 'falha ao consumir sinais', erro: String(erro) });
    }
  }

  private receber(mensagem: ConsumeMessage | null): void {
    if (!mensagem) return;
    let sinal: Sinal;
    try {
      sinal = JSON.parse(mensagem.content.toString('utf8')) as Sinal;
    } catch {
      this.logger.warn({ mensagem: 'sinal invalido descartado' });
      return;
    }
    notificarSinalRecebido(sinal);
    this.escrever(`event: sinal\ndata: ${JSON.stringify(sinal)}\n\n`);
  }

  private async enviarEstado(): Promise<void> {
    if (this.coletando || this.clientes.size === 0) return;
    this.coletando = true;
    try {
      const estado = await this.sonda.coletar();
      this.escrever(`event: estado\ndata: ${JSON.stringify(estado)}\n\n`);
    } catch (erro) {
      this.logger.warn({ mensagem: 'falha ao coletar estado', erro: String(erro) });
    } finally {
      this.coletando = false;
    }
  }

  private escrever(texto: string): void {
    for (const cliente of this.clientes) cliente.write(texto);
  }
}
